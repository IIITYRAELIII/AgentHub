import assert from "node:assert/strict";
import test from "node:test";
import {
  ChromePageTransport, ChromeProfileTabs, proveChromeProfile,
} from "../../../src/providers/codex/codex-playwright-chrome-profile.mjs";

const page = (targetId, browserContextId, url = "https://fixture.test/" + targetId) => ({
  targetId, browserContextId, type: "page", url,
});
const first = page("first", "owned");
const second = page("second", "owned");
const other = page("other", "neighbor");
const control = page("settings", "owned", "chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/manage.html");
const inProgressProof = page("profile-proof", "owned", "about:blank#AgentHub-Chrome-other-stream");

function fixture() {
  const targets = new Map([first, second, other, control, inProgressProof].map(target => [target.targetId, target]));
  const sent = [];
  const eventListeners = new Set();
  const closeListeners = new Set();
  const connection = {
    connected: true,
    async send(method, params, sessionId) {
      sent.push({ method, params, sessionId });
      if (method === "Target.getTargets") return { targetInfos: [...targets.values()] };
      if (method === "Target.getTargetInfo") return { targetInfo: targets.get(params?.targetId) };
      if (method === "Target.attachToTarget") return { sessionId: params.targetId + "-session" };
      return {};
    },
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      this.connected = false;
      for (const listener of closeListeners) listener();
    },
  };
  return { connection, targets, sent, emit: event => { for (const listener of eventListeners) listener(event); } };
}

test("the Extension marker must match exactly one fresh native target", async () => {
  const { connection, targets } = fixture();
  const marker = "about:blank#fixture";
  targets.set("marker", page("marker", "owned", marker));
  assert.equal(await proveChromeProfile(connection, marker), "owned");
  targets.set("second-marker", page("second-marker", "neighbor", marker));
  await assert.rejects(proveChromeProfile(connection, marker), /identify the profile/u);
  targets.delete("second-marker");
  targets.set("marker", page("marker", undefined, marker));
  await assert.rejects(proveChromeProfile(connection, marker), /identify the profile/u);
});

test("the visible profile list excludes foreign and credential tabs and rechecks every selected operation", async () => {
  const { connection, targets, sent } = fixture();
  const calls = [];
  const scoped = new ChromeProfileTabs(connection, "owned", "", new AbortController().signal, async () => ({
    connected: () => true,
    async close() {},
    client: { async callTool(request) { calls.push(request); return { content: [] }; } },
  }));
  const tabs = async (action, index) => scoped.invoke("browser_tabs", { action, index });
  const listed = (await tabs("list")).content[0].text;
  assert.match(listed, /first/u);
  assert.match(listed, /second/u);
  assert.doesNotMatch(listed, /neighbor|other|manage.html|AgentHub-Chrome-/u);
  assert.equal((await tabs("select", "other")).isError, true);
  assert.equal((await tabs("close", 0)).isError, true);
  assert.equal((await tabs("new")).isError, true);
  assert.equal((await scoped.invoke("browser_snapshot", {})).isError, true);
  await tabs("select", 0);
  await scoped.invoke("browser_snapshot", {});
  assert.equal(calls.length, 1);
  // A stale selection must fail even if a live Playwright client already exists.
  targets.set("first", page("first", "neighbor"));
  for (const name of ["browser_snapshot", "browser_navigate", "browser_click", "browser_take_screenshot"]) {
    await assert.rejects(scoped.invoke(name, {}), /approved Chrome profile/u);
  }
  assert.equal(calls.length, 1);
  const activation = sent.filter(({ method }) => method === "Target.activateTarget");
  assert.deepEqual(activation.map(({ params }) => params.targetId), [first.targetId]);
  assert.ok(sent.every(({ method }) => ["Target.getTargets", "Target.getTargetInfo", "Target.activateTarget"].includes(method)));
  await assert.rejects(tabs("select", 0), /approved Chrome profile/u);
  await scoped.close();
});

test("single-Page transport does not dispatch known foreign targets or browser-wide commands", async () => {
  const { connection, sent, emit } = fixture();
  const replies = new Map();
  const events = [];
  const transport = new ChromePageTransport(connection, first, async id => {
    assert.equal(id, first.targetId);
    return first;
  });
  transport.onmessage = message => {
    if (message.id) replies.get(message.id)(message);
    else events.push(message);
  };
  let id = 0;
  const call = (method, params, sessionId) => new Promise(resolve => {
    replies.set(++id, resolve);
    transport.send({ id, method, params, sessionId });
  });
  assert.ok((await call("Target.setAutoAttach", { autoAttach: true, flatten: true })).result);
  assert.deepEqual(sent.map(x => x.method), ["Target.attachToTarget"]);
  const root = events[0].params.sessionId;
  emit({ method: "Target.attachedToTarget", params: { targetInfo: other, sessionId: "foreign-session" } });
  assert.equal(events.length, 1);
  for (const method of ["Target.getTargetInfo", "Target.attachToTarget", "Target.closeTarget", "Target.activateTarget"]) {
    assert.ok((await call(method, { targetId: "other" })).error);
    assert.ok((await call(method, { targetId: "other" }, root)).error);
  }
  assert.ok((await call("Page.navigate", { url: "https://fixture.test/" }, "foreign-session")).error);
  assert.ok((await call("Browser.close", {}, root)).error);
  assert.ok((await call("Page.close", {}, root)).error);
  assert.ok((await call("Storage.getCookies", {}, root)).error);
  assert.equal(sent.length, 1);
  assert.ok((await call("Page.navigate", { url: "https://fixture.test/" }, root)).result);
  assert.equal(sent[1].sessionId, root);
  transport.close();
  assert.equal(sent[2].method, "Target.detachFromTarget");
  assert.equal(connection.connected, true);
});
