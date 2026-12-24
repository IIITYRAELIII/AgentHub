import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pdfFixture } from "../../fixtures/document-fixtures.mjs";
import { createOpenCodeProvider } from "../../../src/providers/opencode/opencode-provider.mjs";
import { createOpenCodeWorktreeRecovery } from "../../../src/application/opencode-worktree-recovery.mjs";
import { createWorkspaceCatalogMutationOwner } from "../../../src/application/sqlite-mutation-owner.mjs";
import { taskRepositoryKey } from "../../../src/domain/task-git-reference.mjs";
import { WorkspaceCatalogStore } from "../../../src/infrastructure/persistence/workspace-catalog-store.mjs";

const run = (id, threadId) => ({
  id, threadId, clientUserMessageId: id, projectRoot: "fixture", provider: "opencode", status: "running",
});
const nextEventLoopTurn = () => new Promise(resolve => setImmediate(resolve));
const emptyFeed = () => new Response(new ReadableStream({ start(controller) { controller.close(); } }));
const sessionInfo = route => ({ id: route.split("/")[2], directory: "fixture" });
const isSessionRead = route => /^\/session\/ses_[\w-]+$/u.test(route);

function assistant(sessionID, parentID, text, error) {
  return {
    info: {
      id: `assistant-${parentID}`, role: "assistant", sessionID, parentID,
      time: { completed: 1 }, finish: "stop", ...(error ? { error: { name: error } } : {}),
    },
    parts: [{ type: "text", text }],
  };
}

function providerFor(server, overrides = {}) {
  return createOpenCodeProvider({
    server: { assertDirectory: async directory => directory, ...server },
    creationTarget: () => ({}),
    saveState: async () => {},
    reindexRun: () => {},
    complete: async () => {},
    ...overrides,
  });
}

test("OpenCode V1 retries belong to the accepted input, directory and next native attempt", async () => {
  const task = run("original-input", "ses_original");
  const reply = Promise.withResolvers();
  const submitted = Promise.withResolvers();
  const completed = Promise.withResolvers();
  let feed;
  const response = new Response(new ReadableStream({ start(controller) { feed = controller; } }));
  const connection = {
    lifetime: new AbortController().signal,
    async request(route, { method, body } = {}) {
      if (isSessionRead(route)) return sessionInfo(route);
      if (route === "/global/event") return response;
      if (route.endsWith("?limit=1")) return [];
      assert.equal(method, "POST");
      submitted.resolve(body.messageID);
      return reply.promise;
    },
  };
  const provider = providerFor({ connect: async () => connection, ownsConnection: value => value === connection }, {
    complete: async (_run, result) => completed.resolve(result),
  });
  const send = async (type, properties, directory = task.projectRoot) => {
    feed.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ directory, payload: { type, properties } })}\n\n`));
    await nextEventLoopTurn();
  };
  const launch = provider.launchTurn(task, "One upstream input");
  const id = await submitted.promise;
  const sessionID = task.threadId;
  const retry = { sessionID, status: { type: "retry", attempt: 2, next: Date.now() + 1000, message: "provider timed out" } };
  await send("session.status", retry);
  assert.equal(task.providerStart.connection, undefined);
  await send("message.updated", { info: { role: "user", sessionID, id } });
  await launch;
  await send("session.status", retry, "another-directory");
  assert.equal(task.providerStart.connection, undefined);
  await send("session.status", retry);
  assert.equal(task.providerStart.connection.attempt, 2);
  assert.equal(task.providerStart.connection.reason, "timeout");
  await send("message.updated", { info: { role: "assistant", sessionID, id: "foreign", parentID: "different" } });
  await send("message.part.delta", { sessionID, messageID: "foreign", partID: "foreign-part", field: "text", delta: "Foreign" });
  const ambiguous = { sessionID, status: { ...retry.status, attempt: 3, next: retry.status.next + 1000 } };
  await send("session.status", ambiguous);
  assert.equal(task.providerStart.connection, null);
  await send("message.updated", { info: { role: "assistant", sessionID, id: "matching", parentID: id } });
  await send("session.status", ambiguous);
  assert.equal(task.providerStart.connection, null);
  await send("message.part.delta", {
    sessionID, messageID: "matching", partID: "matching-part", field: "text", delta: "Continued",
  });
  assert.equal(task.providerStart.connection, null);
  assert.equal(task.responseText, "Continued");
  await send("session.status", ambiguous);
  assert.equal(task.providerStart.connection, null);
  await send("session.status", { sessionID, status: { ...ambiguous.status, attempt: 4, next: ambiguous.status.next + 1000 } });
  assert.equal(task.providerStart.connection.attempt, 4);
  reply.resolve(Response.json(assistant(sessionID, id, "Continued")));
  assert.equal((await completed.promise).status, "completed");
  assert.equal(task.providerStart.connection, null);
  feed.close();
});

test("a closed OpenCode worktree cannot move after its authorized binding changes during the final Git read", async t => {
  for (const change of ["Thread owner", "Workspace destination"]) await t.test(change, async t => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "hub-opencode-move-owner-"));
    const databaseFile = path.join(dataDir, "journal.sqlite");
    const catalog = new WorkspaceCatalogStore({ databaseFile });
    const peer = new WorkspaceCatalogStore({ databaseFile });
    t.after(async () => { peer.close(); catalog.close(); await rm(dataDir, { recursive: true, force: true }); });
    await catalog.load();
    await peer.load();
    const to = path.join(dataDir, "registered");
    await mkdir(to);
    const from = path.join(dataDir, "task-worktrees", "original-task", taskRepositoryKey(to));
    const { workspace, stream } = catalog.createWorkspaceWithStream({ name: "Original", settings: { workingDirectory: to } });
    const foreign = catalog.createWorkspaceWithStream({ name: "Foreign" });
    const target = { provider: "opencode", threadId: "ses_original", streamId: stream.id, projectRoot: from };
    catalog.bindThread({ ...target, source: "created" });
    const route = `/api/session/${target.threadId}`;
    const repositoryIdentity = { root: { ino: "101" }, admin: { ino: "102" } };
    let changed = false;
    const recovery = createOpenCodeWorktreeRecovery({
      dataDir, workspaceCatalog: createWorkspaceCatalogMutationOwner(catalog),
      taskBoard: { closedWorktreeEvidence: () => ({
        operationId: "close-original", completedAtMs: Date.now(), repositories: [to], removedWorktrees: [from],
        repositoryIdentities: [{ repository: to, identity: repositoryIdentity }],
      }) },
      taskGitWorkspaces: {
        async closedWorktreeDestination() {
          if (!changed && peer.openCodeWorktreeMove(target.threadId)?.state === "reserved") {
            changed = true;
            if (change === "Thread owner") peer.rebindThread(target, { streamId: foreign.stream.id, projectRoot: from });
            else peer.updateWorkspaceSettings(workspace.id, { workingDirectory: path.join(dataDir, "other") });
          }
          return repositoryIdentity;
        },
      },
    });
    let location = from;
    let posts = 0;
    const connection = {
      v2: true,
      async request(endpoint, options) {
        if (endpoint === route) return { data: { id: target.threadId, location: { directory: location } } };
        if (endpoint === "/api/session/active") return { data: {} };
        if (endpoint === `${route}/inbox`) return { data: [] };
        if (endpoint === `${route}/move` && options.method === "POST") {
          posts += 1;
          location = options.body.directory;
          return;
        }
        assert.fail(`Unexpected native request: ${endpoint}`);
      },
    };
    const provider = providerFor({
      assertDirectory: async directory => {
        if (directory === from) throw Object.assign(new Error("Worktree removed"), { code: "ENOENT" });
        return directory;
      },
      connect: async () => connection, ownsConnection: value => value === connection,
    }, { worktreeRecovery: recovery });
    const activity = await provider.readTaskActivity(target, { mayRecoverWorktree: () => true });
    assert.equal(changed, true, "authority changed after the durable reservation");
    assert.deepEqual(activity, { state: "unknown", waitReason: "opencode-worktree-closed" });
    assert.equal(posts, 0);
    assert.equal(location, from);
    assert.equal(catalog.thread(target).projectRoot, from);
    assert.equal(catalog.openCodeWorktreeMove(target.threadId).state, "reserved");
  });
});

test("OpenCode moves a retired Task checkout only with exact Close evidence", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "hub-opencode-retired-"));
  const catalog = new WorkspaceCatalogStore({ databaseFile: path.join(dataDir, "journal.sqlite") });
  t.after(async () => { catalog.close(); await rm(dataDir, { recursive: true, force: true }); });
  await catalog.load();
  const repository = path.join(dataDir, "registered");
  const to = path.join(repository, "nested");
  await mkdir(to, { recursive: true });
  const taskId = "retired-task";
  const from = path.join(dataDir, "task-worktrees", taskId, taskRepositoryKey(repository), "nested");
  const { workspace, stream } = catalog.createWorkspaceWithStream({
    name: "Original", settings: { workingDirectory: to },
  });
  catalog.updateStreamSettings(stream.id, { workingDirectory: from, model: "fixture-model" });
  const target = { provider: "opencode", threadId: "ses_retired", streamId: stream.id, projectRoot: from };
  catalog.bindThread({ ...target, source: "created" });

  const repositoryIdentity = { root: { ino: "101" }, admin: { ino: "102" } };
  const gitReference = { projectRoot: repository, resultCommit: "a".repeat(40) };
  const close = { operationId: "close-retired", completedAtMs: Date.now(), removedWorktrees: [], gitReferences: [] };
  let sameRepository = false;
  const recovery = createOpenCodeWorktreeRecovery({
    dataDir, workspaceCatalog: createWorkspaceCatalogMutationOwner(catalog),
    taskBoard: { closedWorktreeEvidence(scope) {
      assert.deepEqual(scope, { taskId, streamId: stream.id, workspaceId: workspace.id, includeRetired: true });
      return close;
    } },
    taskGitWorkspaces: { async closedWorktreeDestination(root, proof) {
      assert.equal(root, repository);
      if (proof.identity) assert.deepEqual(proof.identity, repositoryIdentity);
      else assert.deepEqual(proof, { identity: undefined, legacyCommit: gitReference.resultCommit,
        closedAtMs: close.completedAtMs });
      return sameRepository ? repositoryIdentity : null;
    } },
  });
  let moves = 0;
  const relocate = async (move, { authorize, ownsReservation }) => {
    assert.equal(move.to, to);
    assert.equal(move.repository, repository);
    assert.equal(await authorize(), true);
    assert.equal(ownsReservation(), true);
    moves += 1;
    return "confirmed";
  };
  const recover = () => recovery.recoverMissing(target, relocate, (_stage, read) => read());
  assert.deepEqual(await recover(), { waitReason: "opencode-worktree-closed" });
  close.gitReferences.push(gitReference);
  assert.deepEqual(await recover(), { waitReason: "opencode-worktree-closed" });
  assert.equal(moves, 0);
  sameRepository = true;
  assert.deepEqual(await recover(), { directory: to });
  assert.deepEqual(await recover(), { directory: to });
  assert.equal(moves, 1);
  assert.equal(catalog.activeThread(stream.id).threadId, target.threadId);
  assert.equal(catalog.thread(target).projectRoot, to);
  assert.deepEqual(catalog.stream(stream.id).settings, { model: "fixture-model" });
  assert.equal(catalog.openCodeWorktreeMove(target.threadId).closeOperationId, close.operationId);
});

test("saved accounts and budget mutations finish before a held native catalog", async () => {
  const held = Promise.withResolvers();
  const readingCatalog = Promise.withResolvers();
  const connection = { configured: new Set(["openai"]) };
  let budgetCents = 20_000;
  const measured = [];
  const provider = providerFor({
    connect: async () => connection,
    ownsConnection: value => value === connection,
    refreshProviders: async () => {
      readingCatalog.resolve();
      return held.promise;
    },
    readSavedAccounts: async () => new Map([["openai", "generation"]]),
    budgets: {
      withBudgets: async providers => providers.map(account => ({
        ...account, monthlyBudget: { cents: budgetCents, resetDay: 18 },
      })),
      set: async (_id, amount) => { budgetCents = Number(amount) * 100; },
    },
    spend: {
      estimate: async () => ({ usd: 1 }), usage: async () => ({ usd: 1 }), now: Date.now,
    },
  }, {
    measureAccount: async ({ commandId, section }, stage, operation) => {
      measured.push([commandId, section, stage]);
      return operation();
    },
  });
  const clientTraceId = "dialog-click";
  const catalog = provider.credentials({ view: "catalog", clientTraceId });
  try {
    await readingCatalog.promise;
    const saved = await provider.credentials({ view: "saved", clientTraceId });
    assert.equal(saved.providers[0].monthlyBudget.cents, 20_000);
    const written = await provider.credentials({
      operation: "set-budget", view: "saved", provider: "openai", amount: "210", resetDay: 18,
    });
    assert.equal(written.providers[0].monthlyBudget.cents, 21_000);
    assert.ok(measured.some(row => row.join("/") === "dialog-click/saved/opencode-account-spend-cycle"));
    assert.ok(measured.some(row => row.join("/") === "dialog-click/catalog/opencode-account-connect"));
  } finally {
    held.resolve([{ id: "openai", models: [{ id: "model" }] }]);
  }
  assert.deepEqual(await catalog, { providers: [{ id: "openai", models: [{ id: "model" }] }] });
});

test("the current limit returns only a saved account's percentage and reset, without starting OpenCode", async () => {
  const now = Date.parse("2026-12-07T22:00:00Z");
  let generation = "original";
  let saved = true;
  let spend = 50;
  let afterRead = () => {};
  const provider = providerFor({
    connect: () => assert.fail("reading a limit must not start OpenCode"),
    readOpenAIBudgetIdentity: async () => saved ? { generation } : null,
    budgets: { withBudgets: async () => [{ monthlyBudget: { cents: 20_000, resetDay: 18 } }] },
    spend: {
      now: () => now,
      usage: async (account, cycle) => {
        assert.equal(account, "original");
        assert.deepEqual(cycle, { from: Date.UTC(2026, 10, 18), to: Date.UTC(2026, 11, 18) });
        afterRead();
        return { usd: spend, observed: 1 };
      },
    },
  });
  const resetsAt = Date.UTC(2026, 11, 18);
  assert.deepEqual(await provider.currentOpenCodeLimit(), { remainingPercent: 75, resetsAt, status: "" });
  spend = null;
  assert.deepEqual(await provider.currentOpenCodeLimit(), { remainingPercent: null, resetsAt, status: "spend-unknown" });
  afterRead = () => { generation = "replacement"; };
  assert.equal(await provider.currentOpenCodeLimit(), null);
  saved = false;
  assert.equal(await provider.currentOpenCodeLimit(), null);
});

test("native PDF preflight refuses a damaged object graph and sends a valid scan byte for byte", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-pdf-preflight-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const broken = path.join(root, "broken.pdf");
  const scan = path.join(root, "scan.pdf");
  const bytes = pdfFixture({ scanned: true });
  await writeFile(broken, "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 999 0 R >>\nendobj\n%%EOF\n");
  await writeFile(scan, bytes);
  const posts = [];
  const connection = { lifetime: new AbortController().signal, async request(route, { method, body } = {}) {
    if (isSessionRead(route)) return sessionInfo(route);
    if (route.endsWith("?limit=1")) return [];
    if (route === "/global/event") return emptyFeed();
    assert.equal(method, "POST");
    posts.push(body);
    return Response.json(assistant(route.split("/")[2], body.messageID, "read"));
  } };
  let acceptsPdf = false;
  const provider = providerFor({ connect: () => connection, ownsConnection: value => value === connection }, {
    resolveModel: async () => ({ providerID: "openai", modelID: "fixture", label: "Fixture", acceptsPdf }),
  });
  for (const native of [false, true]) {
    acceptsPdf = native;
    await assert.rejects(provider.launchTurn(run("broken", "ses_broken"), [{ type: "localFile", path: broken }]),
      { code: "ERR_OPENCODE_DOCUMENT_READ", deliveryOutcome: "not-sent" });
    assert.equal(posts.length, 0);
  }
  await provider.launchTurn(run("native", "ses_scan"), [{ type: "localFile", path: scan }]);
  assert.deepEqual(posts[0].parts, [{
    type: "file", mime: "application/pdf", filename: "scan.pdf", url: "data:application/pdf;base64," + bytes.toString("base64"),
  }]);
  acceptsPdf = false;
  await assert.rejects(provider.launchTurn(run("fallback", "ses_fallback"), [{ type: "localFile", path: scan }]),
    { code: "ERR_OPENCODE_PDF_NO_TEXT", deliveryOutcome: "not-sent" });
  assert.equal(posts.length, 1);
});

test("recovery repeats a concurrent preflight on the new server before reserving the POST", { timeout: 5_000 }, async t => {
  const firstThread = "ses_followup";
  const secondThread = "ses_other";
  const firstRead = Promise.withResolvers();
  const secondRead = Promise.withResolvers();
  const releaseFirstRead = Promise.withResolvers();
  const startedRecovery = Promise.withResolvers();
  const releaseRecovery = Promise.withResolvers();
  const pendingOldPost = Promise.withResolvers();
  const seedComplete = Promise.withResolvers();
  void pendingOldPost.promise.catch(() => {});
  const oldLifetime = new AbortController();
  const readTimeouts = [];
  const posts = [];
  const newReads = [];
  let seeded = false;
  let reconnecting;

  t.mock.method(AbortSignal, "timeout", () => {
    const controller = new AbortController();
    readTimeouts.push(controller);
    return controller.signal;
  });

  const oldConnection = { lifetime: oldLifetime.signal, async request(route, { body, signal } = {}) {
    if (!body && isSessionRead(route)) return sessionInfo(route);
    if (route === "/global/event") return emptyFeed();
    if (route === `/session/${firstThread}/message?limit=1`) {
      if (!seeded) return [];
      firstRead.resolve();
      return releaseFirstRead.promise;
    }
    if (route === `/session/${secondThread}/message?limit=1`) {
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        secondRead.resolve();
      });
    }
    if (route === `/session/${firstThread}/message`) {
      posts.push(["old", firstThread]);
      if (seeded) return pendingOldPost.promise;
      seeded = true;
      return Response.json(assistant(firstThread, body.messageID, "", "MessageAbortedError"));
    }
    throw new Error(`Unexpected old route ${route}`);
  } };
  const replacement = { lifetime: new AbortController().signal, async request(route, { body } = {}) {
    if (!body && isSessionRead(route)) return sessionInfo(route);
    if (route === "/global/event") return emptyFeed();
    const [, , thread] = route.split("/");
    if (route.endsWith("?limit=1")) {
      newReads.push(thread);
      return [];
    }
    posts.push(["new", thread]);
    return Response.json(assistant(thread, body.messageID, thread));
  } };
  let current = oldConnection;
  const provider = providerFor({
    connect: () => reconnecting ?? current,
    ownsConnection: connection => !reconnecting && current === connection,
    reconnect(previous) {
      assert.equal(previous, oldConnection);
      reconnecting = releaseRecovery.promise.then(() => {
        oldLifetime.abort();
        pendingOldPost.reject(new Error("Old process stopped"));
        current = replacement;
        return replacement;
      }).finally(() => { reconnecting = null; });
      startedRecovery.resolve();
      return reconnecting;
    },
  }, {
    complete: async (item, terminal) => { if (item.id === "seed") seedComplete.resolve(terminal); },
  });
  await provider.launchTurn(run("seed", firstThread), "seed");
  assert.equal((await seedComplete.promise).status, "aborted");
  await nextEventLoopTurn();
  const first = provider.launchTurn(run("first", firstThread), "one");
  void first.catch(() => {});
  await firstRead.promise;
  const second = provider.launchTurn(run("second", secondThread), "two");
  const results = Promise.allSettled([first, second]);
  await secondRead.promise;

  releaseFirstRead.resolve([]);
  readTimeouts.at(-1).abort(new Error("Idle read timed out"));
  await startedRecovery.promise;
  await nextEventLoopTurn();
  const postsWhileStopping = posts.slice(1);
  releaseRecovery.resolve();

  assert.deepEqual((await results).map(item => item.status), ["fulfilled", "fulfilled"]);
  assert.deepEqual(postsWhileStopping, []);
  assert.deepEqual(newReads.sort(), [firstThread, secondThread].sort());
  assert.deepEqual(posts.map(item => item.join(":")).sort(), [
    `old:${firstThread}`, `new:${firstThread}`, `new:${secondThread}`,
  ].sort());
});

test("a failed catalog read from a replaced generation repeats only preflight", async () => {
  const thread = "ses_updated_catalog";
  const readingOldModel = Promise.withResolvers();
  const oldModel = Promise.withResolvers();
  const posts = [];
  const connection = id => ({
    id, lifetime: new AbortController().signal,
    async request(route, { body } = {}) {
      if (!body && isSessionRead(route)) return sessionInfo(route);
      if (route === "/global/event") return emptyFeed();
      if (route.endsWith("?limit=1")) return [];
      posts.push({ id, model: body.model });
      return Response.json(assistant(thread, body.messageID, "updated catalog"));
    },
  });
  const previous = connection("previous"), replacement = connection("replacement");
  let current = previous;
  const provider = providerFor({
    connect: () => current,
    ownsConnection: candidate => current === candidate,
  }, { resolveModel(candidate) {
    if (candidate === previous) {
      readingOldModel.resolve();
      return oldModel.promise;
    }
    return { providerID: "anthropic", modelID: "claude-new", label: "New Claude" };
  } });
  const launch = provider.launchTurn(run("catalog", thread), "one");
  await readingOldModel.promise;
  current = replacement;
  oldModel.reject(new Error("Old catalog server went away"));
  await launch;
  assert.deepEqual(posts, [{ id: "replacement", model: { providerID: "anthropic", modelID: "claude-new" } }]);
});

test("a session bound to another directory cannot receive a provider POST", async () => {
  const thread = "ses_other_directory";
  const connection = { lifetime: new AbortController().signal, async request(route, options) {
    assert.equal(route, `/session/${thread}`);
    assert.equal(options.directory, "fixture");
    return { id: thread, directory: "other-fixture" };
  } };
  const provider = providerFor({ connect: () => connection, ownsConnection: candidate => candidate === connection });
  await assert.rejects(provider.launchTurn(run("directory", thread), "one"), /папка сессии OpenCode не совпадает/u);
});

test("shutdown during the reserved turn's save prevents dispatch", async () => {
  const saveStarted = Promise.withResolvers();
  const releaseSave = Promise.withResolvers();
  const thread = "ses_stopping";
  let stopping = false;
  let posts = 0;
  const connection = { lifetime: new AbortController().signal, async request(route, { method, body } = {}) {
    if (!body && isSessionRead(route)) return sessionInfo(route);
    if (route.endsWith("?limit=1")) return [];
    if (route === "/global/event") return emptyFeed();
    if (method === "POST") {
      posts += 1;
      return Response.json(assistant(thread, body.messageID, "unexpected send"));
    }
    throw new Error(`Unexpected route ${route}`);
  } };
  const provider = providerFor({
    connect: () => connection,
    ownsConnection: candidate => candidate === connection && !stopping,
  }, { saveState: () => { saveStarted.resolve(); return releaseSave.promise; } });
  const launch = provider.launchTurn(run("stopping", thread), "one");
  const refused = assert.rejects(launch, /connection is stopping/iu);
  await saveStarted.promise;
  stopping = true;
  releaseSave.resolve();
  await refused;
  assert.equal(posts, 0);
});

for (const mode of ["foreign only", "exact and foreign", "exact only", "absent", "malformed page"]) {
  test(`a lost terminal reply with ${mode} reconciles only the exact assistant message`, async () => {
    const thread = "ses_expected";
    const done = [];
    let turn;
    let posts = 0;
    const connection = { lifetime: new AbortController().signal, async request(route, { method, body } = {}) {
      if (!body && isSessionRead(route)) return sessionInfo(route);
      if (route.endsWith("?limit=1")) return [];
      if (route === "/global/event") return emptyFeed();
      if (method === "POST") {
        posts += 1;
        turn = body.messageID;
        throw new Error("Lost terminal reply");
      }
      if (route.endsWith("?limit=32")) {
        const exact = assistant(thread, turn, "exact");
        const foreign = [
          assistant("ses_wrong", turn, "wrong session"),
          { ...exact, info: { ...exact.info, role: "user" } },
          assistant(thread, "different-turn", "wrong turn"),
        ];
        return ({
          "foreign only": foreign,
          "exact and foreign": [exact, ...foreign],
          "exact only": [exact],
          absent: [],
          "malformed page": {},
        })[mode];
      }
      if (route === "/session/status") return {};
      throw new Error(`Unexpected route ${route}`);
    } };
    const provider = providerFor({
      connect: () => connection,
      ownsConnection: candidate => candidate === connection,
    }, { complete: async (_run, terminal) => done.push(terminal) });
    const item = run(mode, thread);
    const launch = provider.launchTurn(item, "one");
    const hasExact = mode.startsWith("exact");
    if (hasExact) await launch;
    else await assert.rejects(launch, { deliveryOutcome: "unknown" });
    await nextEventLoopTurn();
    const activity = await provider.readTaskActivity(item);
    assert.equal(activity.state, hasExact ? "inactive" : "active");
    assert.deepEqual(done.map(item => item.answer), hasExact ? ["exact"] : []);
    if (!hasExact) {
      await assert.rejects(provider.launchTurn(run("next", thread), "next"), /already has a managed turn/iu);
    }
    assert.equal(posts, 1);
  });
}

function v2DeliveryFixture({ losePromptResponse = false, onRequest, separateTerminals = false } = {}) {
  const threadId = "ses_v2_delivery";
  const target = { provider: "opencode", threadId, streamId: "stream", projectRoot: "fixture" };
  const route = "/api/session/" + threadId;
  const posts = [];
  let terminal = Promise.withResolvers();
  let original, visible = false, ended = false, external = false;
  const connection = { v2: true, lifetime: new AbortController().signal, assertHubPlugin: async () => {},
    async request(endpoint, { method, body, directory } = {}) {
      onRequest?.(endpoint, { method, body, directory });
      if (endpoint === route) return { data: { id: threadId, location: { directory: "fixture" } } };
      if (endpoint === "/api/session/active") return { data: external || (visible && !ended) ? { [threadId]: { type: "running" } } : {} };
      if (endpoint === route + "/inbox") return { data: [] };
      if (/\/(?:instructions\/entries\/agent-hub|model|agent)$/u.test(endpoint)) return {};
      if (endpoint.endsWith("/wait")) return terminal.promise;
      if (endpoint === route + "/prompt" && method === "POST") {
        if (ended && separateTerminals) {
          terminal = Promise.withResolvers();
          ended = false;
        }
        posts.push(body);
        original = { id: body.id, sessionID: threadId, type: "user", time: { created: 1 } };
        if (losePromptResponse) throw new Error("Response lost before native projection");
        visible = true;
        return { data: original };
      }
      if (endpoint.startsWith(route + "/message/")) {
        if (visible && endpoint === route + "/message/" + original.id) return { data: original };
        throw Object.assign(new Error("Native message unavailable"), { status: 404 });
      }
      if (endpoint === route + "/message") {
        if (!visible) return { data: [] };
        return { data: ended ? [
          { type: "idle", outcome: "succeeded" },
          { id: "msg_exact_final", type: "assistant", content: [{ type: "text", text: "Exact final" }] },
          original,
        ] : [original] };
      }
      assert.fail("Unexpected native route " + endpoint);
    },
  };
  const completed = [];
  const server = { connect: () => connection, ownsConnection: value => value === connection,
    assertDirectory: async directory => directory };
  return {
    target, posts, completed, server,
    makeProvider: ({ beforeComplete, ...overrides } = {}) => providerFor(server, {
      server, ...overrides,
      complete: async (_run, outcome) => {
        await beforeComplete?.(outcome, _run);
        completed.push(outcome);
      },
    }),
    publishTerminal() { visible = true; ended = true; terminal.resolve(); },
    setExternalActivity(value) { external = value; },
  };
}

test("OpenCode Start grants only the issued checkout for the exact turn", async () => {
  const checkout = path.resolve("fixture-task");
  const sibling = checkout + "-foreign";
  const requests = [];
  let verifyOwner = true;
  let checkedOut = 0;
  let fixture;
  fixture = v2DeliveryFixture({ separateTerminals: true, onRequest(endpoint, request) {
    requests.push({ endpoint, ...request });
    if (endpoint.endsWith("/prompt")) {
      const allowed = root => fixture.server.mayUseClaimedWorktree(fixture.target.threadId, [root]);
      assert.equal(allowed(checkout), fixture.posts.length === 0);
      assert.equal(allowed(sibling), false);
      if (fixture.posts.length === 0) {
        verifyOwner = false;
        assert.equal(allowed(checkout), false);
        verifyOwner = true;
      }
    }
  } });
  const provider = fixture.makeProvider({
    resolveSystemInstructions: async () => "Permanent instructions",
    readTaskStartProjectRoot: async () => { checkedOut += 1; return checkout; },
    assertTaskStartOwner() {
      if (!verifyOwner) throw new Error("Task ownership changed");
    },
  });
  const { threadId } = fixture.target;
  const first = { ...run("start", threadId), openCodeTaskStart: { projectRoot: checkout } };
  await provider.launchTurn(first, "Start Task");
  fixture.publishTerminal();
  await nextEventLoopTurn();
  assert.equal((await provider.readTaskActivity(fixture.target)).state, "inactive");

  await provider.launchTurn(run("ordinary", threadId), "Normal chat");
  fixture.publishTerminal();
  await nextEventLoopTurn();
  assert.equal(checkedOut, 1);
  assert.equal(fixture.posts.length, 2);
  assert.deepEqual(requests.filter(request => request.endpoint.endsWith("/prompt")).map(request => request.directory),
    ["fixture", "fixture"]);
  const instructions = requests.filter(request => request.endpoint.endsWith("/instructions/entries/agent-hub"));
  assert.ok(instructions[0].body.value.includes(JSON.stringify(checkout)));
  assert.equal(instructions[1].body.value, "Permanent instructions");
});

test("OpenCode Start changes no native input when ownership is revoked during preflight", async () => {
  let revoked = false;
  const fixture = v2DeliveryFixture({ onRequest(endpoint) {
    if (endpoint.endsWith("/agent")) revoked = true;
  } });
  const provider = fixture.makeProvider({
    readTaskStartProjectRoot: async () => path.resolve("fixture-task"),
    assertTaskStartOwner() {
      if (revoked) throw new Error("Task ownership changed");
    },
  });
  const first = { ...run("start", fixture.target.threadId), openCodeTaskStart: {} };
  await assert.rejects(() => provider.launchTurn(first, "Start Task"), { deliveryOutcome: "not-sent" });
  assert.equal(fixture.posts.length, 0);
});

test("V2 reconciles a late original after losing the prompt response without a second POST", async t => {
  const fixture = v2DeliveryFixture({ losePromptResponse: true });
  const provider = fixture.makeProvider();
  const subject = { ...run("lost-original", fixture.target.threadId), ...fixture.target };
  t.after(() => fixture.publishTerminal());
  await assert.rejects(provider.launchTurn(subject, "Same input"), { deliveryOutcome: "unknown" });
  assert.equal(fixture.posts.length, 1);
  assert.equal(await provider.findTurnByClientMessage(fixture.target, subject.clientUserMessageId), null);
  fixture.publishTerminal();
  const exact = { id: subject.turnId };
  assert.deepEqual(await provider.findTurnByClientMessage(fixture.target, subject.clientUserMessageId), exact);
  const reopened = fixture.makeProvider();
  assert.deepEqual(await reopened.findTurnByClientMessage(fixture.target, subject.clientUserMessageId), exact);
  assert.equal(await reopened.findTurnByClientMessage(fixture.target, "foreign-id"), null);
  const adopted = { ...subject };
  assert.equal(reopened.shouldObserveRun(adopted), true);
  assert.deepEqual(await reopened.readRunSnapshot(adopted), {
    turnId: subject.turnId, completed: true, status: "completed", answer: "Exact final", responseItemId: "msg_exact_final",
    activityGroups: [], responseAnnotationReferences: [],
  });
  assert.equal(reopened.shouldObserveRun({ ...adopted, clientUserMessageId: "foreign-id" }), false);
  assert.deepEqual(fixture.completed, [{ status: "completed", answer: "Exact final", responseItemId: "msg_exact_final",
    activityGroups: [], responseAnnotationReferences: [] }]);
  assert.equal((await provider.readTaskActivity(fixture.target)).state, "inactive");
  assert.equal(fixture.posts.length, 1);
});

test("OpenCode proves an exact lost steer receipt from its running turn inbox", async t => {
  const fixture = v2DeliveryFixture();
  const connection = fixture.server.connect();
  const request = connection.request;
  const inbox = [];
  connection.request = async (endpoint, options) => {
    if (endpoint.endsWith("/prompt") && options.body?.resume === false) {
      inbox.push({ id: options.body.id, sessionID: fixture.target.threadId });
      throw new Error("Native inbox receipt was lost");
    }
    if (endpoint.endsWith("/inbox")) return { data: inbox };
    return request(endpoint, options);
  };
  const provider = fixture.makeProvider();
  const subject = { ...run("original", fixture.target.threadId), ...fixture.target };
  t.after(() => fixture.publishTerminal());
  await provider.launchTurn(subject, "Original");
  const target = { ...fixture.target, manualOpenCodeSteer: true,
    steerTargetRunId: subject.id, steerTargetTurnId: subject.turnId };
  const sent = await provider.steerTurn({ run: subject, target, input: "Follow-up", clientUserMessageId: "original-steer" });
  assert.equal(sent.steerPending, true);
  assert.equal(sent.providerInboxAccepted, false);
  assert.equal(await provider.findTurnByClientMessage(target, "foreign-steer"), null);
  assert.deepEqual(await provider.findTurnByClientMessage(target, "original-steer"), {
    steerPending: true, providerInboxAccepted: true, nativeMessageId: sent.nativeMessageId,
  });
  assert.deepEqual(inbox.map(item => item.id), [sent.nativeMessageId],
    "readback must not submit the clarification again");
});

test("definitely refused V2 attachment steer retains its input outside reconciliation", async t => {
  const { DeferredInputController } = await import("../../../src/application/deferred-input-controller.mjs");
  const fixture = v2DeliveryFixture();
  const provider = fixture.makeProvider();
  const subject = { ...run("original", fixture.target.threadId), ...fixture.target };
  t.after(() => fixture.publishTerminal());
  await provider.launchTurn(subject, "Original");
  const input = [{ type: "localFile", path: "unavailable.fixture.pdf" }];
  const item = { ...fixture.target, id: "queued", conflictKind: "message-steer", clientUserMessageId: "followup",
    input, createdAt: new Date().toISOString() };
  const pendingInputs = new Map(), queuedInputs = new Map([[item.id, item]]);
  const states = [];
  const controller = new DeferredInputController({
    pendingInputs, queuedInputs, occupancy: async () => ({ occupied: true, run: subject }),
    isBlocked: async () => true, persist: async () => {}, updateMessage: async () => {},
    pendingKeyboard: () => [], notifyReturned: async () => {},
    onStateChange: (_item, state) => states.push(state),
    steer: () => provider.steerTurn({ run: subject, target: fixture.target, input, clientUserMessageId: item.clientUserMessageId }),
    start: async () => assert.fail("a rejected attachment must not start another turn"),
  });
  t.after(() => controller.stop());
  await controller.process(item.id);
  assert.equal(fixture.posts.length, 1);
  assert.equal(states.at(-1), "pending");
  assert.equal(pendingInputs.get(item.id)?.input, input);
  assert.equal(queuedInputs.has(item.id), false);
  assert.equal(item.lastErrorCode, "ERR_OPENCODE_DOCUMENT_READ");
  assert.equal(item.waitReason, undefined);
  assert.equal(item.laneReleased, true);
});

test("a manual OpenCode steer confirms cancellation only after its exact inbox was observed", async t => {
  for (const transferWins of [false, true]) await t.test(transferWins ? "delivery wins" : "inbox cancellation wins", async () => {
    const threadId = "ses_terminal_steer";
    const route = `/api/session/${threadId}`;
    const target = { provider: "opencode", threadId, projectRoot: "fixture", manualOpenCodeSteer: true,
      steerTargetTurnId: "msg_original", steerTargetRunId: "original-run" };
    const original = { id: target.steerTargetTurnId, type: "user" };
    const idle = { type: "idle", outcome: "interrupted" };
    let nativeId, waiting = false, delivered = false;
    const deletions = [];
    const user = () => ({ id: nativeId, type: "user", metadata: { agentHubTurnId: original.id } });
    const connection = { v2: true, async request(endpoint, { method } = {}) {
      if (endpoint === route) return { data: { id: threadId, location: { directory: "fixture" } } };
      if (endpoint === `${route}/message`) return { data: delivered ? [idle, user(), original] : [idle, original] };
      if (endpoint.startsWith(`${route}/message/`)) {
        nativeId = endpoint.split("/").at(-1);
        if (delivered) return { data: user() };
        throw Object.assign(new Error("Not in history"), { status: 404 });
      }
      if (endpoint === `${route}/inbox`) return { data: waiting ? [{ id: nativeId }] : [] };
      assert.equal(method, "DELETE");
      assert.equal(endpoint, `${route}/inbox/${nativeId}`);
      deletions.push(nativeId);
      waiting = false;
      delivered = transferWins;
    } };
    const provider = providerFor({ connect: () => connection, ownsConnection: value => value === connection });
    const read = binding => provider.findTurnByClientMessage(binding, "queued-steer");
    assert.equal(await read(target), null);
    assert.deepEqual(deletions, []);
    waiting = true;
    assert.deepEqual(await read(target), { steerPending: true, providerInboxAccepted: true, nativeMessageId: nativeId });
    assert.deepEqual(deletions, [], "the owner persists this inbox evidence before deleting");
    assert.deepEqual(await read({ ...target, nativeSteerMessageId: nativeId, nativeSteerInboxAccepted: true }),
      transferWins ? { id: original.id, nativeMessageId: nativeId } : { steerRejected: true });
    assert.deepEqual(deletions, [nativeId]);
  });
});

test("a busy late V2 terminal retries the retained payload once for parallel readback", async t => {
  const fixture = v2DeliveryFixture({ losePromptResponse: true });
  const secondStarted = Promise.withResolvers();
  const allowCommit = Promise.withResolvers();
  let attempts = 0;
  let retained;
  const provider = fixture.makeProvider({
    beforeComplete: async outcome => {
      attempts += 1;
      if (attempts === 1) {
        retained = outcome;
        throw Object.assign(new Error("Busy before terminal write"), { code: "SQLITE_BUSY" });
      }
      assert.equal(outcome, retained);
      secondStarted.resolve();
      await allowCommit.promise;
    },
  });
  const subject = { ...run("lost-original-terminal-write", fixture.target.threadId), ...fixture.target };
  t.after(() => { fixture.publishTerminal(); allowCommit.resolve(); });
  await assert.rejects(provider.launchTurn(subject, "Same input"), { deliveryOutcome: "unknown" });
  fixture.publishTerminal();
  const read = () => provider.findTurnByClientMessage(fixture.target, subject.clientUserMessageId);
  await assert.rejects(read(), { code: "SQLITE_BUSY" });
  assert.equal((await provider.readTaskActivity(fixture.target)).state, "active");
  const parallel = Promise.all([read(), read(), read()]);
  await secondStarted.promise;
  assert.equal(fixture.completed.length, 0);
  assert.equal(fixture.posts.length, 1);
  allowCommit.resolve();
  assert.deepEqual(await parallel, Array.from({ length: 3 }, () => ({ id: subject.turnId })));
  assert.equal(attempts, 2);
  assert.equal(fixture.completed.length, 1);
  assert.equal((await provider.readTaskActivity(fixture.target)).state, "inactive");
});

test("replacing OpenCode credentials does not strand a confirmed V2 terminal", async t => {
  const fixture = v2DeliveryFixture();
  const original = fixture.server.connect();
  const replacement = { ...original };
  let owner = original, attempts = 0, rotations = 0;
  Object.assign(fixture.server, {
    connect: () => owner, ownsConnection: value => value === owner,
    providers: async () => [{ id: "openai", available: true, connected: true }],
    budgets: { withBudgets: async providers => providers },
    changeCredential: async connection => {
      assert.equal(connection, original);
      owner = replacement;
      rotations += 1;
    },
  });
  const held = Promise.withResolvers(), entered = Promise.withResolvers(), retried = Promise.withResolvers();
  const provider = fixture.makeProvider({
    beforeComplete: async () => {
      attempts += 1;
      if (attempts === 1) {
        entered.resolve();
        await held.promise;
        throw Object.assign(new Error("Busy before terminal write"), { code: "SQLITE_BUSY" });
      }
      retried.resolve();
    },
  });
  t.after(() => held.resolve());
  const subject = { ...run("rotated-terminal-write", fixture.target.threadId), ...fixture.target };
  await provider.launchTurn(subject, "Same input");
  fixture.publishTerminal();
  await entered.promise;
  await provider.credentials({ operation: "save", provider: "openai", key: "replacement-fixture" });
  assert.equal(rotations, 1);
  original.request = () => assert.fail("confirmed terminal must not read its retired connection");
  held.resolve();
  const timeout = setTimeout(() => retried.reject(new Error("terminal was not retried")), 3_000);
  try { await retried.promise; } finally { clearTimeout(timeout); }
  await nextEventLoopTurn();
  assert.equal(fixture.posts.length, 1);
  assert.equal(attempts, 2);
  assert.equal(fixture.completed.length, 1);
  assert.equal((await provider.readTaskActivity(fixture.target)).state, "inactive");
});

test("a released OpenCode slot reads external activity while its exact terminal writer finishes", {
  timeout: 5000,
}, async t => {
  const fixture = v2DeliveryFixture();
  const old = { ...run("original-completing", fixture.target.threadId), ...fixture.target };
  const next = { ...run("successor", fixture.target.threadId), ...fixture.target };
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), retried = Promise.withResolvers();
  const enteredNext = Promise.withResolvers(), releaseNext = Promise.withResolvers();
  let attempts = 0;
  let previousOutcome;
  const provider = fixture.makeProvider({
    beforeComplete: async (outcome, owner) => {
      if (owner === next) {
        enteredNext.resolve();
        await releaseNext.promise;
      } else if (++attempts === 1) {
        assert.equal(owner, old);
        previousOutcome = outcome;
        entered.resolve();
        await release.promise;
        throw Object.assign(new Error("Busy after admission release"), { code: "SQLITE_BUSY" });
      } else {
        assert.equal(owner, old);
        assert.equal(outcome, previousOutcome);
        retried.resolve();
      }
    },
  });
  t.after(() => { release.resolve(); releaseNext.resolve(); });
  await provider.launchTurn(old, "Original");
  fixture.publishTerminal();
  await entered.promise;
  assert.equal((await provider.readTaskActivity(fixture.target)).state, "active");
  old.admissionSlotReleased = true;
  await assert.rejects(provider.launchTurn(next, "Successor"), /already has a managed turn/iu);
  assert.equal(fixture.posts.length, 1);

  old.completionPrepared = true;
  fixture.setExternalActivity(true);
  const observed = [];
  const activity = () => provider.readTaskActivity(fixture.target, {
    admissionTrace: async (stage, operation, metadata) => {
      const result = await operation();
      observed.push({ stage, ...metadata(result) });
      return result;
    },
  });
  assert.deepEqual(await activity(), { state: "active" });
  assert.deepEqual(observed, [{ stage: "opencode-native-activity", state: "active" }]);
  assert.equal(fixture.posts.length, 1);

  fixture.setExternalActivity(false);
  assert.deepEqual(await activity(), { state: "inactive" });
  await provider.launchTurn(next, "Successor");
  await enteredNext.promise;
  release.resolve();
  await retried.promise;
  await nextEventLoopTurn();
  assert.equal(fixture.completed.length, 1);
  assert.equal((await provider.readTaskActivity(fixture.target)).turnId, next.turnId);
  releaseNext.resolve();
  await nextEventLoopTurn();
  assert.equal(fixture.completed.length, 2);
  assert.equal(attempts, 2);
  assert.deepEqual(fixture.posts.map(post => post.id), [old.turnId, next.turnId]);
});
