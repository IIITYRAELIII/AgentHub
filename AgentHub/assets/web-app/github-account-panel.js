(() => {
  const states = new WeakMap();
  const ui = () => window.AgentHubInterfaceLanguage;
  const label = (node, key, parameters) => ui().bind(node, "github.account." + key, parameters);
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
      ui().bind(question, "github.account.about", undefined, ["aria-label"]);
      question.setAttribute("aria-describedby", "github-account-help");
      const note = label(element("div", "", "workspace-task-workflow-tooltip"), "accountHelp");
      note.id = "github-account-help";
      note.setAttribute("role", "tooltip");
      help.append(question, note);
      help.addEventListener("pointerenter", event => { if (event.pointerType === "mouse") help.open = true; });
      help.addEventListener("pointerleave", () => { if (!help.contains(document.activeElement)) help.open = false; });
      help.addEventListener("keydown", event => { if (event.key === "Escape") { help.open = false; question.blur(); } });
      heading.append(title, help);
      const status = element("span", "", "server-component-status");
      const identity = element("small");
      const connect = ui().bind(element("button", "", "chip-button"), "server.login.signIn");
      connect.type = "button";
      const disconnect = label(element("button", "", "chip-button ghost"), "disconnect");
      disconnect.type = "button";
      const login = element("div", "", "github-browser-login");
      const link = label(element("a", "", "chip-button"), "open");
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      const cancel = label(element("button", "", "chip-button ghost"), "cancel");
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
      const browserCheck = label(element("button", "", "chip-button ghost"), "check");
      const browserOpen = label(element("button", "", "chip-button"), "browserSignIn");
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
        label(browserStatus, "checking");
        emit("server:github-browser-session", { open });
      };
      browserCheck.addEventListener("click", () => view.checkBrowser());
      browserOpen.addEventListener("click", () => view.checkBrowser(true));
      connect.addEventListener("click", () => {
        if (view.busy || connect.disabled) return;
        view.busy = true;
        label(error, "authorize");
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
    const status = ["connected", "disconnected", "recovering", "expired"].includes(accountState.status)
      ? accountState.status : "unavailable";
    label(view.status, status);
    view.identity.textContent = account ? `${account.login} · ${account.name} <${account.email}>` : "";
    view.disconnect.hidden = !account;
    view.connect.hidden = view.waiting;
    view.connect.disabled = view.busy || !available;
    view.disconnect.disabled = view.busy || !available;
    const web = view.browserSession;
    view.browserActions.hidden = view.browserStatus.hidden = !account || view.waiting;
    view.browserCheck.disabled = view.browserOpen.disabled = view.busy || !available;
    view.browserOpen.hidden = !["signed-out", "mismatch"].includes(web?.status);
    label(view.browserOpen, web?.status === "mismatch" ? "browserSwitch" : "browserSignIn");
    const reusedLogin = web?.status === "mismatch" && web.login.toLowerCase() === account?.login.toLowerCase();
    const browserStatus = view.checking ? "checking" : web?.open ? "browserChoose"
      : ({ matched: "browserMatched", "signed-out": "browserRequired",
        mismatch: reusedLogin ? "browserDifferentId" : "browserDifferent",
        unavailable: "browserUnavailable" })[web?.status] ?? "browserUnchecked";
    ui().bind(view.browserStatus, () => {
      const language = ui();
      return language.text("github.account." + browserStatus, {
        account: reusedLogin ? language.text("github.account.byId", { id: account.id }) : account?.login,
        login: web?.login ?? account?.login,
      });
    });
  }
  function setLogin(root, login) {
    const view = states.get(root);
    if (!view) return;
    view.waiting = Boolean(login);
    view.login.hidden = !login;
    view.link.hidden = !login?.authorizationUrl;
    if (login?.authorizationUrl) view.link.href = login.authorizationUrl;
    else view.link.removeAttribute("href");
    label(view.link, login?.managed ? "openHere" : "open");
    view.connect.hidden = view.waiting;
    view.browserActions.hidden = view.browserStatus.hidden = !view.accountKey || view.waiting;
    if (!login) return;
    if (login.status === "preparing") label(view.error, "preparing");
    else if (login.managed) label(view.error, "confirm");
    else if (login.openError) setDiagnostic(view.error, login.openError);
    else label(view.error, "waiting");
  }
  function setDiagnostic(node, message) {
    ui().bind(node, null);
    node.textContent = message;
  }

  function finish(root, message = "") {
    const view = states.get(root);
    if (!view) return;
    view.busy = view.checking = false;
    setDiagnostic(view.error, message);
  }
  window.AgentHubGitHubAccountPanel = { render, finish, setLogin, check: root => states.get(root)?.checkBrowser() };
})();
