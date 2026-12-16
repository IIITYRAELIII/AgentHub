import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { execFileSync } from "node:child_process";
import { parse } from "acorn";
import { createDesktopTaskHistoryFactory } from "../../src/interfaces/desktop/desktop-task-history.mjs";
import { messageInputWithAttachments } from "../../src/domain/attachment-files.mjs";

// Execute the actual shared owners without a browser, layout or provider.
const baseline = process.env.AGENT_HUB_TEST_REPLY_BASELINE;
if (baseline && !/^[0-9a-f]{40}$/u.test(baseline)) throw new Error("Exact baseline OID required");
const asset = file => baseline ? execFileSync("git", ["show", `${baseline}:AgentHub/assets/web-app/${file}`], { encoding: "utf8" })
  : readFile(new URL(`../../assets/web-app/${file}`, import.meta.url), "utf8");
const app = await asset("app.js");
const client = await asset("hub-client.js");
const ast = parse(app, { ecmaVersion: "latest" });
function appFunction(name) {
  const node = ast.body.find(n => n.type === "FunctionDeclaration" && n.id.name === name);
  if (!node) throw new Error(`Missing production owner ${name}`);
  return app.slice(node.start, node.end);
}
const clientAst = parse(client, { ecmaVersion: "latest", sourceType: "module" });
function nodes(node) {
  if (!node || typeof node !== "object") return [];
  return [node, ...Object.values(node).flatMap(value => Array.isArray(value) ? value.flatMap(nodes) : nodes(value))];
}
function clientHandler(event) {
  const node = nodes(clientAst).find(n => n.type === "ExpressionStatement" && n.expression.callee?.object?.name === "agentHub"
    && n.expression.callee?.property?.name === "on" && n.expression.arguments[0]?.value === event);
  if (!node) throw new Error(`Missing production route ${event}`);
  return client.slice(node.start, node.end);
}
function clientFunction(name) {
  const node = nodes(clientAst).find(n => n.type === "FunctionDeclaration" && n.id.name === name);
  if (!node) throw new Error(`Missing production command owner ${name}`);
  return client.slice(node.start, node.end);
}
const modules = await Promise.all(["messages/disclosure.js", "messages/reply.js", "messages/lifecycle.js",
  "messages/composer-draft-reconciliation.js"].map(file => readFile(new URL(`../../assets/web-app/${file}`, import.meta.url), "utf8")));
const scope = { workspaceId: "workspace", streamId: "stream" };
const original = role => ({ ...scope, provider: "codex", threadId: "thread", turnId: "old-turn", itemId: `${role}-item`, role,
  ...(role === "user" ? { clientUserMessageId: "confirmed-command", providerAccepted: true } : {}), text: "Exact original body" });
const plain = value => JSON.parse(JSON.stringify(value));
function runtime() {
  const context = vm.createContext({ window: {}, crypto: webcrypto, TextEncoder, console, performance, setTimeout });
  for (const code of modules) vm.runInContext(code, context);
  context.AgentHubMessageDisclosure = context.window.AgentHubMessageDisclosure;
  context.MessageReply = context.window.AgentHubMessageReply;
  return context;
}
test("production Stream details supplies canonical Workspace identity to source proof", async () => {
  const code = await readFile(new URL("../../src/composition/desktop-shell-composition.mjs", import.meta.url), "utf8");
  const binding = nodes(parse(code, { ecmaVersion: "latest", sourceType: "module" }))
    .find(n => n.type === "VariableDeclarator" && n.id.name === "streamDetails");
  let archived = false;
  const context = vm.createContext({ workspaceCatalogStore: { stream: () => ({ workspaceId: scope.workspaceId, name: "Stream", ordinal: 1 }),
    workspace: () => ({ id: scope.workspaceId, name: "Workspace", archivedAtMs: archived ? 1 : null }) } });
  const details = vm.runInContext(`(${code.slice(binding.init.start, binding.init.end)})`, context);
  assert.equal(details(scope.streamId).workspaceId, scope.workspaceId);
  archived = true; assert.equal(details(scope.streamId), null);
});
test("actual Reply navigation proves native/rollout aliases without changing saved identity, including rotated Thread", async () => {
  for (const direction of ["direct", "native-rollout", "rollout-native"]) for (const failure of [null, "hash", "wrong-turn", "wrong-thread", "duplicate", "stale", "unproven"]) {
    const c = runtime(), R = c.MessageReply, D = c.AgentHubMessageDisclosure;
    const native = "msg_native", rollout = "old-turn:rollout-agent:final";
    const savedId = direction === "rollout-native" ? rollout : native;
    const itemId = direction === "native-rollout" ? rollout : native;
    const message = { ...original("agent"), itemId: savedId, phase: "final_answer" };
    const reply = await R.capture(message, scope), saved = JSON.stringify(reply);
    const source = failure === "hash" ? { ...reply.source, contentHash: `sha256:${"f".repeat(64)}` } : reply.source;
    const retained = { ...message, itemId };
    const api = historyApi(retained, { rotated: true, nativeText: failure === "unproven" ? undefined : message.text, turnPatch: {
      active: false, ...(failure === "wrong-turn" ? { id: "wrong" } : {}),
      ...(failure === "wrong-thread" ? { threadId: "wrong" } : {}),
      ...(failure === "duplicate" ? { messages: [retained, retained] } : {}),
    } });
    let loaded = [], handler, focused = 0, reads = 0, alive = true;
    const surface = { dataset: {}, classList: { add() {}, remove() {} }, getAttribute: () => null,
      removeAttribute() {}, focus() { focused++; }, scrollIntoView() {} };
    const article = { isConnected: true };
    Object.assign(c, { currentTask: () => ({ ...scope, threadId: "new-active-thread" }), selectedTaskId: "task",
      navigationIntents: { capture: () => 1, current: () => alive }, agentHub: { on: (_name, fn) => { handler = fn; } },
      control: async (_action, params) => {
        if (params.annotationSource) { reads++; const result = await api(params); if (failure === "stale") alive = false; return result; }
        if (failure === "stale" && direction === "direct") alive = false;
        return { streamId: scope.streamId, focusedItem: { id: failure === "wrong-turn" ? "wrong" : "old-turn",
          provider: "codex", threadId: failure === "wrong-thread" ? "wrong" : "thread",
          messages: failure === "duplicate" ? [retained, retained] : [retained] } };
      }, historyMessages: history => history.items[0].messages,
      focusedHistoryWindowByTask: { set: (_id, value) => { loaded = value.messages; } }, historyByTask: new Map(),
      displayedHistory: () => loaded, renderTaskMessages() {},
      sourceMessageProjection: locator => D.responseAnnotationSourceProjection(loaded, locator),
      renderedCitationArticle: projection => projection ? article : null,
      materializeDeferredCitationSource() {}, responseAnnotationSourceSurface: () => surface, revealResponseCitationSource() {},
      responseAnnotationSourceMessageKey: D.responseAnnotationSourceMessageKey,
      responseAnnotationSourceIdentity: D.responseAnnotationSourceIdentity,
      responseAnnotationSourceContent: D.responseAnnotationSourceContent, responseAnnotationSha256: D.responseAnnotationSha256,
      emit: (event, payload) => {
        if (event === "history:open-annotation-turn") return handler(payload);
        assert.equal(event, "history:annotation-source");
        c.control("task-history", { provider: source.provider, threadId: source.threadId, streamId: scope.streamId,
          annotationSource: source }).then(result => payload.resolve(result.annotationSource), payload.reject);
      } });
    c.window.setTimeout = () => {};
    vm.runInContext(clientHandler("history:open-annotation-turn"), c);
    vm.runInContext(appFunction("resolveRetainedCitationItem") + "\n" + appFunction("focusWholeMessageSource"), c);
    const result = await c.focusWholeMessageSource(source, { current: () => alive, streamId: scope.streamId });
    const success = failure === null || (failure === "unproven" && direction === "direct");
    assert.equal(Boolean(result), success, `${direction}/${failure}`);
    assert.equal(focused, Number(success));
    if (direction === "direct" && failure === null) assert.equal(reads, 0);
    assert.equal(JSON.stringify(reply), saved);
  }
});
function historyApi(message, { receipt = null, onRead = () => {}, turnPatch = {}, nativeText, rotated = false } = {}) {
  const entry = { ...scope, provider: "codex", threadId: "thread", projectRoot: "synthetic", workspaceName: "Workspace" };
  const entries = rotated ? [entry, { ...entry, threadId: "new-active-thread" }] : [entry];
  const turn = () => ({ provider: "codex", threadId: "thread", id: "old-turn", status: "completed", completed: true,
    messages: [message], ...turnPatch });
  return createDesktopTaskHistoryFactory({ selection: { activeProvider: () => "codex", chatId: () => 1 },
    catalog: { entries: () => entries, threadsForStream: () => entries, streamDetails: () => scope },
    historyReader: { read: async () => ({ history: [turn()] }), readTurn: async query => { onRead(query); return turn(); },
      readCodexAnnotationSource: async () => nativeText },
    receipts: { forMessage: () => receipt }, runs: { forTask: () => null },
    historyMerger: { mergeCompleted: history => history, mergeActive: history => history }, responseBudget: { fit: value => value } });
}

test("retained user file/context/display source matches capture and both production send fences", async () => {
  for (const variant of ["txt", "txt-quote", "txt-reply", "stored-display", "receipt-display", "foreign-display"]) {
    const c = runtime(), R = c.MessageReply, L = c.AgentHubMessageLifecycle;
    const priorReply = await R.capture(original("agent"), scope);
    const request = "Visible source request";
    const annotations = variant === "txt-quote" ? [{ quote: "previous selection", annotation: "context comment" }]
      : variant === "txt-reply" ? [plain(priorReply)] : [];
    const submission = annotations.length ? L.responseAnnotationSubmission(request, annotations, "source-batch").text : request;
    const raw = messageInputWithAttachments(submission, ["C:/synthetic/source.txt"], [{ name: "source.txt", type: "text/plain" }])[0].text;
    const identity = { provider: "codex", threadId: "thread", clientUserMessageId: "confirmed-command" };
    const retained = { ...original("user"), text: raw };
    if (variant === "stored-display") retained.userDisplay = { ...identity, text: "Stored authoritative display" };
    const receipt = variant.includes("receipt") || variant === "foreign-display" ? {
      ...identity, ...(variant === "foreign-display" ? { clientUserMessageId: "foreign" } : {}),
      result: { providerAccepted: true, displayText: "Receipt authoritative display" },
    } : null;
    const api = historyApi(retained, { receipt });
    const view = await api({ provider: "codex", threadId: "thread", streamId: scope.streamId,
      focusTurnId: "old-turn", includeActive: false, refreshSource: false, limit: 1 });
    const visible = L.normalizedUserMessage({ ...retained, ...view.focusedItem.messages.find(m => m.role === "user") });
    assert.equal(visible.text, variant === "stored-display" ? "Stored authoritative display"
      : variant === "receipt-display" ? "Receipt authoritative display" : request);
    const reply = await R.capture(visible, scope);
    const proof = async source => (await api({ provider: "codex", threadId: "thread", streamId: scope.streamId,
      annotationSource: plain(source) })).annotationSource;
    const proven = await proof(reply.source);
    assert.equal(await R.verifySource(reply.source, proven, scope), true, variant);
    assert.equal(proven.text, visible.text, variant);
    assert.equal(proven.clientUserMessageId, retained.clientUserMessageId);
    for (const mismatch of [false, true]) {
      if (mismatch) {
        if (variant === "stored-display") retained.userDisplay.text = "different confirmed body";
        else if (variant === "receipt-display") receipt.result.displayText = "different confirmed body";
        else retained.text = messageInputWithAttachments("different confirmed body", ["C:/synthetic/source.txt"],
          [{ name: "source.txt", type: "text/plain" }])[0].text;
      }
      const draft = { text: "Reply request", annotations: [plain(reply)], attachments: [{ id: "reply.txt" }], taskReferences: [] };
      const h = sendHarness(c, draft, () => [visible], proof);
      assert.equal(await h.submit(), !mismatch, `${variant}/composer/${mismatch}`);
      assert.equal(h.effects.command, Number(!mismatch)); assert.equal(h.effects.cleared, Number(!mismatch));
      if (mismatch) assert.deepEqual(h.effects, { command: 0, cleared: 0, optimistic: 0, upload: 0, transfer: 0 });
      let commands = 0;
      Object.assign(c, { currentSendTaskOperation: () => true, reconciledMessages: () => [visible],
        control: async (action, params) => {
          if (action === "send-message") { commands++; return { accepted: true }; }
          return api(params);
        } });
      vm.runInContext(clientFunction("sendReplyCheckedCommand"), c);
      const sent = c.sendReplyCheckedCommand({ taskId: "task", annotations: [reply] }, { identity: { streamId: scope.streamId } }, { text: "Reply request" });
      if (mismatch) await assert.rejects(sent, error => error.agentHubMessagePreparationCancelled === true);
      else assert.equal((await sent).accepted, true);
      assert.equal(commands, Number(!mismatch), `${variant}/transport/${mismatch}`);
    }
  }
});
test("read-only source proof uses exact historical user turn/item and rejects foreign/ambiguous identity", async () => {
  const c = runtime(), R = c.MessageReply;
  for (const role of ["user", "agent"]) {
    const message = original(role), reply = await R.capture(message, scope), reads = [];
    const call = api => api({ provider: "codex", threadId: "thread", streamId: scope.streamId, annotationSource: plain(reply.source) });
    const result = await call(historyApi(message, { onRead: q => reads.push(q) }));
    assert.deepEqual(reads, [{ provider: "codex", threadId: "thread", turnId: "old-turn", requireUnique: true }]);
    assert.equal(await R.verifySource(reply.source, result.annotationSource, scope), true);
    for (const patch of [{ role: "tool" }, { itemId: "wrong" }, { intakeRejected: true, providerAccepted: false }].slice(0, role === "user" ? 3 : 2)) {
      assert.equal((await call(historyApi({ ...message, ...patch }))).annotationSource, null);
    }
    for (const turnPatch of [{ id: "wrong" }, { provider: "claude" }, { threadId: "foreign" }, { messages: [message, message] }]) {
      assert.equal((await call(historyApi(message, { turnPatch }))).annotationSource, null);
    }
    for (const source of [{ ...reply.source, streamId: "foreign" }, { ...reply.source, workspaceId: "foreign" }, { ...reply.source, provider: "claude" }]) {
      await assert.rejects(historyApi(message)({ provider: "codex", threadId: "thread", streamId: scope.streamId, annotationSource: source }));
    }
  }
});
test("legacy alias-only source requires a durable provider-accepted receipt", async () => {
  const c = runtime(), R = c.MessageReply;
  const sourceMessage = { ...original("user"), turnId: "", itemId: "" };
  const reply = await R.capture(sourceMessage, scope);
  for (const receipt of [null, { result: { accepted: false, pending: true } },
    { result: { providerAccepted: false, displayText: sourceMessage.text } },
    { result: { providerAccepted: true, displayText: sourceMessage.text } }]) {
    const boundReceipt = receipt && { provider: sourceMessage.provider, threadId: sourceMessage.threadId,
      clientUserMessageId: sourceMessage.clientUserMessageId, ...receipt };
    const result = await historyApi(sourceMessage, { receipt: boundReceipt })({ provider: "codex", threadId: "thread", streamId: scope.streamId,
      annotationSource: plain(reply.source) });
    assert.equal(await R.verifySource(reply.source, result.annotationSource, scope), receipt?.result.providerAccepted === true);
  }
});

function sendHarness(c, draft, readMessages, resolveSource) {
  const effects = { command: 0, cleared: 0, optimistic: 0, upload: 0, transfer: 0 }, notices = [];
  const task = { id: "task", ...scope };
  let revision = 1;
  const pending = new Map(), drafts = new Map([[task.id, draft]]);
  Object.assign(c, { state: { selectedId: task.id }, currentTask: () => task, currentPendingComposerRequest: () => pending.get(task.id),
    captureComposerTaskOperation: () => ({ taskId: task.id, revision }), composerTaskOperationCurrent: owner => owner.revision === revision,
    selectedResponseAnnotationSourceMessages: readMessages,
    sourceMessageProjection: source => c.window.AgentHubMessageDisclosure.responseAnnotationSourceProjection(readMessages(), source),
    currentAnnotationPreview: () => null, currentAttachmentPreviews: () => [],
    showToast: value => notices.push(value), replyController: { render() {} }, document: { querySelector() { return {}; } },
    composerInput: { value: draft.text }, retryComposerRequests: new Map(), pendingComposerRequests: pending, drafts,
    composerDraftReconciliation: { revision: () => revision },
    advanceComposerAsyncOperationFence() { effects.cleared++; }, setAttachments() {}, setTaskReferences() {}, setAnnotations() {},
    autosizeComposer() {}, updateSendState() {}, saveDraft() {}, MessageView: { composerFollowUpMode: () => "queue" },
    emit: (event, payload) => {
      if (event === "history:annotation-source") { Promise.resolve().then(() => resolveSource(payload.source)).then(payload.resolve, payload.reject); return; }
      assert.equal(event, "message:send"); effects.command++;
      // Upload/queue/optimistic projection are downstream of this single intent.
      effects.upload += payload.attachments.length; effects.transfer += Boolean(payload.composerTransfer); effects.optimistic++;
    } });
  vm.runInContext(`{ const replySendPreparations = new Set();\n${appFunction("sendComposerRequest")}\n${appFunction("commitComposerRequest")}\nglobalThis.sendComposerRequest = sendComposerRequest; }`, c);
  return { effects, notices, drafts, edit: () => revision++, submit: () => c.sendComposerRequest({ rawText: c.composerInput.value,
    annotations: draft.annotations, attachments: draft.attachments, taskReferences: draft.taskReferences, composerTransfer: draft.composerTransfer,
    clearComposer: true, restoreOnReject: true }) };
}
test("actual action row omits pending/rejected Reply and preserves other actions", () => {
  const c = runtime();
  Object.assign(c, { messageActionButton: value => value, MessageView: { messageCopyRequest: () => ({ text: "copy" }) },
    el: (_tag, _attrs, children) => children });
  vm.runInContext(appFunction("renderMessageActions"), c);
  for (const patch of [{ deliveryState: "sending" }, { intakeRejected: true, deliveryState: "rejected" }, {}]) {
    const actions = c.renderMessageActions({ ...original("user"), ...patch }, "user", scope);
    assert.deepEqual(plain(actions.map(a => a.action)), Object.keys(patch).length ? ["copy", "edit"] : ["reply", "copy", "edit"]);
  }
});
for (const surface of ["Web1280", "WV390", "WV520", "Mobile320", "Mobile390", "Mobile430"]) {
  test(`${surface}: actual Send owner refuses stale Reply before all effects and preserves exact draft`, async () => {
    for (const failure of ["already-pending", "rejected-during-proof", "edit-during-proof", "cancel-during-proof", "wrong-content", "foreign-stream", "changed-loaded-body", "confirmed"]) {
      const c = runtime(), R = c.MessageReply, initial = original("user");
      const reply = await R.capture(initial, scope);
      let loaded = initial;
      if (failure === "already-pending") loaded = { ...initial, projectionAuthority: "optimistic", deliveryState: "sending" };
      const draft = { text: "Typed reply", annotations: [plain(reply), { quote: "Independent selection", annotation: "keep" }],
        attachments: [{ id: "context.txt", name: "context.txt" }], taskReferences: [{ id: "task-reference" }], composerTransfer: { id: "transfer", token: "token" } };
      const before = structuredClone(draft);
      const h = sendHarness(c, draft, () => [loaded], async () => {
        if (failure === "rejected-during-proof") loaded = { ...initial, intakeRejected: true, deliveryState: "rejected" };
        if (failure === "edit-during-proof") { c.composerInput.value = "Later edit"; h.edit(); }
        if (failure === "cancel-during-proof") { draft.annotations = draft.annotations.filter(a => !R.isReply(a)); h.edit(); }
        if (failure === "changed-loaded-body") loaded = { ...initial, text: initial.text.replace("body", "BODY") };
        return failure === "wrong-content" ? { ...initial, text: "Different body" }
          : failure === "foreign-stream" ? { ...initial, streamId: "foreign" } : initial;
      });
      const result = await h.submit();
      assert.equal(result, failure === "confirmed", failure);
      if (failure === "confirmed") {
        assert.deepEqual(h.effects, { command: 1, cleared: 1, optimistic: 1, upload: 1, transfer: 1 });
      } else {
        assert.deepEqual(h.effects, { command: 0, cleared: 0, optimistic: 0, upload: 0, transfer: 0 }, failure);
        assert.equal(h.notices.length, 1);
        if (failure !== "cancel-during-proof") assert.deepEqual(draft, before);
        assert.equal(c.composerInput.value, failure === "edit-during-proof" ? "Later edit" : before.text);
        assert.equal(h.drafts.get("task"), draft);
      }
    }
  });
}

test("actual exact-turn route materializes old user/agent only after full source proof", async () => {
  for (const role of ["user", "agent"]) for (const failure of [null, "role", "provider", "stream", "thread", "turn", "hash", "alias", "late-navigation"]) {
    const c = runtime(), R = c.MessageReply, initial = original(role), reply = await R.capture(initial, scope);
    let navigable = true, request, renders = 0, handler;
    const focused = new Map();
    const message = failure === "role" ? { ...initial, role: "tool" } : failure === "hash" ? { ...initial, text: "Wrong text" }
      : failure === "alias" && role === "user" ? { ...initial, clientUserMessageId: "wrong" } : initial;
    const turn = { id: failure === "turn" ? "wrong" : "old-turn", provider: failure === "provider" ? "claude" : "codex",
      threadId: failure === "thread" ? "foreign" : "thread", messages: [message] };
    Object.assign(c, { selectedTaskId: "task", navigationIntents: { capture: () => 1, current: () => navigable },
      agentHub: { on: (_name, value) => { handler = value; } },
      control: async (action, params) => { assert.equal(action, "task-history"); request = params;
        if (failure === "late-navigation") navigable = false;
        return { streamId: failure === "stream" ? "foreign" : scope.streamId, focusedItem: turn }; },
      historyMessages: c.AgentHubMessageLifecycle.createHistoryMessageProjection({
        historicalMessagesForDisplay: item => item.messages, canonicalProjectionState: () => "completed",
        conversationMessageAuthor: () => "", attachmentViews: () => [], normalizedResponseAnnotationReferences: value => value,
        focusedTurnTaskThreadId: () => "", focusedTurnAlreadyVisible: () => false,
      }), focusedHistoryWindowByTask: focused, historyByTask: new Map(),
      displayedHistory: () => [], renderTaskMessages: () => renders++ });
    vm.runInContext(clientHandler("history:open-annotation-turn"), c);
    const result = await new Promise((resolve, reject) => handler({ source: reply.source, streamId: scope.streamId,
      current: () => navigable, resolve, reject }));
    const success = failure === null || (failure === "alias" && role === "agent");
    assert.equal(result, success, `${role}/${failure}`);
    assert.equal(renders, Number(success)); assert.equal(focused.size, Number(success));
    assert.equal(request.focusTurnId, "old-turn"); assert.equal(request.limit, 1);
  }
});

test("transport repeats source proof immediately before command, preserving retry outcome and command parameters", async () => {
  for (const failure of [null, "reject-during-proof", "foreign-envelope", "hash", "stale-generation", "command-timeout"]) {
    const c = runtime(), R = c.MessageReply, initial = original("user"), reply = await R.capture(initial, scope);
    let current = true, loaded = initial, commands = 0, submitted = 0;
    const params = { clientUserMessageId: "original-request", text: "unchanged", attachments: ["same.txt"] };
    Object.assign(c, { currentSendTaskOperation: () => current, reconciledMessages: () => [loaded],
      control: async (action, payload) => {
        if (action === "send-message") { commands++; assert.equal(payload, params);
          if (failure === "command-timeout") throw new Error("uncertain command timeout");
          return { accepted: true, clientUserMessageId: params.clientUserMessageId }; }
        assert.equal(action, "task-history"); assert.equal(payload.annotationSource, reply.source);
        if (failure === "reject-during-proof") loaded = { ...initial, deliveryState: "rejected", intakeRejected: true };
        if (failure === "stale-generation") current = false;
        return { provider: "codex", threadId: "thread", streamId: failure === "foreign-envelope" ? "wrong" : scope.streamId,
          messageKey: reply.source.messageKey, annotationSource: failure === "hash" ? { ...initial, text: "wrong" } : initial };
      } });
    vm.runInContext(clientFunction("sendReplyCheckedCommand"), c);
    const request = { taskId: "task", annotations: [reply] }, operation = { identity: { streamId: scope.streamId } };
    const invoke = retry => c.sendReplyCheckedCommand(request, operation, params, { retry, onSubmit: () => submitted++ });
    if (failure === null) assert.equal((await invoke(false)).accepted, true);
    else if (failure === "command-timeout") await assert.rejects(invoke(false), /uncertain command timeout/u);
    else {
      await assert.rejects(invoke(false), error => error.agentHubMessagePreparationCancelled === true);
      await assert.rejects(invoke(true), error => !error.agentHubMessagePreparationCancelled);
    }
    const sent = failure === null || failure === "command-timeout";
    assert.equal(commands, Number(sent)); assert.equal(submitted, Number(sent));
  }
});
