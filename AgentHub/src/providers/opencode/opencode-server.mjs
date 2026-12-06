import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, readFile, realpath, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { OPEN_CODE_HUB_READ_TOOLS, prepareOpenCodeHubPluginConfig, startOpenCodeHubToolBridge } from "./opencode-hub-tool-bridge.mjs";
import { stopProcessTree } from "../../infrastructure/process/process-tree.mjs";
import { protectRuntimeDirectory } from "../../infrastructure/filesystem/runtime-security.mjs";
import { OpenCodeCredentialVault, openCodeProviderId } from "../../infrastructure/filesystem/opencode-credential-vault.mjs";
import { OpenCodeBudgetSettings } from "../../infrastructure/filesystem/opencode-budget-settings.mjs";
import { OpenCodeAccountSpend } from "../../infrastructure/persistence/opencode-account-spend.mjs";
import { atomicAccountFile } from "../../infrastructure/filesystem/github-account-vault.mjs";

export const OPEN_CODE_VERSION = "1.17.13";
export const OPEN_CODE_MODEL = "gpt-6.2-sol";
export const OPEN_CODE_MODEL_LABEL = "GPT-6.2 Sol";
const WINDOWS_X64_SHA256 = "f8c45bae73a8f1e2088023fdd34dc2fe0a7f93f505f073e0703e4e1a19afe8ff";
const PROCESS_ENV = /^(PATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|PATHEXT|COMSPEC|OS|TEMP|TMP|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES)$/iu;
const CONTROL_TIMEOUT_MS = 15_000;
const OPENAI_ENDPOINT = "https://api.openai.com/v1";

export function openCodeSettings(value, configDirectory) {
  if (value?.enabled !== true) return null;
  if (typeof value.executable !== "string" || !value.executable.trim()) {
    throw new Error("OpenCode requires an executable");
  }
  return {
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
      ...(hubTools ? Object.fromEntries(OPEN_CODE_HUB_READ_TOOLS.map(name => [name, "allow"])) : {}),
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

function waitForOrigin(child) {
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
      const match = /(?:^|\r?\n)opencode server listening on (http:\/\/127\.0\.0\.1:[1-9]\d*)\r?\n/u.exec(pending);
      if (match) finish(null, match[1]);
    };
    const timeout = setTimeout(() => finish(new Error("OpenCode server readiness timed out")), CONTROL_TIMEOUT_MS);
    child.stdout.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

export class OpenCodeServer {
  #child = null;
  #connection = null;
  #starting = null;
  #stopping = null;
  #reconnecting = null;
  #closing = false;
  #changingCredential = null;

  constructor({ config, profileDirectory, credential = () => null, baseURL = OPENAI_ENDPOINT, providerEndpoints = {}, modelsURL }) {
    this.config = config;
    this.profileDirectory = profileDirectory;
    this.credential = credential;
    this.baseURL = baseURL;
    this.providerEndpoints = providerEndpoints;
    this.modelsURL = modelsURL;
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
    return this.#reconnecting ?? this.#connect();
  }

  ownsConnection(connection) {
    return !this.#closing && !this.#changingCredential && !this.#reconnecting && !this.#stopping
      && this.#connection === connection && !connection.lifetime.aborted;
  }

  #connect() {
    return this.#connection ?? (this.#starting ??= this.#start().finally(() => { this.#starting = null; }));
  }

  reconnect(previous) {
    if (this.#closing) throw new Error("OpenCode is shutting down");
    if (this.#changingCredential || this.#reconnecting || this.#connection !== previous) return this.connect();
    this.#reconnecting = this.#stop().then(() => {
      if (this.#closing) throw new Error("OpenCode is shutting down");
      return this.#connect();
    }).finally(() => { this.#reconnecting = null; });
    return this.#reconnecting;
  }

  async #start() {
    if (process.platform !== "win32" || process.arch !== "x64") throw new Error("OpenCode pilot requires Windows x64");
    const records = await this.vault.read();
    const credentials = await this.vault.credentials(records);
    await mkdir(this.profileDirectory, { recursive: true, mode: 0o700 });
    await protectRuntimeDirectory(this.profileDirectory);
    const legacy = await this.#keepLegacyOpenAI(records);
    if (legacy) credentials.set("openai", legacy);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(this.config.executable)) hash.update(chunk);
    if (hash.digest("hex") !== WINDOWS_X64_SHA256) throw new Error(`Expected official OpenCode ${OPEN_CODE_VERSION} for Windows x64`);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => PROCESS_ENV.test(name)));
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
      const target = path.join(this.profileDirectory, folder);
      await mkdir(target, { recursive: true, mode: 0o700 });
      env[`XDG_${folder.toUpperCase()}_HOME`] = target;
    }
    const catalogVersion = await this.#catalogVersion();
    if (this.readHubTool) {
      env.XDG_CONFIG_HOME = path.join(this.profileDirectory, "hub-tool-config", OPEN_CODE_VERSION);
      await prepareOpenCodeHubPluginConfig(env.XDG_CONFIG_HOME);
    }
    const hubTools = this.readHubTool && await startOpenCodeHubToolBridge(this.readHubTool);
    if (this.#closing) {
      hubTools?.close();
      throw new Error("OpenCode is shutting down");
    }
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(serverConfiguration(this.config.allowTools, this.baseURL, this.providerEndpoints, hubTools));
    const child = spawn(this.config.executable, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: this.profileDirectory, env, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
    this.#child = child;
    const lifetime = new AbortController();
    lifetime.signal.addEventListener("abort", () => hubTools?.close(), { once: true });
    child.on("error", () => lifetime.abort());
    child.once("exit", () => {
      lifetime.abort();
      if (this.#child === child) {
        this.#child = null;
        this.#connection = null;
      }
    });
    try {
      const origin = await waitForOrigin(child);
      // Drain output without logging the provider's request data.
      child.stdout.resume();
      const request = async (endpoint, { method = "GET", body, signal, open = false, directory } = {}) => {
        const response = await fetch(origin + endpoint, {
          method,
          headers: {
            authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
            "content-type": "application/json",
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
        return open ? response : response.json();
      };
      const health = await request("/global/health");
      if (health.healthy !== true || health.version !== OPEN_CODE_VERSION) throw new Error("Unexpected OpenCode server identity");
      for (const [id, key] of credentials) {
        await request(`/auth/${encodeURIComponent(id)}`, { method: "PUT", body: { type: "api", key } });
      }
      if (this.#closing) throw new Error("OpenCode is shutting down");
      // The vault ciphertext is stable across server restarts and changes when
      // the connection is replaced. Never use or persist a hash of the raw key.
      const credentialGenerations = new Map(Object.entries(records).filter(([, encrypted]) => encrypted !== null)
        .map(([id, encrypted]) => [id, createHash("sha256").update(id).update("\0").update(encrypted).digest("hex")]));
      this.#connection = {
        request, lifetime: lifetime.signal, configured: new Set(credentials.keys()), credentialGenerations, catalogVersion,
      };
      return this.#connection;
    } catch (error) {
      lifetime.abort();
      if (child.pid && child.exitCode === null && child.signalCode === null) await stopProcessTree(child.pid);
      throw error;
    }
  }

  async #keepLegacyOpenAI(records) {
    // Only the old, explicitly configured OpenAI pilot can predate the vault.
    let native;
    try { native = JSON.parse(await readFile(this.nativeAuthFile, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw new Error("Не удалось прочитать профиль OpenCode"); }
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

  async refreshProviders(connection, canReconnect) {
    // 1.17.13 also memoizes connected providers per instance. Reopen the
    // private server after a vendor cache change only at an idle boundary.
    const version = await this.#catalogVersion().catch(() => connection.catalogVersion);
    if (version !== connection.catalogVersion && this.ownsConnection(connection) && canReconnect()) {
      connection = await this.reconnect(connection);
    }
    return this.providers(connection, { refresh: true });
  }

  async providers(connection, { refresh = false } = {}) {
    if (!refresh && connection.providerCatalog) return connection.providerCatalog;
    connection.readingCatalog ??= Promise.all([
      connection.request("/provider"), connection.request("/provider/auth"),
    ]).then(([catalog, methods]) => {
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
          .map(([id, model]) => ({ id, name: model.name ?? id,
            acceptsImages: model.capabilities?.input?.image === true,
            ...(model.capabilities?.input?.pdf === true ? { acceptsPdf: true } : {}),
            reasoningVariants: Object.keys(model.variants ?? {}),
          })) : [] }];
      });
      for (const id of missing) {
        providers.push({ id, name: id, available: false, saved: true, connected: false, models: [] });
      }
      connection.providerCatalog = providers;
      return providers;
    }).finally(() => { connection.readingCatalog = null; });
    try { return await connection.readingCatalog; }
    catch (error) {
      if (connection.providerCatalog) return connection.providerCatalog;
      throw error;
    }
  }

  async modelFor(connection, value, { reasoning, mode } = {}) {
    const requested = String(value ?? "").trim() || `openai/${OPEN_CODE_MODEL}`;
    const separator = requested.indexOf("/");
    const providerID = separator === -1 ? "openai" : requested.slice(0, separator);
    const modelID = separator === -1 ? requested : requested.slice(separator + 1);
    const provider = (await this.providers(connection)).find(item => item.id === providerID && item.connected);
    const model = provider?.models.find(item => item.id === modelID);
    if (!model) throw new Error("Выберите модель подключённого API-провайдера OpenCode");
    const variant = model.reasoningVariants.includes(reasoning) ? reasoning : undefined;
    return { providerID, modelID, label: model.name, acceptsImages: model.acceptsImages,
      ...(model.acceptsPdf ? { acceptsPdf: true } : {}),
      variant, agent: mode === "plan" ? "plan" : "build" };
  }

  async changeCredential(connection, provider, key) {
    if (!this.ownsConnection(connection)) throw new Error("Соединение OpenCode изменилось. Повторите операцию");
    if (key !== null && (typeof key !== "string" || !/^[!-~]{1,1024}$/u.test(key))) {
      throw new Error("Введите API-ключ OpenCode без пробелов");
    }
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
    await this.#stop();
    await this.#reconnecting?.catch(() => {});
    await this.spend.close();
    await this.#starting?.catch(() => {});
    await this.#changingCredential?.catch(() => {});
    await this.#keepLegacyOpenAI(await this.vault.read());
  }
}
