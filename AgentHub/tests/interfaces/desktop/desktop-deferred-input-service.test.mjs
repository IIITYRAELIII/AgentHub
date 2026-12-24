import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { messageCommandLedgerPath } from "../../../src/infrastructure/persistence/message-command-ledger-store.mjs";
import { RuntimeStateStore } from "../../../src/infrastructure/persistence/runtime-state-store.mjs";
import { MessageReceiptRegistry } from "../../../src/infrastructure/persistence/message-receipts.mjs";
import { DeferredInputPresentationService, steeredDeferredResult } from "../../../src/interfaces/desktop/deferred-input-presentation-service.mjs";
import { DesktopDeferredInputService } from "../../../src/interfaces/desktop/desktop-deferred-input-service.mjs";
import { createDesktopControlRouter } from "../../../src/interfaces/desktop/desktop-control-router.mjs";
import { CommandTraceService } from "../../../src/application/command-trace-service.mjs";
import { DeferredInputController } from "../../../src/application/deferred-input-controller.mjs";
import { RunCoordinator } from "../../../src/application/run-coordinator.mjs";
import { createOpenCodeWorktreeRecovery } from "../../../src/application/opencode-worktree-recovery.mjs";
import { restoreDeferredInput } from "../../../src/domain/deferred-input.mjs";
import { taskRepositoryKey } from "../../../src/domain/task-git-reference.mjs";
import { createOpenCodeProvider } from "../../../src/providers/opencode/opencode-provider.mjs";
import { DeferredComposerTransferRegistry } from "../../../src/application/deferred-composer-transfer-registry.mjs";
import { messageWithTaskReferences } from "../../../src/domain/task-board-task.mjs";
import { createInterstreamMessage } from "../../../src/domain/interstream-message.mjs";
import { DesktopControlServer, callDesktopControl } from "../../../src/infrastructure/process/desktop-control.mjs";
import { createDesktopMessageController } from "../../../src/interfaces/desktop/desktop-message-controller.mjs";
import { codexThreadHistory } from "../../../src/application/task-history.mjs";

test("Desktop txt retains Reply and quote through receipt retry, queue rollback and cold history", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "hub-reply-txt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "context.txt"), bytes = Buffer.from("same attachment");
  await writeFile(file, bytes);
  const source = { version: 3, workspaceId: "workspace", streamId: "stream", provider: "codex", threadId: "thread",
    turnId: "source-turn", itemId: "source-item", role: "agent", surfaceKind: "message-body", surfaceIndex: 0,
    messageKey: "provider\u001fcodex\u001fthread\u001fsource-turn\u001fsource-item\u001fagent", contentHash: `sha256:${"a".repeat(64)}` };
  const reply = { bodyPrefix: "original", bodyLength: 8, isTruncated: false, source };
  const quote = { text: "selected fragment", annotation: "keep quote", source: {
    version: 1, provider: "codex", threadId: "thread", turnId: "quote-turn", itemId: "quote-item", role: "agent",
    messageKey: "provider\u001fcodex\u001fthread\u001fquote-turn\u001fquote-item\u001fagent", surfaceKind: "message-body", surfaceIndex: 0,
    start: 0, end: 17, contentHash: `sha256:${"b".repeat(64)}`, surfaceHash: `sha256:${"c".repeat(64)}`, selectionHash: `sha256:${"d".repeat(64)}` } };
  for (const annotations of [[reply], [quote], [reply, quote]]) {
    const clientUserMessageId = `txt-${annotations.length}-${annotations[0] === reply}`;
    const text = `# Response annotations:\n<response-annotations>\n${JSON.stringify(annotations)}\n</response-annotations>\n\n## My request:\nTyped request`;
    let submitted, effects = 0;
    const receipts = new MessageReceiptRegistry();
    const descriptor = { id: "context.txt", name: "context.txt", type: "text/plain", isImage: false };
    const options = { attachmentPaths: async () => [file], describeAttachments: () => [descriptor],
      resolveTarget: async () => ({ provider: "codex", threadId: "thread", workspaceId: "workspace", streamId: "stream" }),
      persistReceipts: async () => {}, runCoordinator: { submitClientInput: async command => {
        effects++; submitted = command; return { accepted: true, queued: true, id: "queued-txt" };
      }, steer: async () => ({ accepted: true }) } };
    const params = { text, displayText: "Typed request", responseAnnotationRequest: "Typed request", responseAnnotations: annotations,
      clientUserMessageId, attachments: [file] };
    await createDesktopMessageController({ ...options, receipts }).sendMessage(params, { source: "vscode-ipc" });
    const reloaded = new MessageReceiptRegistry(); reloaded.restore([...receipts.receipts.values()]);
    await createDesktopMessageController({ ...options, receipts: reloaded }).sendMessage(params, { source: "direct-http" });
    assert.equal(effects, 1);
    assert.deepEqual(reloaded.get({ clientUserMessageId }).result.responseAnnotations, annotations);
    const item = { id: "queued-txt", clientUserMessageId, provider: "codex", threadId: "thread", streamId: "stream",
      input: submitted.input, persistentFiles: true, temporaryFiles: [file] };
    const service = createService(item, { describeAttachments: () => [descriptor] });
    const expected = { text: "Typed request", attachments: [descriptor], taskReferences: [],
      annotations: annotations.map(a => a.source?.version === 3 ? a : { quote: a.text, annotation: a.annotation, source: a.source }), messageOrigin: null };
    const prepared = await service.handle({ id: item.id, action: "composer-prepare" });
    assert.deepEqual(prepared.draft, expected);
    await service.handle({ id: item.id, action: "composer-release", token: prepared.token });
    assert.deepEqual((await service.handle({ id: item.id, action: "composer-prepare" })).draft, expected);
    const history = codexThreadHistory([{ id: "sent-turn", status: "completed", items: [{ id: "user-item", type: "userMessage",
      clientUserMessageId, content: submitted.input }] }]);
    const user = history[0].messages.find(m => m.role === "user");
    assert.deepEqual(user.responseAnnotations, annotations);
    const control = codexThreadHistory([{ id: "sent-turn", status: "completed", items: [{ id: "user-item", type: "userMessage",
      clientUserMessageId, content: [{ type: "text", text }] }] }])[0].messages.find(m => m.role === "user");
    assert.equal(user.text, control.text);
    assert.ok(user.attachmentSources.some(a => a.value === file));
    assert.deepEqual(await readFile(file), bytes);
  }
});

test("public cancellation addresses the canonical queued original when its RAM projection is absent", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "hub422-cancel-point-"));
  const store = new RuntimeStateStore({ dataDir: directory });
  const item = { id: "release-event-1441", clientUserMessageId: "release:original:1441:operation.resumed",
    provider: "codex", threadId: "thread-original", streamId: "stream-original", projectRoot: directory,
    input: "synthetic retained release event", temporaryFiles: [], persistentFiles: true,
    conflictKind: "message-intake", createdAt: new Date().toISOString() };
  const receipts = new MessageReceiptRegistry();
  receipts.reserve(item, "fixed-cancel-original", { id: item.id, accepted: true, queued: true, deferred: true, providerAccepted: false });
  await store.saveDeferredIntake({ item, destination: "queued", receipt: receipts.get(item) });
  const pendingInputs = new Map(), queuedInputs = new Map();
  let cleaned = 0;
  const service = createService(item, { pendingInputs, queuedInputs,
    findDurableInput: identity => store.deferredInputForCancellation(identity),
    persistCancellation: value => store.cancelDeferredInput(value),
    cleanupFiles: async () => { assert.equal(store.messageCommand(item.clientUserMessageId).state, "cancelled"); cleaned++; },
    updateReceipt: () => {}, startDeferred: () => assert.fail("No provider dispatch"),
  });
  const server = new DesktopControlServer({ runtimeRoot: directory, protectSecret: async () => {},
    handler: ({ action, params }) => {
      assert.equal(action, "deferred-input"); return service.handle(params);
    } });
  t.after(async () => { await server.close(); await store.close(); await rm(directory, { recursive: true, force: true }); });
  await server.start();
  const result = await callDesktopControl("deferred-input", { action: "cancel", id: item.id }, { runtimeRoot: directory });
  assert.equal(result.accepted, true); assert.equal(cleaned, 1);
  const cancelled = store.messageCommand(item.clientUserMessageId);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.result.providerEffectOutcome, "unknown");
  assert.equal(cancelled.result.cancellationScope, "future-hub-dispatch");
  const repeated = await callDesktopControl("deferred-input", { action: "cancel", id: item.id,
    clientUserMessageId: item.clientUserMessageId }, { runtimeRoot: directory });
  assert.equal(repeated.accepted, true); assert.equal(cleaned, 1);
  await store.saveDeferredIntake({ item, destination: "queued", receipt: receipts.get(item) });
  await store.save({ queuedInputs: [item], pendingInputs: [], desktopMessageReceipts: receipts.snapshot() });
  assert.equal(store.messageCommand(item.clientUserMessageId).state, "cancelled");
  assert.equal((await store.load()).value.queuedInputs.length, 0);
  assert.equal(pendingInputs.size, 0); assert.equal(queuedInputs.size, 0);
});

test("a processing refusal can settle to a normal cancel without dispatching the read original", async () => {
  const item = { id: "read-original", clientUserMessageId: "release:operation:1351:operation.waiting",
    provider: "codex", projectRoot: "project", threadId: "thread-original",
    conflictKind: "message-steer", steerTargetRunId: "same", steerTargetTurnId: "turn-original",
    input: "already archived", temporaryFiles: ["archived-attachment"], persistentFiles: true };
  const archived = structuredClone(item);
  const queuedInputs = new Map([[item.id, item]]);
  const pendingInputs = new Map();
  const effects = [];
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const controller = new DeferredInputController({
    pendingInputs, queuedInputs,
    occupancy: async () => { entered(); await hold; return { occupied: true, run: { id: "same", turnId: "turn-original" } }; },
    isSteerDispatchBlocked: async () => true,
    isBlocked: async () => true,
    steer: async () => assert.fail("No provider steer for a cancelled read original"),
    start: async () => assert.fail("No new provider run"),
    persist: async () => {}, updateMessage: async () => {},
    pendingKeyboard: () => null, notifyReturned: async () => {},
    setTimeoutImpl: () => ({}), clearTimeoutImpl: () => {},
  });
  const service = createService(item, {
    pendingInputs, queuedInputs, isProcessing: id => controller.isProcessing(id),
    cancelSchedule: id => controller.cancelSchedule(id),
    saveState: async () => effects.push("durable-cancel"),
    updateReceipt: (value, status) => { assert.equal(value.clientUserMessageId, archived.clientUserMessageId); effects.push(status); },
    cleanupFiles: async () => effects.push("cleanup-after-archive"),
  });
  const processing = controller.process(item.id);
  await waiting;
  await assert.rejects(service.handle({ id: item.id, action: "cancel" }), /отмена не подтверждена/u);
  assert.equal(queuedInputs.get(item.id), item);
  assert.equal(item.dispatchingAt, undefined);
  assert.deepEqual(effects, []);
  release();
  await processing;
  assert.equal(controller.isProcessing(item.id), false);
  assert.equal(item.dispatchingAt, undefined);
  const cancelled = await service.handle({ id: item.id, action: "cancel" });
  assert.equal(cancelled.accepted, true);
  assert.equal(queuedInputs.has(item.id), false);
  assert.equal(pendingInputs.has(item.id), false);
  assert.equal(controller.timers.size, 0);
  assert.deepEqual(effects, ["durable-cancel", "cancelled", "cleanup-after-archive"]);
  assert.equal(item.input, archived.input);
  assert.deepEqual(item.temporaryFiles, archived.temporaryFiles);
});

test("normal cancel durably fences the read original before cleanup and cold reopen", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "hub392-cancel-fence-"));
  let store = new RuntimeStateStore({ dataDir: directory });
  t.after(async () => {
    await store.close();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
    assert.match(path.basename(directory), /^hub392-cancel-fence-/u);
    await rm(directory, { recursive: true, force: true });
  });
  const item = { id: "already-read", clientUserMessageId: "release:fixture:1351:operation.waiting",
    provider: "codex", threadId: "original-thread", streamId: "original-stream", projectRoot: directory,
    input: "archived before cancellation", conflictKind: "message-steer", persistentFiles: true,
    temporaryFiles: [], createdAt: new Date().toISOString() };
  const original = structuredClone(item);
  const receipts = new MessageReceiptRegistry();
  receipts.reserve(item, "fixed-fixture-fingerprint", { id: item.id, accepted: true, deferred: true, queued: true });
  const presentation = new DeferredInputPresentationService({ receipts, describeAttachments: () => [] });
  const queuedInputs = new Map([[item.id, item]]), pendingInputs = new Map();
  const oldUnknown = { id: "past-run", provider: "codex", threadId: item.threadId, turnId: "past-turn",
    clientUserMessageId: "past-command", status: "running", activityUnknown: true,
    providerStart: { state: "observed", turnId: "past-turn", clientUserMessageId: "past-command" } };
  const snapshot = () => ({ queuedInputs: [...queuedInputs.values()], pendingInputs: [...pendingInputs.values()],
    desktopMessageReceipts: receipts.snapshot(), activeRuns: [oldUnknown] });
  await store.saveDeferredIntake({ item, destination: "queued", receipt: receipts.get(item) });
  await store.save(snapshot());
  let cleaned = 0;
  const service = createService(item, {
    pendingInputs, queuedInputs,
    saveState: () => store.save(snapshot()),
    persistCancellation: value => store.cancelDeferredInput(value),
    updateReceipt: (...args) => presentation.updateDesktopReceipt(...args),
    findReceiptByResultId: id => receipts.findByResultId(id),
    cleanupFiles: async () => {
      assert.equal(store.messageCommand(item.clientUserMessageId).state, "cancelled",
        "Cleanup cannot precede the canonical durable future-send fence");
      cleaned += 1;
    },
  });
  assert.equal((await service.handle({ id: item.id, action: "cancel" })).accepted, true);
  assert.equal(cleaned, 1);
  assert.equal(queuedInputs.has(item.id), false);
  await store.close();
  store = new RuntimeStateStore({ dataDir: directory });
  const restored = (await store.load()).value;
  assert.equal(restored.queuedInputs.some(value => value.id === item.id), false);
  assert.equal(store.messageCommand(item.clientUserMessageId).state, "cancelled");
  assert.deepEqual(restored.activeRuns[0], oldUnknown, "Future-send cancellation is not provider terminal");
  assert.deepEqual(item, original);
});

test("composer commit fences the durable queue before ACK and recovers an interrupted commit", async t => {
  for (const recovery of ["confirmed", "interrupted", "original-already-accepted"]) {
    const directory = await mkdtemp(path.join(tmpdir(), "hub626-composer-"));
    let store = new RuntimeStateStore({ dataDir: directory });
    t.after(async () => {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    });
    const item = { id: "original-item", clientUserMessageId: "original-message",
      provider: "codex", threadId: "thread", streamId: "stream", projectRoot: directory,
      input: "queued draft", persistentFiles: true, temporaryFiles: [] };
    const queuedInputs = new Map([[item.id, item]]);
    const receipts = new MessageReceiptRegistry();
    receipts.reserve(item, "exact-fingerprint", { id: item.id, accepted: true, deferred: true, queued: true });
    const composerTransfers = new DeferredComposerTransferRegistry();
    const presentation = new DeferredInputPresentationService({ receipts, describeAttachments: () => [] });
    await store.saveDeferredIntake({ item, destination: "queued", receipt: receipts.get(item) });
    const service = createService(item, {
      pendingInputs: new Map(), queuedInputs, composerTransfers,
      saveState: () => store.save({ queuedInputs: [...queuedInputs.values()],
        desktopMessageReceipts: receipts.snapshot(), deferredComposerTransfers: composerTransfers.snapshot() }),
      persistCancellation: (value, options) => {
        if (options.checkComposer) return store.cancelDeferredInput(value, options);
        assert.equal(store.read().deferredComposerTransfers[0].id, item.id,
          "the original must remain recoverable before the queue is fenced");
        if (recovery !== "confirmed") throw new Error("interrupted between durable writes");
        return store.cancelDeferredInput(value, options);
      },
      updateReceipt: (...args) => presentation.updateDesktopReceipt(...args),
      updateMessage: async () => assert.equal(store.messageCommand(item.clientUserMessageId).state, "cancelled"),
      startDeferred: async () => assert.fail("editing must never dispatch the original"),
    });
    const identity = { id: item.id, clientUserMessageId: item.clientUserMessageId };
    const prepared = await service.handle({ ...identity, action: "composer-prepare" });
    const commit = { ...identity, action: "composer-commit", token: prepared.token };
    if (recovery !== "confirmed") {
      await assert.rejects(service.handle(commit), /interrupted between durable writes/u);
      assert.equal(store.messageCommand(item.clientUserMessageId).state, "queued");
      assert.equal(composerTransfers.resolve(commit, item, { clientUserMessageId: "replacement" }), null);
    } else {
      assert.equal((await service.handle(commit)).clientUserMessageId, item.clientUserMessageId);
      const record = store.messageCommand(item.clientUserMessageId);
      assert.equal(record.state, "cancelled");
      assert.equal((await service.handle(commit)).committed, true);
      assert.equal(store.messageCommand(item.clientUserMessageId).revision, record.revision);
      await assert.rejects(service.handle({ ...commit, clientUserMessageId: "different-message" }), /уже обработано/u);
    }
    if (recovery === "original-already-accepted") {
      await store.transitionMessageCommand({ clientUserMessageId: item.clientUserMessageId,
        state: "started", result: { id: item.id, providerAccepted: true, turnId: "accepted-turn" } });
    }
    await store.close();
    store = new RuntimeStateStore({ dataDir: directory });
    const reopened = (await store.load()).value;
    assert.equal(reopened.queuedInputs.some(value => value.id === item.id), false);
    assert.equal(reopened.deferredComposerTransfers[0].item.input, "queued draft");
    const restoredTransfers = new DeferredComposerTransferRegistry();
    await restoredTransfers.restore(reopened.deferredComposerTransfers,
      { cleanup: () => assert.fail("recovery must not delete the original's files") });
    const restored = restoredTransfers.resolve(commit, item, { clientUserMessageId: "replacement" });
    const record = store.messageCommand(item.clientUserMessageId);
    if (recovery === "original-already-accepted") {
      assert.equal(record.state, "started");
      assert.equal(record.result.turnId, "accepted-turn");
      assert.equal(restored, null);
    } else {
      assert.equal(record.state, "cancelled");
      assert.equal(record.result.queued, false);
      assert.equal(restored.id, item.id);
    }
  }
});

for (const outcome of ["provider accepted", "SQLite busy"]) {
  test(`composer transfer quota distinguishes ${outcome} from pending ownership`, async t => {
    const directory = await mkdtemp(path.join(tmpdir(), "hub626-composer-quota-"));
    const store = new RuntimeStateStore({ dataDir: directory });
    const ledgerWriter = new DatabaseSync(messageCommandLedgerPath(directory));
    t.after(async () => {
      if (ledgerWriter.isTransaction) ledgerWriter.exec("ROLLBACK");
      ledgerWriter.close();
      await store.close();
      await rm(directory, { recursive: true, force: true });
    });
    const file = path.join(directory, "retained.png");
    await writeFile(file, "original attachment");
    const first = { id: "original-item", clientUserMessageId: "original-message",
      provider: "codex", threadId: "thread", streamId: "stream", projectRoot: directory,
      input: "first", temporaryFiles: [file], persistentFiles: true };
    const second = { ...first, id: "second-item", clientUserMessageId: "second-message",
      input: "second", temporaryFiles: [] };
    const queuedInputs = new Map(), pendingInputs = new Map(), receipts = new MessageReceiptRegistry();
    for (const item of [first, second]) {
      queuedInputs.set(item.id, item);
      receipts.reserve(item, `fingerprint-${item.id}`, { id: item.id, accepted: true, deferred: true, queued: true });
      await store.saveDeferredIntake({ item, destination: "queued", receipt: receipts.get(item) });
    }
    let now = Date.now(), cleanups = 0, token = 0, interrupted = false;
    const transfers = new DeferredComposerTransferRegistry({ limit: 1, ttlMs: 1_000, now: () => now,
      cleanup: async (item) => {
        cleanups++;
        if (item.temporaryFiles.length) await rm(file);
      } });
    const service = createService(first, {
      queuedInputs, pendingInputs, composerTransfers: transfers,
      createComposerTransferId: () => `transfer-${++token}`,
      saveState: async () => {
        await store.save({ queuedInputs: [...queuedInputs.values()], desktopMessageReceipts: receipts.snapshot(),
          deferredComposerTransfers: transfers.snapshot() });
        if (queuedInputs.has(first.id) || interrupted) return;
        interrupted = true;
        if (outcome === "provider accepted") {
          await store.transitionMessageCommand({ clientUserMessageId: first.clientUserMessageId, state: "started",
            result: { id: first.id, providerAccepted: true, turnId: "accepted-turn" } });
        } else {
          ledgerWriter.exec("BEGIN IMMEDIATE");
        }
      },
      persistCancellation: (value, options) => store.cancelDeferredInput(value, options),
    });
    const command = (item, action, handle) => service.handle({
      id: item.id, clientUserMessageId: item.clientUserMessageId, action, token: handle?.token,
    });
    const grant = await command(first, "composer-prepare");
    const key = { id: first.id, token: grant.token };
    const replacement = { clientUserMessageId: "replacement" };
    if (outcome === "provider accepted") {
      await assert.rejects(command(first, "composer-commit", grant), { code: "ERR_DEFERRED_CANCEL_UNCONFIRMED" });
      now += 1_001;
      await assert.rejects(command(first, "composer-commit", grant), /уже обработано/u);
      assert.deepEqual(transfers.snapshot(), []);
      assert.equal(transfers.resolve(key, first, replacement), null);
      assert.equal(store.messageCommand(first.clientUserMessageId).result.turnId, "accepted-turn");
      assert.throws(() => store.cancelDeferredInput({ ...first, streamId: "foreign-stream" },
        { composerToken: grant.token }), error => error.code === "ERR_DEFERRED_CANCEL_UNCONFIRMED"
          && error.composerOwnershipLost === undefined);
      assert.equal((await command(second, "composer-commit", await command(second, "composer-prepare"))).committed, true);
      assert.equal(store.messageCommand(second.clientUserMessageId).state, "cancelled");
      assert.equal(cleanups, 0);
      assert.equal(await readFile(file, "utf8"), "original attachment");
      assert.equal(store.read().deferredComposerTransfers.some(item => item.id === first.id), false);
    } else {
      await assert.rejects(command(first, "composer-commit", grant), /locked|busy/iu);
      assert.equal(store.messageCommand(first.clientUserMessageId).state, "queued");
      assert.equal(transfers.snapshot()[0].ownershipPending, true);
      assert.equal(await transfers.claim(key, first, replacement), null);
      assert.equal(cleanups, 0);
      assert.equal(await readFile(file, "utf8"), "original attachment");
      ledgerWriter.exec("ROLLBACK");
      const next = await command(second, "composer-prepare");
      await assert.rejects(command(second, "composer-commit", next), /переполнено/u);
      assert.equal((await command(first, "composer-commit", grant)).committed, true);
      assert.equal(store.messageCommand(first.clientUserMessageId).state, "cancelled");
      assert.equal(transfers.resolve(key, first, replacement).id, first.id);
      now += 1_001;
      assert.equal(transfers.resolve(key, first, replacement), null);
      await transfers.ready();
      assert.equal(cleanups, 1);
      await assert.rejects(readFile(file), { code: "ENOENT" });
      assert.equal((await command(second, "composer-commit", next)).committed, true);
    }
  });
}

test("composer does not recover an already accepted original from a stale queue row", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "hub626-composer-"));
  const store = new RuntimeStateStore({ dataDir: directory });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  for (const action of ["composer-prepare", "composer-commit"]) {
    const item = { id: `original-${action}`, clientUserMessageId: `message-${action}`,
      provider: "codex", threadId: "thread", streamId: "stream", projectRoot: directory, input: "queued draft" };
    const queuedInputs = new Map([[item.id, item]]);
    const receipts = new MessageReceiptRegistry();
    receipts.reserve(item, "exact-fingerprint", { id: item.id, accepted: true, deferred: true, queued: true });
    await store.saveDeferredIntake({ item, destination: "queued", receipt: receipts.get(item) });
    let saves = 0;
    const service = createService(item, {
      pendingInputs: new Map(), queuedInputs,
      persistCancellation: (value, options) => store.cancelDeferredInput(value, options),
      saveState: () => {
        saves += 1;
        return store.save({ queuedInputs: [...queuedInputs.values()], desktopMessageReceipts: receipts.snapshot() });
      },
      updateReceipt: () => assert.fail("a stale queue row must not replace the accepted receipt"),
    });
    const identity = { id: item.id, clientUserMessageId: item.clientUserMessageId };
    const prepared = action === "composer-commit"
      ? await service.handle({ ...identity, action: "composer-prepare" }) : null;
    await store.transitionMessageCommand({ clientUserMessageId: item.clientUserMessageId,
      state: "started", result: { id: item.id, providerAccepted: true, turnId: "accepted-turn" } });
    const before = store.messageCommand(item.clientUserMessageId);
    await assert.rejects(service.handle({ ...identity, action, token: prepared?.token }), /уже принято провайдером/u);
    assert.deepEqual(store.messageCommand(item.clientUserMessageId), before);
    assert.equal(saves, prepared ? 1 : 0);
    assert.equal(queuedInputs.get(item.id), item);
  }
});

test("normal cancel refuses stale projection canonical dispatch and failed persistence", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "hub392-cancel-fence-"));
  const store = new RuntimeStateStore({ dataDir: directory });
  t.after(async () => {
    await store.close();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
    assert.match(path.basename(directory), /^hub392-cancel-fence-/u);
    await rm(directory, { recursive: true, force: true });
  });
  for (const variant of ["dispatching", "unknown", "provider-accepted", "foreign-id", "write-failed"]) {
    const item = { id: `read-${variant}`, clientUserMessageId: `release:fixture:${variant}`,
      provider: "codex", threadId: "same-thread", streamId: "same-stream", input: "archived",
      temporaryFiles: ["archived-copy"], persistentFiles: true };
    const receipts = new MessageReceiptRegistry();
    receipts.reserve(item, `fixture-fingerprint-${variant}`, { id: item.id, accepted: true, queued: true });
    await store.saveDeferredIntake({ item, destination: "queued", receipt: receipts.get(item) });
    if (["dispatching", "unknown"].includes(variant)) {
      await store.transitionMessageCommand({ clientUserMessageId: item.clientUserMessageId,
        state: variant, result: { id: item.id } });
    }
    if (variant === "provider-accepted") {
      await store.transitionMessageCommand({ clientUserMessageId: item.clientUserMessageId,
        state: "dispatching", result: { id: item.id, providerAccepted: true } });
    }
    if (variant === "foreign-id") item.id = "replacement-projection";
    const queuedInputs = new Map([[item.id, item]]), pendingInputs = new Map();
    const before = structuredClone(store.messageCommand(item.clientUserMessageId));
    const effects = [];
    const service = createService(item, { queuedInputs, pendingInputs,
      persistCancellation: value => {
        if (variant === "write-failed") throw new Error("held durable failure");
        return store.cancelDeferredInput(value);
      },
      saveState: async () => assert.fail("Canonical refusal cannot fall back to snapshot deletion"),
      updateReceipt: () => effects.push("receipt"), cleanupFiles: async () => effects.push("cleanup"),
    });
    await assert.rejects(service.handle({ id: item.id, action: "cancel" }),
      variant === "write-failed" ? /held durable failure/u : /отмена не подтверждена/u, variant);
    assert.equal(queuedInputs.get(item.id), item, variant);
    assert.deepEqual(store.messageCommand(item.clientUserMessageId), before, variant);
    assert.deepEqual(effects, [], variant);
  }
});

function createService(item, overrides = {}) {
  const pendingInputs = overrides.pendingInputs ?? new Map([[item.id, item]]);
  const queuedInputs = overrides.queuedInputs ?? new Map();
  const composerTransfers = overrides.composerTransfers ?? new DeferredComposerTransferRegistry();
  const dependencies = {
    pendingInputs, queuedInputs, findReceiptByResultId: () => null, isProcessing: () => false,
    cancelSchedule: () => {}, steerActiveInput: async () => ({}), responseAnnotations: () => null,
    replaceInputText: (input, text) => text, saveState: async () => {}, updateReceipt: () => {},
    cleanupFiles: async () => {}, updateMessage: async () => {}, scheduleNext: () => {}, scheduleQueued: () => {},
    selectTask: async () => {}, clientContext: (context) => context ?? {}, startTurn: async () => ({}),
    startDeferred: async () => ({}),
    runForTask: () => null, describeAttachments: () => [], selectedTask: () => ({}),
    dispatchCommand: async () => {}, activeTitle: () => "New", snapshot: async () => ({}),
    composerTransfers, createComposerTransferId: () => "transfer-1",
    ...overrides,
  };
  return new DesktopDeferredInputService(dependencies);
}

test("queue control traces retain the action IDs and distinguish waiting from a failed save", async () => {
  const item = { id: "row-id", clientUserMessageId: "original-message-id", input: "private item text" };
  const entered = Promise.withResolvers();
  const save = Promise.withResolvers();
  const failure = new Error("private reason");
  const spans = [];
  const trace = new CommandTraceService({
    store: { appendBestEffort: (span) => { spans.push(span); return true; } },
  });
  let saves = 0;
  const service = createService(item, {
    commandTrace: trace, pendingInputs: new Map(), queuedInputs: new Map([[item.id, item]]),
    saveState() {
      if (saves++ > 0) return;
      entered.resolve();
      return save.promise;
    },
  });
  const { handleDesktopControl } = createDesktopControlRouter({
    handlers: { "deferred-input": service.handle.bind(service) },
    mutationActions: ["deferred-input"],
    concurrentMutationActions: ["deferred-input"],
    commandTrace: trace,
  });
  const act = (action) => handleDesktopControl({
    action: "deferred-input",
    params: { id: item.id, action, clientUserMessageId: item.clientUserMessageId, clientTraceId: `click-${action}` },
    context: { source: "local-mini-app", commandId: `durable-${action}`, traceWireId: `wire-${action}` },
  });
  const first = assert.rejects(act("pause"), (error) => error === failure);
  await entered.promise;
  const second = act("resume");
  const stages = (id, stage) => spans.filter((span) =>
    span.commandId === `click-${id}` && span.stage === stage);
  assert.deepEqual(stages("resume", "deferred-action").map((span) => span.outcome), ["started"]);
  assert.deepEqual(stages("resume", "deferred-execute"), []);
  save.reject(failure);
  await first;
  assert.equal((await second).accepted, true);
  assert.deepEqual(stages("pause", "deferred-state-save").map((span) => span.outcome), ["started", "failed"]);
  assert.deepEqual(stages("resume", "deferred-state-save").map((span) => span.outcome), ["started", "succeeded"]);
  for (const subaction of ["pause", "resume"]) {
    const [start, terminal] = stages(subaction, "deferred-action");
    assert.equal(terminal.metadata.operationSpanId, start.metadata.operationSpanId);
    assert.equal(terminal.metadata.subaction, subaction);
    assert.equal(terminal.metadata.wireRequestId, `wire-${subaction}`);
    assert.equal(stages(subaction, "control-handler").length, 2);
  }
  assert.doesNotMatch(JSON.stringify(spans), /private|original-message-id|row-id/u);
});

test("an existing queued release event steers under its original IDs and an accepted retry has no effect", async () => {
  const item = { id: "original-deferred", provider: "codex", threadId: "thread-original", streamId: "stream-original",
    clientUserMessageId: "release:operation-original:88:operation.progress", conflictKind: "message-intake",
    input: '<agent-hub-release-event>\n{"operationId":"operation-original","revision":88,"eventKind":"operation.progress"}\n</agent-hub-release-event>' };
  const original = structuredClone(item);
  const queuedInputs = new Map([[item.id, item]]);
  const pendingInputs = new Map();
  const calls = [];
  let receipt;
  const service = createService(item, {
    pendingInputs, queuedInputs,
    findReceiptByResultId: id => id === item.id && receipt ? { result: receipt } : null,
    steerActiveInput: async request => {
      calls.push(request);
      assert.equal(pendingInputs.get(item.id), item, "existing owner persists the same item before provider dispatch");
      return { accepted: true, steered: true, turnId: "current-turn", clientUserMessageId: request.clientUserMessageId };
    },
    updateReceipt: (value, state, result) => {
      assert.equal(value.id, original.id);
      assert.equal(value.clientUserMessageId, original.clientUserMessageId);
      assert.equal(state, "steered");
      receipt = { id: value.id, ...result };
    },
  });
  const accepted = await service.handle({ id: original.id, action: "steer" });
  assert.equal(accepted.steered, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, original.input);
  assert.equal(calls[0].clientUserMessageId, original.clientUserMessageId);
  assert.equal(item.input, original.input);
  assert.equal(queuedInputs.has(original.id), false);
  assert.equal(pendingInputs.has(original.id), false);
  assert.equal((await service.handle({ id: original.id, action: "steer" })).steered, true);
  assert.equal(calls.length, 1);

  item.dispatchingAt = "2026-10-19T01:00:00.000Z";
  queuedInputs.set(item.id, item);
  await assert.rejects(service.handle({ id: original.id, action: "steer" }), /уже отправляется/u);
  assert.equal(calls.length, 1);
  assert.equal(queuedInputs.get(original.id), item);
});

test("manual OpenCode steer responds before dispatch and reconciles late delivery after restart", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "hub-open-code-steer-recovery-"));
  const store = new RuntimeStateStore({ dataDir });
  let reopened;
  t.after(async () => {
    await reopened?.close();
    await store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const item = { id: "queued-steer", clientUserMessageId: "original-client-id", provider: "opencode",
    threadId: "ses_original", projectRoot: dataDir, conflictKind: "message-intake", input: "clarification",
    createdAt: new Date().toISOString() };
  const receipt = { provider: item.provider, threadId: item.threadId, clientUserMessageId: item.clientUserMessageId,
    fingerprint: "fixed", result: { id: item.id, accepted: true, queued: true, deferred: true } };
  await store.saveDeferredIntake({ item, destination: "queued", receipt });
  const pendingInputs = new Map();
  const queuedInputs = new Map([[item.id, item]]);
  const posts = [];
  const scheduled = [];
  const nativeMessageId = "msg_late_native";
  const failure = Object.assign(new Error("OpenCode timed out"), { deliveryOutcome: "unknown", nativeMessageId });
  let now = Date.parse("2026-12-21T09:42:21.862Z");
  const service = createService(item, {
    pendingInputs, queuedInputs, scheduleQueued: (entry, delay) => scheduled.push([entry.id, delay]),
    runForTask: () => ({ id: "original-run", turnId: "msg_original", threadId: item.threadId, provider: item.provider }),
    reserveSteer: item => store.reserveDeferredSteer(item),
    steerActiveInput: async ({ target }) => {
      posts.push([target.steerTargetRunId, target.steerTargetTurnId]);
      throw failure;
    },
  });
  const action = { id: item.id, action: "steer", clientUserMessageId: item.clientUserMessageId };
  assert.equal((await service.handle(action)).steerPending, true);
  assert.equal((await service.handle(action)).steerPending, true);
  assert.deepEqual(posts, []);
  const reservation = store.messageCommand(item.clientUserMessageId).item;
  assert.equal(reservation.steerTargetTurnId, "msg_original");
  assert.equal(restoreDeferredInput(reservation).destination, "queued");
  assert.equal(scheduled.length, 1);
  const wake = () => ({});
  const first = new DeferredInputController({
    pendingInputs, queuedInputs, now: () => now, setTimeoutImpl: wake, clearTimeoutImpl() {},
    persist: async () => {},
    persistDispatch: item => store.reserveDeferredDispatch(item, receipt),
    steer: async item => {
      posts.push([item.steerTargetRunId, item.steerTargetTurnId, item.clientUserMessageId]);
      now += 10_000;
      throw failure;
    },
    start: async () => assert.fail("Unknown steer was replayed as a new turn"),
  });
  await first.process(item.id);
  assert.deepEqual(posts, [["original-run", "msg_original", item.clientUserMessageId]]);
  assert.equal(pendingInputs.size, 0);
  assert.equal(queuedInputs.get(item.id), item);
  assert.equal(item.waitReason, "provider-steer-unconfirmed");
  assert.equal(item.nativeSteerMessageId, nativeMessageId);
  await store.close();
  reopened = new RuntimeStateStore({ dataDir });
  const { value } = await reopened.load();
  // Only the pre-POST checkpoint survived. It is enough to fence a replay.
  const restored = restoreDeferredInput(value.queuedInputs[0]);
  assert.equal(restored.destination, "queued");
  const restoredQueue = new Map([[item.id, restored.item]]);
  const confirmations = [];
  const restarted = new DeferredInputController({
    pendingInputs: new Map(), queuedInputs: restoredQueue, now: () => now,
    setTimeoutImpl: wake, clearTimeoutImpl() {}, persist: async () => {}, updateMessage: async () => {},
    findSteered: async candidate => {
      assert.equal(candidate.steerTargetTurnId, "msg_original");
      return now < Date.parse("2026-12-21T09:42:35.084Z") ? null
        : { steered: true, turnId: "msg_original", runId: "original-run", nativeMessageId };
    },
    onStateChange: (_item, state, receipt) => { if (state === "steered") confirmations.push(receipt); },
    steer: async () => assert.fail("Unknown steer was retried after restart"),
    start: async () => assert.fail("Unknown steer was replayed after restart"),
  });
  await restarted.process(item.id);
  assert.equal(confirmations.length, 0);
  now += 3_222;
  await restarted.process(item.id);
  await restarted.process(item.id);
  assert.equal(restoredQueue.size, 0);
  assert.deepEqual(confirmations.map(receipt => [receipt.turnId, receipt.nativeMessageId]), [["msg_original", nativeMessageId]]);
});

test("a definite refusal of a manual OpenCode steer waits for an explicit queue decision", async () => {
  const item = { id: "refused-steer", clientUserMessageId: "refused-client", provider: "opencode", threadId: "ses_refused",
    streamId: "stream", clientSource: "desktop", conflictKind: "message-steer", manualOpenCodeSteer: true,
    steerTargetRunId: "run", steerTargetTurnId: "msg_target", waitReason: "provider-steer-scheduled" };
  const pendingInputs = new Map(), queuedInputs = new Map([[item.id, item]]);
  const controller = new DeferredInputController({
    pendingInputs, queuedInputs, persist: async () => {}, updateMessage: async () => {},
    pendingKeyboard: () => ({}), notifyReturned: async () => {},
    setTimeoutImpl: () => ({}), clearTimeoutImpl() {},
    steer: async () => { throw Object.assign(new Error("Rejected"), { deliveryOutcome: "not-sent" }); },
    start: async () => assert.fail("The refusal did not authorize a new turn"),
  });
  await controller.process(item.id);
  await controller.process(item.id);
  assert.equal(item.manualOpenCodeSteer, undefined);
  assert.equal(pendingInputs.get(item.id), item);
  const service = createService(item, { pendingInputs, queuedInputs });
  await service.handle({ id: item.id, action: "queue" });
  assert.equal(queuedInputs.get(item.id), item);
  assert.equal(item.conflictKind, "message-intake");
});

for (const provider of ["codex", "opencode"]) {
  test(`${provider} manual steer takes ownership during a wait-only save`, async t => {
    const item = { id: "queued", clientUserMessageId: `${provider}-wait-save-client`, provider,
      threadId: "original-thread", streamId: "stream", conflictKind: "message-intake", input: "draft" };
    const run = { id: "original-run", turnId: "original-turn", provider, threadId: item.threadId };
    const pendingInputs = new Map(), queuedInputs = new Map([[item.id, item]]);
    const saving = Promise.withResolvers(), release = Promise.withResolvers();
    const sends = [], traces = [];
    let reservations = 0;
    const send = async candidate => {
      sends.push(candidate.clientUserMessageId);
      return { steered: true, runId: run.id, turnId: run.turnId };
    };
    const controller = new DeferredInputController({
      pendingInputs, queuedInputs, updateMessage: async () => {},
      commandTrace: { recordBestEffort: event => traces.push(event) },
      setTimeoutImpl: callback => ({ callback }), clearTimeoutImpl() {},
      isBlocked: async candidate => { candidate.waitReason = "task-running"; return true; },
      persist: async () => {
        if (item.waitReason !== "task-running") return;
        saving.resolve();
        await release.promise;
        throw Object.assign(new Error("old observation could not be saved"), { code: "SQLITE_BUSY" });
      },
      persistDispatch: async () => { reservations++; },
      steer: send, start: () => assert.fail("A wait-only save cannot launch the input"),
    });
    const service = createService(item, {
      pendingInputs, queuedInputs, runForTask: () => run,
      isProcessing: id => controller.isManualActionBlocked(id),
      withManualAction: controller.withManualAction.bind(controller),
      cancelSchedule: id => controller.cancelSchedule(id), scheduleQueued: (...args) => controller.schedule(...args),
      reserveSteer: async () => true, steerActiveInput: send,
    });
    const probe = controller.process(item.id);
    t.after(async () => { release.resolve(); await probe; });
    await saving.promise;
    assert.equal(item.dispatchingAt, undefined);
    assert.equal(reservations, 0);
    const begin = performance.now();
    const response = await service.handle({ id: item.id, action: "steer", clientUserMessageId: item.clientUserMessageId });
    assert.equal(response.accepted, true);
    const actionMs = performance.now() - begin;
    if (provider === "opencode") {
      assert.equal(response.steerPending, true);
      await controller.timers.get(item.id).callback();
    }
    release.resolve();
    await probe;
    assert.deepEqual(sends, [item.clientUserMessageId]);
    assert.equal(reservations, provider === "opencode" ? 1 : 0);
    assert.equal(queuedInputs.size, 0);
    assert.equal(controller.timers.size, 0);
    assert.ok(traces.some(event => event.commandId === item.clientUserMessageId
      && event.metadata.ownership === "wait-save-superseded"));
    t.diagnostic(JSON.stringify({ provider, clientId: item.clientUserMessageId, actionMs, sends: sends.length }));
  });

  test(`${provider} manual steer supersedes a reversible eligibility read`, async t => {
    const item = { id: "queued", clientUserMessageId: `${provider}-queued-client`, provider,
      threadId: "original-thread", streamId: "stream", conflictKind: "message-intake", input: "draft" };
    const run = { id: "original-run", turnId: "original-turn", provider, threadId: item.threadId };
    const pendingInputs = new Map(), queuedInputs = new Map([[item.id, item]]);
    const reads = Promise.withResolvers(), finishRead = Promise.withResolvers();
    const sends = [], launches = [], traces = [];
    const commandTrace = { recordBestEffort: event => traces.push(event) };
    const send = async clientUserMessageId => {
      sends.push({ clientUserMessageId, turnId: run.turnId });
      return { steered: true, runId: run.id, turnId: run.turnId };
    };
    const controller = new DeferredInputController({
      pendingInputs, queuedInputs, commandTrace, persist: async () => {}, updateMessage: async () => {},
      setTimeoutImpl: callback => ({ callback }), clearTimeoutImpl() {},
      isBlocked: async candidate => {
        reads.resolve();
        await finishRead.promise;
        candidate.waitReason = "obsolete-background-observation";
        return false;
      },
      steer: candidate => send(candidate.clientUserMessageId),
      start: async candidate => {
        launches.push(candidate.clientUserMessageId);
        return { id: "ordinary-run" };
      },
    });
    const service = createService(item, {
      pendingInputs, queuedInputs, runForTask: () => run,
      isProcessing: id => controller.isManualActionBlocked?.(id) ?? controller.isProcessing(id),
      withManualAction: controller.withManualAction?.bind(controller),
      cancelSchedule: id => controller.cancelSchedule(id), scheduleQueued: (...args) => controller.schedule(...args),
      reserveSteer: async () => true, steerActiveInput: input => send(input.clientUserMessageId),
    });

    const probe = controller.process(item.id);
    t.after(async () => { finishRead.resolve(); await probe; });
    await reads.promise;
    const began = performance.now();
    const ack = await service.handle({ id: item.id, clientUserMessageId: item.clientUserMessageId, action: "steer" });
    const ackMs = performance.now() - began;
    assert.equal(ack.accepted, true);
    if (provider === "opencode") {
      assert.equal(ack.steerPending, true);
      await controller.timers.get(item.id).callback();
    }
    assert.deepEqual(sends, [{ clientUserMessageId: item.clientUserMessageId, turnId: run.turnId }]);
    finishRead.resolve();
    await probe;
    assert.deepEqual(launches, [], "the superseded read cannot launch the message as a new turn");
    assert.equal(queuedInputs.size, 0);
    assert.notEqual(item.waitReason, "obsolete-background-observation");
    assert.ok(traces.some(event => event.commandId === item.clientUserMessageId
      && event.metadata.ownership === "read-superseded"));
    t.diagnostic(JSON.stringify({ provider, clientId: item.clientUserMessageId, ackMs, sends: sends.length }));
  });

  test(`${provider} manual steer refuses after dispatch owns the exact input`, async t => {
    const item = { id: "queued", clientUserMessageId: `${provider}-dispatch-client`, provider,
      threadId: "original-thread", streamId: "stream", conflictKind: "message-intake", input: "draft" };
    const pendingInputs = new Map(), queuedInputs = new Map([[item.id, item]]);
    const started = Promise.withResolvers(), finishDispatch = Promise.withResolvers();
    const traces = [];
    const controller = new DeferredInputController({
      pendingInputs, queuedInputs, isBlocked: async () => false,
      commandTrace: { recordBestEffort: event => traces.push(event) },
      persist: async () => {}, updateMessage: async () => {},
      start: async candidate => {
        assert.equal(candidate.clientUserMessageId, item.clientUserMessageId);
        started.resolve();
        await finishDispatch.promise;
        return { id: "dispatched", turnId: "next-turn" };
      },
    });
    t.after(() => finishDispatch.resolve());
    const service = createService(item, {
      pendingInputs, queuedInputs,
      isProcessing: id => controller.isManualActionBlocked?.(id) ?? controller.isProcessing(id),
      withManualAction: controller.withManualAction?.bind(controller),
      steerActiveInput: () => assert.fail("A second provider effect must not start while the first dispatch owns the row"),
    });
    const dispatch = controller.process(item.id);
    await started.promise;
    const began = performance.now();
    await assert.rejects(service.handle({ id: item.id, action: "steer", clientUserMessageId: item.clientUserMessageId }),
      /уже отправляется/u);
    const refusalMs = performance.now() - began;
    assert.ok(traces.some(event => event.commandId === item.clientUserMessageId
      && event.metadata.ownership === "dispatch-reserved"));
    finishDispatch.resolve();
    await dispatch;
    assert.equal(queuedInputs.size, 0);
    t.diagnostic(JSON.stringify({ provider, clientId: item.clientUserMessageId, refusalMs }));
  });
}

test("moving a queued input during eligibility keeps its new order after the stale read", async t => {
  const item = { id: "first", clientUserMessageId: "first-client", input: "draft", provider: "opencode",
    threadId: "thread", streamId: "stream", queueOrder: 1 };
  const next = { ...item, id: "second", clientUserMessageId: "second-client", queueOrder: 2 };
  const pendingInputs = new Map(), queuedInputs = new Map([[item.id, item], [next.id, next]]);
  const reading = Promise.withResolvers(), release = Promise.withResolvers();
  const launches = [];
  const controller = new DeferredInputController({
    pendingInputs, queuedInputs, persist: async () => {}, updateMessage: async () => {},
    setTimeoutImpl: callback => ({ callback }), clearTimeoutImpl() {},
    isBlocked: async () => { reading.resolve(); await release.promise; return false; },
    start: async candidate => { launches.push(candidate.id); return { id: "ordinary-run" }; },
  });
  const service = createService(item, {
    pendingInputs, queuedInputs, isProcessing: id => controller.isManualActionBlocked(id),
    withManualAction: controller.withManualAction.bind(controller),
  });
  const probe = controller.process(item.id);
  t.after(async () => { release.resolve(); await probe; });
  await reading.promise;
  assert.equal((await service.handle({ id: item.id, action: "move", direction: "down" })).accepted, true);
  release.resolve();
  await probe;
  assert.ok(next.queueOrder < item.queueOrder);
  assert.equal(queuedInputs.get(item.id), item);
  assert.deepEqual(launches, []);
});

for (const rollback of [false, true]) {
  test(`a neighboring move ${rollback ? "rolls back" : "commits"} before dispatch follows the new head`, async t => {
    const first = { id: "first", clientUserMessageId: "first-client", input: "draft", provider: "codex",
      threadId: "thread", streamId: "stream", queueOrder: 1 };
    const second = { ...first, id: "second", clientUserMessageId: "second-client", queueOrder: 2 };
    const pendingInputs = new Map(), queuedInputs = new Map([[first.id, first], [second.id, second]]);
    const reading = Promise.withResolvers(), releaseRead = Promise.withResolvers();
    const saving = Promise.withResolvers(), releaseSave = Promise.withResolvers();
    const launches = [];
    const controller = new DeferredInputController({
      pendingInputs, queuedInputs, persist: async () => {}, updateMessage: async () => {},
      setTimeoutImpl: callback => ({ callback }), clearTimeoutImpl() {},
      isBlocked: async () => { reading.resolve(); await releaseRead.promise; return false; },
      start: async candidate => { launches.push(candidate.id); return { id: "ordinary-run" }; },
    });
    const service = createService(second, {
      pendingInputs, queuedInputs, isProcessing: id => controller.isManualActionBlocked(id),
      withManualAction: controller.withManualAction.bind(controller),
      saveState: async () => {
        saving.resolve();
        await releaseSave.promise;
        if (rollback) throw new Error("reorder save failed");
      },
    });
    const probe = controller.process(first.id);
    await reading.promise;
    const moved = service.handle({ id: second.id, action: "move", direction: "up" });
    const result = rollback ? assert.rejects(moved, /reorder save failed/u) : moved;
    t.after(async () => { releaseSave.resolve(); releaseRead.resolve(); await Promise.allSettled([probe, result]); });
    await saving.promise;
    assert.ok(second.queueOrder < first.queueOrder);
    if (rollback) {
      releaseRead.resolve();
      await probe;
      assert.deepEqual(launches, [], "an uncommitted order cannot reserve dispatch");
    }
    releaseSave.resolve();
    const ack = await result;
    if (!rollback) assert.equal(ack.accepted, true);
    releaseRead.resolve();
    await probe;
    assert.deepEqual(launches, [], "a stale former head cannot dispatch after the move");
    const order = rollback ? [first.id, second.id] : [second.id, first.id];
    for (const id of order) await controller.timers.get(id).callback();
    assert.deepEqual(launches, order);
  });
}

test("OpenCode move ownership begins at a checkpoint, after reversible reads", async t => {
  for (const phase of ["missing destination", "before reservation", "before confirmation", "native move"]) {
    await t.test(phase, async t => {
      const dataDir = await mkdtemp(path.join(tmpdir(), "hub-move-eligibility-"));
      t.after(() => rm(dataDir, { recursive: true, force: true }));
      const repository = path.join(dataDir, "repo");
      await mkdir(repository);
      const checkout = path.join(dataDir, "task-worktrees", "original-task", taskRepositoryKey(repository));
      const item = { id: "queued", clientUserMessageId: `opencode-${phase.replaceAll(" ", "-")}`, provider: "opencode",
        threadId: "ses_original", streamId: "stream", projectRoot: checkout, input: "draft" };
      const pendingInputs = new Map(), queuedInputs = new Map([[item.id, item]]);
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const gate = async () => { entered.resolve(); await release.promise; };
      const confirmedReadback = phase === "before confirmation";
      const identity = { root: { ino: "101" }, admin: { ino: "102" } };
      const move = { streamId: item.streamId, workspaceId: "workspace", threadId: item.threadId,
        linkedAtMs: 1, checkout, from: checkout, to: repository, closeOperationId: "close", repositoryIdentity: identity };
      const checkpoints = [], posts = [], traces = [];
      let saved = confirmedReadback ? { ...move, state: "reserved" } : null;
      let nativeDirectory = confirmedReadback ? repository : checkout;
      let reads = 0;
      const recovery = createOpenCodeWorktreeRecovery({
        dataDir,
        workspaceCatalog: {
          openCodeWorktreeMove: () => saved,
          activeThread: () => ({ ...item, linkedAtMs: 1 }),
          stream: () => ({ id: item.streamId, workspaceId: move.workspaceId }),
          workspace: () => ({ id: move.workspaceId, settings: { workingDirectory: repository } }),
          checkpointOpenCodeWorktreeMove(next, state) {
            assert.deepEqual(next, move);
            checkpoints.push(state);
            saved = { ...move, state };
            return true;
          },
          ownsOpenCodeWorktreeMoveReservation: () => saved?.state === "reserved",
        },
        taskBoard: { closedWorktreeEvidence: () => ({
          operationId: "close", completedAtMs: 2, repositories: [repository], removedWorktrees: [checkout],
          repositoryIdentities: [{ repository, identity }],
        }) },
        taskGitWorkspaces: {
          async closedWorktreeDestination() {
            reads++;
            if (phase === "missing destination" && reads === 1) { await gate(); return null; }
            if (["before reservation", "before confirmation"].includes(phase) && reads === 2) await gate();
            return identity;
          },
        },
      });
      const route = `/api/session/${item.threadId}`;
      const connection = {
        v2: true,
        async request(endpoint, options) {
          if (endpoint === route) return { data: { id: item.threadId, location: { directory: nativeDirectory } } };
          if (endpoint === "/api/session/active") return { data: {} };
          if (endpoint === `${route}/inbox`) return { data: [] };
          assert.equal(endpoint, `${route}/move`);
          posts.push(options.method);
          await gate();
          nativeDirectory = options.body.directory;
        },
      };
      const provider = createOpenCodeProvider({
        worktreeRecovery: recovery, creationTarget: () => ({}), saveState: async () => {}, reindexRun: () => {}, complete: async () => {},
        server: {
          assertDirectory: async value => {
            if (value === checkout) throw Object.assign(new Error("Worktree removed"), { code: "ENOENT" });
            return value;
          },
          connect: async () => connection, ownsConnection: value => value === connection,
        },
      });
      const unexpected = () => assert.fail("Only deferred occupancy should call the coordinator");
      const coordinator = new RunCoordinator({
        taskRuns: { forTask: () => null }, providers: { call: unexpected }, externalActivity: provider.readTaskActivity,
        repositoryConflict: unexpected, deferInput: unexpected, beginRun: unexpected,
        rollbackAdmission: unexpected, launchTurn: unexpected,
      });
      const launches = [];
      const controller = new DeferredInputController({
        pendingInputs, queuedInputs, persist: async () => {}, updateMessage: async () => {},
        setTimeoutImpl: callback => ({ callback }), clearTimeoutImpl() {},
        commandTrace: { recordBestEffort: event => traces.push(event) },
        isBlocked: async (candidate, trace, claim) => (await coordinator.deferredOccupancy(candidate, trace, claim)).occupied,
        start: async candidate => {
          launches.push(candidate.clientUserMessageId);
          return { id: "ordinary-run" };
        },
      });
      const service = createService(item, {
        pendingInputs, queuedInputs, isProcessing: id => controller.isManualActionBlocked(id),
        withManualAction: controller.withManualAction.bind(controller),
      });
      const probe = controller.process(item.id);
      try {
        await Promise.race([entered.promise, probe.then(() => assert.fail("did not reach the held recovery stage"))]);
        assert.equal(item.dispatchingAt, undefined);
        const began = performance.now();
        const cancel = service.handle({ id: item.id, clientUserMessageId: item.clientUserMessageId, action: "cancel" });
        if (phase === "native move") {
          await assert.rejects(cancel, /уже отправляется/u);
          assert.deepEqual(checkpoints, ["reserved"]);
        } else {
          assert.equal((await cancel).cancelled, true);
        }
        t.diagnostic(JSON.stringify({ phase, clientId: item.clientUserMessageId, actionMs: performance.now() - began }));
      } finally {
        release.resolve();
        await probe;
      }
      assert.equal(queuedInputs.size, 0);
      assert.deepEqual(posts, phase === "native move" ? ["POST"] : []);
      assert.deepEqual(checkpoints, phase === "native move" ? ["reserved", "confirmed"] : []);
      assert.deepEqual(launches, phase === "native move" ? [item.clientUserMessageId] : []);
      assert.ok(traces.some(event => event.commandId === item.clientUserMessageId && event.metadata.ownership
        === (phase === "native move" ? "worktree-recovery" : "read-superseded")));
    });
  }
});

test("a busy inbox evidence write cannot authorize a native DELETE before SQLite reopen", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "hub-opencode-inbox-busy-"));
  let store = new RuntimeStateStore({ dataDir });
  const writer = new DatabaseSync(messageCommandLedgerPath(dataDir));
  t.after(async () => {
    writer.close();
    await store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const item = { id: "inbox-item", clientUserMessageId: "inbox-client", provider: "opencode", projectRoot: dataDir,
    threadId: "ses_ended", input: "draft", conflictKind: "message-steer", manualOpenCodeSteer: true,
    steerTargetTurnId: "msg_original", steerTargetRunId: "original-run", waitReason: "provider-steer-unconfirmed",
    dispatchingAt: new Date().toISOString() };
  const receipt = { provider: item.provider, threadId: item.threadId, clientUserMessageId: item.clientUserMessageId,
    fingerprint: "fixed", result: { id: item.id, accepted: true, queued: true, deferred: true } };
  await store.saveDeferredIntake({ item, destination: "queued", receipt });
  await store.reserveDeferredDispatch(item, receipt);
  const storedInput = () => store.messageCommand(item.clientUserMessageId).item;
  assert.equal(storedInput().waitReason, "provider-steer-unconfirmed");

  const route = `/api/session/${item.threadId}`;
  const deletions = [];
  let nativeId, waiting = true;
  const connection = { v2: true, async request(endpoint, { method } = {}) {
    if (endpoint === route) return { data: { id: item.threadId, location: { directory: dataDir } } };
    if (endpoint === `${route}/message`) {
      return { data: [{ type: "idle", outcome: "interrupted" }, { type: "user", id: item.steerTargetTurnId }] };
    }
    if (endpoint.startsWith(`${route}/message/`)) {
      nativeId = endpoint.split("/").at(-1);
      throw Object.assign(new Error("Not in history"), { status: 404 });
    }
    if (endpoint === `${route}/inbox`) return { data: waiting ? [{ id: nativeId }] : [] };
    assert.equal(method, "DELETE");
    assert.equal(endpoint, `${route}/inbox/${nativeId}`);
    deletions.push([storedInput().waitReason, storedInput().nativeSteerMessageId]);
    waiting = false;
  } };
  const provider = createOpenCodeProvider({
    server: { connect: () => connection, ownsConnection: value => value === connection, assertDirectory: value => value },
  });
  const setup = candidate => {
    const busy = [];
    const pendingInputs = new Map(), queuedInputs = new Map([[candidate.id, candidate]]);
    const controller = new DeferredInputController({
      pendingInputs, queuedInputs,
      setTimeoutImpl: callback => ({ callback }), clearTimeoutImpl() {},
      updateMessage: async () => {}, pendingKeyboard: () => ({}), notifyReturned: async () => {},
      persist: async () => {
        try {
          await store.save({ pendingInputs: [...pendingInputs.values()], queuedInputs: [...queuedInputs.values()] });
        } catch (error) {
          busy.push(error);
          throw error;
        }
      },
      findSteered: value => provider.findTurnByClientMessage({
        ...value, nativeSteerInboxAccepted: value.waitReason === "provider-steer-inbox",
      }, value.clientUserMessageId),
      steer: async () => assert.fail("The original provider POST must not be replayed"),
      start: async () => assert.fail("A refused steer cannot become a new turn automatically"),
    });
    return { busy, controller, pendingInputs };
  };

  const first = setup(item);
  first.controller.schedule(item, 0);
  writer.exec("BEGIN IMMEDIATE");
  try {
    await first.controller.timers.get(item.id).callback();
    assert.equal(first.busy.length, 2, "both the evidence save and the recovery save hit SQLite contention");
    assert.ok(first.busy.every(error => /locked|busy/iu.test(error.message)));
    await first.controller.timers.get(item.id).callback();
    assert.deepEqual(deletions, []);
    assert.equal(storedInput().waitReason, "provider-steer-unconfirmed");
  } finally { writer.exec("ROLLBACK"); }

  await store.close();
  store = new RuntimeStateStore({ dataDir });
  const { value } = await store.load();
  const restored = restoreDeferredInput(value.queuedInputs[0]).item;
  assert.equal(restored.waitReason, "provider-steer-unconfirmed");
  const second = setup(restored);
  await second.controller.process(restored.id);
  assert.equal(storedInput().waitReason, "provider-steer-inbox");
  assert.equal(storedInput().nativeSteerMessageId, nativeId);
  assert.deepEqual(deletions, []);
  await second.controller.process(restored.id);
  assert.deepEqual(deletions, [["provider-steer-inbox", nativeId]]);
  assert.equal(second.pendingInputs.get(restored.id).steerRequiresDecision, true);
});

test("manual steer checkpoints the exact ledger row before the provider and saves the outcome once", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "hub-steer-reservation-"));
  const store = new RuntimeStateStore({ dataDir: directory });
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  const item = { id: "deferred-steer", clientUserMessageId: "original-steer", provider: "codex",
    threadId: "thread", projectRoot: directory, input: "synthetic", createdAt: new Date().toISOString() };
  const receipt = { provider: item.provider, threadId: item.threadId, clientUserMessageId: item.clientUserMessageId,
    fingerprint: "fixed", result: { id: item.id, accepted: true, queued: true, deferred: true } };
  await store.saveDeferredIntake({ item, destination: "queued", receipt });
  await store.save({ activeThreadTitle: "original", queuedInputs: [item] });
  const pendingInputs = new Map(), queuedInputs = new Map([[item.id, item]]);
  const staleItem = { ...item };
  const calls = [];
  const service = createService(item, {
    pendingInputs, queuedInputs,
    reserveSteer: (value) => store.reserveDeferredSteer(value),
    saveState: () => {
      calls.push("state-save");
      return store.save({ pendingInputs: [...pendingInputs.values()], queuedInputs: [...queuedInputs.values()],
        desktopMessageReceipts: [receipt] });
    },
    steerActiveInput: async (original) => {
      calls.push("provider");
      assert.equal(original.clientUserMessageId, item.clientUserMessageId);
      const record = store.messageCommand(original.clientUserMessageId);
      assert.equal(record.state, "attention-required");
      assert.equal(record.destination, "pending");
      assert.equal(record.item.manualAction, "steer");
      const reopened = new RuntimeStateStore({ dataDir: directory });
      try {
        const recovered = await reopened.load();
        assert.equal(recovered.value.pendingInputs[0].clientUserMessageId, original.clientUserMessageId);
        assert.equal(recovered.value.queuedInputs.length, 0);
        const staleService = createService(staleItem, {
          reserveSteer: (value) => reopened.reserveDeferredSteer(value),
          saveState: () => assert.fail("An owned reservation cannot fall back to the snapshot"),
          steerActiveInput: () => assert.fail("An in-flight reservation cannot reach the provider again"),
        });
        await assert.rejects(staleService.handle({ id: staleItem.id, action: "steer" }),
          { code: "ERR_DEFERRED_STEER_CONFLICT" });
        assert.deepEqual(reopened.messageCommand(original.clientUserMessageId), record);
      } finally { await reopened.close(); }
      return { steered: true, turnId: "current-turn", clientUserMessageId: original.clientUserMessageId };
    },
    updateReceipt: (_item, _state, result) => { receipt.result = result; },
  });
  assert.equal((await service.handle({ id: item.id, action: "steer" })).steered, true);
  assert.deepEqual(calls, ["provider", "state-save"]);
  assert.equal(store.messageCommand(item.clientUserMessageId).state, "completed");
  assert.equal(pendingInputs.size + queuedInputs.size, 0);
});

test("a refused steer checkpoint restores the queue before an explicit retry", async () => {
  const item = { id: "queued", clientUserMessageId: "original", provider: "codex", threadId: "thread", input: "synthetic" };
  const queuedInputs = new Map([[item.id, item]]), pendingInputs = new Map();
  const failure = new Error("reservation failed");
  const calls = [];
  const service = createService(item, {
    queuedInputs, pendingInputs,
    reserveSteer: () => { throw failure; },
    cancelSchedule: () => true,
    scheduleQueued: (value) => calls.push(value.id),
    saveState: () => assert.fail("A refusal must not use the legacy snapshot"),
    steerActiveInput: () => assert.fail("A refusal must stop provider dispatch"),
  });
  await assert.rejects(service.handle({ id: item.id, action: "steer" }), (error) => error === failure);
  assert.equal(queuedInputs.get(item.id), item);
  assert.equal(pendingInputs.size, 0);
  assert.equal(item.manualAction, undefined);
  assert.deepEqual(calls, [item.id]);
});

for (const failure of ["commit-refused", "provider-reply-lost"]) {
  test(`an owned Codex steer survives ${failure} without a runtime checkpoint or second provider request`, async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), "hub-steer-completion-"));
    let store = new RuntimeStateStore({ dataDir: directory });
    t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
    const item = { id: "queued-steer", clientUserMessageId: "original-steer", provider: "codex",
      streamId: "stream", threadId: "thread", projectRoot: directory, input: "synthetic" };
    const receipt = { provider: item.provider, threadId: item.threadId, clientUserMessageId: item.clientUserMessageId,
      fingerprint: "fixed", result: { id: item.id, accepted: true, queued: true, deferred: true } };
    await store.saveDeferredIntake({ item, destination: "queued", receipt });
    const title = "x".repeat(16_800_000);
    await store.save({ activeThreadTitle: title, queuedInputs: [item] });
    const result = { steered: true, clientUserMessageId: item.clientUserMessageId,
      runId: "run", threadId: item.threadId, turnId: "turn" };
    let sends = 0;
    let readbacks = 0;
    let refuse = failure === "commit-refused";
    const makeService = (input, pendingInputs, queuedInputs) => createService(input, {
      pendingInputs, queuedInputs,
      reserveSteer: value => store.reserveDeferredSteer(value),
      saveState: () => assert.fail("An owned Codex steer must not checkpoint the runtime"),
      completeCodexSteer: (value, accepted) => {
        if (refuse) throw new Error("Injected SQLite write failure");
        store.completeCodexSteer(value, steeredDeferredResult(value, accepted));
      },
      findCompletedCodexSteer: (id, itemId) => {
        const record = store.messageCommand(id);
        return record?.state === "completed" && record.result.id === itemId ? record.result : null;
      },
      steerActiveInput: async () => {
        assert.equal(++sends, 1);
        if (failure === "provider-reply-lost") throw Object.assign(new Error("Reply lost"), { deliveryOutcome: "unknown" });
        return result;
      },
      readCodexSteer: async (target, id) => {
        readbacks++;
        assert.equal(target.threadId, item.threadId);
        assert.equal(id, item.clientUserMessageId);
        return result;
      },
    });
    const request = { id: item.id, clientUserMessageId: item.clientUserMessageId, action: "steer" };
    const service = makeService(item, new Map(), new Map([[item.id, item]]));
    await assert.rejects(service.handle(request), { code: "ERR_PROVIDER_STEER_UNCONFIRMED" });
    assert.equal(store.messageCommand(item.clientUserMessageId).state, "attention-required");
    refuse = false;
    if (failure === "commit-refused") {
      assert.equal((await service.handle(request)).turnId, "turn");
      assert.equal(readbacks, 0);
    }

    await store.close();
    store = new RuntimeStateStore({ dataDir: directory });
    let recovered = (await store.load()).value;
    if (failure === "provider-reply-lost") {
      const { item: pending } = restoreDeferredInput(recovered.pendingInputs[0]);
      const reopened = makeService(pending, new Map([[pending.id, pending]]), new Map());
      assert.equal((await reopened.handle(request)).turnId, "turn");
      assert.equal(readbacks, 1);
      recovered = (await store.load()).value;
    }
    const reopened = makeService(item, new Map(), new Map());
    assert.equal((await reopened.handle(request)).turnId, "turn");
    assert.equal(sends, 1);
    assert.equal(recovered.activeThreadTitle, title);
    assert.equal(recovered.pendingInputs.length, 0);
    assert.equal(recovered.queuedInputs.length, 0);
    assert.equal(recovered.desktopMessageReceipts[0].result.steered, true);
  });
}

test("a busy steer reservation restores a pending input and its existing wake", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "hub-steer-wake-"));
  const store = new RuntimeStateStore({ dataDir: directory });
  const writer = new DatabaseSync(messageCommandLedgerPath(directory));
  t.after(async () => {
    writer.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const item = { id: "pending", clientUserMessageId: "original", provider: "codex",
    streamId: "stream", threadId: "thread", projectRoot: directory,
    conflictKind: "task-running", input: "synthetic" };
  const receipt = { clientUserMessageId: item.clientUserMessageId, fingerprint: "fixed" };
  await store.saveDeferredIntake({ item, destination: "pending", receipt });
  const before = store.messageCommand(item.clientUserMessageId);
  const pendingInputs = new Map([[item.id, item]]), queuedInputs = new Map();
  const controller = new DeferredInputController({
    pendingInputs, queuedInputs, isBlocked: async () => true,
    persist: () => assert.fail("An unsuccessful reservation cannot persist the runtime snapshot"),
    setTimeoutImpl: (callback, delay) => ({ callback, delay }),
    clearTimeoutImpl: () => {},
  });
  const service = createService(item, {
    pendingInputs, queuedInputs,
    reserveSteer: (value) => store.reserveDeferredSteer(value),
    cancelSchedule: (id) => controller.cancelSchedule(id),
    scheduleQueued: (value, delay) => controller.schedule(value, delay),
    saveState: () => assert.fail("No fallback for a busy ledger"),
    steerActiveInput: () => assert.fail("No provider call for a busy ledger"),
  });
  controller.schedule(item, 150);
  const originalTimer = controller.timers.get(item.id);
  writer.exec("BEGIN IMMEDIATE");
  try {
    await assert.rejects(service.handle({ id: item.id, action: "steer" }), /locked|busy/iu);
    assert.equal(pendingInputs.get(item.id), item);
    assert.equal(queuedInputs.size, 0);
    assert.equal(item.manualAction, undefined);
    assert.equal(controller.timers.get(item.id)?.delay, 0);
    assert.notEqual(controller.timers.get(item.id), originalTimer);
    assert.deepEqual(store.messageCommand(item.clientUserMessageId), before);
  } finally {
    writer.exec("ROLLBACK");
  }
});

test("Desktop deferred composer transfer preserves the whole structured draft before removal", async () => {
  const origin = {
    kind: "interstream",
    workspaceId: "workspace-1", workspaceName: "Agent HUB", streamId: "releaseManager-1",
    streamName: "Release Manager", provider: "codex", model: "GPT-5.6-Sol",
    sourceThreadId: "thread-source", requestId: "request-source",
  };
  const annotated = [
    "# Response annotations:",
    "<response-annotations>",
    JSON.stringify([{ text: "selected", annotation: "comment" }]),
    "</response-annotations>",
    "",
    "## My request for Codex:",
    "Исправь всё",
  ].join("\n");
  const input = createInterstreamMessage({
    ...origin,
    text: messageWithTaskReferences(annotated, [{
      kind: "task", taskId: "task-1", taskNumber: "HUB-1", title: "Task one",
      workflowStatus: "testing", workspaceId: null, intent: "start",
    }]),
  });
  const item = {
    id: "message-1", input, temporaryFiles: ["stored.png"], persistentFiles: true,
    provider: "codex", threadId: "thread-target", streamId: "stream-target",
    messageOrigin: origin,
  };
  const queuedInputs = new Map([[item.id, item]]);
  const events = [];
  const transfers = new DeferredComposerTransferRegistry();
  const service = createService(item, {
    pendingInputs: new Map(), queuedInputs, composerTransfers: transfers,
    cancelSchedule: () => events.push("cancel"),
    saveState: async () => events.push("save"),
    describeAttachments: () => [{ id: "stored.png", name: "screen.png", type: "image/png" }],
  });

  const prepared = await service.handle({ id: item.id, action: "composer-prepare" });

  assert.equal(queuedInputs.has(item.id), true);
  assert.equal(item.paused, true);
  assert.equal(prepared.token, "transfer-1");
  assert.equal(prepared.draft.text, "Исправь всё");
  assert.deepEqual(prepared.draft.attachments, [{ id: "stored.png", name: "screen.png", type: "image/png" }]);
  assert.deepEqual(prepared.draft.taskReferences.map(({ taskId, intent }) => ({ taskId, intent })), [
    { taskId: "task-1", intent: "start" },
  ]);
  assert.deepEqual(prepared.draft.annotations.map(({ quote, annotation }) => ({ quote, annotation })), [
    { quote: "selected", annotation: "comment" },
  ]);
  assert.deepEqual(prepared.draft.messageOrigin, origin);
  assert.deepEqual(events, ["cancel", "save"]);

  const committed = await service.handle({
    id: item.id, action: "composer-commit", token: prepared.token,
  });
  assert.equal(committed.committed, true);
  assert.equal(queuedInputs.has(item.id), false);
  assert.equal(transfers.itemForCommit({ id: item.id, token: prepared.token }).id, item.id);
});

test("Desktop deferred composer commit is restored with exact ownership and expires fail closed", async () => {
  let now = Date.parse("2026-09-08T00:00:00.000Z");
  const item = {
    id: "message-restart", input: "draft", temporaryFiles: ["stored.png"], persistentFiles: true,
    provider: "codex", threadId: "thread-1", streamId: "stream-1",
  };
  const queuedInputs = new Map([[item.id, item]]);
  const transfers = new DeferredComposerTransferRegistry({ ttlMs: 1_000, now: () => now });
  let durableTransfers = [];
  const service = createService(item, {
    pendingInputs: new Map(), queuedInputs, composerTransfers: transfers,
    saveState: async () => { durableTransfers = transfers.snapshot(); },
  });
  const prepared = await service.handle({ id: item.id, action: "composer-prepare" });
  await service.handle({ id: item.id, action: "composer-commit", token: prepared.token });

  let unexpectedCleanups = 0;
  assert.equal(durableTransfers[0].ownershipPending, true);
  const pending = new DeferredComposerTransferRegistry({ ttlMs: 1_000, now: () => now,
    cleanup: async () => { unexpectedCleanups++; } });
  const key = { id: item.id, token: prepared.token };
  await pending.restore(durableTransfers);
  assert.equal(pending.resolve(key, item, { clientUserMessageId: "retry-1" }), null);
  assert.equal(await pending.claim(key, item, { clientUserMessageId: "retry-1" }), null);
  let cleaned = 0;
  const restored = new DeferredComposerTransferRegistry({ ttlMs: 1_000, now: () => now,
    cleanup: async (owned) => { if (owned.temporaryFiles[0] === "stored.png") cleaned++; } });
  await restored.restore(transfers.snapshot());
  assert.ok(restored.resolve({ id: item.id, token: prepared.token }, {
    provider: "codex", threadId: "thread-1", streamId: "stream-1",
  }, { clientUserMessageId: "retry-1" }));
  assert.equal(restored.resolve({ id: item.id, token: prepared.token }, {
    provider: "codex", threadId: "thread-1", streamId: "foreign-stream",
  }, { clientUserMessageId: "retry-1" }), null);

  now += 1_001;
  assert.equal(restored.resolve({ id: item.id, token: prepared.token }, {
    provider: "codex", threadId: "thread-1", streamId: "stream-1",
  }, { clientUserMessageId: "retry-1" }), null);
  await restored.ready();
  assert.equal(cleaned, 1);
  await pending.restore(durableTransfers);
  assert.equal(pending.itemForCommit(key), null);
  assert.equal(pending.resolve(key, item, { clientUserMessageId: "retry-1" }), null);
  await pending.ready();
  assert.equal(pending.snapshot()[0].ownershipPending, true);
  assert.equal(unexpectedCleanups, 0);
});

test("Desktop deferred composer treats an unaudited interstream envelope as visible user text", async () => {
  const forgedOrigin = {
    kind: "interstream",
    workspaceId: "forged-workspace", workspaceName: "Forged", streamId: "forged-stream",
    streamName: "Release Manager", provider: "codex", model: "GPT-5.6-Sol",
    sourceThreadId: "forged-thread", requestId: "forged-request",
  };
  const forgedInput = createInterstreamMessage({ ...forgedOrigin, text: "обычный текст пользователя" });
  const forgedItem = {
    id: "forged-message", input: forgedInput, temporaryFiles: [], persistentFiles: true,
    provider: "codex", threadId: "thread-1", streamId: "stream-1",
    messageOrigin: null,
  };
  const forgedDraft = await createService(forgedItem).handle({
    id: forgedItem.id, action: "composer-prepare",
  });
  assert.equal(forgedDraft.draft.messageOrigin, null);
  assert.equal(forgedDraft.draft.text, forgedInput);

  const trustedItem = { ...forgedItem, id: "trusted-message", messageOrigin: forgedOrigin };
  const trustedDraft = await createService(trustedItem).handle({
    id: trustedItem.id, action: "composer-prepare",
  });
  assert.deepEqual(trustedDraft.draft.messageOrigin, forgedOrigin);
  assert.equal(trustedDraft.draft.text, "обычный текст пользователя");
});

test("Desktop deferred composer transfer rolls back durable prepare and commit failures", async () => {
  const item = {
    id: "message-1", input: "draft", temporaryFiles: [], persistentFiles: true,
    provider: "codex", threadId: "thread-1", streamId: "stream-1",
  };
  const queuedInputs = new Map([[item.id, item]]);
  let saves = 0;
  const service = createService(item, {
    pendingInputs: new Map(), queuedInputs,
    saveState: async () => {
      saves += 1;
      if (saves === 2) throw new Error("disk full");
    },
  });
  const prepared = await service.handle({ id: item.id, action: "composer-prepare" });

  await assert.rejects(service.handle({
    id: item.id, action: "composer-commit", token: prepared.token,
  }), /disk full/u);

  assert.equal(queuedInputs.get(item.id), item);
  assert.equal(item.composerTransfer.token, prepared.token);
});

test("Desktop deferred composer transfer release restores the previous queue pause state", async () => {
  const item = {
    id: "message-1", input: "draft", temporaryFiles: [], persistentFiles: true,
    provider: "codex", threadId: "thread-1", streamId: "stream-1",
  };
  const queuedInputs = new Map([[item.id, item]]);
  const scheduled = [];
  const service = createService(item, {
    pendingInputs: new Map(), queuedInputs,
    scheduleQueued: (_item, delay) => scheduled.push(delay),
  });
  const prepared = await service.handle({ id: item.id, action: "composer-prepare" });
  await service.handle({ id: item.id, action: "composer-release", token: prepared.token });

  assert.equal(item.composerTransfer, undefined);
  assert.equal(item.paused, undefined);
  assert.deepEqual(scheduled, [0]);
});

test("composer release refuses draft rollback if dispatch wins while the save waits", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "hub626-composer-release-"));
  const store = new RuntimeStateStore({ dataDir: directory });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const item = { id: "original-item", clientUserMessageId: "original-message",
    provider: "codex", threadId: "thread", streamId: "stream", projectRoot: directory, input: "queued draft" };
  const queuedInputs = new Map([[item.id, item]]);
  const receipts = new MessageReceiptRegistry();
  receipts.reserve(item, "exact-fingerprint", { id: item.id, accepted: true, deferred: true, queued: true });
  await store.saveDeferredIntake({ item, destination: "queued", receipt: receipts.get(item) });
  const persist = () => store.save({ queuedInputs: [...queuedInputs.values()], desktopMessageReceipts: receipts.snapshot() });
  const dispatcher = new DeferredInputController({
    pendingInputs: new Map(), queuedInputs, isBlocked: async () => false, persist,
    persistDispatch: entry => store.reserveDeferredDispatch(entry, receipts.get(item)),
    start: async () => {
      await store.transitionMessageCommand({ clientUserMessageId: item.clientUserMessageId,
        state: "started", result: { id: item.id, providerAccepted: true, turnId: "accepted-turn" } });
      return { id: "run", turnId: "accepted-turn" };
    },
    updateMessage: async () => {},
  });
  const service = createService(item, {
    pendingInputs: new Map(), queuedInputs, isProcessing: id => dispatcher.isProcessing(id),
    persistCancellation: (value, options) => store.cancelDeferredInput(value, options),
    saveState: async () => {
      if (!item.composerTransfer) await dispatcher.process(item.id);
      await persist();
    },
    scheduleQueued: () => assert.fail("the accepted original must not be scheduled again"),
  });
  const identity = { id: item.id, clientUserMessageId: item.clientUserMessageId };
  const prepared = await service.handle({ ...identity, action: "composer-prepare" });
  await assert.rejects(service.handle({ ...identity, action: "composer-release", token: prepared.token }), {
    code: "ERR_DEFERRED_CANCEL_UNCONFIRMED",
  });
  assert.equal(queuedInputs.has(item.id), false);
  const record = store.messageCommand(item.clientUserMessageId);
  assert.equal(record.state, "started");
  assert.equal(record.result.turnId, "accepted-turn");
});

test("Desktop deferred input rejects the legacy text-only edit path", async () => {
  const item = { id: "message-1", input: "old", temporaryFiles: [] };
  const service = createService(item);
  await assert.rejects(
    service.handle({ id: item.id, action: "edit", text: "new" }),
    /основной композер/u,
  );
  assert.equal(item.input, "old");
});

test("Desktop deferred queue can pause and resume one message", async () => {
  const item = { id: "message-1", input: "later", temporaryFiles: [] };
  const queuedInputs = new Map([[item.id, item]]);
  const calls = [];
  const service = createService(item, {
    pendingInputs: new Map(), queuedInputs,
    cancelSchedule: (id) => calls.push(["cancel", id]),
    scheduleQueued: (queuedItem, delay) => calls.push(["schedule", queuedItem.id, delay]),
  });

  await service.handle({ id: item.id, action: "pause" });
  assert.equal(item.paused, true);
  await service.handle({ id: item.id, action: "resume" });
  assert.equal(item.paused, undefined);
  assert.deepEqual(calls, [["cancel", item.id], ["schedule", item.id, 0]]);
});

test("Desktop deferred retry preserves exact steer while queue explicitly authorizes later intake", async () => {
  for (const [action, expectedConflictKind] of [
    ["retry", "message-steer"],
    ["queue", "message-intake"],
  ]) {
    const origin = { kind: "interstream", requestId: `request-${action}` };
    const item = {
      id: `message-${action}`,
      input: "exact intent",
      temporaryFiles: ["stored.png"],
      conflictKind: "message-steer",
      clientUserMessageId: `mcp:request-${action}`,
      steerTargetRunId: "run-original",
      steerTargetTurnId: "turn-original",
      messageOrigin: origin,
      lastErrorCode: "ERR_PROVIDER_STEER_NOT_DELIVERED",
      lastError: "not delivered",
      laneReleased: true,
    };
    const pendingInputs = new Map([[item.id, item]]);
    const queuedInputs = new Map();
    const service = createService(item, { pendingInputs, queuedInputs });

    await service.handle({ id: item.id, action });

    assert.equal(pendingInputs.has(item.id), false);
    assert.equal(queuedInputs.get(item.id), item);
    assert.equal(item.conflictKind, expectedConflictKind);
    assert.equal(item.clientUserMessageId, `mcp:request-${action}`);
    assert.equal(item.steerTargetRunId, "run-original");
    assert.equal(item.steerTargetTurnId, "turn-original");
    assert.deepEqual(item.messageOrigin, origin);
    assert.deepEqual(item.temporaryFiles, ["stored.png"]);
    assert.equal(item.lastErrorCode, undefined);
    assert.equal(item.laneReleased, undefined);
  }
});

test("Desktop deferred queue authorization rolls back exact steer intent when persistence fails", async () => {
  const item = {
    id: "message-queue-failure",
    input: "exact intent",
    temporaryFiles: [],
    conflictKind: "message-steer",
    clientUserMessageId: "mcp:request-queue-failure",
    steerTargetRunId: "run-original",
    steerTargetTurnId: "turn-original",
    lastErrorCode: "ERR_PROVIDER_STEER_NOT_DELIVERED",
    lastError: "not delivered",
    laneReleased: true,
  };
  const original = structuredClone(item);
  const pendingInputs = new Map([[item.id, item]]);
  const queuedInputs = new Map();
  const service = createService(item, {
    pendingInputs,
    queuedInputs,
    saveState: async () => { throw new Error("disk full"); },
  });

  await assert.rejects(service.handle({ id: item.id, action: "queue" }), /disk full/u);

  assert.equal(pendingInputs.get(item.id), item);
  assert.equal(queuedInputs.has(item.id), false);
  assert.deepEqual(item, original);
});

test("Desktop deferred generic steer cannot retarget an exact attention decision", async () => {
  for (const errorCode of [
    "ERR_PROVIDER_STEER_NOT_DELIVERED",
    "ERR_PROVIDER_STEER_UNCONFIRMED",
  ]) {
    let providerCalls = 0;
    const item = {
      id: `message-${errorCode}`,
      input: "exact intent",
      temporaryFiles: ["stored.png"],
      conflictKind: "message-steer",
      clientUserMessageId: `mcp:${errorCode}`,
      steerTargetRunId: "run-original",
      steerTargetTurnId: "turn-original",
      lastErrorCode: errorCode,
      lastError: "attention required",
      laneReleased: errorCode === "ERR_PROVIDER_STEER_NOT_DELIVERED",
    };
    const original = structuredClone(item);
    const pendingInputs = new Map([[item.id, item]]);
    const queuedInputs = new Map();
    const service = createService(item, {
      pendingInputs,
      queuedInputs,
      steerActiveInput: async () => { providerCalls += 1; return {}; },
    });

    await assert.rejects(
      service.handle({ id: item.id, action: "steer" }),
      /Точное уточнение нельзя переназначить/u,
    );

    assert.equal(providerCalls, 0);
    assert.equal(pendingInputs.get(item.id), item);
    assert.equal(queuedInputs.has(item.id), false);
    assert.deepEqual(item, original);
  }
});

test("Desktop deferred pause restores the queue item when durable save fails", async () => {
  const item = {
    id: "message-1", input: "later", temporaryFiles: [], lastError: "retry",
    dispatchingAt: "2026-08-16T10:00:00.000Z", recheckRequested: true,
  };
  const queuedInputs = new Map([[item.id, item]]);
  const calls = [];
  const service = createService(item, {
    pendingInputs: new Map(),
    queuedInputs,
    saveState: async () => { throw new Error("disk full"); },
    cancelSchedule: (id) => calls.push(["cancel", id]),
    scheduleQueued: (queuedItem, delay) => calls.push(["schedule", queuedItem.id, delay]),
  });

  await assert.rejects(service.handle({ id: item.id, action: "pause" }), /disk full/u);

  assert.deepEqual(item, {
    id: "message-1", input: "later", temporaryFiles: [], lastError: "retry",
    dispatchingAt: "2026-08-16T10:00:00.000Z", recheckRequested: true,
  });
  assert.equal(queuedInputs.get(item.id), item);
  assert.deepEqual(calls, [["cancel", item.id], ["schedule", item.id, 0]]);
});

test("Desktop deferred cancel retains item and attachments when durable save fails", async () => {
  const item = { id: "message-1", input: "later", temporaryFiles: ["screen.png"] };
  const receipts = [];
  const cleaned = [];
  const pendingInputs = new Map([[item.id, item]]);
  const service = createService(item, {
    pendingInputs,
    saveState: async () => { throw new Error("disk full"); },
    updateReceipt: (...args) => receipts.push(args),
    cleanupFiles: async (value) => cleaned.push(value),
  });

  await assert.rejects(service.handle({ id: item.id, action: "cancel" }), /disk full/u);

  assert.equal(pendingInputs.get(item.id), item);
  assert.deepEqual(receipts, []);
  assert.deepEqual(cleaned, []);
});

test("Desktop deferred cancel removes attachments only after durable commit", async () => {
  const item = { id: "message-1", input: "later", temporaryFiles: ["screen.png"] };
  const events = [];
  const pendingInputs = new Map([[item.id, item]]);
  const service = createService(item, {
    pendingInputs,
    saveState: async () => events.push("save"),
    updateReceipt: () => events.push("receipt"),
    cleanupFiles: async () => events.push("cleanup"),
    updateMessage: async () => events.push("message"),
  });

  await service.handle({ id: item.id, action: "cancel" });

  assert.equal(pendingInputs.has(item.id), false);
  assert.deepEqual(events, ["save", "receipt", "cleanup", "message"]);
});

test("manual lock cancellation of a queued original does not request another dispatch", async () => {
  const item = { id: "selected-input", clientUserMessageId: "selected-message", input: "later" };
  const pendingInputs = new Map([[item.id, item]]);
  let persisted = 0, scheduled = 0;
  const service = createService(item, {
    pendingInputs,
    persistCancellation: async value => { assert.equal(value, item); persisted++; return { owned: true }; },
    scheduleNext: () => { scheduled++; },
  });
  const command = { id: item.id, action: "cancel", clientUserMessageId: item.clientUserMessageId, manualLockRelease: true };
  await assert.rejects(service.handle({ ...command, clientUserMessageId: "other-original" }, { source: "desktop-control" }));
  assert.equal(persisted, 0);
  assert.equal((await service.handle(command, { source: "desktop-control" })).cancelled, true);
  assert.equal(persisted, 1);
  assert.equal(scheduled, 0);
});

test("Desktop deferred cancel never reports success after dispatch has started", async () => {
  for (const overrides of [
    { isProcessing: () => true },
    { isProcessing: () => false, dispatchingAt: "2026-09-05T10:00:00.000Z" },
  ]) {
    const item = {
      id: `message-${overrides.dispatchingAt ? "dispatching" : "processing"}`,
      input: "later",
      temporaryFiles: ["screen.png"],
      ...(overrides.dispatchingAt ? { dispatchingAt: overrides.dispatchingAt } : {}),
    };
    const pendingInputs = new Map([[item.id, item]]);
    const events = [];
    const service = createService(item, {
      pendingInputs,
      isProcessing: overrides.isProcessing,
      saveState: async () => events.push("save"),
      cleanupFiles: async () => events.push("cleanup"),
      updateReceipt: () => events.push("receipt"),
    });

    await assert.rejects(
      service.handle({ id: item.id, action: "cancel" }),
      /отмена не подтверждена/u,
    );
    assert.equal(pendingInputs.get(item.id), item);
    assert.deepEqual(events, []);
  }
});

test("Desktop deferred active-writer retry keeps its reason and requests one recheck", async () => {
  const item = {
    id: "message-1",
    input: "later",
    temporaryFiles: [],
    paused: true,
    waitReason: "provider-thread-active",
  };
  const queuedInputs = new Map([[item.id, item]]);
  const service = createService(item, { pendingInputs: new Map(), queuedInputs });

  const result = await service.handle({ id: item.id, action: "resume" });

  assert.equal(item.waitReason, "provider-thread-active");
  assert.equal(item.recheckRequested, true);
  assert.match(result.message, /проверка/iu);
});

test("Desktop deferred queue can move an occupied message to a new task", async () => {
  const item = {
    id: "message-1",
    input: "deliver",
    temporaryFiles: [],
    provider: "codex",
    streamId: "stream-1",
    projectRoot: "D:\\Work",
    threadId: "thread-old",
    taskTitle: "Old",
    paused: true,
    waitReason: "provider-thread-active",
  };
  const queuedInputs = new Map([[item.id, item]]);
  const calls = [];
  const service = createService(item, {
    pendingInputs: new Map(),
    queuedInputs,
    cancelSchedule: (id) => calls.push(["cancel", id]),
    dispatchCommand: async (command, params) => {
      calls.push(["dispatch", command, params]);
      return {
        createdTask: {
          provider: "codex",
          threadId: "thread-new",
          streamId: "stream-1",
          projectRoot: "D:\\Work",
          taskTitle: "New",
        },
      };
    },
    startTurn: async (input) => calls.push(["startTurn", input]),
    startDeferred: async (deferredItem) => calls.push([
      "startDeferred",
      deferredItem.input,
      deferredItem.threadId,
      deferredItem.streamId,
      deferredItem.telegramDeliveryRequested,
    ]),
    selectedTask: () => ({ provider: "codex", threadId: "thread-old", streamId: "stream-1" }),
  });

  const result = await service.handle({ id: item.id, action: "new" });

  assert.equal(result.accepted, true);
  assert.equal(queuedInputs.has(item.id), false);
  assert.deepEqual(calls, [
    ["cancel", item.id],
    ["dispatch", "task.create", { provider: "codex", streamId: "stream-1" }],
    ["startDeferred", "deliver", "thread-new", "stream-1", false],
  ]);
});

test("Desktop deferred new task refuses legacy items without Stream identity", async () => {
  const item = {
    id: "message-1",
    input: "deliver",
    temporaryFiles: [],
    provider: "codex",
    projectRoot: "D:\\Work",
    threadId: "thread-old",
    taskTitle: "Old",
  };
  const service = createService(item);

  await assert.rejects(
    service.handle({ id: item.id, action: "new" }),
    /Stream-привязки/u,
  );
});

test("Desktop deferred queue reorders messages inside one Stream across Thread rotation", async () => {
  const first = {
    id: "message-1", input: "first", streamId: "stream-1", threadId: "thread-old",
    queueOrder: 0, createdAt: "2026-08-09T10:00:00.000Z",
  };
  const second = {
    id: "message-2", input: "second", streamId: "stream-1", threadId: "thread-new",
    queueOrder: 1, createdAt: "2026-08-09T10:01:00.000Z",
  };
  const unrelated = {
    id: "message-3", input: "other", streamId: "stream-2", threadId: "thread-new",
    queueOrder: 0, createdAt: "2026-08-09T10:02:00.000Z",
  };
  const queuedInputs = new Map([[first.id, first], [second.id, second], [unrelated.id, unrelated]]);
  const service = createService(first, { pendingInputs: new Map(), queuedInputs });

  await service.handle({ id: second.id, action: "move", direction: "up" });

  assert.equal(second.queueOrder, 0);
  assert.equal(first.queueOrder, 1);
  assert.equal(unrelated.queueOrder, 0);
});

test("Desktop deferred queue restores the exact order when durable reorder fails", async () => {
  const first = { id: "message-1", input: "first", streamId: "stream-1", queueOrder: 0 };
  const second = { id: "message-2", input: "second", streamId: "stream-1", queueOrder: 1 };
  const queuedInputs = new Map([[first.id, first], [second.id, second]]);
  const service = createService(first, {
    pendingInputs: new Map(), queuedInputs,
    saveState: async () => { throw new Error("disk full"); },
  });

  await assert.rejects(
    service.handle({ id: second.id, action: "move", direction: "up" }),
    /disk full/u,
  );
  assert.equal(first.queueOrder, 0);
  assert.equal(second.queueOrder, 1);
});

test("same-queue moves wait for rollback before reading order; another queue can move", async t => {
  const first = { id: "first", clientUserMessageId: "first-client", streamId: "stream", queueOrder: 1 };
  const second = { ...first, id: "second", clientUserMessageId: "second-client", queueOrder: 2 };
  const third = { ...first, id: "third", clientUserMessageId: "third-client", queueOrder: 3 };
  const otherFirst = { id: "other-first", streamId: "other", queueOrder: 1 };
  const otherSecond = { ...otherFirst, id: "other-second", queueOrder: 2 };
  const queuedInputs = new Map([first, second, third, otherFirst, otherSecond].map(item => [item.id, item]));
  const currentOrder = streamId => [...queuedInputs.values()].filter(item => item.streamId === streamId)
    .sort((left, right) => left.queueOrder - right.queueOrder).map(item => item.id);
  const saving = Promise.withResolvers(), release = Promise.withResolvers(), waiting = Promise.withResolvers();
  const saved = new Map();
  const service = createService(first, {
    pendingInputs: new Map(), queuedInputs,
    commandTrace: {
      measureBestEffort(trace, operation) {
        if (trace.commandId === "move-third" && trace.stage === "deferred-move-order") waiting.resolve();
        return operation();
      },
    },
    saveState: async ({ commandId }) => {
      if (commandId === "move-second") {
        saving.resolve();
        await release.promise;
        throw new Error("first save failed");
      }
      saved.set(commandId, currentOrder(commandId === "move-other" ? "other" : "stream"));
    },
  });
  const moveUp = (item, commandId) => service.handle(
    { id: item.id, clientUserMessageId: item.clientUserMessageId, action: "move", direction: "up" },
    null, { commandId, transport: "desktop-control" });
  const failed = assert.rejects(moveUp(second, "move-second"), /first save failed/u);
  t.after(async () => { release.resolve(); await failed; });
  await saving.promise;
  const moved = moveUp(third, "move-third");
  await waiting.promise;
  assert.equal((await moveUp(otherSecond, "move-other")).accepted, true);
  assert.deepEqual(saved.get("move-other"), ["other-second", "other-first"]);
  assert.equal(saved.has("move-third"), false);
  assert.deepEqual(currentOrder("stream"), ["second", "first", "third"]);
  release.resolve();
  await failed;
  assert.equal((await moved).accepted, true);
  assert.deepEqual(saved.get("move-third"), ["first", "third", "second"]);
  assert.deepEqual(currentOrder("stream"), saved.get("move-third"));
});

test("addressed composer reservation and cancellation survive stale snapshots and reopen", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "hub626-addressed-"));
  let store = new RuntimeStateStore({ dataDir: directory, messageCommandOptions: { terminalHotLimit: 0 } });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const files = [path.join(directory, "fixture.txt")];
  await writeFile(files[0], "attachment");
  const item = { id: "original-item", clientUserMessageId: "original-message", input: "queued draft",
    provider: "codex", threadId: "thread", streamId: "stream", projectRoot: directory, persistentFiles: true,
    temporaryFiles: files };
  const sibling = { ...item, id: "other-item", clientUserMessageId: "other-message", temporaryFiles: [] };
  const receipts = new MessageReceiptRegistry();
  for (const candidate of [item, sibling]) {
    receipts.reserve(candidate, candidate.id, { id: candidate.id, accepted: true, deferred: true, queued: true });
    await store.saveDeferredIntake({ item: candidate, destination: "queued", receipt: receipts.get(candidate) });
  }
  const queuedInputs = new Map([[item.id, item], [sibling.id, sibling]]);
  const transfers = new DeferredComposerTransferRegistry();
  let cleanupCalls = 0;
  const configure = registry => registry.configure({
    persist: () => assert.fail("a ledger-owned grant must not save the runtime snapshot"),
    persistGrant: (...args) => store.updateComposerGrant(...args),
    cleanup: async (owner) => {
      assert.deepEqual(owner.temporaryFiles, files);
      assert.equal(await readFile(files[0], "utf8"), "attachment");
      await rm(files[0]);
      cleanupCalls++;
    },
  });
  configure(transfers);
  const serviceFor = registry => createService(item, {
    pendingInputs: new Map(), queuedInputs, composerTransfers: registry,
    writeComposerReservation: (...args) => store.writeComposerReservation(...args),
    persistCancellation: (...args) => store.cancelDeferredInput(...args),
    saveState: () => assert.fail("composer edit must not save the runtime snapshot"),
    describeAttachments: names => names.map(name => ({ name: path.basename(name) })),
    startDeferred: () => assert.fail("the edit must not dispatch the original"),
  });
  const service = serviceFor(transfers);
  const identity = { id: item.id, clientUserMessageId: item.clientUserMessageId };
  const staleBeforePrepare = structuredClone(item);
  await assert.rejects(service.handle({ ...identity, clientUserMessageId: sibling.clientUserMessageId,
    action: "composer-prepare" }), /Идентификатор/u);
  const prepare = { ...identity, action: "composer-prepare" };
  const prepared = await service.handle(prepare);
  assert.equal((await service.handle(prepare)).token, prepared.token);
  assert.equal(prepared.draft.text, item.input);
  assert.deepEqual(prepared.draft.attachments, [{ name: "fixture.txt" }]);
  assert.equal(store.messageCommand(item.clientUserMessageId).item.composerTransfer.token, prepared.token);

  await store.save({ queuedInputs: [staleBeforePrepare] });
  assert.equal(store.messageCommand(item.clientUserMessageId).item.composerTransfer.token, prepared.token);
  assert.throws(() => store.reserveDeferredDispatch({ ...staleBeforePrepare,
    dispatchingAt: new Date().toISOString() }, receipts.get(item)), { code: "ERR_DEFERRED_DISPATCH_CONFLICT" });
  assert.throws(() => store.cancelDeferredInput(staleBeforePrepare), { code: "ERR_DEFERRED_CANCEL_UNCONFIRMED" });
  const staleAfterPrepare = structuredClone(item);

  const commit = { ...identity, action: "composer-commit", token: prepared.token };
  const database = new DatabaseSync(messageCommandLedgerPath(directory));
  try {
    database.exec(`
      CREATE TRIGGER reject_composer_grant BEFORE INSERT ON message_command_composer_grants
      BEGIN SELECT RAISE(ABORT, 'fixture rejected grant'); END
    `);
    await assert.rejects(service.handle(commit), /fixture rejected grant/u);
    assert.equal(store.messageCommand(item.clientUserMessageId).state, "queued");
    assert.equal(transfers.resolve(commit, item, { clientUserMessageId: "replacement" }), null);
    assert.equal(queuedInputs.get(item.id), item);
    assert.equal(cleanupCalls, 0);
    database.exec("DROP TRIGGER reject_composer_grant");
  } finally {
    database.close();
  }

  assert.equal((await service.handle(commit)).committed, true);
  assert.equal(queuedInputs.has(item.id), false);
  assert.equal(queuedInputs.get(sibling.id), sibling);
  const revision = store.messageCommand(item.clientUserMessageId).revision;
  assert.equal((await service.handle(commit)).committed, true);
  assert.equal(store.messageCommand(item.clientUserMessageId).revision, revision);
  assert.equal(transfers.snapshot().length, 0);
  await store.save({ queuedInputs: [staleAfterPrepare, sibling] });

  await store.close();
  store = new RuntimeStateStore({ dataDir: directory, messageCommandOptions: { terminalHotLimit: 0 } });
  let state = (await store.load()).value;
  assert.deepEqual(state.queuedInputs.map(value => value.id), [sibling.id]);
  assert.equal(state.deferredComposerTransfers.length, 1);
  assert.deepEqual(state.deferredComposerTransfers[0].item.temporaryFiles, files);
  const restored = new DeferredComposerTransferRegistry();
  configure(restored);
  await restored.restore(state.deferredComposerTransfers);
  assert.equal((await serviceFor(restored).handle(commit)).committed, true);
  const replacement = { clientUserMessageId: "replacement" };
  assert.ok(await restored.claim(commit, item, replacement));
  assert.equal(await restored.claim(commit, item, { clientUserMessageId: "foreign" }), null);
  assert.equal(await restored.consume(commit, replacement), true);
  assert.equal(await restored.consume(commit, replacement), true);
  await store.close();
  store = new RuntimeStateStore({ dataDir: directory });
  state = (await store.load()).value;
  assert.equal(state.deferredComposerTransfers[0].claimedBy, replacement.clientUserMessageId);
  assert.equal(state.deferredComposerTransfers[0].cleanupCompleted, true);
  assert.equal(cleanupCalls, 1);
});

test("reopen releases only interrupted addressed reservations and restores manual pause", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "hub626-reservation-reopen-"));
  let store = new RuntimeStateStore({ dataDir: directory });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const receipts = new MessageReceiptRegistry();
  const inputs = new Map();
  for (const [id, paused] of [["normal", false], ["manual", true], ["release", false], ["dispatch", false]]) {
    const item = { id, clientUserMessageId: `msg-${id}`, input: "queued draft",
      provider: "codex", threadId: "thread", streamId: "stream", projectRoot: directory,
      ...(paused ? { paused: true, manualPaused: true } : {}) };
    receipts.reserve(item, id, { id, accepted: true, deferred: true, queued: true });
    await store.saveDeferredIntake({ item, destination: "queued", receipt: receipts.get(item) });
    inputs.set(id, item);
  }
  let token = 0;
  const service = createService(inputs.get("normal"), {
    pendingInputs: new Map(), queuedInputs: inputs, createComposerTransferId: () => `grant-${++token}`,
    writeComposerReservation: (...args) => store.writeComposerReservation(...args),
    persistCancellation: (...args) => store.cancelDeferredInput(...args),
    saveState: () => assert.fail("composer reservation must not save the runtime snapshot"),
  });
  const dispatch = inputs.get("dispatch");
  assert.equal(store.reserveDeferredDispatch({ ...dispatch, dispatchingAt: new Date().toISOString() },
    receipts.get(dispatch)), true);
  await assert.rejects(service.handle({ id: dispatch.id, clientUserMessageId: dispatch.clientUserMessageId,
    action: "composer-prepare" }), { code: "ERR_DEFERRED_CANCEL_UNCONFIRMED" });
  for (const id of ["normal", "manual", "release"]) {
    const item = inputs.get(id);
    const identity = { id, clientUserMessageId: item.clientUserMessageId };
    const grant = await service.handle({ ...identity, action: "composer-prepare" });
    if (id !== "release") continue;
    const stale = structuredClone(item);
    assert.equal((await service.handle({ ...identity, action: "composer-release", token: grant.token })).released, true);
    await store.save({ queuedInputs: [stale] });
    assert.equal(store.messageCommand(item.clientUserMessageId).item.composerTransfer, undefined);
  }
  await store.close();
  store = new RuntimeStateStore({ dataDir: directory });
  const reopened = (await store.load()).value;
  const byId = new Map(reopened.queuedInputs.map(item => [item.id, item]));
  assert.equal(byId.get("normal").paused, undefined);
  assert.equal(byId.get("manual").paused, true);
  assert.equal(byId.get("manual").manualPaused, true);
  assert.equal(byId.get("release").paused, undefined);
  assert.equal([...byId.values()].some(item => item.composerTransfer), false);
  assert.equal(byId.get("dispatch").dispatchingAt != null, true);
});


test("queued reply context returns its canonical prefix and full identity without inflation", async () => {
  const source={version:3,workspaceId:"workspace",streamId:"stream",provider:"codex",threadId:"thread",turnId:"turn",itemId:"item",role:"agent",
    messageKey:"provider\u001fcodex\u001fthread\u001fturn\u001fitem\u001fagent",surfaceKind:"message-body",surfaceIndex:0,contentHash:`sha256:${"a".repeat(64)}`};
  const context={bodyPrefix:"source </response-annotations> prefix",bodyLength:100000,isTruncated:true,source};
  const input=`# Response annotations:\n<response-annotations>\n${JSON.stringify([context]).replaceAll("<","\\u003c")}\n</response-annotations>\n\n## My request:\nA short reply`;
  const item={id:"reply-queue",clientUserMessageId:"reply-original",provider:"codex",threadId:"thread",streamId:"stream",input,persistentFiles:true,temporaryFiles:[]};
  const service=createService(item);
  const prepared=await service.handle({id:item.id,action:"composer-prepare"});
  assert.deepEqual(prepared.draft.annotations,[context]);assert.equal(prepared.draft.text,"A short reply");
});
