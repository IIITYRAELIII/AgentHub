(() => {
  "use strict";

  const NAVIGATION_TABS = new Set([
    "tasks",
    "chat",
    "dashboard",
    "journal",
    "statistics",
    "background",
    "server",
  ]);
  const STANDALONE_NAVIGATION_TABS = new Set([
    "dashboard",
    "journal",
    "statistics",
    "background",
    "server",
  ]);

  function normalizeNavigationTab(value) {
    const tab = String(value ?? "");
    return NAVIGATION_TABS.has(tab) ? tab : "tasks";
  }

  function isStandaloneNavigationTab(value) {
    return STANDALONE_NAVIGATION_TABS.has(String(value ?? ""));
  }

  function currentNavigationTab(view, pane) {
    return isStandaloneNavigationTab(view)
      ? String(view)
      : (pane === "chat" ? "chat" : "tasks");
  }

  function storedNavigationTab(storage, key) {
    try {
      return normalizeNavigationTab(storage?.getItem(key));
    } catch {
      return "tasks";
    }
  }

  function resolvedChatRoute(opened, fallback = {}) {
    const history = opened?.history ?? {};
    const provider = String(history.provider ?? fallback.provider ?? "").trim();
    const threadId = String(history.threadId ?? fallback.threadId ?? "").trim();
    const streamId = String(history.streamId ?? fallback.streamId ?? "").trim();
    return {
      provider,
      threadId,
      streamId,
      hash: streamId
        ? `#/chat/stream/${encodeURIComponent(streamId)}`
        : provider && threadId
        ? `#/chat/${encodeURIComponent(provider)}/${encodeURIComponent(threadId)}`
        : "",
    };
  }

  function hubChatLinkHash(href, base) {
    const input = String(href ?? "");
    if (input.startsWith("#/")) return input;
    if (!input.startsWith("/#/") && !/^https?:\/\//iu.test(input)) return "";
    try {
      const current = new URL(base);
      const url = new URL(input, current);
      const localHub = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
        && url.protocol === "http:" && url.port === "8787";
      if ((url.origin !== current.origin && !localHub)
        || url.username || url.password || url.pathname !== "/" || url.search) return "";
      return url.hash;
    } catch {
      return "";
    }
  }

  function chatStreamLink(href, base) {
    const hash = hubChatLinkHash(href, base);
    const match = /^#\/chat\/stream\/([^/]+)$/u.exec(hash);
    if (!match) return "";
    try {
      const streamId = decodeURIComponent(match[1]);
      return /^[^\u0000-\u001f]+$/u.test(streamId) ? resolvedChatRoute(null, { streamId }).hash : "";
    } catch {
      return "";
    }
  }

  window.AgentHubNavigationTabs = Object.freeze({
    chatStreamLink,
    currentNavigationTab,
    isStandaloneNavigationTab,
    normalizeNavigationTab,
    resolvedChatRoute,
    storedNavigationTab,
  });
})();
