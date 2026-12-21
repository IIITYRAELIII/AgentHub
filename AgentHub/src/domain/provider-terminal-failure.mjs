// Store recognized public categories. Provider text can include request data.
export const TERMINAL_FAILURE_CODES = Object.freeze(["cyber_policy", "api_key_spend_limit_exceeded"]);

export function normalizeTerminalFailureCode(code, status) {
  return status === "failed" && TERMINAL_FAILURE_CODES.includes(code) ? code : null;
}

export function normalizeTerminalFailureDetail(detail, status) {
  if (status !== "failed" || typeof detail !== "string") return null;
  // Keep the diagnostic line, without transport dumps, request bodies or credentials.
  const line = detail.trim().split(/\r\n?|\n|\u2028|\u2029/u, 1)[0]
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ");
  // These fields can contain arbitrary opaque credentials, with or without
  // quotes or a recognizable prefix. Keep only the independently typed error.
  const rawJson = /^\s*(?:\{|\[\s*(?:["{[\]\d-]|true\b|false\b|null\b|$))/u;
  const credentials = /\b(?:authorization|bearer|api[ _-]*keys?|passwords?|secrets?|credentials?|access[ _-]*tokens?|refresh[ _-]*tokens?)\b|\btoken\s*[:=]/iu;
  if (rawJson.test(line) || credentials.test(line)) {
    return null;
  }
  const text = line
    .replace(/\s*(?:\{|\b(?:request|response)[ _-]?(?:body|headers)\s*[:=]).*$/iu, "")
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s"'<>]+/giu, "[ссылка скрыта]")
    .replace(/\b(?:project|organization)(?:[ _-]?id)?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      "[данные скрыты]")
    .replace(/\b(?:project|organization)[ _-]id\s+(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      "[данные скрыты]")
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/giu, "[данные скрыты]")
    .replace(/\b(?:AIza[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/gu,
      "[данные скрыты]")
    .replace(/\b(?:sk|rk|org|proj|project|organization|acct|req|resp)[-_][A-Za-z0-9_-]+\b/giu, "[данные скрыты]")
    .trim();
  return text ? text.slice(0, 500) : null;
}

export function terminalFailureFields(source, status = source?.status) {
  const code = normalizeTerminalFailureCode(source?.terminalFailureCode, status);
  const detail = normalizeTerminalFailureDetail(source?.terminalFailureDetail, status);
  return {
    ...(code ? { terminalFailureCode: code } : {}),
    ...(detail ? { terminalFailureDetail: detail } : {}),
  };
}

export function applyTerminalFailureFields(target, source, status, retained = null) {
  const fields = terminalFailureFields({
    terminalFailureCode: source?.terminalFailureCode ?? retained?.terminalFailureCode,
    terminalFailureDetail: source?.terminalFailureDetail ?? retained?.terminalFailureDetail,
  }, status);
  delete target.terminalFailureCode;
  delete target.terminalFailureDetail;
  Object.assign(target, fields);
}

export function codexTerminalFailureCode(terminal, status = terminal?.status) {
  const code = terminal?.error?.codex_error_info ?? terminal?.error?.codexErrorInfo
    ?? terminal?.terminalFailureCode;
  return status === "failed" && (code === "cyberPolicy" || code === "cyber_policy") ? "cyber_policy" : null;
}

export function codexTerminalFailureFields(terminal, status = terminal?.status) {
  const error = terminal?.error;
  const detail = typeof error?.message === "string" ? error.message : terminal?.terminalFailureDetail;
  const type = error?.codex_error_info ?? error?.codexErrorInfo;
  const code = codexTerminalFailureCode(terminal, status);
  const [tag, data] = typeof type === "string" ? [type, null] : Object.entries(type ?? {})[0] ?? [];
  const httpStatus = data?.httpStatusCode;
  const typedDetail = typeof tag === "string" && tag !== "other" && /^[a-z][a-z0-9_]{0,63}$/iu.test(tag)
    ? `${tag}${Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599 ? ` (HTTP ${httpStatus})` : ""}`
    : null;
  return terminalFailureFields({
    terminalFailureCode: code,
    terminalFailureDetail: code ? null : normalizeTerminalFailureDetail(detail, status) ?? typedDetail,
  }, status);
}

export function terminalFailureRevision(turn) {
  const revision = Number(turn?.terminalRevision ?? turn?.completedAtRevision);
  return Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
}

export function retainedTerminalFailure(turn, revision) {
  return revision > 0 && terminalFailureRevision(turn) === revision ? turn : null;
}
