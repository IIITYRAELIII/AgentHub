export function redactSecrets(value) {
  return String(value ?? "")
    .replace(/(authorization\s*[:=]\s*(?:bearer\s+)?)[^\s,;]+/giu, "$1[redacted]")
    .replace(/\b(token|api[_-]?key|secret|password)\s*[:=]\s*["']?[^"'\s,;]+/giu, "$1=[redacted]")
    .replace(/([?#&]access=)[^&#\s"'<>]+/giu, "$1[redacted]")
    .replace(/\b(access)\s*[:=]\s*["']?[^"'\s,;]+/giu, "$1=[redacted]");
}

export function redactExecInput(value) {
  const input = String(value ?? "")
    .replace(/(\b(?:context_token|authorization|token|api[_-]?key|secret|password|access)\b["']?\s*[:=]\s*)(["'`])(?:\\[\s\S]|(?!\2)[^\\])*\2/giu,
      "$1$2[redacted]$2")
    // Hub context tokens can also be held in variables with arbitrary names.
    .replace(/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?(?![\w-])/gu, "[redacted]");
  return redactSecrets(input);
}
