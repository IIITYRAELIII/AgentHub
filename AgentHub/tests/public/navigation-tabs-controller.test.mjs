import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

async function navigationTabsApi() {
  const source = await readFile(
    new URL("../../assets/web-app/navigation-tabs-controller.js", import.meta.url),
    "utf8",
  );
  const window = {};
  vm.runInNewContext(source, { window, URL });
  return window.AgentHubNavigationTabs;
}

test("rule links keep the whole encoded ID and stay inside the current Hub", async () => {
  const { contextRuleLink } = await navigationTabsApi();
  const base = "https://hub.example/#/chat/stream/abc";
  const hash = "#/context/rule/" + encodeURIComponent("review.v2/текст #1");
  for (const prefix of ["", "/", "https://hub.example/", "http://127.0.0.1:8787/"]) {
    assert.equal(contextRuleLink(prefix + hash, base), hash);
  }
  for (const invalid of ["https://other.example/" + hash, "https://hub.example/other" + hash,
    "#/context/rule/", hash + "/extra", hash + "%E", hash + "%0A"]) {
    assert.equal(contextRuleLink(invalid, base), "");
  }
});

test("every standalone section remains active after storage restoration", async () => {
  const { isStandaloneNavigationTab, storedNavigationTab } = await navigationTabsApi();
  for (const tab of ["dashboard", "journal", "statistics", "background", "server"]) {
    const restored = storedNavigationTab({ getItem: () => tab }, "navigation-key");
    assert.equal(restored, tab);
    assert.equal(isStandaloneNavigationTab(restored), true);
  }
});
test("task and chat panes remain active after storage restoration", async () => {
  const { currentNavigationTab, storedNavigationTab } = await navigationTabsApi();
  for (const tab of ["tasks", "chat"]) {
    const restored = storedNavigationTab({ getItem: () => tab }, "navigation-key");
    assert.equal(currentNavigationTab("chat", restored), tab);
  }
});

test("invalid or unavailable storage safely falls back to tasks", async () => {
  const { storedNavigationTab } = await navigationTabsApi();
  assert.equal(storedNavigationTab({ getItem: () => "unknown" }, "navigation-key"), "tasks");
  assert.equal(storedNavigationTab({ getItem: () => { throw new Error("blocked"); } }), "tasks");
});

test("a rotated Thread route follows the current history identity", async () => {
  const { resolvedChatRoute } = await navigationTabsApi();
  const route = resolvedChatRoute(
    { history: { provider: "codex", threadId: "thread-current", streamId: "stream-1" } },
    { provider: "codex", threadId: "thread-old" },
  );
  assert.equal(route.provider, "codex");
  assert.equal(route.threadId, "thread-current");
  assert.equal(route.streamId, "stream-1");
  assert.equal(route.hash, "#/chat/stream/stream-1");
});

test("chat route falls back to provider and Thread only when Stream is unknown", async () => {
  const { resolvedChatRoute } = await navigationTabsApi();
  const route = resolvedChatRoute(
    { history: { provider: "codex", threadId: "thread-current" } },
    { provider: "codex", threadId: "thread-old" },
  );
  assert.equal(route.provider, "codex");
  assert.equal(route.threadId, "thread-current");
  assert.equal(route.streamId, "");
  assert.equal(route.hash, "#/chat/codex/thread-current");
});

test("chat links admit exact Hub turns and messages but leave other origins external", async () => {
  const { chatTurnLink, chatTurnRoute, parseChatTurnRoute } = await navigationTabsApi();
  const turn = "#/chat/codex/current/turn/historical/turn-1";
  const base = "https://hub.example/";
  assert.deepEqual({ ...chatTurnLink("http://127.0.0.1:8787/" + turn, base) }, {
    provider: "codex", taskThreadId: "current", turnThreadId: "historical", turnId: "turn-1",
  });
  const params = parseChatTurnRoute(turn + "/message/agent/item%2F1");
  assert.equal(params.itemId, "item/1");
  assert.equal(params.role, "agent");
  assert.equal(chatTurnRoute(params), turn + "/message/agent/item%2F1");
  assert.equal(chatTurnLink("https://elsewhere.example/" + turn, base), null);
  assert.equal(chatTurnLink("https://hub.example/elsewhere" + turn, base), null);
  assert.equal(chatTurnLink("https://hub.example/" + turn, base).turnId, "turn-1");
  assert.equal(chatTurnLink(turn + "/message/unknown/item", base), null);
  assert.equal(chatTurnLink(turn + "/message/user/%E", base), null);
  assert.equal(chatTurnLink(turn + "/extra", base), null);
});
