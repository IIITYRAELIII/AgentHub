import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { cp, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { backup, DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { prepareOpenCodeHubPluginConfig, startOpenCodeHubToolBridge } from "./opencode-hub-tool-bridge.mjs";
import { stopProcessTree } from "../../infrastructure/process/process-tree.mjs";
import { protectRuntimeDirectory } from "../../infrastructure/filesystem/runtime-security.mjs";
import { OpenCodeCredentialVault, openCodeProviderId } from "../../infrastructure/filesystem/opencode-credential-vault.mjs";
import { OpenCodeBudgetSettings } from "../../infrastructure/filesystem/opencode-budget-settings.mjs";
import { OpenCodeAccountSpend } from "../../infrastructure/persistence/opencode-account-spend.mjs";
import { atomicAccountFile } from "../../infrastructure/filesystem/github-account-vault.mjs";
import { writeTextAtomic } from "../../infrastructure/persistence/state-store.mjs";
import { readManagedOpenCodeRelease, stageManagedOpenCodeUpdate, verifyManagedOpenCodeUpdate } from "./opencode-installation.mjs";
import {
  managedOpenCodeExecutable, openCodeV2ReleaseForDigest, OPEN_CODE_MANAGED_RELEASE, OPEN_CODE_V2_VERSION, usesManagedOpenCode,
} from "./opencode-release.mjs";

export const OPEN_CODE_VERSION = "1.17.13";
export { OPEN_CODE_V2_VERSION };
export const OPEN_CODE_MODEL = "gpt-6.2-sol";
export const OPEN_CODE_MODEL_LABEL = "GPT-6.2 Sol";
const WINDOWS_X64_SHA256 = "f8c45bae73a8f1e2088023fdd34dc2fe0a7f93f505f073e0703e4e1a19afe8ff";
const PROCESS_ENV = /^(PATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|PATHEXT|COMSPEC|OS|TEMP|TMP|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES)$/iu;
const DEFAULT_WINDOWS_PATHEXT = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";
const CONTROL_TIMEOUT_MS = 15_000;
const OPENAI_ENDPOINT = "https://api.openai.com/v1";
const V2_HUB_PLUGIN_MODULE = new URL("./opencode-v2-hub-tool.mjs", import.meta.url);
const AUTO_APPROVE_AGENT = "hub-work-auto";

function credentialGeneration(id, ciphertext) {
  return createHash("sha256").update(id).update("\0").update(ciphertext).digest("hex");
}

async function assertV2HubPlugin(request, directory, signal, expected) {
  const budget = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
  try {
    while (!budget.aborted) {
      const { data } = await request("/api/plugin", { directory, signal: budget });
      if (!Array.isArray(data)) break;
      const plugin = data.find(plugin => plugin.id === "agent-hub-tools"
        && plugin.features?.server === true && plugin.source?.type === "local"
        && typeof plugin.source.path === "string" && path.relative(expected, plugin.source.path) === "");
      if (plugin?.state?.status === "active") return;
      if (plugin?.state?.status === "failed") break;
      await delay(150, undefined, { signal: budget });
    }
  } catch (error) {
    if (!budget.aborted || signal.aborted) throw error;
  }
  throw new Error("OpenCode не загрузил приватный модуль Hub.");
}

export function openCodeSettings(value, configDirectory) {
  if (value?.enabled !== true) return null;
  if (typeof value.executable !== "string" || !value.executable.trim()) {
    throw new Error("OpenCode requires an executable");
  }
  const managed = usesManagedOpenCode(value);
  return {
    ...(managed && { managedDirectory: configDirectory }),
    ...(!managed && { recoveryDirectory: configDirectory }),
    executable: path.resolve(configDirectory, value.executable),
    allowTools: value.allowTools === true,
  };
}

function serverConfiguration(allowTools, baseURL, providerEndpoints, hubTools) {
  // Tool permissions are OpenCode's approval policy, not an OS sandbox.
  return {
    model: `openai/${OPEN_CODE_MODEL}`,
    agent: {
      title: { disable: true },
      summary: { disable: true },
      // OpenCode merges global permission rules after the native plan
      // defaults. Profile overrides keep plan read-only even with allowTools.
      plan: { permission: { edit: "deny", bash: "deny", external_directory: "deny" } },
    },
    autoupdate: false,
    share: "disabled",
    ...(hubTools ? { plugin: [[new URL("./opencode-hub-tool-plugin.mjs", import.meta.url).href, hubTools.options]] } : {}),
    permission: {
      "*": "deny",
      read: "allow",
      glob: "allow",
      grep: "allow",
      list: "allow",
      edit: allowTools ? "allow" : "deny",
      bash: allowTools ? "allow" : "deny",
      external_directory: "deny",
      ...(hubTools ? Object.fromEntries(hubTools.names.map(name => [name, "allow"])) : {}),
    },
    provider: {
      ...Object.fromEntries(Object.entries(providerEndpoints).map(([id, url]) => [id, { options: { baseURL: url } }])),
      openai: {
        npm: "@ai-sdk/openai",
        options: { baseURL },
        models: {
          [OPEN_CODE_MODEL]: {
            name: OPEN_CODE_MODEL_LABEL,
            tool_call: true,
            reasoning: true,
            limit: { context: 1_050_000, output: 128_000 },
          },
        },
      },
    },
  };
}

function waitForOrigin(child, v2) {
  return new Promise((resolve, reject) => {
    let pending = "";
    const finish = (error, value) => {
      clearTimeout(timeout);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
      if (error) reject(error);
      else resolve(value);
    };
    const onError = () => finish(new Error("OpenCode process could not start"));
    const onExit = () => finish(new Error("OpenCode stopped before the server was ready"));
    const onData = chunk => {
      pending = (pending + chunk).slice(-8192);
      const match = (v2
        ? /(?:^|\r?\n)server listening on (http:\/\/127\.0\.0\.1:[1-9]\d*)\r?\n/u
        : /(?:^|\r?\n)opencode server listening on (http:\/\/127\.0\.0\.1:[1-9]\d*)\r?\n/u).exec(pending);
      if (match) finish(null, match[1]);
    };
    const timeout = setTimeout(() => finish(new Error("OpenCode server readiness timed out")), CONTROL_TIMEOUT_MS);
    child.stdout.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function prepareV2Data(profileDirectory, dataDirectory) {
  const directory = path.join(dataDirectory, "opencode");
  const source = path.join(profileDirectory, "data", "opencode", "opencode.db");
  const target = path.join(directory, "opencode.db");
  if (await stat(target).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  })) return;
  if (!await stat(source).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  })) return;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = path.join(directory, `migration-${randomBytes(12).toString("hex")}.db`);
  const database = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(database, staging);
    // Keep the 1.x DB readable by 1.x, and publish the copy only if it is still the first startup.
    await link(staging, target).catch(error => { if (error.code !== "EEXIST") throw error; });
  } finally {
    database.close();
    await unlink(staging).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}

async function waitForV2Migration(request, signal) {
  const deadline = performance.now() + 120_000;
  do {
    const { status } = await request("/api/experimental/migration/v1", { signal });
    if (status === "completed") return;
    if (status !== "running" && status !== "required") break;
    await delay(250, undefined, { signal });
  } while (performance.now() < deadline);
  throw new Error("OpenCode не подтвердил перенос истории сессий.");
}

async function readV2ProviderCatalog(connection) {
  const { request } = connection;
  const [integrations, models, providers] = await Promise.all([
    request("/api/integration"), request("/api/model"), request("/api/provider"),
  ]);
  if (![integrations, models, providers].every(result => Array.isArray(result?.data))) {
    throw new Error("Некорректный каталог OpenCode");
  }
  const nativeProviders = new Map(providers.data.map(provider => [provider.id, provider]));
  const result = integrations.data.flatMap(integration => {
    const { id, name, methods } = integration;
    if (!openCodeProviderId(id) || typeof name !== "string"
      || !methods?.some(method => (method.type === "key" && !method.form) || method.type === "env")) return [];
    const saved = connection.configured.has(id);
    const connected = saved && integration.connections?.some(item => item.type === "env");
    const availableModels = connected ? models.data.filter(model => {
      const owner = nativeProviders.get(model.providerID);
      return (owner?.integrationID ?? model.providerID) === id && (!model.type || model.type === "chat");
    }) : [];
    return [{
      id, name, available: true, saved, connected: Boolean(connected),
      models: availableModels.map(model => ({
        id: model.id, providerID: model.providerID, name: model.name ?? model.id,
        ...(model.time?.released > 0 ? { releasedAt: model.time.released } : {}),
        ...(model.experimental?.speed ? { speedVariant: true } : {}),
        acceptsImages: model.capabilities?.input?.includes("image") === true,
        ...(model.capabilities?.input?.includes("pdf") ? { acceptsPdf: true } : {}),
        reasoningVariants: Array.isArray(model.variants) ? model.variants.map(item => item.id).filter(Boolean) : [],
      })),
    }];
  });
  for (const id of connection.configured) {
    if (!result.some(provider => provider.id === id)) {
      result.push({ id, name: id, available: false, saved: true, connected: false, models: [] });
    }
  }
  return result;
}

const withoutCatalogTiming = (_stage, operation) => operation();

async function readV2Providers(connection, measure) {
  // The initial integration list can precede the model catalog becoming available.
  // Retry only on cold connection startup. A missing provider stays visible as unavailable.
  const deadline = performance.now() + (connection.providerCatalog ? 0 : 2_500);
  for (;;) {
    const providers = await measure("opencode-catalog-attempt", () => readV2ProviderCatalog(connection));
    const defaultProvider = providers.find(provider => provider.id === "openai" && provider.available);
    const configuredReady = providers.every(provider => !provider.saved || (provider.connected && provider.models.length));
    if ((defaultProvider && configuredReady) || performance.now() >= deadline) return providers;
    await measure("opencode-catalog-retry-wait", () => delay(150, undefined, { signal: connection.lifetime }));
  }
}

export class OpenCodeServer {
  #child = null;
  #connection = null;
  #starting = null;
  #stopping = null;
  #reconnecting = null;
  #pendingCatalog = null;
  #closing = false;
  #changingCredential = null;
  #managedSelection;
  #updateStatus = "installed";
  #unpublishedConnection = null;

  constructor({ config, profileDirectory, credential = () => null, baseURL = OPENAI_ENDPOINT, providerEndpoints = {},
    modelsURL, hostIntegrations = async () => ({}), stageUpdate = stageManagedOpenCodeUpdate,
    verifyUpdate = verifyManagedOpenCodeUpdate, spawnServer = spawn, recoverMissing = null }) {
    this.config = config;
    this.profileDirectory = profileDirectory;
    this.credential = credential;
    this.baseURL = baseURL;
    this.providerEndpoints = providerEndpoints;
    this.hostIntegrations = hostIntegrations;
    this.modelsURL = modelsURL;
    this.stageUpdate = stageUpdate;
    this.verifyUpdate = verifyUpdate;
    this.spawnServer = spawnServer;
    this.recoverMissing = recoverMissing;
    // The vendor uses SHA-1 only to name the cache for a nondefault source.
    const cacheName = modelsURL ? `models-${createHash("sha1").update(modelsURL).digest("hex")}.json` : "models.json";
    this.catalogFile = path.join(profileDirectory, "cache", "opencode", cacheName);
    this.vault = new OpenCodeCredentialVault(path.join(profileDirectory, "vault"));
    this.budgets = new OpenCodeBudgetSettings(this.vault.directory);
    this.spend = new OpenCodeAccountSpend(this.vault.directory);
    this.nativeAuthFile = path.join(profileDirectory, "data", "opencode", "auth.json");
  }

  async assertDirectory(directory) {
    if (!directory) throw new Error("Укажи рабочую папку потока OpenCode");
    const actual = await realpath(directory);
    if (!(await stat(actual)).isDirectory()) throw new Error("Рабочая папка OpenCode должна быть каталогом");
    return actual;
  }

  connect() {
    if (this.#closing) throw new Error("OpenCode is shutting down");
    if (this.#changingCredential) throw new Error("Обновляется подключение OpenCode");
    if (this.#reconnecting) return this.#reconnecting;
    if (this.#connection && this.#connection === this.#unpublishedConnection) {
      return this.reconnect(this.#connection);
    }
    const starting = this.#connect();
    if (!this.recoverMissing || !this.supportsRecommendedRecovery) return starting;
    return Promise.resolve(starting).catch(async error => {
      if (error.code !== "OPENCODE_EXECUTABLE_MISSING" || this.#closing) throw error;
      await this.recoverMissing();
      if (this.#connection && !this.#unpublishedConnection) return this.#connection;
      throw error;
    });
  }

  get shuttingDown() { return this.#closing; }

  ownsConnection(connection) {
    return !this.#closing && !this.#changingCredential && !this.#reconnecting && !this.#stopping
      && connection !== this.#unpublishedConnection && this.#connection === connection && !connection.lifetime.aborted;
  }

  cachedProviders() {
    if (this.#closing || this.#changingCredential) return;
    const connection = this.#connection;
    if (connection && this.ownsConnection(connection)) return connection.providerCatalog;
    return this.#pendingCatalog?.providers;
  }

  async readSavedAccounts() {
    const records = await this.vault.read();
    const accounts = new Map(Object.entries(records).filter(([, encrypted]) => encrypted !== null)
      .map(([id, encrypted]) => [id, credentialGeneration(id, encrypted)]));
    // A pre-vault connection can have a budget but its spend has no proven
    // credential generation.
    if (!Object.hasOwn(records, "openai")) {
      if (this.#connection?.configured.has("openai") || this.credential()?.trim()) {
        accounts.set("openai", null);
      } else {
        const native = await this.#readNativeAuth();
        if (native?.openai?.type === "api" && native.openai.key) accounts.set("openai", null);
      }
    }
    return accounts;
  }

  async readOpenAIBudgetIdentity() {
    const accounts = await this.readSavedAccounts();
    return accounts.has("openai") ? { generation: accounts.get("openai") } : null;
  }

  #connect() {
    return this.#connection ?? (this.#starting ??= this.#start().finally(() => { this.#starting = null; }));
  }

  reconnect(previous, { preserveCatalog = false } = {}) {
    if (this.#closing) throw new Error("OpenCode is shutting down");
    if (this.#changingCredential || this.#reconnecting || this.#connection !== previous) return this.connect();
    // Keep metadata available across failed replacements. The next healthy
    // connection takes ownership only if its configured accounts still match.
    if (preserveCatalog && previous.providerCatalog) {
      this.#pendingCatalog = {
        providers: previous.providerCatalog, configured: previous.configured,
        credentialGenerations: previous.credentialGenerations,
      };
    }
    this.#reconnecting = this.#stop().then(() => {
      if (this.#closing) throw new Error("OpenCode is shutting down");
      return this.#connect();
    }).finally(() => {
      if (this.#connection === previous && !previous.lifetime.aborted) this.#pendingCatalog = null;
      this.#reconnecting = null;
    });
    return this.#reconnecting;
  }

  get updateDiagnostics() {
    return { status: this.#updateStatus, activeVersion: this.#connection?.version,
      previousVersion: this.#managedSelection?.backups?.[0]?.version };
  }

  get #updateStateFile() {
    return path.join(this.profileDirectory, "managed-release.json");
  }

  get #updateDirectory() {
    return this.config.managedDirectory ?? this.config.recoveryDirectory;
  }

  async #readManagedSelection() {
    if (!this.#updateDirectory) return null;
    const record = await readFile(this.#updateStateFile, "utf8").then(JSON.parse, error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!record) return null;
    if (!/^v2-update-[a-zA-Z0-9]+$/u.test(record.profile)) throw new Error("OpenCode update profile is invalid");
    const directory = path.join(this.profileDirectory, record.profile);
    if (!(await lstat(directory)).isDirectory()
      || path.relative(await realpath(this.profileDirectory), await realpath(directory)).toLowerCase() !== record.profile.toLowerCase()) {
      throw new Error("OpenCode update profile is unavailable");
    }
    return record;
  }

  get supportsManualUpdates() {
    return Boolean(this.config.managedDirectory);
  }

  get supportsRecommendedRecovery() {
    return process.platform === "win32" && process.arch === "x64" && Boolean(this.#updateDirectory);
  }

  async manualUpdateStatus() {
    const selection = this.#managedSelection ?? await this.#readManagedSelection();
    const activeVersion = selection?.version ?? OPEN_CODE_MANAGED_RELEASE.version;
    for (const backup of selection?.backups ?? []) {
      if (!/^2\.\d+\.\d+$/u.test(backup?.version)) continue;
      const file = path.resolve(this.config.managedDirectory, managedOpenCodeExecutable(backup));
      if ((await lstat(file).catch(() => null))?.isFile()) return { activeVersion, previousVersion: backup.version };
    }
    return { activeVersion };
  }

  async checkManualUpdate(signal) {
    const selection = this.#managedSelection ?? await this.#readManagedSelection();
    return readManagedOpenCodeRelease(selection?.version ?? OPEN_CODE_MANAGED_RELEASE.version, { signal });
  }

  exactRelease(version, { signal }) {
    return readManagedOpenCodeRelease(undefined, { version, signal });
  }

  async recommendedStatus() {
    if (!this.supportsManualUpdates && !await this.#executableMissing(this.config.executable)) {
      return { supported: false };
    }
    const selection = this.#managedSelection ?? await this.#readManagedSelection();
    const file = selection
      ? path.resolve(this.#updateDirectory, managedOpenCodeExecutable(selection))
      : this.config.executable;
    if (await this.#executableMissing(file)) return { missing: true };
    if (selection) {
      if (!await this.verifyUpdate(this.#updateDirectory, selection)) throw new Error("Recorded OpenCode cannot be verified");
      return { activeVersion: selection.version };
    }
    const digest = await this.#executableDigest(file);
    return { activeVersion: openCodeV2ReleaseForDigest(digest)?.version
      ?? (digest === WINDOWS_X64_SHA256 ? OPEN_CODE_VERSION : undefined) };
  }

  async #executableMissing(file) {
    try { await lstat(file); return false; }
    catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return true;
      throw error;
    }
  }

  async #executableDigest(file) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest("hex");
  }

  async prepareManualUpdate(release, { previous, signal }) {
    if (!this.supportsManualUpdates) throw new Error("Нужна установка OpenCode, управляемая Hub");
    if (previous) {
      const selection = this.#managedSelection ?? await this.#readManagedSelection();
      for (const backup of selection?.backups ?? []) {
        if (await this.verifyUpdate(this.config.managedDirectory, backup)) return backup;
      }
      throw new Error("Резервная копия OpenCode недоступна");
    }
    return this.stageUpdate(this.config.managedDirectory, null, { release, signal });
  }

  async applyManualUpdate(release, { canSwitch, signal }) {
    if (!canSwitch() || this.#closing || signal.aborted) return false;
    if (!this.#connection) await this.#connect();
    if (!this.#connection?.v2) throw new Error("Для переключения нужна совместимая установка OpenCode v2");
    try {
      const switched = await this.#applyUpdate(release, canSwitch, signal);
      this.#updateStatus = switched ? "current" : "deferred-active-runs";
      return switched;
    } catch (error) {
      if (!signal.aborted) this.#updateStatus = "update-failed";
      throw error;
    }
  }

  async restoreLocal({ signal }) {
    const previous = this.#managedSelection ?? await this.#readManagedSelection();
    for (const backup of [...(previous?.backups ?? []), OPEN_CODE_MANAGED_RELEASE]) {
      if (await this.verifyUpdate(this.#updateDirectory, backup)) {
        return this.#publishMissing(backup, signal);
      }
    }
    return false;
  }

  async applyMissingUpdate(release, { signal }) {
    const prepared = await this.stageUpdate(this.#updateDirectory, null, { release, signal });
    if (!await this.#publishMissing(prepared, signal)) throw new Error("OpenCode recovery was deferred");
  }

  async #publishMissing(prepared, signal) {
    if (this.#reconnecting) await this.#reconnecting;
    if (this.#closing || signal.aborted) return false;
    // No current child or usable executable to replace. The same profile
    // validation and atomic publication still own the recovered selection.
    if (this.#connection || !(await this.recommendedStatus()).missing) return true;
    if (this.#managedSelection === undefined) this.#managedSelection = await this.#readManagedSelection();
    return this.#applyUpdate(prepared, () => !this.#closing && !signal.aborted, signal, { missing: true });
  }

  async #applyUpdate(release, canSwitch, signal, { missing = false } = {}) {
    const previous = this.#connection;
    const allowed = () => !this.#starting && canSwitch() && (missing
      ? !this.#connection && !this.#reconnecting
      : previous?.v2 && this.ownsConnection(previous));
    if (!allowed()) return false;
    const executable = await this.verifyUpdate(this.#updateDirectory, release);
    if (!executable) throw new Error("Prepared OpenCode executable changed");
    if (signal.aborted || !allowed()) return false;

    const oldSelection = this.#managedSelection;
    let updateError;
    this.#reconnecting = Promise.resolve().then(async () => {
      let directory;
      let published = false;
      try {
        signal.throwIfAborted();
        await this.#stop();
        signal.throwIfAborted();
        const baseline = path.join(this.profileDirectory, oldSelection?.profile ?? "v2");
        await mkdir(this.profileDirectory, { recursive: true, mode: 0o700 });
        directory = await mkdtemp(path.join(this.profileDirectory, "v2-update-"));
        if (!missing || !await this.#executableMissing(baseline)) await cp(baseline, directory, {
          recursive: true,
          filter: async source => {
            signal.throwIfAborted();
            if ((await lstat(source)).isSymbolicLink()) throw new Error("OpenCode profile contains a reparse point");
            return source !== path.join(baseline, "cache");
          },
        });
        const current = oldSelection ?? OPEN_CODE_MANAGED_RELEASE;
        const backups = [...(missing ? [] : [current]), ...(oldSelection?.backups ?? [])]
          .filter((entry, index, values) => entry.version !== release.version
            && values.findIndex(item => item.version === entry.version) === index)
          .slice(0, 2)
          .map(({ version, executableSha256 }) => ({ version, executableSha256 }));
        const selection = { ...release, profile: path.basename(directory), backups };
        const connection = await this.#start(selection, executable, signal);
        this.#unpublishedConnection = connection;
        await connection.assertHubPlugin(this.profileDirectory);
        signal.throwIfAborted();
        if (this.#closing || this.#connection !== connection || connection.lifetime.aborted) {
          throw new Error("OpenCode update server stopped before publication");
        }
        await writeTextAtomic(this.#updateStateFile, JSON.stringify(selection), {
          renameImpl: (temporary, canonical) => {
            signal.throwIfAborted();
            if (this.#closing || connection.lifetime.aborted) throw new Error("OpenCode update server stopped before publication");
            return rename(temporary, canonical);
          },
        });
        published = true;
        this.#managedSelection = selection;
        this.#unpublishedConnection = null;
        for (const entry of oldSelection?.backups ?? []) {
          if (entry.version === release.version || backups.some(backup => backup.version === entry.version)) continue;
          const file = await this.verifyUpdate(this.#updateDirectory, entry).catch(() => null);
          const expected = path.resolve(this.#updateDirectory, managedOpenCodeExecutable(entry));
          if (file === expected && path.relative(this.config.executable, file) !== "") {
            await unlink(file).catch(() => {});
          }
        }
        return connection;
      } catch (error) {
        if (directory) {
          await this.#stop();
          if (!published) await rm(directory, { recursive: true, force: true });
        }
        if (missing || this.#closing || signal.aborted) throw error;
        updateError = error;
        return this.#connect();
      }
    }).finally(() => { this.#reconnecting = null; });
    await this.#reconnecting;
    if (updateError) throw updateError;
    return true;
  }

  async #start(selectionOverride, executableOverride, signal) {
    if (process.platform !== "win32" || process.arch !== "x64") throw new Error("OpenCode pilot requires Windows x64");
    const records = await this.vault.read();
    const credentials = await this.vault.credentials(records);
    await mkdir(this.profileDirectory, { recursive: true, mode: 0o700 });
    await protectRuntimeDirectory(this.profileDirectory);
    const legacy = await this.#keepLegacyOpenAI(records);
    if (legacy) credentials.set("openai", legacy);
    const managed = this.supportsManualUpdates || await this.#executableMissing(this.config.executable);
    if (managed && this.#managedSelection === undefined) this.#managedSelection = await this.#readManagedSelection();
    const selection = selectionOverride ?? (managed ? this.#managedSelection : null);
    const file = selection ? path.resolve(this.#updateDirectory, managedOpenCodeExecutable(selection)) : this.config.executable;
    if (!executableOverride && await this.#executableMissing(file)) {
      throw Object.assign(new Error("OpenCode executable is unavailable"), { code: "OPENCODE_EXECUTABLE_MISSING" });
    }
    const executable = executableOverride ?? (selection
      ? await this.verifyUpdate(this.#updateDirectory, selection) : this.config.executable);
    if (!executable) throw new Error("Recorded managed OpenCode executable is unavailable");
    const digest = await this.#executableDigest(executable);
    const v2Release = selection && digest === selection.executableSha256 ? selection : openCodeV2ReleaseForDigest(digest);
    if (!v2Release && digest !== WINDOWS_X64_SHA256) {
      throw new Error(`Expected official OpenCode ${OPEN_CODE_V2_VERSION} or ${OPEN_CODE_VERSION} for Windows x64`);
    }
    const version = v2Release?.version ?? OPEN_CODE_VERSION;
    const v2 = Boolean(v2Release);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => PROCESS_ENV.test(name)));
    const pathExtName = Object.keys(env).find(name => name.toUpperCase() === "PATHEXT") ?? "PATHEXT";
    // PowerShell delegates unrecognised executable extensions to the Windows Shell.
    // In a sparse launcher environment that can open a visible terminal and lose stdout.
    if (!env[pathExtName]?.trim()) env[pathExtName] = DEFAULT_WINDOWS_PATHEXT;
    const password = randomBytes(32).toString("hex");
    Object.assign(env, {
      USERPROFILE: this.profileDirectory,
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      ...(this.modelsURL ? { OPENCODE_MODELS_URL: this.modelsURL } : {}),
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
    });
    for (const folder of ["data", "config", "state", "cache"]) {
      const target = path.join(this.profileDirectory, ...(v2 ? [selection?.profile ?? "v2"] : []), folder);
      await mkdir(target, { recursive: true, mode: 0o700 });
      env[`XDG_${folder.toUpperCase()}_HOME`] = target;
    }
    const catalogVersion = v2 ? null : await this.#catalogVersion();
    const v2PluginDirectory = v2 ? path.join(env.XDG_CONFIG_HOME, "hub-tool-plugin") : null;
    if (v2) {
      await prepareV2Data(this.profileDirectory, env.XDG_DATA_HOME);
      // V2 discovers a directory with index.js. The Hub runtime ships the
      // implementation as a Node module and supplies its entrypoint here.
      await mkdir(v2PluginDirectory, { recursive: true, mode: 0o700 });
      await writeTextAtomic(path.join(v2PluginDirectory, "index.js"),
        `export { default } from ${JSON.stringify(V2_HUB_PLUGIN_MODULE.href)};\n`);
    }
    else if (this.callHubTool) {
      env.XDG_CONFIG_HOME = path.join(this.profileDirectory, "hub-tool-config", version);
      await prepareOpenCodeHubPluginConfig(env.XDG_CONFIG_HOME);
    }
    const hubTools = this.callHubTool && await startOpenCodeHubToolBridge(
      this.listHubTools(), this.callHubTool, path.join(this.profileDirectory, "hub-tool-catalog.json"),
      v2 ? this.mayUseClaimedWorktree : undefined,
    );
    let child;
    try {
      signal?.throwIfAborted();
      if (this.#closing) throw new Error("OpenCode is shutting down");
      const configuration = serverConfiguration(this.config.allowTools, this.baseURL, this.providerEndpoints, v2 ? null : hubTools);
      if (v2) {
        const { skills, oneC } = await this.hostIntegrations();
        configuration.agent[AUTO_APPROVE_AGENT] = {
          mode: "primary",
          permission: { edit: "allow", bash: "allow" },
        };
        if (skills) {
          configuration.skills = { paths: [skills] };
          configuration.permission.skill = "allow";
        }
        if (oneC) {
          configuration.mcp = { "1c-mcp": oneC };
          configuration.permission["1c-mcp_*"] = "allow";
        }
        configuration.plugins = [{
          package: pathToFileURL(v2PluginDirectory).href,
          options: hubTools?.options,
        }];
        if (hubTools) {
          for (const name of hubTools.names) configuration.permission[name] = "allow";
          if (hubTools.options.scopedWorktree) configuration.permission.external_directory = "ask";
        }
        for (const [provider, key] of credentials) {
          const name = `AGENT_HUB_KEY_${Buffer.from(provider).toString("hex")}`;
          env[name] = key;
          configuration.provider[provider] = { ...configuration.provider[provider], env: [name] };
        }
      }
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(configuration);
      signal?.throwIfAborted();
      if (this.#closing) throw new Error("OpenCode is shutting down");
      child = this.spawnServer(executable, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
        cwd: this.profileDirectory, env, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (error) {
      hubTools?.close();
      throw error;
    }
    this.#child = child;
    const lifetime = new AbortController();
    lifetime.signal.addEventListener("abort", () => hubTools?.close(), { once: true });
    child.on("error", () => lifetime.abort());
    child.once("exit", () => {
      lifetime.abort();
      if (this.#child === child) {
        this.#child = null;
        this.#connection = null;
        this.#unpublishedConnection = null;
      }
    });
    try {
      const origin = await waitForOrigin(child, v2);
      // Drain output without logging the provider's request data.
      child.stdout.resume();
      const request = async (endpoint, { method = "GET", body, signal, open = false, directory } = {}) => {
        const response = await fetch(origin + endpoint, {
          method,
          headers: {
            authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
            "content-type": "application/json",
            ...(v2 ? { "x-opencode-capabilities": "experimental-media-uri" } : {}),
            ...(directory ? { "x-opencode-directory": encodeURIComponent(directory) } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.any([lifetime.signal, ...(signal ? [signal] : []),
            ...(!open ? [AbortSignal.timeout(CONTROL_TIMEOUT_MS)] : [])]),
          redirect: "error",
        });
        if (!response.ok) {
          await response.body?.cancel();
          const error = new Error(`OpenCode HTTP ${response.status}`);
          error.status = response.status;
          throw error;
        }
        return open ? response : response.status === 204 ? undefined : response.json();
      };
      const health = await request(v2 ? "/api/info" : "/global/health");
      if (health.version !== version || (v2 ? health.pid !== child.pid : health.healthy !== true)) {
        throw new Error("Unexpected OpenCode server identity");
      }
      if (v2) await waitForV2Migration(request, lifetime.signal);
      else {
        for (const [id, key] of credentials) {
          await request(`/auth/${encodeURIComponent(id)}`, { method: "PUT", body: { type: "api", key } });
        }
      }
      if (this.#closing) throw new Error("OpenCode is shutting down");
      // The vault ciphertext is stable across server restarts and changes when
      // the connection is replaced. Never use or persist a hash of the raw key.
      const credentialGenerations = new Map(Object.entries(records).filter(([, encrypted]) => encrypted !== null)
        .map(([id, encrypted]) => [id, credentialGeneration(id, encrypted)]));
      const configured = new Set(credentials.keys());
      const pendingCatalog = this.#pendingCatalog;
      this.#pendingCatalog = null;
      this.#connection = {
        request, version, v2, lifetime: lifetime.signal, configured, credentialGenerations, catalogVersion,
        ...(pendingCatalog && isDeepStrictEqual(pendingCatalog.configured, configured)
          && isDeepStrictEqual(pendingCatalog.credentialGenerations, credentialGenerations)
          ? { providerCatalog: pendingCatalog.providers } : {}),
        ...(v2 ? { assertHubPlugin: directory => assertV2HubPlugin(request, directory, lifetime.signal, v2PluginDirectory) } : {}),
      };
      return this.#connection;
    } catch (error) {
      lifetime.abort();
      if (child.pid && child.exitCode === null && child.signalCode === null) await stopProcessTree(child.pid);
      throw error;
    }
  }

  async #readNativeAuth() {
    try { return JSON.parse(await readFile(this.nativeAuthFile, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw new Error("Не удалось прочитать профиль OpenCode"); }
  }

  async #keepLegacyOpenAI(records) {
    // Only the old, explicitly configured OpenAI pilot can predate the vault.
    const native = await this.#readNativeAuth();
    const retained = !Object.hasOwn(records, "openai") && native?.openai?.type === "api" ? native.openai : null;
    if (native) {
      if (retained) await atomicAccountFile(this.nativeAuthFile, JSON.stringify({ openai: retained }));
      else await unlink(this.nativeAuthFile);
    }
    return Object.hasOwn(records, "openai") ? null : this.credential()?.trim() || retained?.key;
  }

  async #catalogVersion() {
    try {
      // The pinned vendor writes the Models.dev cache by atomic rename.
      const file = await stat(this.catalogFile, { bigint: true });
      return [file.ino, file.mtimeNs, file.size].join(":");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return "";
    }
  }

  async refreshProviders(connection, canReconnect, measure = withoutCatalogTiming) {
    if (connection.v2) return this.providers(connection, { refresh: true, measure });
    // 1.17.13 also memoizes connected providers per instance. Reopen the
    // private server after a vendor cache change only at an idle boundary.
    const version = await measure("opencode-catalog-version", () => this.#catalogVersion())
      .catch(() => connection.catalogVersion);
    if (version !== connection.catalogVersion && this.ownsConnection(connection) && canReconnect()) {
      connection = await measure("opencode-catalog-reconnect",
        () => this.reconnect(connection, { preserveCatalog: true }));
    }
    return this.providers(connection, { refresh: true, measure });
  }

  async providers(connection, { refresh = false, measure = withoutCatalogTiming } = {}) {
    if (!refresh && connection.providerCatalog) return connection.providerCatalog;
    connection.readingCatalog ??= (connection.v2 ? readV2Providers(connection, measure)
      : measure("opencode-catalog-attempt", () => Promise.all([
        connection.request("/provider"), connection.request("/provider/auth"),
      ])).then(([catalog, methods]) => {
      if (!Array.isArray(catalog?.all) || !Array.isArray(catalog.connected)) {
        throw new Error("Некорректный каталог OpenCode");
      }
      const missing = new Set(connection.configured);
      const providers = catalog.all.flatMap(provider => {
        const { id, name, env } = provider;
        if (!openCodeProviderId(id) || typeof name !== "string"
          || !(env?.length === 1 || methods?.[id]?.some?.(method => method.type === "api" && !method.prompts?.length))) return [];
        const saved = missing.delete(id);
        const connected = saved && catalog.connected.includes(id);
        return [{ id, name, available: true, saved, connected, models: connected ? Object.entries(provider.models ?? {})
          .map(([id, model]) => {
            const releasedAt = Date.parse(model.release_date ?? "");
            return { id, name: model.name ?? id, ...(releasedAt > 0 ? { releasedAt } : {}),
              acceptsImages: model.capabilities?.input?.image === true,
              ...(model.capabilities?.input?.pdf === true ? { acceptsPdf: true } : {}),
              reasoningVariants: Object.keys(model.variants ?? {}),
            };
          }) : [] }];
      });
      for (const id of missing) {
        providers.push({ id, name: id, available: false, saved: true, connected: false, models: [] });
      }
      return providers;
    })).then(providers => {
      connection.providerCatalog = providers;
      return providers;
    }).finally(() => { connection.readingCatalog = null; });
    try { return await connection.readingCatalog; }
    catch (error) {
      if (connection.providerCatalog) return connection.providerCatalog;
      throw error;
    }
  }

  async modelFor(connection, value, { reasoning, mode, autoApprove } = {}) {
    const requested = String(value ?? "").trim() || `openai/${OPEN_CODE_MODEL}`;
    const separator = requested.indexOf("/");
    const providerID = separator === -1 ? "openai" : requested.slice(0, separator);
    const modelID = separator === -1 ? requested : requested.slice(separator + 1);
    const findModel = providers => providers.find(item => item.id === providerID && item.connected)
      ?.models.find(item => item.id === modelID);
    let model = findModel(await this.providers(connection));
    if (!model && connection.v2) model = findModel(await this.providers(connection, { refresh: true }));
    if (!model) throw new Error("Выберите модель подключённого API-провайдера OpenCode");
    const variant = model.reasoningVariants.includes(reasoning) ? reasoning : undefined;
    const workAgent = connection.v2 && autoApprove === true && !this.config.allowTools ? AUTO_APPROVE_AGENT : "build";
    return { providerID: model.providerID ?? providerID, modelID, label: model.name, acceptsImages: model.acceptsImages,
      ...(model.acceptsPdf ? { acceptsPdf: true } : {}),
      variant, agent: mode === "plan" ? "plan" : workAgent };
  }

  async changeCredential(connection, provider, key) {
    if (!this.ownsConnection(connection)) throw new Error("Соединение OpenCode изменилось. Повторите операцию");
    if (key !== null && (typeof key !== "string" || !/^[!-~]{1,1024}$/u.test(key))) {
      throw new Error("Введите API-ключ OpenCode без пробелов");
    }
    this.#pendingCatalog = null;
    this.#changingCredential = (async () => {
      await this.#stop();
      if (this.#closing) throw new Error("OpenCode is shutting down");
      await this.vault.update(provider, key);
      await this.#keepLegacyOpenAI(await this.vault.read());
    })().finally(() => { this.#changingCredential = null; });
    await this.#changingCredential;
  }

  resume() {
    this.#closing = false;
  }

  #stop() {
    this.#stopping ??= (async () => {
      const child = this.#child;
      if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (!await stopProcessTree(child.pid)) throw new Error("OpenCode process could not stop");
      if (child.exitCode === null && child.signalCode === null) {
        await once(child, "exit", { signal: AbortSignal.timeout(5_000) });
      }
    })().finally(() => { this.#stopping = null; });
    return this.#stopping;
  }

  async close() {
    this.#closing = true;
    this.#pendingCatalog = null;
    await this.#stop();
    await this.#reconnecting?.catch(() => {});
    await this.spend.close();
    await this.#starting?.catch(() => {});
    await this.#changingCredential?.catch(() => {});
    await this.#keepLegacyOpenAI(await this.vault.read());
  }
}
