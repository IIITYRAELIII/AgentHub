import { normalizeProviderRunTerminalStatus } from "./provider-run-terminal.mjs";

const sources = new Map([
  ["openai", "OpenAI"], ["anthropic", "Anthropic"], ["google", "Google"],
  ["azure", "Azure"], ["openrouter", "OpenRouter"], ["amazon-bedrock", "Amazon Bedrock"],
]);
const agents = { codex: "Codex", claude: "Claude Code", opencode: "OpenCode" };
const actions = {
  resuming: "Восстанавливаю диалог",
  retrying: "Переподключение",
  authorizing: "Восстанавливаю авторизацию",
  "switching-http": "Перехожу на HTTP",
  lost: "Связь потеряна · уточняю исход хода",
};

export function providerRetryReason({ status, code, message } = {}) {
  const text = typeof message === "string" ? message.slice(0, 500) : "";
  if ([408, 504].includes(status) || /\b(?:timed?\s*out|timeout|deadline exceeded)\b/iu.test(text)
    || ["timeout", "provider.timeout"].includes(code)) return "timeout";
  if (status === 429 || ["rate_limit", "provider.rate_limit"].includes(code)
    || /\b(?:rate limit|too many requests)\b/iu.test(text)) return "rate-limit";
  if (status === 401 || status === 403 || ["unauthorized", "authentication_failed", "provider.auth"].includes(code)) {
    return "auth";
  }
  if (status === 503 || status === 529 || code === "overloaded"
    || /\b(?:overloaded|service unavailable)\b/iu.test(text)) return "unavailable";
  if (Number.isInteger(status) && status >= 500 && status <= 599 || code === "provider.internal") return "server";
  if (["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected",
    "api_connection_failed", "provider.connection"].includes(code)
    || /\b(?:connection (?:reset|closed|lost|refused)|econnreset|socket hang up)\b/iu.test(text)) return "connection";
  return null;
}

function retryCause(reason, source) {
  const subject = source ?? "Провайдер";
  return {
    timeout: `${subject} не ответил вовремя`,
    "rate-limit": `Лимит запросов · ${subject}`,
    auth: `Сбой авторизации · ${subject}`,
    unavailable: `${subject} временно недоступен`,
    server: `Ошибка сервера · ${subject}`,
    connection: `Обрыв соединения · ${subject}`,
  }[reason] ?? null;
}

function attemptNumber(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 100_000 ? value : null;
}

// Each adapter calls this on its exact live owner, after binding the native
// observation to that run. Live state belongs to the existing provider start.
export function setProviderConnection(run, update, { at = Date.now() } = {}) {
  const start = run?.providerStart;
  if (!start || run.status !== "running" || run.localAdmissionReleased === true
    || start.completedAtMs || normalizeProviderRunTerminalStatus(run.providerTerminalStatus)) return false;
  const previous = start.connection;
  if (!update) {
    if (!previous) return false;
    start.connection = null;
  } else {
    if (!Object.hasOwn(actions, update.state)) return false;
    const attempt = attemptNumber(update.attempt);
    const limit = attemptNumber(update.limit);
    const transport = ["WebSocket", "HTTP"].includes(update.transport) ? update.transport : null;
    const providerId = typeof update.providerId === "string" && /^[a-z][a-z0-9._-]{0,47}$/u.test(update.providerId)
      ? update.providerId : null;
    const fields = {
      state: update.state,
      attempt,
      limit: attempt && limit >= attempt ? limit : null,
      transport,
      reason: retryCause(update.reason) ? update.reason : null,
      source: sources.get(providerId) ?? providerId ?? agents[run.provider] ?? null,
    };
    if (previous && Object.keys(fields).every(key => previous[key] === fields[key])) return false;
    start.connection = { ...fields, sinceAt: new Date(at).toISOString() };
  }
  start.connectionRevision = (Number.isSafeInteger(start.connectionRevision) ? start.connectionRevision : 0) + 1;
  if (start.connection) start.connection.revision = start.connectionRevision;
  return true;
}

export function providerConnectionView(run) {
  if (run?.status !== "running" || run.localAdmissionReleased === true || run.providerStart?.completedAtMs
    || normalizeProviderRunTerminalStatus(run.providerTerminalStatus)) return null;
  const connection = run.providerStart?.connection;
  const action = actions[connection?.state];
  if (!action) return null;
  const { attempt, limit, transport, reason, source, state } = connection;
  const providerName = source !== agents[run.provider] ? source : null;
  const cause = retryCause(reason, providerName);
  return {
    ...connection,
    label: [
      cause, cause && !providerName ? source : null,
      action, attempt && `попытка ${attempt}${limit ? `/${limit}` : ""}`,
      state === "switching-http" ? "WebSocket → HTTP" : transport,
    ].filter(Boolean).join(" · "),
  };
}
