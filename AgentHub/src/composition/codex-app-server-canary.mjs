import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { AGENT_HUB_VERSION } from "../infrastructure/filesystem/agent-hub-package.mjs";
import { protectRuntimeDirectory } from "../infrastructure/filesystem/runtime-security.mjs";
import { stopProcessTree } from "../infrastructure/process/process-tree.mjs";
import { HubMcpServer } from "../interfaces/mcp/hub-mcp-server.mjs";
import { mcpElicitationAcceptResponse } from "../providers/codex/codex-approvals.mjs";
import { CodexAppServerTransport } from "../providers/codex/codex-app-server-transport.mjs";
import { codexThreadSandboxSettings, codexTurnSandboxSettings } from "../providers/codex/codex-sandbox.mjs";
import { buildCodexApplicationContext } from "../providers/codex/codex-settings.mjs";
import { trustedWindowsPowerShellPath } from "../infrastructure/process/system-boot-identity.mjs";
import { verifyOpenAiAuthenticode } from "../infrastructure/process/codex-executable.mjs";

const DEFAULT_TOTAL_TIMEOUT_MS = 180_000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_TURN_TIMEOUT_MS = 90_000;
const DEFAULT_CANCEL_TIMEOUT_MS = 30_000;
const MAX_PROTOCOL_EVENTS = 200;
const MAX_DIAGNOSTIC_COUNT = 1_000_000;
const SAFE_IDENTIFIER_PATTERN = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|canary-(?:thread|turn)-\d+)$/iu;
const SAFE_PROTOCOL_METHODS = new Set([
  "remoteControl/status/changed",
  "thread/started",
  "thread/settings/updated",
  "thread/status/changed",
  "thread/tokenUsage/updated",
  "turn/started",
  "turn/completed",
  "item/started",
  "item/completed",
  "item/agentMessage/delta",
  "account/rateLimits/updated",
  "mcpServer/startupStatus/updated",
  "mcpServer/elicitation/request",
  "serverRequest/resolved",
  "item/commandExecution/requestApproval",
]);
const SAFE_TURN_STATUSES = new Set(["inProgress", "completed", "failed", "interrupted", "cancelled"]);
const SAFE_FAILURE_CODES = new Set([
  "CODEX_CANARY_TURN_TIMEOUT",
  "CODEX_CANARY_PROCESS_EXIT",
  "CODEX_CANARY_PROTOCOL",
  "CODEX_CANARY_MCP_READ",
  "CODEX_CANARY_SAFE_TOOL",
]);

function withTimeout(operation, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([operation, timeout]).finally(() => clearTimeout(timer));
}

function turnId(result) {
  const id = safeIdentifier(result?.turn?.id ?? result?.turnId);
  if (!id) throw new Error("Codex compatibility canary did not receive a turn id");
  return id;
}

function threadId(result) {
  const id = safeIdentifier(result?.thread?.id ?? result?.threadId);
  if (!id) throw new Error("Codex compatibility canary did not receive a thread id");
  return id;
}

function safeIdentifier(value) {
  const id = String(value ?? "").trim();
  return SAFE_IDENTIFIER_PATTERN.test(id) ? id : null;
}

function safeProtocolMethod(value) {
  const method = String(value ?? "");
  return SAFE_PROTOCOL_METHODS.has(method) ? method : "unknown";
}

function safeTurnStatus(value) {
  const status = String(value ?? "");
  return SAFE_TURN_STATUSES.has(status) ? status : null;
}

function safeExitSignal(value) {
  const signal = String(value ?? "");
  return /^[A-Z][A-Z0-9_-]{0,31}$/u.test(signal) ? signal : null;
}

function failureKind(error) {
  if (error?.code === "CODEX_CANARY_TURN_TIMEOUT") return "turn-timeout";
  if (error?.code === "CODEX_CANARY_PROCESS_EXIT") return "process-exit";
  if (error?.code === "CODEX_CANARY_PROTOCOL") return "protocol-failure";
  if (error?.code === "CODEX_CANARY_MCP_READ") return "mcp-read-unconfirmed";
  if (error?.code === "CODEX_CANARY_SAFE_TOOL") return "safe-tool-unconfirmed";
  if (/^Codex RPC [A-Za-z/]+ timed out after \d+ ms$/u.test(String(error?.message ?? ""))) return "rpc-timeout";
  if (/^Codex compatibility canary timed out after \d+ ms$/u.test(String(error?.message ?? ""))) return "total-timeout";
  return "scenario-failure";
}

function safeFailureCode(error) {
  if (SAFE_FAILURE_CODES.has(error?.code)) return error.code;
  return Number.isSafeInteger(error?.code) ? error.code : null;
}

function diagnosticIdentity(candidate) {
  return Object.fromEntries(["path", "version", "sha256", "publisher"]
    .filter((key) => candidate?.[key] != null)
    .map((key) => [key, String(candidate[key])]));
}

export function exactCanarySafeCommand(command, nonce, shell) {
  if (typeof command !== "string" || !/^HUB_CANARY_TOOL_[a-f0-9]{24}$/u.test(nonce) || !shell) return false;
  // Only this fixed argv display grammar, never a general shell parser. The
  // nonce is an alphanumeric PowerShell argument, so no expression is needed.
  const match = command.match(/^(?:"([^"]+)"|'([^']+)'|([^\s]+))\s+(?:-NoProfile\s+)?-Command\s+(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\r\n]*))$/u);
  return Boolean(match && path.win32.normalize(match[1] ?? match[2] ?? match[3]).toLowerCase() === path.win32.normalize(shell).toLowerCase()
    && (match[4] ?? match[5] ?? match[6]) === `Write-Output ${nonce}`);
}

export async function runCodexAppServerCompatibilityCanary(candidate, {
  dataDir,
  executableArgs = [],
  model = "",
  environment = process.env,
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
  cancelTimeoutMs = DEFAULT_CANCEL_TIMEOUT_MS,
  totalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS,
  spawnImpl = spawn,
  stopProcess = stopProcessTree,
  protectDirectory = protectRuntimeDirectory,
  logger = console,
} = {}) {
  if (!dataDir) throw new TypeError("Codex canary dataDir is required");
  const parent = path.join(dataDir, "codex-executable-canary");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "run-"));
  const codexHome = path.join(root, "codex-home");
  const projectRoot = path.join(root, "project");
  const failureEvidenceFile = path.join(parent, "last-failure.json");
  const startedAt = new Date().toISOString();
  const startedAtMs = Date.now();
  const protocolEvents = [];
  const stderr = { observed: false, chunks: 0, bytes: 0 };
  let phase = "prepare";
  let canaryThreadId = null;
  let mcpTurnId = null;
  let transport = null;
  let mcpServer = null;
  let expectedStop = false;
  let stopCanaryTransport = async () => {};
  const record = (event, detail = {}) => {
    if (protocolEvents.length >= MAX_PROTOCOL_EVENTS) protocolEvents.shift();
    protocolEvents.push({ elapsedMs: Date.now() - startedAtMs, event, ...detail });
  };
  try {
    await mkdir(codexHome, { recursive: true });
    await mkdir(projectRoot, { recursive: true });
    await protectDirectory(root, { environment });
    const sourceHome = String(environment.CODEX_HOME ?? "").trim()
      || path.join(String(environment.USERPROFILE ?? ""), ".codex");
    await copyFile(path.join(sourceHome, "auth.json"), path.join(codexHome, "auth.json"));

    let mcpReadCount = 0;
    let mcpReadRejected = 0;
    let mcpReadMode = null;
    const mcpContextCode = `CANARY_CONTEXT_${randomBytes(8).toString("hex")}`;
    const mcpContextReplies = new Set();
    let safeToolCount = 0, safeToolMode = "rpc";
    const safeToolItems = new Map();
    const safeToolNonce = `HUB_CANARY_TOOL_${randomBytes(12).toString("hex")}`;
    const safeToolShell = process.platform === "win32" ? trustedWindowsPowerShellPath(environment) : null;
    const programFiles = path.win32.normalize(String(environment.ProgramFiles ?? environment.PROGRAMFILES ?? ""));
    const safeToolPwsh = /^[a-z]:\\Program Files$/iu.test(programFiles)
      ? path.win32.join(programFiles, "PowerShell", "7", "pwsh.exe") : null;
    let safeToolOpen = false, approvedToolItem = null;
    let bindSafeToolTurn;
    const safeToolBinding = new Promise(resolve => { bindSafeToolTurn = resolve; });
    const observedToolItems = new Map();
    const safeToolChecks = [];
    const verifySafeCommand = async command => {
      if (exactCanarySafeCommand(command, safeToolNonce, safeToolShell)) return true;
      if (!safeToolPwsh || !exactCanarySafeCommand(command, safeToolNonce, safeToolPwsh)) return false;
      // Same fixed-shell trust for requested approval and an already executed
      // direct command. OpenAI's boolean is irrelevant to Microsoft shell trust.
      const signature = await verifyOpenAiAuthenticode(safeToolPwsh, { powershellExecutable: safeToolShell });
      return signature.status === "Valid" && /(?:^|,\s*)O=Microsoft Corporation(?:,|$)/u.test(signature.publisher);
    };
    const canaryContextToken = randomBytes(24).toString("base64url");
    mcpServer = new HubMcpServer({
      secret: randomBytes(32).toString("base64url"),
      logger: { log() {}, error: () => logger.error?.("Agent Hub canary MCP request failed") },
      service: {
        tools: () => [{
          name: "hub_canary_read",
          description: "Read isolated Agent Hub compatibility canary health.",
          inputSchema: {
            type: "object",
            properties: { context_token: { type: "string" } },
            required: ["context_token"],
            additionalProperties: false,
          },
        }],
        call: async (name, args) => {
          if (phase !== "mcp-read" || !mcpReadMode || name !== "hub_canary_read"
            || args?.context_token !== canaryContextToken) {
            mcpReadRejected = Math.min(MAX_DIAGNOSTIC_COUNT, mcpReadRejected + 1);
            throw new Error("Isolated canary read refused");
          }
          mcpReadCount += 1;
          return { ok: true, isolated: true, version: 1 };
        },
      },
    });
    await mcpServer.start();

    const completed = new Map();
    const waiters = new Map();
    const started = new Set();
    const startWaiters = new Map();
    let rejectProtocolFailure;
    const protocolFailure = new Promise((_, reject) => { rejectProtocolFailure = reject; });
    const failProtocol = (error) => rejectProtocolFailure(
      error instanceof Error ? error : new Error(String(error)),
    );
    const onMessage = async (message) => {
      record("message", {
        method: safeProtocolMethod(message?.method),
        threadId: safeIdentifier(message?.params?.threadId),
        turnId: safeIdentifier(message?.params?.turn?.id ?? message?.params?.turnId),
        status: safeTurnStatus(message?.params?.turn?.status),
        request: message?.id != null,
      });
      if (message?.method === "mcpServer/startupStatus/updated" && message.params?.name === "agent_hub") {
        const state = message.params.status;
        record("mcp-server-startup", {
          state: ["starting", "ready", "failed", "cancelled"].includes(state) ? state : "unknown",
        });
      }
      if (message?.method === "item/completed" && phase === "mcp-context"
        && message.params?.threadId === canaryThreadId
        && message.params.item?.type === "agentMessage"
        && message.params.item.text?.trim() === mcpContextCode) {
        const id = safeIdentifier(message.params.turnId);
        if (id) mcpContextReplies.add(id);
      }
      if (message?.id != null) {
        if (message.method === "item/commandExecution/requestApproval") {
          const p = message.params ?? {}, owner = transport;
          const refuse = (reason = "scope") => {
            record("safe-tool-approval-refused", { reason });
            return Object.assign(new Error("Codex canary received an unbound safe-command approval"), { code: "CODEX_CANARY_PROTOCOL" });
          };
          const systemShell = exactCanarySafeCommand(p.command, safeToolNonce, safeToolShell);
          const microsoftShell = safeToolPwsh && exactCanarySafeCommand(p.command, safeToolNonce, safeToolPwsh);
          if (!safeToolOpen || phase !== "safe-tool" || p.threadId !== canaryThreadId
            || typeof p.cwd !== "string" || !path.isAbsolute(p.cwd)
            || path.normalize(p.cwd).toLowerCase() !== path.normalize(projectRoot).toLowerCase()
            || (!systemShell && !microsoftShell)
            || (p.kind != null && p.kind !== "command") || p.approvalId != null
            || (p.environmentId != null && p.environmentId !== "local")
            || p.networkApprovalContext != null
            || (p.availableDecisions != null && (!Array.isArray(p.availableDecisions) || !p.availableDecisions.includes("accept")))
            || typeof p.itemId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(p.itemId)) {
            record("safe-tool-approval-scope", { thread: p.threadId === canaryThreadId,
              cwd: typeof p.cwd === "string" && path.normalize(p.cwd).toLowerCase() === path.normalize(projectRoot).toLowerCase(),
              command: Boolean(systemShell || microsoftShell), environment: p.environmentId == null || p.environmentId === "local",
              approval: p.approvalId == null, network: p.networkApprovalContext == null,
              kind: p.kind == null || p.kind === "command" });
            throw refuse();
          }
          const bound = await withTimeout(safeToolBinding, rpcTimeoutMs, "Codex canary safe turn binding timed out");
          if (!bound || !safeToolOpen || phase !== "safe-tool" || transport !== owner
            || p.turnId !== bound || approvedToolItem || !observedToolItems.get(bound)?.has(p.itemId)) throw refuse("turn-item");
          // Freeze one exact item before writing. An ambiguous reply is never
          // retried as a second command/session approval or policy amendment.
          approvedToolItem = p.itemId;
          if (!await verifySafeCommand(p.command)) throw refuse("shell-signature");
          if (!safeToolOpen || phase !== "safe-tool" || transport !== owner) throw refuse("closed");
          await owner.respond(message.id, { decision: "accept" }, { expectedGeneration: owner.generation });
          record("safe-tool-approval-response-flushed", { threadId: canaryThreadId, turnId: bound,
            method: message.method, decision: "accept" });
          return;
        }
        if (message.method !== "mcpServer/elicitation/request") {
          throw Object.assign(new Error("Unexpected Codex canary client request"), {
            code: "CODEX_CANARY_PROTOCOL",
          });
        }
        const params = message.params ?? {};
        if (phase !== "mcp-read" || mcpReadMode !== "legacy-turn"
          || String(params.serverName ?? "") !== "agent_hub"
          || String(params.threadId ?? "") !== canaryThreadId
          || String(params.turnId ?? "") !== mcpTurnId
          || params.mode !== "form") {
          throw Object.assign(new Error("Codex canary received an unbound MCP elicitation request"), {
            code: "CODEX_CANARY_PROTOCOL",
          });
        }
        const response = mcpElicitationAcceptResponse(params);
        if (!response) {
          throw Object.assign(new Error("Codex canary MCP elicitation is not safely auto-answerable"), {
            code: "CODEX_CANARY_PROTOCOL",
          });
        }
        await transport.respond(message.id, response, { expectedGeneration: transport.generation });
        record("elicitation-response-flushed", {
          method: message.method,
          threadId: canaryThreadId,
          turnId: mcpTurnId,
          action: response.action,
        });
        return;
      }
      if (message?.method === "turn/started") {
        const id = String(message.params?.turn?.id ?? message.params?.turnId ?? "").trim();
        if (id) {
          started.add(id);
          startWaiters.get(id)?.(id);
          startWaiters.delete(id);
        }
        return;
      }
      if (message?.method === "item/started" && message.params?.item?.type === "commandExecution"
        && safeToolOpen && message.params.threadId === canaryThreadId && safeIdentifier(message.params.turnId)) {
        const items = observedToolItems.get(message.params.turnId) ?? new Set();
        items.add(message.params.item.id); observedToolItems.set(message.params.turnId, items);
      }
      if (message?.method === "item/completed" && message.params?.item?.type === "commandExecution"
        && safeToolOpen && phase === "safe-tool"
        && message.params.threadId === canaryThreadId && safeIdentifier(message.params.turnId)
        && message.params.item.exitCode === 0
        && String(message.params.item.aggregatedOutput ?? "").trim() === safeToolNonce
        && typeof message.params.item.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(message.params.item.id)) {
        const p = message.params, owner = transport;
        const check = (async () => {
          const bound = await safeToolBinding;
          if (!bound || p.turnId !== bound || !observedToolItems.get(bound)?.has(p.item.id)) return;
          if (approvedToolItem) {
            if (p.item.id !== approvedToolItem) return;
          } else if (typeof p.item.cwd !== "string" || !path.isAbsolute(p.item.cwd)
            || path.normalize(p.item.cwd).toLowerCase() !== path.normalize(projectRoot).toLowerCase()
            || (p.item.environmentId != null && p.item.environmentId !== "local")
            || !await verifySafeCommand(p.item.command)) return;
          if (!safeToolOpen || phase !== "safe-tool" || owner !== transport) return;
          const items = safeToolItems.get(bound) ?? new Set();
          items.add(p.item.id); safeToolItems.set(bound, items);
        })();
        safeToolChecks.push(check);
        await check;
      }
      if (message?.method !== "turn/completed") return;
      const id = String(message.params?.turn?.id ?? message.params?.turnId ?? "").trim();
      if (!id) return;
      completed.set(id, message.params?.turn ?? message.params);
      waiters.get(id)?.(completed.get(id));
      waiters.delete(id);
    };
    const waitForTurn = (id, timeoutMs, turnPhase) => {
      if (completed.has(id)) return Promise.resolve(completed.get(id));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          const error = new Error(`Canary ${turnPhase} turn ${id} timed out after ${timeoutMs} ms`);
          error.code = "CODEX_CANARY_TURN_TIMEOUT";
          reject(error);
        }, timeoutMs);
        timer.unref?.();
        waiters.set(id, (value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
    };
    const waitForTurnStart = (id, turnPhase) => {
      if (started.has(id)) return Promise.resolve(id);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          startWaiters.delete(id);
          reject(new Error(`Canary ${turnPhase} turn ${id} was not started after ${rpcTimeoutMs} ms`));
        }, rpcTimeoutMs);
        timer.unref?.();
        startWaiters.set(id, (value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
    };
    stopCanaryTransport = async () => {
      if (!transport) return;
      expectedStop = true;
      const child = transport.child;
      const closed = child && child.exitCode == null && child.signalCode == null
        ? new Promise((resolve) => child.once("close", resolve))
        : Promise.resolve();
      await transport.stop();
      await withTimeout(
        closed,
        rpcTimeoutMs,
        `Codex canary App Server did not close after ${rpcTimeoutMs} ms`,
      );
      transport = null;
    };
    const startTransport = async () => {
      phase = "app-server-start";
      record("phase", { phase });
      transport = new CodexAppServerTransport({
        spawnProcess: async (args) => spawnImpl(
          candidate.path,
          [...executableArgs, ...mcpServer.codexArgs(), ...args],
          {
            cwd: projectRoot,
            env: { ...environment, CODEX_HOME: codexHome },
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
          },
        ),
        stopProcessTree: stopProcess,
        onMessage,
        onExit: ({ code, signal }) => {
          if (!expectedStop) {
            record("process-exit", {
              code: Number.isSafeInteger(code) ? code : null,
              signal: safeExitSignal(signal),
            });
            failProtocol(Object.assign(new Error("Codex canary App Server stopped unexpectedly"), {
              code: "CODEX_CANARY_PROCESS_EXIT",
            }));
          }
        },
        onStderr: (text) => {
          stderr.observed = true;
          stderr.chunks = Math.min(MAX_DIAGNOSTIC_COUNT, stderr.chunks + 1);
          stderr.bytes = Math.min(
            MAX_DIAGNOSTIC_COUNT,
            stderr.bytes + Buffer.byteLength(String(text ?? ""), "utf8"),
          );
        },
        onInvalidMessage: failProtocol,
        onMessageError: failProtocol,
        rpcTimeoutMs,
      });
      await transport.start();
      phase = "initialize";
      record("phase", { phase });
      const initialized = await transport.initialize({
        clientInfo: { name: "agent_hub_canary", version: AGENT_HUB_VERSION },
        capabilities: { experimentalApi: true },
      });
      if (initialized.newlyInitialized) transport.notify("initialized");
      phase = "health";
      record("phase", { phase });
      await transport.request("thread/list", { limit: 1 }, { timeoutMs: rpcTimeoutMs });
    };
    const startTurn = async (
      id,
      text,
      turnPhase,
      completionTimeoutMs = turnTimeoutMs,
      requireStarted = false,
    ) => {
      phase = turnPhase;
      record("phase", { phase });
      const result = await transport.request("turn/start", {
        threadId: id,
        input: [{ type: "text", text }],
        ...(model ? { model } : {}),
        effort: "low",
        additionalContext: buildCodexApplicationContext(
          [
            "Synthetic Guide context. ".repeat(300),
            ...(turnPhase === "mcp-context" ? [`The public verification code is ${mcpContextCode}.`] : []),
            ...(turnPhase === "mcp-read"
              ? [`For the isolated hub_canary_read verification, use context_token ${canaryContextToken}.`] : []),
            "Synthetic Workspace context. ".repeat(300),
          ].join("\n\n"),
          `${id}:${turnPhase}`,
        ),
        ...codexTurnSandboxSettings("workspace-write", projectRoot),
      }, { timeoutMs: rpcTimeoutMs });
      const idOfTurn = turnId(result);
      if (turnPhase === "safe-tool") bindSafeToolTurn(idOfTurn);
      record("turn-accepted", { phase: turnPhase, turnId: idOfTurn });
      return {
        id: idOfTurn,
        started: requireStarted ? waitForTurnStart(idOfTurn, turnPhase) : null,
        completion: waitForTurn(idOfTurn, completionTimeoutMs, turnPhase),
      };
    };
    const expectSuccessfulTurn = async (turn) => {
      const completedTurn = await turn.completion;
      if (completedTurn?.status !== "completed") {
        throw new Error(`Canary turn ${turn.id} completed with status ${completedTurn?.status ?? "unknown"}`);
      }
      return completedTurn;
    };

    const scenario = (async () => {
      await startTransport();
      phase = "thread-start";
      record("phase", { phase });
      const createdThreadId = threadId(await transport.request("thread/start", {
        cwd: projectRoot,
        ...(model ? { model } : {}),
        ...codexThreadSandboxSettings("workspace-write"),
        serviceName: "agent_hub_codex_update_canary",
      }, { timeoutMs: rpcTimeoutMs }));
      canaryThreadId = createdThreadId;

      const ordinary = await startTurn(createdThreadId, "Reply exactly CANARY_ORDINARY_OK. Do not use tools.", "ordinary");
      await expectSuccessfulTurn(ordinary);
      let mcp = await startTurn(
        createdThreadId,
        "Reply with only the public verification code starting with CANARY_CONTEXT_ from the current application instructions. Do not call tools.",
        "mcp-context",
      );
      await expectSuccessfulTurn(mcp);
      if (!mcpContextReplies.has(mcp.id)) throw new Error("Canary did not confirm application context");
      phase = "mcp-read";
      mcpReadMode = "rpc";
      record("phase", { phase });
      let mcpResponseConfirmed = false;
      try {
        let result;
        try {
          result = await transport.request("mcpServer/tool/call", {
            threadId: createdThreadId,
            server: "agent_hub",
            tool: "hub_canary_read",
            arguments: { context_token: canaryContextToken },
          }, { timeoutMs: rpcTimeoutMs });
        } catch (error) {
          if (error?.code !== -32601 || mcpReadCount !== 0 || mcpReadRejected !== 0) throw error;
          // Earlier App Servers have no direct call. A definite method-not-found
          // with no server-side effect is the only safe legacy entry point.
          mcpReadMode = "legacy-turn";
          mcp = await startTurn(
            createdThreadId,
            "Call the agent_hub MCP tool hub_canary_read exactly once using the context_token from the current application instructions, then reply exactly CANARY_MCP_OK.",
            "mcp-read",
          );
          mcpTurnId = mcp.id;
          await expectSuccessfulTurn(mcp);
          mcpResponseConfirmed = true;
        }
        if (mcpReadMode === "rpc") {
          const response = result?.structuredContent;
          const isError = result?.isError;
          mcpResponseConfirmed = (isError === undefined || isError === null || isError === false)
            && response?.ok === true && response.isolated === true && response.version === 1;
        }
        if (mcpReadCount !== 1 || !mcpResponseConfirmed) {
          throw Object.assign(new Error("Canary did not confirm exactly one isolated MCP read"), {
            code: "CODEX_CANARY_MCP_READ",
          });
        }
      } finally {
        record("mcp-read-outcome", {
          mode: mcpReadMode,
          successful: Math.min(mcpReadCount, MAX_DIAGNOSTIC_COUNT),
          rejected: mcpReadRejected,
          response: mcpResponseConfirmed ? "confirmed" : "unconfirmed",
        });
      }

      phase = "safe-tool";
      record("phase", { phase });
      let tool = null;
      let execResult;
      try {
        if (!safeToolShell) throw new Error("Trusted Windows PowerShell is unavailable");
        execResult = await transport.request("command/exec", {
          command: [safeToolShell, "-NoProfile", "-NonInteractive", "-Command", `Write-Output ${safeToolNonce}`],
          cwd: projectRoot,
          sandboxPolicy: { type: "readOnly", networkAccess: false },
          timeoutMs: Math.min(10_000, rpcTimeoutMs),
          outputBytesCap: 1024,
        }, { timeoutMs: rpcTimeoutMs });
      } catch (error) {
        if (error?.code !== -32601) {
          record("safe-tool-outcome", { mode: safeToolMode, response: "unconfirmed" });
          throw error;
        }
        // An explicit missing method is the only entry to the legacy turn.
        // An unconfirmed execution never gets a second attempt.
        safeToolMode = "legacy-turn";
      }
      if (safeToolMode === "rpc") {
        const confirmed = execResult?.exitCode === 0 && typeof execResult.stdout === "string"
          && execResult.stdout.trim() === safeToolNonce && execResult.stderr === "";
        record("safe-tool-outcome", { mode: safeToolMode, response: confirmed ? "confirmed" : "unconfirmed" });
        safeToolCount = confirmed ? 1 : 0;
      } else {
        safeToolOpen = true;
        try {
          tool = await startTurn(createdThreadId,
            `Use a shell execution tool exactly once. Use ${safeToolShell ?? "the standard shell"}${safeToolPwsh ? ` or Microsoft PowerShell at ${safeToolPwsh}` : ""} with -Command (optionally -NoProfile). The exact command body is on the next line:\nWrite-Output ${safeToolNonce}\nEnd of command body. Do not add quotes around the nonce, statements, redirection or other commands. Do not read or modify files, use MCP or call other tools. Then reply CANARY_TOOL_OK.`,
            "safe-tool");
          await expectSuccessfulTurn(tool);
          // turn/completed may precede asynchronous fixed-shell verification.
          await Promise.all(safeToolChecks);
        } finally { safeToolOpen = false; bindSafeToolTurn(null); }
        safeToolCount = safeToolItems.get(tool.id)?.size ?? 0;
      }
      if (safeToolCount !== 1) {
        throw Object.assign(new Error("Canary safe tool execution was not confirmed"), { code: "CODEX_CANARY_SAFE_TOOL" });
      }

      const interrupted = await startTurn(
        createdThreadId,
        "Produce a detailed response of at least 10000 words.",
        "interrupt-target",
        cancelTimeoutMs,
        true,
      );
      phase = "interrupt-request";
      record("phase", { phase, turnId: interrupted.id });
      await interrupted.started;
      await transport.request("turn/interrupt", {
        threadId: createdThreadId,
        turnId: interrupted.id,
      }, { timeoutMs: rpcTimeoutMs });
      await interrupted.completion;
      const afterCancel = await startTurn(createdThreadId, "Reply exactly CANARY_AFTER_CANCEL_OK. Do not use tools.", "after-cancel");
      await expectSuccessfulTurn(afterCancel);

      expectedStop = true;
      phase = "restart-stop";
      record("phase", { phase });
      await stopCanaryTransport();
      expectedStop = false;
      await startTransport();
      phase = "thread-resume";
      record("phase", { phase });
      await transport.request("thread/resume", {
        threadId: createdThreadId,
        ...codexThreadSandboxSettings("workspace-write"),
        excludeTurns: true,
      }, { timeoutMs: rpcTimeoutMs });
      const afterResume = await startTurn(createdThreadId, "Reply exactly CANARY_AFTER_RESUME_OK. Do not use tools.", "after-resume");
      await expectSuccessfulTurn(afterResume);
      return {
        threadId: createdThreadId,
        turnIds: {
          ordinary: ordinary.id,
          mcp: mcp.id,
          tool: tool?.id ?? null,
          interrupted: interrupted.id,
          afterCancel: afterCancel.id,
          afterResume: afterResume.id,
        },
        mcpReadCount,
        mcpReadMode,
        safeToolCount,
        safeToolMode,
        safeToolApprovalCount: approvedToolItem ? 1 : 0,
        healthRead: true,
        restartResume: true,
        protocolEvents,
      };
    })();
    const evidence = await withTimeout(
      Promise.race([scenario, protocolFailure]),
      totalTimeoutMs,
      `Codex compatibility canary timed out after ${totalTimeoutMs} ms`,
    );
    return { ok: true, evidence };
  } catch (error) {
    const kind = failureKind(error);
    const evidence = {
      schemaVersion: 1,
      startedAt,
      failedAt: new Date().toISOString(),
      elapsedMs: Date.now() - startedAtMs,
      phase,
      candidate: diagnosticIdentity(candidate),
      failure: { kind, code: safeFailureCode(error) },
      protocolEvents,
      stderr,
    };
    await writeFile(failureEvidenceFile, `${JSON.stringify(evidence, null, 2)}\n`, "utf8").catch(() => {
      logger.error?.("Cannot persist Codex canary failure evidence");
    });
    const safeError = new Error(`Codex compatibility canary failed during ${phase} (${kind})`);
    safeError.code = "CODEX_CANARY_FAILED";
    safeError.canaryEvidence = evidence;
    throw safeError;
  } finally {
    await stopCanaryTransport().catch(() => null);
    await mcpServer?.close().catch(() => null);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}
