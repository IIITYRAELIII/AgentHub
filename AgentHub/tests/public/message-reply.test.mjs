import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { normalizedResponseAnnotationSource, normalizedResponseAnnotations } from "../../src/domain/response-annotation-source.mjs";
import { responseAnnotationDetails } from "../../src/domain/response-annotation-prompt.mjs";
import { interfaceLocalization } from "../../assets/web-app/interface-language/index.mjs";
const files = ["messages/disclosure.js", "messages/reply.js", "messages/composer-draft-reconciliation.js", "messages/lifecycle.js", "queue-composer-transfer.js"];
const sources = await Promise.all(files.map(file => readFile(new URL(`../../assets/web-app/${file}`, import.meta.url), "utf8")));
function runtime(crypto = webcrypto) {
  const { text } = interfaceLocalization.forLocale("ru");
  const window = { AgentHubInterfaceLanguage: {
    text,
    bind(node, key, params, attributes = ["textContent"]) {
      for (const attribute of attributes) {
        if (attribute === "textContent") node.textContent = text(key, params);
        else node.setAttribute(attribute, text(key, params));
      }
    },
  } };
  const context = vm.createContext({ window, crypto, TextEncoder, Uint8Array, atob, btoa, setTimeout, clearTimeout });
  window.crypto = crypto;
  for (let i = 0; i < files.length; i++) vm.runInContext(sources[i], context, { filename: files[i] });
  // The production browser exposes window properties on globalThis.
  context.AgentHubMessageDisclosure = window.AgentHubMessageDisclosure;
  return { ...window, lifecycle: context.AgentHubMessageLifecycle };
}
const plain = value => JSON.parse(JSON.stringify(value));
const task = { workspaceId: "workspace-a", streamId: "stream-a" };
const message = role => ({ provider: "codex", threadId: "thread-a", turnId: "turn-a", itemId: `item-${role}`, role,
  text: "Точный **исходник**\n" + "длинное сообщение ".repeat(2000) });
class Node {
  constructor(tag) { this.tagName = tag; this.attributes = new Map(); this.children = []; this.events = new Map(); this.hidden = false; }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  removeAttribute(k) { this.attributes.delete(k); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(k, v) { this.events.set(k, v); }
  click() { if (!this.disabled) this.events.get("click")?.(); }
}
const document = { createElement: tag => new Node(tag) };
test("source invalidation retains preview with disabled source and independent cancellation", async () => {
  const rt = runtime(), R = rt.AgentHubMessageReply, original = message("user");
  let loaded = original, annotations = [await R.capture(original, task), { quote: "keep", annotation: "selected" }];
  const draft = { text: "typed", attachments: [{ id: "context.txt" }] }, saved = structuredClone(draft);
  const controller = R.createController({ readScope: () => task, read: () => annotations, write: values => { annotations = values; },
    available: item => R.bindingAvailable(item, task, [loaded]), captureOwner: () => 1, currentOwner: () => true,
    focus() {}, reveal() {}, openSource() { assert.fail("rejected source cannot open"); }, notify() {} });
  const box = new Node("div"), input = new Node("textarea");
  loaded = { ...original, deliveryState: "rejected", intakeRejected: true };
  controller.render(document, box, input);
  assert.equal(box.hidden, false); assert.equal(box.children[0].disabled, true);
  assert.match(box.children[0].children[0].textContent, /Источник ответа недоступен/u);
  box.children[0].click(); assert.equal(annotations.length, 2);
  box.children[1].click(); assert.deepEqual(plain(annotations), [{ quote: "keep", annotation: "selected" }]);
  assert.deepEqual(draft, saved);
});
test("only confirmed outgoing user projections expose Reply", async () => {
  const R = runtime().AgentHubMessageReply;
  for (const patch of [{ projectionAuthority: "optimistic" }, { projectionState: "optimistic" },
    { deliveryState: "sending" }, { deliveryState: "unconfirmed" }, { deliveryState: "rejected" },
    { intakeRejected: true }, { providerAccepted: false }]) {
    const source = { ...message("user"), clientUserMessageId: "pending", ...patch };
    assert.equal(R.eligible(source, task), false, JSON.stringify(patch));
    assert.equal(await R.capture(source, task), null);
  }
  assert.equal(R.eligible({ ...message("user"), projectionAuthority: "canonical", providerAccepted: true }, task), true);
});
test("historical user locator retains exact turn/item alongside its correlation alias", async () => {
  const rt = runtime(), R = rt.AgentHubMessageReply, D = rt.AgentHubMessageDisclosure;
  const original = { ...message("user"), clientUserMessageId: "confirmed-command" };
  const reply = await R.capture(original, task);
  assert.equal(reply.source.turnId, original.turnId);
  assert.equal(reply.source.itemId, original.itemId);
  assert.equal(reply.source.clientUserMessageId, original.clientUserMessageId);
  assert.deepEqual(normalizedResponseAnnotationSource(plain(reply.source)), plain(reply.source));
  assert.equal(D.responseAnnotationSourceProjection([{ ...original, turnId: "foreign" }], reply.source), null);
});
for (const surface of ["Web1280", "WV390", "WV520", "Mobile320", "Mobile390", "Mobile430"]) {
  for (const role of ["user", "agent"]) test(`${surface} ${role}: exact body reply keeps composer content and compact DOM`, async () => {
    const rt = runtime(); const R = rt.AgentHubMessageReply;
    let current = { ...task }; let generation = 1; let annotations = [{ quote: "selected fragment", annotation: "keep" }];
    const draft = { text: "Typed draft", attachments: [{ id: "file" }], taskReferences: [{ id: "task" }] };
    let focus = 0, reveal = 0, sends = 0, opened = null;
    const controller = R.createController({ readScope: () => R.scope(current), read: () => annotations,
      write: items => { annotations = items; }, captureOwner: () => generation, currentOwner: owner => owner === generation,
      focus: () => focus++, reveal: () => reveal++, openSource: item => { opened = item; }, notify: () => {} });
    const m = message(role); const target = R.scope(current);
    assert.equal(await controller.start(m, target), true);
    assert.equal(sends, 0); assert.deepEqual(draft, { text: "Typed draft", attachments: [{ id: "file" }], taskReferences: [{ id: "task" }] });
    assert.equal(annotations.length, 2); assert.equal(annotations[0].quote, "selected fragment");
    const reply = annotations.find(R.isReply); assert.equal(reply.bodyLength, m.text.length); assert.ok(m.text.startsWith(reply.bodyPrefix)); assert.equal(reply.isTruncated, true);
    assert.deepEqual(normalizedResponseAnnotationSource(plain(reply.source)), plain(reply.source));
    assert.equal(reply.source.itemId, m.itemId); assert.equal(reply.source.role, role);
    const box = new Node("div"), input = new Node("textarea"); input.setAttribute("aria-describedby", "existing-help");
    controller.render(document, box, input);
    assert.equal(box.hidden, false); assert.equal(box.children[0].tagName, "button"); assert.equal(box.children[1].tagName, "button");
    const source = box.children[0]; assert.equal(source.attributes.has("title"), false);
    assert.ok(source.children[1].textContent.length <= 240); assert.ok(!source.getAttribute("aria-label").includes(m.text));
    assert.equal(input.getAttribute("aria-describedby"), "existing-help composer-reply-description");
    source.click(); assert.equal(opened, reply); assert.equal(annotations.length, 2); assert.equal(focus, 1); assert.equal(reveal, 1);
    const second = { ...m, itemId: "second", text: "second body" };
    await controller.start(second, target); assert.equal(annotations.length, 2); assert.equal(annotations[1].source.itemId, "second");
    const saved = JSON.stringify(rt.AgentHubComposerDraftReconciliation.normalizedDraft({ ...draft, annotations }));
    const restored = JSON.parse(saved); assert.equal(R.ready(restored.annotations, target), true);
    current = { ...task, streamId: "stream-b" }; generation++;
    assert.equal(R.ready(restored.annotations, R.scope(current)), false);
    controller.render(document, box, input); assert.equal(box.children[0].disabled, true);
    assert.match(box.children[0].children[0].textContent, /недоступен/u);
    current = task; generation++; assert.equal(R.ready(restored.annotations, R.scope(current)), true);
    box.children[1].click(); assert.equal(annotations.length, 1); assert.equal(annotations[0].annotation, "keep");
    controller.render(document, box, input); assert.equal(box.hidden, true);
    assert.equal(input.getAttribute("aria-describedby"), "existing-help");
  });
  test(`${surface}: late capture cannot write another scope or restore a cancelled reply`, async () => {
    const rt = runtime(); const R = rt.AgentHubMessageReply; let generation = 1, items = [], current = task;
    const controller = R.createController({ readScope: () => R.scope(current), read: () => items, write: value => { items = value; },
      captureOwner: () => generation, currentOwner: owner => owner === generation, focus() {}, reveal() {}, openSource() {}, notify() {} });
    const pending = controller.start(message("agent"), R.scope(current));
    generation++; current = { ...task, streamId: "stream-b" };
    assert.equal(await pending, false); assert.equal(items.length, 0);
    current = task;
    const cancelled = controller.start(message("user"), R.scope(current)); controller.remove();
    assert.equal(await cancelled, false); assert.equal(items.length, 0);
    const a = controller.start(message("agent"), R.scope(current));
    const b = controller.start({ ...message("user"), itemId: "last" }, R.scope(current));
    await Promise.all([a, b]); assert.equal(items.length, 1); assert.equal(items[0].source.itemId, "last");
  });
}
test("eligibility fails closed without exact message and scope identity", () => {
  const R = runtime().AgentHubMessageReply;
  for (const mutation of [{ itemId: "" }, { threadId: "" }, { turnId: "" }, { provider: "" }, { role: "tool" }, { kind: "subagent" }, { traceOnly: true }]) {
    assert.equal(R.eligible({ ...message("agent"), ...mutation }, R.scope(task)), false);
  }
  assert.equal(R.scope({ streamId: "stream" }), null); assert.equal(R.scope({ workspaceId: 42, streamId: "stream" }), null);
  assert.equal(R.eligible(message("agent"), null), false);
  assert.equal(R.eligible({ ...message("user"), clientUserMessageId: "original-command", turnId: "", itemId: "" }, R.scope(task)), true);
});
test("whole reply uses the existing prompt, normalization, recovery and queue transfer without copying to typed text", async () => {
  const rt = runtime(); const R = rt.AgentHubMessageReply;
  const reply = await R.capture(message("user"), R.scope(task));
  const fields = { text: "My answer", attachments: [], taskReferences: [], annotations: [reply] };
  const prompt = rt.lifecycle.responseAnnotationPrompt(fields.text, fields.annotations, "same-original-request");
  const normalized = normalizedResponseAnnotations([plain(reply)]);
  assert.deepEqual(responseAnnotationDetails(prompt).items, normalized);
  assert.equal(responseAnnotationDetails(prompt).items[0].bodyPrefix, reply.bodyPrefix);
  assert.equal(responseAnnotationDetails(prompt).items[0].isTruncated, true);
  assert.equal(fields.text, "My answer");
  const Draft = rt.AgentHubComposerDraftReconciliation;
  const fingerprint = Draft.recoveryFingerprint({ taskId: "stream-a", ...fields });
  assert.notEqual(fingerprint, Draft.recoveryFingerprint({ taskId: "stream-a", ...fields, annotations: [] }));
  let current = { text: "", attachments: [], taskReferences: [], annotations: [] }, revision = 0;
  const queue = rt.AgentHubQueueComposerTransfer.create({ read: () => current, write: (_id, value) => { current = value; revision++; }, revision: () => revision, notify() {} });
  const applied = queue.apply(queue.begin("stream-a"), fields, { id: "existing-transfer" });
  assert.deepEqual(plain(current.annotations), plain(fields.annotations)); assert.equal(current.text, fields.text);
  assert.equal(queue.begin("stream-a"), null); assert.equal(queue.rollback(applied), true);
  assert.equal(R.hasSendContent({ annotations: [reply] }), false);
  assert.equal(R.hasSendContent({ text: "answer", annotations: [reply] }), true);
  assert.equal(R.hasSendContent({ annotations: [reply, { quote: "selected" }] }), true);
});
test("invalid reply source is not silently admitted as an unbound quote", async () => {
  const R = runtime().AgentHubMessageReply;
  const reply = plain(await R.capture(message("agent"), R.scope(task)));
  for (const mutation of [{ workspaceId: "" }, { streamId: "" }, { messageKey: "wrong" }, { contentHash: "wrong" }]) {
    const invalid = { ...reply, source: { ...reply.source, ...mutation } };
    assert.equal(R.ready([invalid], R.scope(task)), false);
    assert.throws(() => normalizedResponseAnnotations([invalid]), /Invalid whole-message/u);
  }
  assert.equal(R.ready([reply, reply], R.scope(task)), false);
  assert.equal(await runtime({}).AgentHubMessageReply.capture(message("user"), R.scope(task)), null);
});


test("reply draft uses existing persistence failure and exact rejection recovery owners", async () => {
  const rt = runtime(), D = rt.AgentHubComposerDraftReconciliation;
  const reply = await rt.AgentHubMessageReply.capture(message("user"), rt.AgentHubMessageReply.scope(task));
  const drafts = new Map(), retries = new Map();
  const controller = D.create({ drafts, retries, persist: () => false });
  const draft = { text: "typed", attachments: [], taskReferences: [], annotations: [reply] };
  controller.save("stream-a", draft, { userEdited: true });
  assert.deepEqual(plain(drafts.get("stream-a").annotations), plain([reply]));
  const pending = { taskId: "stream-a", requestId: "original-request", rawText: draft.text,
    ...draft, restoreOnReject: true, editRevision: controller.revision("stream-a") };
  pending.fingerprint = D.recoveryFingerprint(pending);
  drafts.set("stream-a", D.emptyDraft());
  controller.complete({ pending, requestId: pending.requestId, taskId: "stream-a", outcome: "rejected" });
  assert.deepEqual(plain(drafts.get("stream-a").annotations), plain([reply]));
  assert.equal(retries.get("stream-a").requestId, "original-request");
  const reloaded = D.normalizedDraft(JSON.parse(JSON.stringify(drafts.get("stream-a"))));
  assert.equal(rt.AgentHubMessageReply.ready(reloaded.annotations, task), true);
});
test("hash read failure never mutates or focuses another composer", async () => {
  const rt = runtime({ subtle: { digest: async () => { throw new Error("denied"); } } });
  let writes = 0, focus = 0, notices = 0;
  const R = rt.AgentHubMessageReply;
  const controller = R.createController({ readScope: () => R.scope(task), read: () => [], write: () => writes++,
    captureOwner: () => 1, currentOwner: () => true, focus: () => focus++, reveal() {}, openSource() {}, notify: () => notices++ });
  assert.equal(await controller.start(message("user"), R.scope(task)), false);
  assert.equal(writes, 0); assert.equal(focus, 0); assert.equal(notices, 1);
});


test("Escape cancellation yields to native menus and preserves ordinary keyboard input", () => {
  const R = runtime().AgentHubMessageReply;
  assert.equal(R.cancelOnEscape({ key: "Escape" }), true);
  assert.equal(R.cancelOnEscape({ key: "Escape" }, { overlayOpen: true }), false);
  assert.equal(R.cancelOnEscape({ key: "Escape" }, { slashOpen: true }), false);
  assert.equal(R.cancelOnEscape({ key: "Escape", defaultPrevented: true }), false);
  assert.equal(R.cancelOnEscape({ key: "Enter" }), false);
});
test("source navigation checks exact body before reveal/focus and fences late navigation", async () => {
  const R = runtime().AgentHubMessageReply, original = message("agent");
  const reply = await R.capture(original, R.scope(task));
  let alive = true, focused = 0, scrolled = 0, materialized = 0, retained, timer;
  const surface = new Node("div"); surface.dataset = {}; surface.classList = new Set();
  surface.classList.remove = value => surface.classList.delete(value);
  surface.focus = () => focused++; surface.scrollIntoView = () => scrolled++;
  const article = { isConnected: true };
  const options = { current: () => alive, resolve: async () => ({ article, message: original }),
    materialize: () => materialized++, surfaceFor: () => surface, reveal() {}, retainCleanup: value => { retained = value; }, later: value => { timer = value; } };
  assert.equal(await R.focusSource(reply.source, options), surface);
  assert.equal(focused, 1); assert.equal(scrolled, 1); assert.equal(materialized, 1);
  assert.equal(surface.classList.has("is-citation-target"), true); assert.equal(surface.getAttribute("aria-label"), null);
  assert.equal(timer, retained); timer(); assert.equal(surface.classList.has("is-citation-target"), false);
  assert.equal(await R.focusSource(reply.source, { ...options, resolve: async () => ({ article, message: { ...original, text: "same identity, changed body" } }) }), false);
  const pending = R.focusSource(reply.source, options); alive = false;
  assert.equal(await pending, false); assert.equal(focused, 1);
  alive = true; article.isConnected = false;
  assert.equal(await R.focusSource(reply.source, options), false); assert.equal(scrolled, 1);
});
