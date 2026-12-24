import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { CommandTraceService } from "../../application/command-trace-service.mjs";
import { CommandTraceWorkerStore } from "../../infrastructure/persistence/command-trace-worker-store.mjs";
import { loadInterfaceLanguageSetting } from "../../infrastructure/filesystem/interface-language-setting.mjs";
import { interfaceLocalization } from "../../../assets/web-app/interface-language/index.mjs";
import { runtimeLayout } from "../../infrastructure/filesystem/runtime-layout.mjs";
import { localWindowFrameParent } from "../../infrastructure/network/loopback-web-access.mjs";
import { isLocalBranchLaunch, LocalWindowControl } from "../../runtime/local-window-control.mjs";
import { browserEntry } from "./browser-entry.mjs";
import { createManualLockRoutes } from "./manual-lock-api.mjs";

const runtimeRoot = process.env.AGENT_HUB_RUNTIME_ROOT ?? "";
const port = Number(process.argv[2] ?? 47831);
if (!path.isAbsolute(runtimeRoot) || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Expected an absolute Hub runtime root and a local port");
}

const host = "127.0.0.1";
const authority = `${host}:${port}`;
const origin = `http://${authority}`;
const layout = runtimeLayout(runtimeRoot);
async function panelLanguage() {
  const config = await readFile(layout.configFile, "utf8").then(JSON.parse).catch(() => ({}));
  try {
    const setting = await loadInterfaceLanguageSetting(layout.configFile, config.interfaceLanguage);
    return setting.snapshot().language;
  } catch {
    return interfaceLocalization.localeFor(config.interfaceLanguage, Intl.DateTimeFormat().resolvedOptions().locale);
  }
}

const readLocalSecret = () => readFile(path.join(layout.root, "local-web.secret"), "utf8")
  .then(value => value.trim(), () => "");
const token = randomBytes(32).toString("hex");
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const terminal = new Set(["ready", "stopped", "failed", "superseded", "interrupted"]);
const assets = new Map(await Promise.all([
  ["/", "local-window/panel.html", "text/html; charset=utf-8"],
  ["/panel.js", "local-window/panel.js", "text/javascript; charset=utf-8"],
  ["/panel.css", "local-window/panel.css", "text/css; charset=utf-8"],
  ["/interface-language.js", "web-app/interface-language.js", "text/javascript; charset=utf-8"],
  ["/agent-hub-mark.png", "web-app/agent-hub-mark.png", "image/png"],
].map(async ([url, filename, type]) => {
  const bytes = await readFile(new URL("../../../assets/" + filename, import.meta.url));
  return [url, { type, body: url === "/" ? bytes.toString("utf8").replace("__PANEL_TOKEN__", token) : bytes }];
})));

const traceStore = new CommandTraceWorkerStore({ databaseFile: path.join(runtimeRoot, "data", "command-traces.sqlite") });
const trace = new CommandTraceService({ store: traceStore, logger: { warn() {} } });
const control = new LocalWindowControl({ runtimeRoot, trace });
const handleManualLock = createManualLockRoutes({ runtimeRoot, origin, token, trace });
let active;
let commandError = null;

function operationInfo(operation) {
  if (!operation) return null;
  const { id, action, phase, release, commit, error, activeCount } = operation;
  return { id, action, phase, release, commit, error, activeCount };
}

function json(response, code, value) {
  response.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

async function readCommand(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 8192) throw new Error("Command exceeds the size limit.");
    chunks.push(chunk);
  }
  const { action, id, branch } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!(isLocalBranchLaunch(action) || ["restart-now", "stop-now", "reconcile"].includes(action)) || !idPattern.test(id ?? "")) {
    throw new Error("Invalid command.");
  }
  if (!isLocalBranchLaunch(action)) return { action, id };
  if (typeof branch?.repository !== "string" || !path.isAbsolute(branch.repository)
      || typeof branch.ref !== "string" || !commitPattern.test(branch.commit ?? "")) {
    throw new Error("Select a branch and exact commit from the list.");
  }
  if (branch.kind !== undefined && branch.kind !== "manual-pre-release") throw new Error("Invalid branch type.");
  return { action, id, branch: {
    ...(branch.kind ? { kind: branch.kind } : {}), repository: branch.repository, ref: branch.ref, commit: branch.commit,
  } };
}

async function perform(command) {
  let originalAction;
  try {
    if (command.action === "reconcile") {
      const { operation } = await control.status();
      const current = operation?.id === command.id;
      const original = current ? operation : await control.readOriginal(command.id).catch(() => null);
      if (original?.id === command.id) originalAction = original.action;
      if (!current || !originalAction || terminal.has(operation.phase)) {
        const t = interfaceLocalization.forLocale(await panelLanguage()).text;
        throw new Error(t("localWindow.originalChanged"));
      }
    }
    await control.request(command, ({ operation }) => { active = operationInfo(operation); });
  } catch (error) {
    commandError = { id: command.id, action: command.action, originalAction, message: error.message };
  } finally {
    active = null;
  }
}

const server = createServer({ requestTimeout: 5_000, headersTimeout: 5_000 }, async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  const policy = "default-src 'none'; style-src 'self'; img-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors ";
  response.setHeader("Content-Security-Policy", policy + "'none'");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  if (request.headers.host !== authority) return response.writeHead(400).end();
  if (request.method === "HEAD" && request.url === "/hub") {
    return response.writeHead(204, { "X-Agent-Hub-Panel": "1" }).end();
  }
  if (request.method === "GET" && request.url === "/hub") {
    return response.writeHead(303, { Location: await browserEntry(layout, origin, readLocalSecret) }).end();
  }
  if (request.method === "GET" && request.url === "/open") return response.writeHead(303, { Location: "/" }).end();
  if (request.method === "GET" && request.url.startsWith("/embed?")) {
    const parentOrigin = localWindowFrameParent(new URL(request.url, origin), await readLocalSecret());
    if (!parentOrigin) return response.writeHead(403).end();
    const { type, body } = assets.get("/");
    response.setHeader("Content-Security-Policy", policy + parentOrigin);
    return response.writeHead(200, { "Content-Type": type })
      .end(body.replace("__PANEL_LANGUAGE__", await panelLanguage()).replace("<head>", '<head><meta name="panel-parent" content="' + parentOrigin + '">'));
  }
  if (request.method === "GET" && assets.has(request.url)) {
    const { type, body } = assets.get(request.url);
    const content = request.url === "/" ? body.replace("__PANEL_LANGUAGE__", await panelLanguage()) : body;
    return response.writeHead(200, { "Content-Type": type }).end(content);
  }
  if (request.headers.origin && request.headers.origin !== origin) return response.writeHead(403).end();
  if (request.method === "POST" && request.url === "/api/command") {
    if (request.headers.origin !== origin || request.headers["x-panel-token"] !== token
        || String(request.headers["content-type"] ?? "").split(";", 1)[0] !== "application/json") {
      return response.writeHead(403).end();
    }
    let command;
    try { command = await readCommand(request); }
    catch {
      const t = interfaceLocalization.forLocale(await panelLanguage()).text;
      return json(response, 400, { error: t("localWindow.invalidCommand") });
    }
    if (active && active.id !== command.id) {
      const t = interfaceLocalization.forLocale(await panelLanguage()).text;
      return json(response, 409, { error: t("localWindow.busy") });
    }
    if (!active) {
      commandError = null;
      active = { id: command.id, action: command.action, phase: "submitting" };
      void perform(command);
    }
    return json(response, 202, { id: command.id });
  }
  try {
    if (await handleManualLock(request, response)) return;
    if (request.method === "GET" && request.url === "/api/status") {
      const { state, release, commit, operation } = await control.status();
      return json(response, 200, { state, release, commit, operation: operationInfo(operation), active, commandError,
        language: await panelLanguage() });
    }
    if (request.method === "GET" && request.url === "/api/branches") {
      return json(response, 200, await control.request({ action: "branches" }));
    }
    return response.writeHead(404).end();
  } catch (error) {
    return json(response, 503, { state: "unknown", active, error: error.message });
  }
});

server.once("error", async error => {
  await traceStore.close();
  if (error.code !== "EADDRINUSE") throw error;
});
server.listen(port, host);
