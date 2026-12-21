// Store recognized public categories. Provider text can include request data.
export const TERMINAL_FAILURE_CODES = Object.freeze(["cyber_policy", "api_key_spend_limit_exceeded"]);

export function normalizeTerminalFailureCode(code, status) {
  return status === "failed" && TERMINAL_FAILURE_CODES.includes(code) ? code : null;
}

export function codexTerminalFailureCode(terminal, status = terminal?.status) {
  const code = terminal?.error?.codex_error_info ?? terminal?.error?.codexErrorInfo
    ?? terminal?.terminalFailureCode;
  return status === "failed" && (code === "cyberPolicy" || code === "cyber_policy") ? "cyber_policy" : null;
}

export function terminalFailureRevision(turn) {
  const revision = Number(turn?.terminalRevision ?? turn?.completedAtRevision);
  return Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
}

export function retainedTerminalFailureCode(turn, revision) {
  return revision > 0 && terminalFailureRevision(turn) === revision ? turn.terminalFailureCode : null;
}
