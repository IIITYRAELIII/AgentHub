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
    "context",
  ]);
  const STANDALONE_NAVIGATION_TABS = new Set([
    "dashboard",
    "journal",
    "statistics",
    "background",
    "server",
    "context",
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

  function chatTurnRoute(params) {
    const parts = ["chat", params.provider, params.taskThreadId, "turn", params.turnThreadId, params.turnId];
    if (params.itemId) parts.push("message", params.role, params.itemId);
    return "#/" + parts.map(encodeURIComponent).join("/");
  }

  function parseChatTurnRoute(hash) {
    let parts;
    try {
      if (!String(hash).startsWith("#/")) return null;
      parts = String(hash).slice(2).split("/").map(decodeURIComponent);
    } catch {
      return null;
    }
    const [page, provider, taskThreadId, target, turnThreadId, turnId, message, role, itemId] = parts;
    if (page !== "chat" || !["codex", "claude", "opencode"].includes(provider) || target !== "turn"
      || !taskThreadId || !turnThreadId || !turnId || ![6, 9].includes(parts.length)
      || parts.some(part => /[\u0000-\u001f]/u.test(part))) return null;
    if (parts.length === 9 && (message !== "message" || !["user", "agent"].includes(role) || !itemId)) return null;
    return { provider, taskThreadId, turnThreadId, turnId, ...(itemId ? { role, itemId } : {}) };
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

  function contextRuleLink(href, base) {
    const match = /^#\/context\/rule\/([^/?#\s]+)$/u.exec(hubChatLinkHash(href, base));
    if (!match) return "";
    try {
      const id = decodeURIComponent(match[1]);
      return /[\u0000-\u001f]/u.test(id) ? "" : "#/context/rule/" + encodeURIComponent(id);
    } catch {
      return "";
    }
  }

  function chatTurnLink(href, base) {
    return parseChatTurnRoute(hubChatLinkHash(href, base));
  }

  window.AgentHubNavigationTabs = Object.freeze({
    chatStreamLink,
    chatTurnLink,
    contextRuleLink,
    chatTurnRoute,
    parseChatTurnRoute,
    currentNavigationTab,
    isStandaloneNavigationTab,
    normalizeNavigationTab,
    resolvedChatRoute,
    storedNavigationTab,
  });
})();
