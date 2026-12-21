// Store recognized public categories. Provider text can include request data.
export function normalizeTerminalFailureCode(code, status) {
  return status === "failed" && code === "cyber_policy" ? code : null;
}

export function codexTerminalFailureCode(terminal, status = terminal?.status) {
  const code = terminal?.error?.codex_error_info ?? terminal?.error?.codexErrorInfo
    ?? terminal?.terminalFailureCode;
  return normalizeTerminalFailureCode(code === "cyberPolicy" ? "cyber_policy" : code, status);
}

export function terminalFailureRevision(turn) {
  const revision = Number(turn?.terminalRevision ?? turn?.completedAtRevision);
  return Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
}

export function retainedTerminalFailureCode(turn, revision) {
  return revision > 0 && terminalFailureRevision(turn) === revision ? turn.terminalFailureCode : null;
}
