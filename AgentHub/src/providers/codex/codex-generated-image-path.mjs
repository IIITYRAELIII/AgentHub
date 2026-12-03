import path from "node:path";

export function generatedImagePathIdentity(value) {
  const candidate = String(value ?? "").trim();
  if (!candidate) return "";
  const normalized = /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(candidate)
    ? path.win32.normalize(candidate)
    : path.normalize(candidate);
  return /^[A-Za-z]:/u.test(normalized)
    ? `${normalized[0].toLowerCase()}${normalized.slice(1)}`
    : normalized;
}
