import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { stopProcessTree } from "../../infrastructure/process/process-tree.mjs";

export const OPEN_CODE_VERSION = "1.17.13";
export const OPEN_CODE_MODEL = "gpt-6.2-sol";
export const OPEN_CODE_MODEL_LABEL = "GPT-6.2 Sol";
const WINDOWS_X64_SHA256 = "f8c45bae73a8f1e2088023fdd34dc2fe0a7f93f505f073e0703e4e1a19afe8ff";
const PROCESS_ENV = /^(PATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|PATHEXT|COMSPEC|OS|TEMP|TMP|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES)$/iu;
const CONTROL_TIMEOUT_MS = 15_000;
const OPENAI_ENDPOINT = "https://api.openai.com/v1";

export function openCodeSettings(value, configDirectory) {
  if (value?.enabled !== true) return null;
  if (typeof value.executable !== "string" || !value.executable.trim()
    || typeof value.workingDirectory !== "string" || !value.workingDirectory.trim()) {
    throw new Error("OpenCode requires an executable and an explicit working directory");
  }
  return {
    executable: path.resolve(configDirectory, value.executable),
    workingDirectory: path.resolve(configDirectory, value.workingDirectory),
    allowTools: value.allowTools === true,
  };
}

function serverConfiguration(allowTools, baseURL) {
  // Tool permissions are OpenCode's approval policy, not an OS sandbox.
  return {
    model: `openai/${OPEN_CODE_MODEL}`,
    enabled_providers: ["openai"],
    autoupdate: false,
    share: "disabled",
    permission: {
      "*": "deny",
      read: "allow",
      glob: "allow",
      grep: "allow",
      list: "allow",
      edit: allowTools ? "allow" : "deny",
      bash: allowTools ? "allow" : "deny",
      external_directory: "deny",
    },
    provider: {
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

  constructor({ config, profileDirectory, credential, baseURL = OPENAI_ENDPOINT }) {
    this.config = config;
    this.profileDirectory = profileDirectory;
    this.credential = credential;
    this.baseURL = baseURL;
  }

  async assertDirectory(directory) {
    const [configured, actual] = await Promise.all([
      realpath(this.config.workingDirectory), realpath(directory),
    ]);
    if (path.relative(configured, actual) !== "") {
      throw new Error("OpenCode is enabled only for its configured pilot working directory");
    }
    return actual;
  }

  connect() {
    if (this.#closing) throw new Error("OpenCode is shutting down");
    return this.#reconnecting ?? this.#connect();
  }

  ownsConnection(connection) {
    return !this.#closing && !this.#reconnecting && !this.#stopping
      && this.#connection === connection && !connection.lifetime.aborted;
  }

  #connect() {
    return this.#connection ?? (this.#starting ??= this.#start().finally(() => { this.#starting = null; }));
  }

  reconnect(previous) {
    if (this.#closing) throw new Error("OpenCode is shutting down");
    if (this.#reconnecting || this.#connection !== previous) return this.connect();
    this.#reconnecting = this.#stop().then(() => {
      if (this.#closing) throw new Error("OpenCode is shutting down");
      return this.#connect();
    }).finally(() => { this.#reconnecting = null; });
    return this.#reconnecting;
  }

  async #start() {
    if (process.platform !== "win32" || process.arch !== "x64") throw new Error("OpenCode pilot requires Windows x64");
    const key = this.credential()?.trim();
    if (!key) {
      // Only the pilot's own private OpenCode credential store is examined.
      // An existing account sign-in never authorizes this API-only route.
      const retained = await readFile(path.join(this.profileDirectory, "data", "opencode", "auth.json"), "utf8")
        .then(content => JSON.parse(content).openai?.type === "api").catch(() => false);
      if (!retained) throw new Error("The OpenCode API key is not configured");
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(this.config.executable)) hash.update(chunk);
    if (hash.digest("hex") !== WINDOWS_X64_SHA256) throw new Error(`Expected official OpenCode ${OPEN_CODE_VERSION} for Windows x64`);
    const directory = await realpath(this.config.workingDirectory);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => PROCESS_ENV.test(name)));
    const password = randomBytes(32).toString("hex");
    Object.assign(env, {
      USERPROFILE: this.profileDirectory,
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(serverConfiguration(this.config.allowTools, this.baseURL)),
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
    });
    for (const folder of ["data", "config", "state", "cache"]) {
      const target = path.join(this.profileDirectory, folder);
      await mkdir(target, { recursive: true, mode: 0o700 });
      env[`XDG_${folder.toUpperCase()}_HOME`] = target;
    }
    if (this.#closing) throw new Error("OpenCode is shutting down");
    const child = spawn(this.config.executable, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: directory, env, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
    this.#child = child;
    const lifetime = new AbortController();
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
      const request = async (endpoint, { method = "GET", body, signal, open = false } = {}) => {
        const response = await fetch(origin + endpoint, {
          method,
          headers: {
            authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
            "content-type": "application/json",
            "x-opencode-directory": encodeURIComponent(directory),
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
      if (key) await request("/auth/openai", { method: "PUT", body: { type: "api", key } });
      if (this.#closing) throw new Error("OpenCode is shutting down");
      this.#connection = { request, directory, lifetime: lifetime.signal };
      return this.#connection;
    } catch (error) {
      if (child.pid && child.exitCode === null && child.signalCode === null) await stopProcessTree(child.pid);
      throw error;
    }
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
    await this.#starting?.catch(() => {});
  }
}
