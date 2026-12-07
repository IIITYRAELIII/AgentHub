(() => {
  "use strict";

  const panel = document.querySelector("[data-browser-panel]");
  if (!panel) return;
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
    if (next.length === tabs.length && next.every((tab, i) => tab.id === tabs[i].id && tab.url === tabs[i].url)) return;
    tabs = next;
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
    list.replaceChildren(...elements);
    if (focused) {
      [...list.querySelectorAll("[data-browser-tab-id]")].find(button =>
        button.dataset.browserTabId === focused && button.dataset.browserTabRole === focusRole
      )?.focus();
    }
    if (document.activeElement !== address) {
      address.value = tabs.find(tab => tab.id === selected)?.url ?? "";
    }
  }

  function visible() { return active && !document.hidden && Boolean(transport); }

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
      const requested = selected;
      const result = await transport({ action: "view", tabId: requested ?? undefined, frameId: frame?.id }, current.signal);
      if (current.signal.aborted) return;
      state = result.state;
      updateTabs(result.tabs);
      quickRefresh = selected !== requested;
      if (!quickRefresh && result.frame) {
        frame = result.frame;
        image.src = "data:image/jpeg;base64," + frame.jpeg;
      }
      if (state === "idle" || (state === "failed" && retryRequested)) {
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
      schedule(quickRefresh ? 0 : selected ? 400 : 800);
    }
  }

  function send(action, params = {}, tabId = selected) {
    const epoch = generation;
    const input = ["click", "scroll", "text", "key"].includes(action);
    operations = operations.then(async () => {
      if (epoch !== generation || (input && tabId !== selected)) return;
      operationError = "";
      const result = await transport({ action, tabId, ...params });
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
    setActive(value) {
      if (active === value) return;
      active = value;
      generation += 1;
      if (!active) {
        clearTimeout(timer);
        polling?.abort();
      } else {
        showState();
        schedule(0);
      }
    },
  });
})();
