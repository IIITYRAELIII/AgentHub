/* Модель карточки входа в аккаунт провайдера на странице «Сервер».
   Ссылку и код видит только клиент, запустивший текущую попытку входа.
   Общий снапшот хранит только состояние. */
(function () {
  const LABELS = Object.freeze({ codex: "Codex", claude: "Claude" });
  const STATUS = Object.freeze({
    pending: "Ожидает входа в браузере",
    cancelled: "Вход отменён",
    failed: "Ошибка входа",
  });
  const MAX_CODE_LENGTH = 4096;

  function accountPresentation(current) {
    if (current?.state === "checking") return { key: "server.login.checking", text: "Проверяем аккаунт…" };
    if (current?.state === "signed-out") return { key: "server.login.signedOut", text: "Не выполнен вход" };
    if (current?.state !== "signed-in") return { key: "server.login.unknown", text: "Не удалось определить аккаунт" };
    if (current.email) return { text: String(current.email) };
    if (["apiKey", "api_key"].includes(current.method)) return { key: "server.login.apiKey", text: "API-ключ" };
    if (["amazonBedrock", "bedrock"].includes(current.method)) return { text: "Amazon Bedrock" };
    if (current.method === "vertex") return { text: "Google Vertex AI" };
    return { key: "server.login.connected", text: "Аккаунт подключён, почта недоступна" };
  }

  /* `claude auth login` читает из stdin строку вида code#state. */
  function isManualCode(value) {
    const text = String(value ?? "").trim();
    const parts = text.split("#");
    return Boolean(text) && text.length <= MAX_CODE_LENGTH && !/\s/u.test(text)
      && parts.length === 2 && Boolean(parts[0]) && Boolean(parts[1]);
  }

  function accountView(account = {}, local = null) {
    const provider = String(account?.provider ?? "");
    const status = String(account?.status ?? "idle");
    const pending = status === "pending";
    const attemptId = account?.attemptId ? String(account.attemptId) : null;
    const ownAttempt = pending && Boolean(attemptId) && String(local?.attemptId ?? "") === attemptId;
    const authUrl = ownAttempt && /^https:\/\//u.test(String(local?.authUrl ?? "")) ? String(local.authUrl) : null;
    const presentation = accountPresentation(account?.currentAccount);
    const loginStatusText = Object.hasOwn(STATUS, status) ? STATUS[status] : null;
    return {
      provider,
      attemptId,
      status,
      label: LABELS[provider] ?? provider,
      statusText: presentation.text,
      statusKey: presentation.key ?? null,
      loginStatusText,
      loginStatusKey: loginStatusText ? `server.login.${status}` : null,
      error: (status === "failed" || pending) && account?.error ? String(account.error) : null,
      startText: pending ? "Войти заново" : "Войти",
      startKey: pending ? "server.login.signInAgain" : "server.login.signIn",
      authUrl,
      userCode: ownAttempt ? local?.userCode ?? null : null,
      canCancel: pending,
      acceptsCode: ownAttempt && provider === "claude",
      codeHint: "Если вход не завершился сам, откройте страницу входа и вставьте показанный код.",
    };
  }

  /* Локальная попытка переживает снапшоты, снятые до её запуска: её удаляет
     только завершение этой же попытки или появление более новой. */
  function retainLocal(account, local) {
    if (!local?.attemptId) return false;
    const attemptId = account?.attemptId ? String(account.attemptId) : null;
    if (attemptId === String(local.attemptId)) return account?.status === "pending";
    return !(attemptId && Number(attemptId) > Number(local.attemptId));
  }

  function codeSubmission(view, draft) {
    if (!view?.acceptsCode || !isManualCode(draft)) return null;
    return { provider: view.provider, attemptId: view.attemptId, code: String(draft).trim() };
  }

  /* Ключ перерисовки без черновика кода: снапшоты не пересоздают поле, пока
     пользователь вводит код. */
  function renderKey(views) {
    return JSON.stringify((views ?? []).map((view) => [
      view.provider, view.attemptId, view.status, view.statusText, view.loginStatusText,
      view.statusKey, view.error, Boolean(view.authUrl), Boolean(view.userCode), view.acceptsCode,
    ]));
  }

  window.AgentHubProviderLoginPanel = Object.freeze({
    accountView, codeSubmission, isManualCode, renderKey, retainLocal,
  });
})();
