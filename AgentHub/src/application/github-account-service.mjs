import { randomUUID } from "node:crypto";
import { GitHubAccountVault } from "../infrastructure/filesystem/github-account-vault.mjs";
import { GitHubBrowserAuthorization } from "../infrastructure/network/github-browser-authorization.mjs";
import { GITHUB_OAUTH_REFRESH_RETRY_MS } from "../infrastructure/network/github-oauth-protocol.mjs";

const safeText = (value, name) => {
  const text = String(value ?? "").trim();
  if (!text || text.length > 1024 || /[\x00-\x1f\x7f<>]/u.test(text)) throw new Error(`GitHub returned an invalid ${name}`);
  return text;
};
export class GitHubAccountService {
  #revision = 0;
  #writes = Promise.resolve();
  #pending = new Set();
  #paused = false;
  #disposed = false;
  #login = null;
  #preparing = Promise.resolve();
  #webPrompt = null;
  #recoveryTimer = null;
  #recoveryGeneration = 0;
  constructor({ directory, vault = new GitHubAccountVault({ directory }), fetchImpl = fetch,
    authorization = new GitHubBrowserAuthorization({ fetchImpl }), now = Date.now,
    setTimer = setTimeout, clearTimer = clearTimeout, browser = null } = {}) {
    this.vault = vault;
    this.fetch = fetchImpl;
    this.authorization = authorization;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.browser = browser;
  }
  async initialize() {
    await this.vault.initialize();
    const row = await this.vault.read();
    await this.#profile(row);
    this.#scheduleRecovery();
    return this;
  }
  #serialize(action) {
    const result = this.#writes.then(action);
    this.#writes = result.catch(() => {});
    return result;
  }
  #admit(action) {
    if (this.#paused || this.#disposed) return Promise.reject(new Error("Подключение GitHub временно недоступно во время остановки Hub"));
    const result = action();
    this.#pending.add(result);
    result.then(() => this.#pending.delete(result), () => this.#pending.delete(result));
    return result;
  }
  #cancelRecovery() {
    ++this.#recoveryGeneration;
    if (this.#recoveryTimer !== null) this.clearTimer(this.#recoveryTimer);
    this.#recoveryTimer = null;
  }
  #scheduleRecovery(delay = 0) {
    this.#cancelRecovery();
    if (this.#paused || this.#disposed) return;
    const generation = this.#recoveryGeneration;
    this.#recoveryTimer = this.setTimer(() => this.#recover(generation), Math.min(delay, 2_147_483_647));
    this.#recoveryTimer?.unref?.();
  }
  async #recover(generation) {
    const current = () => generation === this.#recoveryGeneration;
    if (!current()) return;
    this.#recoveryTimer = null;
    const next = await this.#admit(async () => {
      const row = await this.vault.read();
      const due = await this.vault.nextRefreshAt(row);
      if (due == null || due > this.now() || !current()) return due;
      await this.vault.recover(row, current).catch(() => {});
      const following = await this.vault.nextRefreshAt(await this.vault.read());
      return following != null && following <= this.now() ? this.now() + GITHUB_OAUTH_REFRESH_RETRY_MS : following;
    }).catch(() => this.now() + GITHUB_OAUTH_REFRESH_RETRY_MS);
    if (current() && next != null) this.#scheduleRecovery(Math.max(0, next - this.now()));
  }
  pause() {
    this.#paused = true;
    this.#cancelRecovery();
    if (this.#login || this.#webPrompt) ++this.#revision;
    void this.#clearLogin();
    void this.#closeWebPrompt();
  }
  resume() {
    if (this.#disposed || !this.#paused) return;
    this.#paused = false;
    this.#scheduleRecovery();
  }
  async drain() { await Promise.allSettled([...this.#pending]); }
  async dispose() { this.#disposed = true; this.pause(); await this.drain(); }
  async #profile(row) {
    try { await this.vault.publish(row); }
    catch {
      // Read back a possibly completed rename on the SAME connection identity.
      const selected = await this.vault.selection().catch(() => undefined);
      if (selected === undefined || (selected?.id ?? null) !== (row?.id ?? null)) {
        throw new Error("Не удалось сохранить GitHub-профиль. Проверьте подключение в Hub.");
      }
    }
  }
  async snapshot() {
    // Quiesced readback joins an admitted publication. Ordinary live reads
    // remain independent of the credential writer.
    if (this.#paused) await this.#writes;
    return this.#snapshot();
  }
  async #snapshot() {
    const row = await this.vault.read();
    const account = row ? { id: row.account.id, login: row.account.login, name: row.account.name, email: row.account.email } : null;
    return { status: await this.vault.connectionStatus(row), account, ...(row && { connectionId: row.id }) };
  }
  #clearLogin() {
    const login = this.#login;
    this.#login = null;
    clearTimeout(login?.pageExpiry);
    login?.controller.abort();
    return login?.page?.close();
  }
  #closeWebPrompt() {
    const prompt = this.#webPrompt;
    this.#webPrompt = null;
    return prompt?.close();
  }
  async #inspectBrowser(account) {
    const observed = await this.browser?.inspectGitHubSession();
    if (observed?.status === "signed-out") return observed;
    if (!Number.isSafeInteger(observed?.accountId) || observed.accountId <= 0) return { status: "unavailable" };
    return { status: observed.accountId === account.id ? "matched" : "mismatch", login: observed.login };
  }
  browserSession({ open = false } = {}) { return this.#admit(async () => {
    const revision = this.#revision;
    const before = await this.snapshot();
    if (!before.account) return { githubAccount: before, browserSession: { status: "unavailable" } };
    let browserSession = await this.#inspectBrowser(before.account);
    const assertCurrent = current => {
      if (revision !== this.#revision || this.#paused || current.connectionId !== before.connectionId) {
        throw new Error("Подключение GitHub изменилось. Проверь сессию Chromium ещё раз.");
      }
    };
    const githubAccount = await this.snapshot();
    assertCurrent(githubAccount);
    if (browserSession.status === "matched") await this.#closeWebPrompt();
    else if (open && this.browser && ["signed-out", "mismatch"].includes(browserSession.status)) {
      if (!this.#webPrompt?.isOpen()) {
        const page = await this.browser.openGitHubSignIn(browserSession.status === "mismatch"
          ? "https://github.com/" : "https://github.com/login");
        try { assertCurrent(await this.snapshot()); }
        catch (error) { await page.close(); throw error; }
        this.#webPrompt = page;
      }
    }
    if (["signed-out", "mismatch"].includes(browserSession.status) && this.#webPrompt?.isOpen()) {
      browserSession = { ...browserSession, open: true };
    }
    return { githubAccount, browserSession };
  }); }
  async #prepareLogin(login) {
    const signal = login.controller.signal;
    let request;
    const start = () => {
      signal.throwIfAborted();
      return request ??= this.authorization.start({ signal });
    };
    try {
      signal.throwIfAborted();
      if (this.browser) {
        try {
          login.page = await this.browser.openGitHubSignIn(async () => {
            const flow = await start();
            signal.throwIfAborted();
            if (this.now() >= flow.expiresAt) throw new Error("Время входа в GitHub истекло.");
            return flow.authorizationUrl;
          }, { signal });
        } catch (error) { login.openError = error.message; }
      }
      login.flow = await start();
      signal.throwIfAborted();
      if (this.now() >= login.flow.expiresAt) throw new Error("Время входа в GitHub истекло.");
      if (login.page) {
        login.pageExpiry = setTimeout(() => { void login.page.close(); }, login.flow.expiresAt - this.now());
        login.pageExpiry.unref();
      }
    } catch (error) {
      await login.page?.close();
      login.error = error;
    } finally { login.prepared = true; }
  }
  async #loginView(login, status) {
    const githubAccount = await this.snapshot();
    if (this.#login !== login || login.revision !== this.#revision) throw new Error("Вход GitHub заменён более новым действием");
    if (!login.prepared) {
      return { githubAccount, login: { attemptId: login.attemptId, status: "preparing", waitMs: 1000 } };
    }
    if (login.error || this.now() >= login.flow.expiresAt) {
      await this.#clearLogin();
      throw login.error ?? new Error("Время входа в GitHub истекло.");
    }
    login.presented = true;
    return { githubAccount, login: { attemptId: login.attemptId,
      authorizationUrl: login.flow.authorizationUrl, expiresAt: login.flow.expiresAt, waitMs: login.flow.intervalMs,
      ...(status && { status }), ...(login.page?.isOpen() && { managed: true }),
      ...(login.openError && { openError: login.openError }) } };
  }
  startLogin() { return this.#admit(async () => {
    const revision = ++this.#revision;
    await Promise.all([this.#clearLogin(), this.#closeWebPrompt()]);
    const login = { attemptId: randomUUID(), revision, controller: new AbortController(), pending: null };
    if (!this.browser) await this.#prepareLogin(login);
    await this.#serialize(async () => {
      if (revision !== this.#revision || this.#paused) throw new Error("Вход GitHub заменён более новым действием");
      this.#login = login;
    });
    if (this.browser) this.#preparing = this.#preparing.then(() => this.#prepareLogin(login));
    return this.#loginView(login);
  }); }
  pollLogin(attemptId) { return this.#admit(async () => {
    const login = this.#login;
    if (!login || login.attemptId !== attemptId) throw new Error("Вход GitHub уже завершён или заменён");
    if (!login.presented) return this.#loginView(login, "pending");
    if (!login.pending) login.pending = (async () => {
      let keep = false;
      try {
        const result = await this.authorization.poll(login.flow);
        if (this.#login !== login || login.revision !== this.#revision || this.#paused) throw new Error("Вход GitHub заменён более новым действием");
        if (result.status === "pending") {
          keep = true;
          return { githubAccount: await this.snapshot(), login: { status: "pending", waitMs: result.waitMs } };
        }
        if (result.status === "authorized") {
          await this.#connect(result.token, { revision: login.revision, expiresAt: result.expiresAt,
            refreshToken: result.refreshToken, refreshExpiresAt: result.refreshExpiresAt });
          let githubAccount = await this.snapshot();
          const current = () => this.#login === login && login.revision === this.#revision;
          let browserSession;
          if (current() && login.page && githubAccount.account) {
            const checked = await this.#inspectBrowser(githubAccount.account);
            const latest = await this.snapshot();
            if (latest.connectionId === githubAccount.connectionId) browserSession = checked;
            githubAccount = latest;
          }
          return { githubAccount, login: { status: "connected" },
            ...(browserSession && current() && { browserSession }) };
        }
        return { githubAccount: await this.snapshot(), login: { status: result.status, message: result.message } };
      } finally { if (!keep && this.#login === login) await this.#clearLogin(); }
    })();
    try { return await login.pending; }
    finally { login.pending = null; }
  }); }
  cancelLogin(attemptId) { return this.#admit(async () => {
    let closing;
    if (this.#login?.attemptId === attemptId) { ++this.#revision; closing = this.#clearLogin(); }
    // Invalidate immediately, then join the actual winner through publication,
    // durable readback and cleanup before acknowledging the selected account.
    const [result] = await Promise.all([
      this.#serialize(async () => ({ githubAccount: await this.#snapshot() })),
      closing,
    ]);
    return result;
  }); }
  async #request(pathname, token, options = {}) {
    if (!/^\/(?!\/)/u.test(pathname)) throw new Error("GitHub API requires a relative path");
    let response;
    try {
      response = await this.fetch(`https://api.github.com${pathname}`, { ...options, redirect: "error",
        signal: options.signal ?? AbortSignal.timeout(30_000),
        headers: { Accept: "application/vnd.github+json", "User-Agent": "AgentHub", "X-GitHub-Api-Version": "2022-11-28",
          ...options.headers, Authorization: `Bearer ${token}` } });
    } catch { throw new Error("Не удалось связаться с GitHub"); }
    if (!response.ok) {
      const error = new Error(response.status === 401 ? "Авторизация GitHub истекла. Переподключите аккаунт."
        : `GitHub отказал в операции (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return response;
  }
  async #json(pathname, token) {
    const response = await this.#request(pathname, token);
    try {
      const reader = response.body.getReader(), chunks = [];
      let bytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > 1024 * 1024) { await reader.cancel(); throw new Error(); }
          chunks.push(Buffer.from(value));
        }
      } finally { reader.releaseLock(); }
      return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
    } catch { throw new Error("GitHub returned an unreadable account response"); }
  }
  connect(token) { return this.#admit(() => this.#connect(token)); }
  async #connect(token, { revision = null, expiresAt = null, refreshToken, refreshExpiresAt } = {}) {
    if (typeof token !== "string" || !/^[A-Za-z0-9_]{20,255}$/u.test(token)) throw new Error("Укажите GitHub personal access token");
    revision ??= ++this.#revision;
    const user = await this.#json("/user", token);
    if (!Number.isSafeInteger(user.id) || user.id <= 0 || !/^[A-Za-z0-9-]{1,39}$/u.test(user.login)) throw new Error("GitHub returned an invalid account");
    let email = `${user.id}+${user.login}@users.noreply.github.com`;
    // Email scope is optional; the authenticated numeric account's GitHub
    // noreply address works with fine-grained tokens that cannot list emails.
    try {
      const emails = await this.#json("/user/emails", token);
      const primary = Array.isArray(emails) && emails.find(item => item.primary === true && item.verified === true);
      if (primary && typeof primary.email === "string" && primary.email.length <= 254
        && /^[^\s@<>]+@[^\s@<>]+$/u.test(primary.email)) email = primary.email;
    } catch (error) { if (![403, 404].includes(error.status)) throw error; }
    const displayName = String(user.name ?? "").trim();
    const name = displayName && displayName.length <= 200 && !/[\x00-\x1f\x7f<>]/u.test(displayName) ? displayName : user.login;
    const account = { id: user.id, login: user.login, name: safeText(name, "name"), email: safeText(email, "email") };
    if (!/^[^\s@]+@[^\s@]+$/u.test(account.email)) throw new Error("GitHub returned an invalid email");
    return this.#serialize(async () => {
      if (revision !== this.#revision) throw new Error("Подключение GitHub заменено более новым действием");
      const previous = await this.vault.selection();
      if (revision !== this.#revision) throw new Error("Подключение GitHub заменено более новым действием");
      const id = randomUUID();
      await this.vault.save({ id, account, token, expiresAt, refreshToken, refreshExpiresAt });
      try {
        if (revision !== this.#revision) throw new Error("Подключение GitHub заменено более новым действием");
        // Cancellation/replacement replies join this existing serialized
        // section; a rename already in flight cannot silently outlive them.
        await this.#profile({ id, account });
        this.#scheduleRecovery();
      }
      catch (error) { await this.vault.remove(id).catch(() => {}); throw error; }
      if (previous?.id) {
        try { await this.vault.remove(previous.id); }
        catch { throw new Error("GitHub подключён. Предыдущие зашифрованные данные сохранены: их удаление не завершено."); }
      }
      return this.#snapshot();
    });
  }
  disconnect() { return this.#admit(() => this.#disconnect()); }
  async #disconnect() {
    ++this.#revision;
    const closing = Promise.all([this.#clearLogin(), this.#closeWebPrompt()]);
    const publication = this.#serialize(async () => {
      const previous = await this.vault.selection();
      await this.#profile(null);
      this.#cancelRecovery();
      if (previous?.id) {
        try { await this.vault.remove(previous.id); }
        catch { throw new Error("GitHub отключён. Зашифрованные данные сохранены: их удаление не завершено."); }
      }
      return this.#snapshot();
    });
    const [result] = await Promise.all([publication, closing]);
    return result;
  }
  async #requestWithCredential(pathname, options, credential) {
    try { return await this.#request(pathname, credential.token, options); }
    catch (error) { if (error.status === 401) await this.vault.reject(credential.row); throw error; }
  }

  async request(pathname, options = {}, { expectedAccountId = null, prepareOptions = null, verifyAccess = null } = {}) {
    if (expectedAccountId === null) {
      const row = await this.vault.read();
      if (!row) throw new Error("Подключите GitHub-аккаунт");
      return this.#requestWithCredential(pathname, options, await this.#admit(() => this.vault.access(row)));
    }
    return this.#admit(async () => {
      let credential;
      try {
        const row = await this.vault.read();
        if (!row) throw new Error("Подключите GitHub-аккаунт");
        if (row.account.id !== expectedAccountId) {
          throw new Error("Аккаунт GitHub сменился. Проверьте автора и отправьте отчёт снова.");
        }
        credential = await this.vault.access(row);
        if ((await this.vault.selection())?.id !== credential.row.id) {
          throw new Error("Подключение GitHub изменилось. Проверьте автора и отправьте отчёт снова.");
        }
      } catch (error) {
        throw Object.assign(new Error(error.message), { code: "GITHUB_ACCOUNT_NOT_READY" });
      }
      const ensureSelected = async () => {
        if ((await this.vault.selection())?.id !== credential.row.id) {
          throw Object.assign(new Error("Подключение GitHub изменилось. Проверьте автора и отправьте отчёт снова."),
            { code: "GITHUB_ACCOUNT_NOT_READY" });
        }
      };
      const checkAccess = async () => {
        try {
          await verifyAccess?.((route, settings) => this.#requestWithCredential(route, settings, credential),
            /^(?:gho_|ghp_)/u.test(credential.token));
        } catch (error) {
          error.code = "GITHUB_ISSUE_PREFLIGHT_FAILED";
          throw error;
        }
        await ensureSelected();
      };
      if (prepareOptions) {
        await checkAccess();
        options = await prepareOptions(options);
        await checkAccess();
      }
      return this.#requestWithCredential(pathname, options, credential);
    });
  }
}
