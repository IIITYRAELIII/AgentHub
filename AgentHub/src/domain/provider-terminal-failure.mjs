// Store recognized public categories. Provider text can include request data.
export function normalizeTerminalFailureCode(code, status) {
  return status === "failed" && code === "cyber_policy" ? code : null;
}

export function codexTerminalFailureCode(terminal, status = terminal?.status) {
  const code = terminal?.error?.codex_error_info ?? terminal?.error?.codexErrorInfo
    ?? terminal?.terminalFailureCode;
  return normalizeTerminalFailureCode(code === "cyberPolicy" ? "cyber_policy" : code, status);
}
