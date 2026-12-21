import path from "node:path";
import process from "node:process";
import {
  readAgentHubAutostart,
  readRootAgents,
  rootAgentsFile,
  publicProviderAccounts,
  serverPageSnapshot,
  setAgentHubAutostart,
  updateRootAgents,
} from "./server-page.mjs";
import { bindInstalledOpenCode, updateServerConfiguration } from "./server-configuration.mjs";
import { provisionOpenCode, supportsOpenCodeInstallation } from "../../providers/opencode/opencode-installation.mjs";
import { OPEN_CODE_MANAGED_RELEASE } from "../../providers/opencode/opencode-release.mjs";

export class ServerControlController {
  #pendingConfiguration = {};
  #configurationWrites = Promise.resolve();
  #settings = {};
  #settingsReads = new Map();
  #openCodeInstallation = "available";

  constructor({
    config,
    startedAt,
    instanceId,
    releaseId,
    launchBranch = null,
    shortcutPath,
    installScriptPath,
    processId = process.pid,
    activeCount = () => 0,
    restartState = () => ({ pending: false, waiting: false, blockingCount: 0 }),
    desktopSnapshot,
    spawnCapture,
    preTurnInstructions,
    readAutostart = readAgentHubAutostart,
    setAutostart = setAgentHubAutostart,
    readRootAgentsFile = readRootAgents,
    updateRootAgentsFile = updateRootAgents,
    persistConfiguration = updateServerConfiguration,
    setJournalSyncEnabled = () => {},
    createPageSnapshot = serverPageSnapshot,
    providerLogin = null,
    githubAccount = null,
    openCodeCredentials = null,
    installOpenCode = provisionOpenCode,
    canInstallOpenCode = supportsOpenCodeInstallation(),
  } = {}) {
    if (!config) throw new TypeError("config is required");
    if (typeof desktopSnapshot !== "function") throw new TypeError("desktopSnapshot is required");
    if (typeof spawnCapture !== "function") throw new TypeError("spawnCapture is required");
    if (!preTurnInstructions) throw new TypeError("preTurnInstructions is required");
    this.config = config;
    this.startedAt = startedAt;
    this.instanceId = instanceId;
    this.releaseId = releaseId;
    this.launchBranch = launchBranch;
    this.shortcutPath = shortcutPath;
    this.installScriptPath = installScriptPath;
    this.processId = processId;
    this.activeCount = activeCount;
    this.restartState = restartState;
    this.desktopSnapshot = desktopSnapshot;
    this.spawnCapture = spawnCapture;
    this.preTurnInstructions = preTurnInstructions;
    this.readAutostart = readAutostart;
    this.setAutostartImpl = setAutostart;
    this.rootAgentsFile = rootAgentsFile(config.projectRoot);
    this.readRootAgentsFile = readRootAgentsFile;
    this.updateRootAgentsFile = updateRootAgentsFile;
    this.persistConfiguration = persistConfiguration;
    this.setJournalSyncEnabled = setJournalSyncEnabled;
    this.createPageSnapshot = createPageSnapshot;
    this.providerLogin = providerLogin;
    this.githubAccount = githubAccount;
    this.openCodeCredentials = openCodeCredentials;
    this.installOpenCode = installOpenCode;
    this.canInstallOpenCode = canInstallOpenCode;
  }

  async snapshot({ activeCount = this.activeCount(), restart = null } = {}) {
    await this.refreshSnapshotSettings();
    return this.projectSnapshot({ activeCount, restart });
  }

  refreshSnapshotSettings(observe) {
    return Promise.all([
      this.#refreshSetting("autostart", () => this.readAutostart({ shortcutPath: this.shortcutPath }), observe),
      this.#refreshSetting("githubAccount", () => this.githubAccount?.snapshot(), observe),
    ]);
  }

  #refreshSetting(key, read, observe) {
    const existing = this.#settingsReads.get(key);
    if (existing) return existing;
    const previous = this.#settings[key];
    const started = performance.now();
    const loop = performance.eventLoopUtilization();
    const report = outcome => {
      if (!observe) return;
      const { active, idle } = performance.eventLoopUtilization(loop);
      observe(key, outcome, performance.now() - started, { loopActiveMs: active, loopIdleMs: idle });
    };
    const pending = Promise.resolve().then(read).then(value => {
      if (this.#settings[key] === previous && value) this.#settings[key] = value;
      report("succeeded");
    }, () => report("failed")).finally(() => {
      this.#settingsReads.delete(key);
    });
    this.#settingsReads.set(key, pending);
    return pending;
  }

  projectSnapshot({ activeCount = this.activeCount(), restart = null } = {}) {
    const snapshot = this.createPageSnapshot({
      config: this.config,
      pendingConfiguration: this.#pendingConfiguration,
      processId: this.processId,
      startedAt: this.startedAt,
      instanceId: this.instanceId,
      releaseId: this.releaseId,
      launchBranch: this.launchBranch,
      activeCount,
      restart: restart ?? this.restartState(),
      autostart: this.#settings.autostart,
      accounts: this.providerLogin?.snapshot() ?? [],
      githubAccount: this.#settings.githubAccount,
    });
    return this.canInstallOpenCode && !this.config.openCode
      ? { ...snapshot, openCodeInstallation: this.#openCodeInstallation,
        openCodeInstallationVersion: OPEN_CODE_MANAGED_RELEASE.version } : snapshot;
  }

  startOpenCodeInstallation(restartServer) {
    if (!this.canInstallOpenCode || this.config.openCode) throw new Error("Установка OpenCode недоступна");
    if (["installing", "restarting"].includes(this.#openCodeInstallation)) {
      return { status: this.#openCodeInstallation };
    }
    this.#openCodeInstallation = "installing";
    void this.#installAndRestartOpenCode(restartServer);
    return { status: this.#openCodeInstallation };
  }

  async #installAndRestartOpenCode(restartServer) {
    try {
      const executable = await this.installOpenCode(this.config.configPath);
      const bind = this.#configurationWrites.then(() => bindInstalledOpenCode(this.config.configPath, executable));
      this.#configurationWrites = bind.catch(() => {});
      await bind;
      this.#openCodeInstallation = "restarting";
      await restartServer();
    } catch {
      this.#openCodeInstallation = "failed";
    }
  }

  #requireProviderLogin() {
    if (!this.providerLogin) throw new Error("Вход в аккаунт недоступен в этой версии");
    return this.providerLogin;
  }

  async connectGitHub(params) {
    if (!this.githubAccount) throw new Error("Подключение GitHub недоступно");
    const result = await this.githubAccount.startLogin();
    this.#settings.githubAccount = result.githubAccount;
    return { accepted: true, ...result };
  }

  async pollGitHubLogin(params) {
    if (!this.githubAccount) throw new Error("Подключение GitHub недоступно");
    const result = await this.githubAccount.pollLogin(params?.attemptId);
    this.#settings.githubAccount = result.githubAccount;
    return { accepted: true, ...result };
  }

  async cancelGitHubLogin(params) {
    if (!this.githubAccount) throw new Error("Подключение GitHub недоступно");
    const result = await this.githubAccount.cancelLogin(params?.attemptId);
    this.#settings.githubAccount = result.githubAccount;
    return { accepted: true, ...result };
  }

  async disconnectGitHub() {
    if (!this.githubAccount) throw new Error("Подключение GitHub недоступно");
    const githubAccount = await this.githubAccount.disconnect();
    this.#settings.githubAccount = githubAccount;
    return { accepted: true, githubAccount };
  }

  async githubBrowserSession(params) {
    if (!this.githubAccount) throw new Error("Подключение GitHub недоступно");
    return this.githubAccount.browserSession({ open: params?.open === true });
  }

  /** Starts the official provider sign-in; the page opens the returned link. */
  async startProviderLogin(params, { remote = false } = {}) {
    const login = await this.#requireProviderLogin().start(params?.provider, { deviceCode: remote });
    return {
      accepted: true,
      message: login.provider === "claude"
        ? "Claude Code открывает браузер: если вход не завершится сам, вставьте код со страницы входа"
        : login.userCode ? "Откройте страницу входа и введите код из карточки Codex"
          : "Завершите вход в открывшемся браузере",
      login,
      accounts: publicProviderAccounts(this.providerLogin.snapshot()),
    };
  }

  /** Forwards the manual Claude code; the response never echoes it. */
  async submitProviderLoginCode(params) {
    const login = await this.#requireProviderLogin().submitCode(params?.provider, params?.code, params?.attemptId);
    return {
      accepted: true,
      message: "Код передан Claude Code: дождитесь завершения входа",
      login,
      accounts: publicProviderAccounts(this.providerLogin.snapshot()),
    };
  }

  async cancelProviderLogin(params) {
    const login = await this.#requireProviderLogin().cancel(params?.provider);
    return {
      accepted: true,
      message: "Вход отменён",
      login,
      accounts: publicProviderAccounts(this.providerLogin.snapshot()),
    };
  }

  async installAutostart() {
    const result = await this.spawnCapture(
      this.installScriptPath,
      ["--install-autostart"],
      {
        cwd: this.config.projectRoot,
        timeoutMs: 30_000,
        maxOutputBytes: 128 * 1024,
      },
    );
    if (result.code !== 0) {
      throw new Error(result.stderr.trim() || result.error?.message || "Не удалось включить автозапуск Agent Hub");
    }
  }

  async setAutostart(params) {
    if (typeof params?.enabled !== "boolean") throw new Error("Укажите состояние автозапуска");
    const autostart = await this.setAutostartImpl(params.enabled, {
      shortcutPath: this.shortcutPath,
      installAutostart: () => this.installAutostart(),
    });
    this.#settings.autostart = autostart;
    return {
      accepted: true,
      message: autostart.enabled ? "Автозапуск Agent Hub включён" : "Автозапуск Agent Hub выключен",
      snapshot: await this.desktopSnapshot(),
    };
  }

  async updateConfiguration(params) {
    const update = this.#configurationWrites.then(async () => {
      const { journalSyncEnabled, ...pending } = await this.persistConfiguration({
        configPath: this.config.configPath,
        changes: params?.changes,
      });
      if (typeof journalSyncEnabled === "boolean") {
        this.config.journalSyncEnabled = journalSyncEnabled;
        this.setJournalSyncEnabled(journalSyncEnabled);
      }
      this.#pendingConfiguration = { ...this.#pendingConfiguration, ...pending };
      return Object.keys(pending).length > 0;
    });
    this.#configurationWrites = update.catch(() => {});
    const restartRequired = await update;
    return {
      accepted: true,
      message: restartRequired ? "Конфигурация сохранена. Перезапустите Hub для применения." : "Конфигурация сохранена.",
      snapshot: await this.desktopSnapshot(),
    };
  }

  async readRootAgents() {
    return this.readRootAgentsFile({ file: this.rootAgentsFile });
  }

  async readPreTurnInstructions() {
    return this.preTurnInstructions.snapshot();
  }

  async setHubGuideSection(params) {
    return { sections: await this.preTurnInstructions.setGuideSection(params) };
  }

  async updateGlobalPreTurnInstructions(params) {
    const document = await this.preTurnInstructions.updateGlobal(params?.content);
    return {
      accepted: true,
      message: "Global pre-turn instructions сохранены",
      document,
    };
  }

  async updateRootAgents(params) {
    const document = await this.updateRootAgentsFile(params?.content, { file: this.rootAgentsFile });
    return {
      accepted: true,
      message: "Корневой AGENTS.md сохранён",
      document,
    };
  }

  get pendingConfiguration() {
    return { ...this.#pendingConfiguration };
  }
}

export function defaultAutostartInstallScript(moduleDirectory) {
  return String(process.env.AGENT_HUB_LAUNCHER ?? "").trim()
    || path.resolve(moduleDirectory, "..", "..", "AgentHub.RuntimeHost.exe");
}
