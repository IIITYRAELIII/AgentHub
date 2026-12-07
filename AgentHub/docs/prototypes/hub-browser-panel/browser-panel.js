(() => {
  "use strict";

  const panel = document.querySelector("[data-browser-panel]");
  if (!panel) return;
  const root = document.documentElement;
  const fullHost = document.querySelector("[data-browser-full-host]");
  const sidebar = document.querySelector("[data-activity-browser]");
  const sideHost = sidebar?.querySelector("[data-browser-side-host]");
  const sideToggle = sidebar?.querySelector("[data-activity-browser-toggle]");
  const resizer = sidebar?.querySelector("[data-activity-browser-resizer]");
  const rail = sidebar?.closest("[data-activity-rail]");
  const expandedKey = "agent-hub:stream-browser-expanded:v1";
  const heightKey = "agent-hub:stream-browser-height:v1";
  const list = panel.querySelector("[data-browser-tabs]");
  const address = panel.querySelector("[data-browser-address]");
  const status = panel.querySelector("[data-browser-status]");
  const retry = panel.querySelector('[data-browser-action="retry"]');
  const viewport = panel.querySelector("[data-browser-viewport]");
  const image = panel.querySelector("[data-browser-frame]");
  const keys = new Set(["Backspace", "Delete", "Enter", "Tab", "Escape", "Home", "End", "PageUp", "PageDown",
    "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);
  let transport;
  let active = false;
  let chat = false;
  let expanded = preference(expandedKey) === "true";
  let sidebarExpanded = false;
  let height = Number(preference(heightKey)) || 360;
  let streamId = null;
  let streams = [];
  let workspaces = [];
  let allTabs = [];
  let tabSignature = "";
  let polling;
  let timer;
  let retryRequested = false;
  let state = "idle";
  let selected = null;
  let frame = null;
  let tabs = [];
  let operations = Promise.resolve();
  let generation = 0;
  let operationError = "";

  function preference(key) {
    try { return window.localStorage.getItem(key); } catch { return null; }
  }

  function storePreference(key, value) {
    try { window.localStorage.setItem(key, String(value)); } catch {}
  }

  function streamName(id) {
    if (!id) return "Без потока";
    const stream = streams.find(entry => entry.streamId === id);
    const workspace = stream
      ? workspaces.find(entry => entry.id === stream.workspaceId)
      : workspaces.find(entry => entry.streams?.some(item => item.id === id));
    const nested = workspace?.streams?.find(item => item.id === id);
    const streamLabel = stream?.streamName || stream?.streamDisplayName || nested?.displayName || nested?.name || id;
    return `${workspace?.name || stream?.workspaceName || "Workspace"} — ${streamLabel}`;
  }

  function availableInChat() {
    return Boolean(chat && streamId && rail && window.getComputedStyle(rail).display !== "none");
  }

  function renderLayout() {
    const ownTabs = availableInChat() ? allTabs.filter(tab => tab.streamId === streamId) : [];
    if (sidebar) {
      sidebar.hidden = ownTabs.length === 0;
      sidebarExpanded = ownTabs.length > 0 && expanded;
      sideToggle.setAttribute("aria-expanded", String(sidebarExpanded));
      sideToggle.title = sidebarExpanded ? "Свернуть браузер" : "Развернуть браузер";
      sideHost.hidden = !sidebarExpanded;
      resizer.hidden = !sidebarExpanded;
      if (root.hasAttribute("data-activity-browser-expanded") !== sidebarExpanded) {
        root.toggleAttribute("data-activity-browser-expanded", sidebarExpanded);
        document.dispatchEvent(new CustomEvent("agenthub:activity-browser-layout"));
      }
    }
    const host = active ? fullHost : sidebarExpanded ? sideHost : null;
    if (host && panel.parentElement !== host) host.append(panel);
    if (active || sidebarExpanded) updateTabs(active ? allTabs : ownTabs);
  }

  function applyHeight(value, persist = false) {
    height = Math.round(Math.min(1200, Math.max(180, value)));
    sidebar?.style.setProperty("--activity-browser-height", `${height}px`);
    resizer?.setAttribute("aria-valuenow", String(height));
    if (persist) storePreference(heightKey, height);
  }

  function showState() {
    for (const button of panel.querySelectorAll("[data-browser-action]")) {
      if (button === retry) continue;
      button.disabled = state !== "ready" || (button.dataset.browserAction !== "new" && !selected);
    }
    address.disabled = state !== "ready" || !selected;
    retry.hidden = state !== "failed";
    const message = operationError || ({
      idle: "Подключение к браузеру…",
      starting: "Запускается Chromium. При первом запуске Hub скачивает браузер.",
      failed: "Не удалось запустить Chromium.",
      ready: tabs.length ? "" : "Открой вкладку или попроси агента открыть сайт.",
    })[state] || "";
    if (status.textContent !== message) status.textContent = message;
    viewport.hidden = !frame;
  }

  function select(id) {
    if (selected === id) return;
    selected = id;
    frame = null;
    image.removeAttribute("src");
    address.value = tabs.find(tab => tab.id === id)?.url ?? "";
    for (const element of list.querySelectorAll("[data-browser-tab-id]")) {
      element.setAttribute("aria-pressed", String(element.dataset.browserTabId === selected));
    }
    showState();
    schedule(0);
  }

  function updateTabs(next) {
    const decorated = next.map(tab => ({ ...tab, label: active ? streamName(tab.streamId) : "" }));
    const signature = JSON.stringify([active, decorated]);
    if (signature === tabSignature) return;
    tabSignature = signature;
    tabs = decorated;
    if (!tabs.some(tab => tab.id === selected)) select(tabs[0]?.id ?? null);
    const activeElement = document.activeElement;
    const focused = list.contains(activeElement) ? activeElement.dataset.browserTabId : null;
    const focusRole = focused && activeElement.dataset.browserTabRole;
    const elements = tabs.map(tab => {
      const wrapper = document.createElement("div");
      wrapper.className = "browser-panel-tab";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "browser-panel-tab-label";
      button.dataset.browserTabId = tab.id;
      button.dataset.browserTabRole = "select";
      button.textContent = tab.url === "about:blank" ? "Новая вкладка" : tab.url;
      button.title = button.textContent;
      button.setAttribute("aria-pressed", String(tab.id === selected));
      button.addEventListener("click", () => select(tab.id));
      const close = document.createElement("button");
      close.type = "button";
      close.dataset.browserTabId = tab.id;
      close.dataset.browserTabRole = "close";
      close.textContent = "×";
      close.setAttribute("aria-label", `Закрыть вкладку ${button.textContent}`);
      close.addEventListener("click", () => send("close", {}, tab.id));
      wrapper.append(button, close);
      return wrapper;
    });
    if (active && elements.length) {
      const groups = new Map();
      for (let i = 0; i < tabs.length; i += 1) {
        const tab = tabs[i];
        let group = groups.get(tab.streamId);
        if (!group) {
          const label = document.createElement("span");
          label.className = "browser-panel-group-name";
          label.textContent = tab.label;
          group = document.createElement("div");
          group.className = "browser-panel-tab-group";
          group.dataset.browserStreamGroup = tab.streamId ?? "";
          group.setAttribute("role", "group");
          group.setAttribute("aria-label", tab.label);
          group.append(label);
          groups.set(tab.streamId, group);
        }
        group.append(elements[i]);
      }
      list.replaceChildren(...groups.values());
    } else list.replaceChildren(...elements);
    if (focused) {
      [...list.querySelectorAll("[data-browser-tab-id]")].find(button =>
        button.dataset.browserTabId === focused && button.dataset.browserTabRole === focusRole
      )?.focus();
    }
    if (document.activeElement !== address) {
      address.value = tabs.find(tab => tab.id === selected)?.url ?? "";
    }
  }

  function visible() {
    return !document.hidden && Boolean(transport) && (active || availableInChat());
  }

  function displayedTab() {
    return active || sidebarExpanded ? selected : null;
  }

  function schedule(delay) {
    clearTimeout(timer);
    if (visible() && !polling) timer = setTimeout(poll, delay);
  }

  async function poll() {
    if (!visible() || polling) return;
    const current = new AbortController();
    polling = current;
    let quickRefresh = false;
    try {
      const requested = displayedTab();
      const result = await transport({ action: "view", tabId: requested ?? undefined,
        frameId: requested ? frame?.id : undefined }, current.signal);
      if (current.signal.aborted) return;
      state = result.state;
      allTabs = Array.isArray(result.tabs) ? result.tabs : [];
      renderLayout();
      quickRefresh = displayedTab() !== requested;
      if (!quickRefresh && requested && result.frame) {
        frame = result.frame;
        image.src = "data:image/jpeg;base64," + frame.jpeg;
      }
      if (active && (state === "idle" || (state === "failed" && retryRequested))) {
        retryRequested = false;
        const startup = await transport({ action: "start" }, current.signal);
        if (current.signal.aborted) return;
        state = startup.state;
      }
      showState();
    } catch (error) {
      if (!current.signal.aborted) {
        status.textContent = error.message || "Браузер Agent Hub недоступен.";
      }
    } finally {
      polling = null;
      schedule(quickRefresh ? 0 : displayedTab() ? 400 : active ? 800 : 1500);
    }
  }

  function send(action, params = {}, tabId = selected) {
    const epoch = generation;
    const input = ["click", "scroll", "text", "key"].includes(action);
    operations = operations.then(async () => {
      if (epoch !== generation || (input && tabId !== selected)) return;
      operationError = "";
      const result = await transport({ action, tabId, ...params, ...(action === "new" && streamId ? { streamId } : {}) });
      if (epoch !== generation) return;
      if (result.selected) select(result.selected);
      schedule(0);
    }).catch(error => {
      if (epoch === generation) {
        operationError = error.message || "Не удалось выполнить действие браузера.";
        showState();
      }
    });
  }

  for (const button of panel.querySelectorAll("button[data-browser-action]:not([type=submit])")) {
    button.addEventListener("click", () => {
      const action = button.dataset.browserAction;
      if (action === "retry") {
        retryRequested = true;
        operationError = "";
        schedule(0);
      } else send(action);
    });
  }
  panel.querySelector("form").addEventListener("submit", event => {
    event.preventDefault();
    if (address.disabled) return;
    const value = address.value.trim();
    if (!value) return;
    const url = /^(?:[a-z][a-z0-9+.-]*:\/\/|about:)/iu.test(value) ? value : "https://" + value;
    send("navigate", { url });
    address.blur();
  });

  function coordinates(event) {
    if (!frame || !image.complete || !image.naturalWidth) return null;
    const rect = image.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    return {
      x: (event.clientX - rect.left) * frame.width / rect.width,
      y: (event.clientY - rect.top) * frame.height / rect.height,
    };
  }
  image.addEventListener("click", event => {
    const point = coordinates(event);
    if (!point) return;
    viewport.focus({ preventScroll: true });
    send("click", point);
  });
  image.addEventListener("wheel", event => {
    const point = coordinates(event);
    if (!point) return;
    event.preventDefault();
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? frame.height : 1;
    send("scroll", { ...point, deltaX: event.deltaX * scale, deltaY: event.deltaY * scale });
  }, { passive: false });
  viewport.addEventListener("keydown", event => {
    if (!selected || event.isComposing || (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return;
    const printable = Array.from(event.key).length === 1;
    if (!printable && !keys.has(event.key)) return;
    event.preventDefault();
    if (printable && !event.ctrlKey && !event.metaKey && !event.altKey) send("text", { text: event.key });
    else {
      const modifiers = [
        event.ctrlKey && "Control", event.metaKey && "Meta", event.altKey && "Alt", event.shiftKey && "Shift",
      ].filter(Boolean);
      send("key", { key: [...modifiers, printable ? event.key.toLowerCase() : event.key].join("+") });
    }
  });
  viewport.addEventListener("paste", event => {
    const text = event.clipboardData?.getData("text/plain");
    if (!text || !selected) return;
    event.preventDefault();
    send("text", { text });
  });

  sideToggle?.addEventListener("click", () => {
    expanded = !expanded;
    storePreference(expandedKey, expanded);
    resetPoll();
  });

  if (resizer) {
    applyHeight(height);
    let resize;
    resizer.addEventListener("pointerdown", event => {
      if (event.button !== 0 || !event.isPrimary) return;
      resize = { id: event.pointerId, y: event.clientY, height, renderedHeight: sideHost.clientHeight };
      resizer.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    resizer.addEventListener("pointermove", event => {
      if (event.pointerId === resize?.id) applyHeight(resize.renderedHeight + event.clientY - resize.y);
    });
    resizer.addEventListener("pointerup", event => {
      if (event.pointerId !== resize?.id) return;
      applyHeight(height, true);
      resize = null;
    });
    resizer.addEventListener("lostpointercapture", () => {
      if (resize) applyHeight(resize.height);
      resize = null;
    });
    resizer.addEventListener("keydown", event => {
      const delta = { ArrowUp: -24, ArrowDown: 24 }[event.key];
      if (!delta) return;
      applyHeight(sideHost.clientHeight + delta, true);
      event.preventDefault();
    });
    window.addEventListener("resize", resetPoll);
    new MutationObserver(resetPoll).observe(root, { attributes: true,
      attributeFilter: ["data-activity-rail-visibility", "data-surface"] });
  }

  function resetPoll() {
    generation += 1;
    clearTimeout(timer);
    polling?.abort();
    renderLayout();
    showState();
    schedule(0);
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      generation += 1;
      clearTimeout(timer);
      polling?.abort();
    } else schedule(0);
  });
  window.AgentHubBrowserPanel = Object.freeze({
    bind(request) {
      transport = request;
      schedule(0);
    },
    setActive(value, chatValue = false) {
      if (active === value && chat === chatValue) return;
      active = value;
      chat = chatValue;
      resetPoll();
    },
    setStream(id, knownStreams, knownWorkspaces) {
      const changed = streamId !== id;
      const catalogChanged = streams !== knownStreams || workspaces !== knownWorkspaces;
      if (!changed && !catalogChanged) return;
      streamId = id;
      streams = knownStreams;
      workspaces = knownWorkspaces;
      if (changed && chat) {
        operationError = "";
        resetPoll();
      } else renderLayout();
    },
  });
})();
