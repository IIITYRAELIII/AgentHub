import { isDeepStrictEqual } from "node:util";

const TERMINAL_STATUSES = new Set(["completed", "failed", "aborted"]);

export function normalizeProviderRunTerminalStatus(value) {
  const status = String(value ?? "").trim().toLowerCase();
  if (status === "completed" || status === "complete" || status === "succeeded") return "completed";
  if (["aborted", "cancelled", "canceled", "interrupted", "stopped"].includes(status)) return "aborted";
  if (["failed", "error", "errored", "timed_out", "timeout"].includes(status)) return "failed";
  return null;
}

export function terminalCoversLegacyCompletion(completion, terminal, outbox) {
  if (!terminal || !outbox || !Number.isSafeInteger(terminal.terminalRevision) || terminal.terminalRevision < 1
    || terminal.terminalRevision !== outbox.terminalRevision
    || !["pending", "projecting", "delivered"].includes(outbox.state) || outbox.channels?.command?.state === "intent"
    || outbox.channels?.command?.lastError
    || [terminal, outbox].some(row => row.provider !== completion.provider
      || row.threadId !== completion.threadId || row.turnId !== completion.turnId)) return false;
  // Compare the source after the same JSON round trip as a terminal write.
  // Extra durable evidence (for instance an exact run binding) remains owned by SQLite.
  const source = JSON.parse(JSON.stringify(completion));
  return [terminal, outbox].every(row => coversLegacyFields(source, row.payload?.completion));
}

function coversLegacyFields(source, saved) {
  return Boolean(saved) && Object.entries(source).every(([key, value]) =>
    Object.hasOwn(saved, key) && isDeepStrictEqual(value, saved[key]));
}

export function terminalCoversLegacyRunEvidence(evidence, terminal, outbox) {
  const { completion } = JSON.parse(evidence);
  if (!completion.journalProjectRoot) return true;
  // The terminal writer preserves its first proven routing root even when a
  // duplicate arrives with different run evidence. Both durable copies need it.
  const root = terminal.payload?.completion?.journalProjectRoot;
  return Boolean(root) && root === outbox.payload?.completion?.journalProjectRoot;
}

export function rememberProviderRunTerminalStatus(run, value) {
  const status = normalizeProviderRunTerminalStatus(value);
  if (!status) throw new Error(`unsupported provider run terminal status ${String(value ?? "") || "empty"}`);
  const current = normalizeProviderRunTerminalStatus(run?.providerTerminalStatus);
  if (current) return current;
  if (!run || typeof run !== "object") throw new TypeError("provider run is required");
  run.providerTerminalStatus = status;
  return status;
}

export function providerRunTerminalIdentity(run) {
  const provider = String(run?.provider ?? "").trim().toLowerCase();
  const threadId = String(run?.threadId ?? "").trim();
  const turnId = String(run?.turnId ?? "").trim();
  const status = normalizeProviderRunTerminalStatus(run?.providerTerminalStatus);
  if (!provider || !threadId || !turnId || !status) return null;
  return { provider, threadId, turnId, status };
}

export function providerRunTerminalStatusSupported(value) {
  return TERMINAL_STATUSES.has(String(value ?? "").trim().toLowerCase());
}

export function terminalMessageCommandEvidence(payload, terminal) {
  const cleanId = value => typeof value === "string" && value.trim().length <= 200 && !value.includes("\0")
    ? value.trim() : "";
  const history = payload?.history;
  const completion = payload?.completion;
  const start = history?.providerStart;
  const exactStart = start && history.provider === terminal.provider && history.threadId === terminal.threadId
    && history.turnId === terminal.turnId && start.turnId === terminal.turnId
    && ["observed", "accepted-awaiting-first-event"].includes(start.state);
  const explicitIds = [history?.clientUserMessageId, completion?.clientUserMessageId];
  const values = [...explicitIds, ...(exactStart ? [start.clientUserMessageId] : [])];
  const ids = new Set(values.filter(value => value != null && value !== "").map(cleanId));
  const conflicted = payload?.commandIdentityConflicted === true || history?.commandIdentityConflicted === true
    || ids.has("") || ids.size > 1 || Boolean(start?.clientUserMessageId && !exactStart);
  return {
    id: !conflicted ? [...ids][0] ?? "" : "",
    conflicted,
    start: exactStart && !conflicted ? start : null,
    explicit: explicitIds.some(cleanId),
  };
}

export function terminalResponseAttachmentKey(value) {
  return String(value?.id ?? value?.path ?? value?.url ?? "").trim()
    || JSON.stringify(value ?? null);
}

export function mergeTerminalResponseAttachments(known, recovered) {
  const attachmentList = value => Array.isArray(value) ? value : [];
  const attachments = new Map(attachmentList(known).map(item => [terminalResponseAttachmentKey(item), item]));
  for (const item of attachmentList(recovered)) {
    const key = terminalResponseAttachmentKey(item);
    const previous = attachments.get(key);
    if (!previous || (previous.missing && !item.missing)) attachments.set(key, item);
  }
  return [...attachments.values()];
}
