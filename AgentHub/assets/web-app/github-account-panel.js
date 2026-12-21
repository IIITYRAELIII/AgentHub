(() => {
  const states = new WeakMap();
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  function render(root, accountState = {}, emit, browserSession) {
    if (!root) return;
    let view = states.get(root);
    if (!view) {
      const heading = element("div", "", "github-account-heading");
      const title = element("strong", "GitHub");
      const help = element("details", "", "workspace-task-workflow-help-popover");
      const question = element("summary", "?", "workspace-task-workflow-help");
      question.setAttribute("aria-label", "О подключении GitHub");
      question.setAttribute("aria-describedby", "github-account-help");
      const note = element("div", "Git и GitHub API используют подключённый аккаунт. Веб-сессия агентов хранится в Chromium на компьютере с Hub.", "workspace-task-workflow-tooltip");
      note.id = "github-account-help";
      note.setAttribute("role", "tooltip");
      help.append(question, note);
      help.addEventListener("pointerenter", event => { if (event.pointerType === "mouse") help.open = true; });
      help.addEventListener("pointerleave", () => { if (!help.contains(document.activeElement)) help.open = false; });
      help.addEventListener("keydown", event => { if (event.key === "Escape") { help.open = false; question.blur(); } });
      heading.append(title, help);
      const status = element("span", "", "server-component-status");
      const identity = element("small");
      const connect = element("button", "Войти", "chip-button");
      connect.type = "button";
      const disconnect = element("button", "Отключить", "chip-button ghost");
      disconnect.type = "button";
      const login = element("div", "", "github-browser-login");
      const link = element("a", "Открыть GitHub", "chip-button");
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      const cancel = element("button", "Отменить вход", "chip-button ghost");
      cancel.type = "button";
      login.append(link, cancel);
      login.hidden = true;
      const error = element("small");
      error.setAttribute("role", "status");
      const actions = element("div", "", "server-account-actions");
      actions.append(connect, disconnect);
      const browserStatus = element("small");
      browserStatus.setAttribute("role", "status");
      const browserActions = element("div", "", "server-account-actions");
      const browserCheck = element("button", "Проверить сессию Chromium", "chip-button ghost");
      const browserOpen = element("button", "Войти в Chromium", "chip-button");
      browserCheck.type = browserOpen.type = "button";
      browserActions.append(browserOpen, browserCheck);
      root.append(heading, status, identity, actions, login, browserStatus, browserActions, error);
      view = { status, identity, connect, disconnect, error, login, link,
        browserStatus, browserActions, browserCheck, browserOpen, busy: false, waiting: false, checking: false };
      states.set(root, view);
      view.checkBrowser = (open = false) => {
        if (view.busy || view.waiting || !view.accountKey) return;
        view.busy = view.checking = true;
        connect.disabled = disconnect.disabled = browserCheck.disabled = browserOpen.disabled = true;
        browserStatus.textContent = "Проверяем сессию Chromium…";
        emit("server:github-browser-session", { open });
      };
      browserCheck.addEventListener("click", () => view.checkBrowser());
      browserOpen.addEventListener("click", () => view.checkBrowser(true));
      connect.addEventListener("click", () => {
        if (view.busy || connect.disabled) return;
        view.busy = true;
        error.textContent = "Подготовка входа через GitHub…";
        connect.disabled = disconnect.disabled = true;
        emit("server:github-connect", {});
      });
      cancel.addEventListener("click", () => emit("server:github-cancel", {}));
      disconnect.addEventListener("click", () => {
        if (view.busy || disconnect.disabled) return;
        view.busy = true;
        connect.disabled = disconnect.disabled = true;
        emit("server:github-disconnect", {});
      });
    }
    const account = accountState.account;
    const accountKey = account ? `${accountState.connectionId ?? account.id}:${account.login}` : null;
    if (view.accountKey !== accountKey) view.browserSession = null;
    view.accountKey = accountKey;
    if (browserSession) view.browserSession = browserSession;
    const available = Boolean(accountState.status && accountState.status !== "unavailable");
    view.status.textContent = ({ connected: "Подключён", disconnected: "Не подключён",
      recovering: "Доступ временно потерян — восстанавливаем вход",
      expired: "Авторизация истекла — войди через GitHub снова" })[accountState.status] ?? "Подключение недоступно";
    view.identity.textContent = account ? `${account.login} · ${account.name} <${account.email}>` : "";
    view.disconnect.hidden = !account;
    view.connect.hidden = view.waiting;
    view.connect.disabled = view.busy || !available;
    view.disconnect.disabled = view.busy || !available;
    const web = view.browserSession;
    view.browserActions.hidden = view.browserStatus.hidden = !account || view.waiting;
    view.browserCheck.disabled = view.browserOpen.disabled = view.busy || !available;
    view.browserOpen.hidden = !["signed-out", "mismatch"].includes(web?.status);
    view.browserOpen.textContent = web?.status === "mismatch" ? "Сменить аккаунт в Chromium" : "Войти в Chromium";
    const reusedLogin = web?.status === "mismatch" && web.login.toLowerCase() === account?.login.toLowerCase();
    const selected = reusedLogin ? `аккаунт GitHub с ID ${account.id}` : account?.login;
    view.browserStatus.textContent = view.checking ? "Проверяем сессию Chromium…" : web?.open
      ? `В окне Chromium на компьютере с Hub выбери ${selected}. Затем проверь сессию.`
      : ({
          matched: `Сессия Chromium подтверждена для ${web?.login ?? account?.login}`,
          "signed-out": "В Chromium требуется вход в GitHub",
          mismatch: reusedLogin ? `В Chromium открыт другой аккаунт GitHub. Выбери ${selected}.`
            : `В Chromium открыт аккаунт ${web?.login}. Выбери ${selected}.`,
          unavailable: "Не удалось проверить сессию Chromium",
        })[web?.status] ?? "Сессия Chromium ещё не проверена";
  }
  function setLogin(root, login) {
    const view = states.get(root);
    if (!view) return;
    view.waiting = Boolean(login);
    view.login.hidden = !login;
    view.link.hidden = !login?.authorizationUrl;
    if (login?.authorizationUrl) view.link.href = login.authorizationUrl;
    else view.link.removeAttribute("href");
    view.link.textContent = login?.managed ? "Открыть GitHub в этом браузере" : "Открыть GitHub";
    view.connect.hidden = view.waiting;
    view.browserActions.hidden = view.browserStatus.hidden = !view.accountKey || view.waiting;
    if (login) view.error.textContent = login.status === "preparing" ? "Готовим Chromium на компьютере с Hub…"
      : login.managed ? "Подтверди вход в окне Chromium на компьютере с Hub."
        : login.openError || "Ожидание подтверждения на GitHub…";
  }
  function finish(root, message = "") {
    const view = states.get(root);
    if (!view) return;
    view.busy = view.checking = false;
    view.error.textContent = message;
  }
  window.AgentHubGitHubAccountPanel = { render, finish, setLogin, check: root => states.get(root)?.checkBrowser() };
})();
