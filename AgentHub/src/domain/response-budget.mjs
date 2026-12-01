import { createHash } from "node:crypto";

const ELLIPSIS = "\n…[усечено по лимиту транспорта]";

export class TaskHistoryResponseBudgetError extends Error {
  constructor(maxBytes) {
    super(`История превышает лимит транспорта ${maxBytes} байт даже после усечения`);
    this.name = "TaskHistoryResponseBudgetError";
    this.code = "TASK_HISTORY_RESPONSE_BUDGET_EXCEEDED";
    this.maxBytes = maxBytes;
  }
}

export function utf8ByteLength(value) {
  return Buffer.byteLength(String(value ?? ""), "utf8");
}

function jsonBytes(value) {
  return utf8ByteLength(JSON.stringify(value));
}

function itemListBytes(sizes) {
  // The envelope already includes the square brackets for an empty array.
  return sizes.reduce((total, size) => total + size, Math.max(0, sizes.length - 1));
}

export function truncateUtf8(value, maxBytes, suffix = ELLIPSIS) {
  const text = String(value ?? "");
  const limit = Math.max(0, Math.trunc(Number(maxBytes) || 0));
  if (utf8ByteLength(text) <= limit) return text;
  const suffixBytes = utf8ByteLength(suffix);
  if (limit <= suffixBytes) return Buffer.from(text, "utf8").subarray(0, limit).toString("utf8").replace(/\uFFFD$/u, "");
  const source = Buffer.from(text, "utf8");
  let end = limit - suffixBytes;
  while (end > 0 && (source[end] & 0b1100_0000) === 0b1000_0000) end -= 1;
  return `${source.subarray(0, end).toString("utf8")}${suffix}`;
}

const isParentAgent = (message) => message.role === "agent" && message.kind !== "subagent";
const isFinalPhase = (message) => ["final", "final_answer", "finalAnswer"].includes(message.phase);

function textSlots(payload, includeTruncationProof, protectedFinal, budget) {
  const slots = [];
  for (const item of payload.items ?? []) {
    const displayedFinal = item === protectedFinal
      ? item.messages?.findLast(message => isParentAgent(message) && isFinalPhase(message))
        ?? item.messages?.findLast(isParentAgent)
      : null;
    for (const key of ["prompt", "answer"]) {
      if (typeof item[key] === "string") {
        if (item === protectedFinal && key === "answer" && !displayedFinal
          && utf8ByteLength(item[key]) <= budget) continue;
        slots.push({ read: () => item[key], write: (value) => { item[key] = value; },
          ...(includeTruncationProof && item.completed === true && key === "answer"
            && !item.messages?.some(isParentAgent)
            ? { proofOwner: item, proofKey: "transportOriginalAnswerSha256" } : {}) });
      }
    }
    for (const message of item.messages ?? []) {
      if (typeof message.text === "string") {
        if (message === displayedFinal && utf8ByteLength(message.text) <= budget) continue;
        slots.push({ read: () => message.text, write: (value) => { message.text = value; },
          ...(includeTruncationProof && item.completed === true && isParentAgent(message)
            ? { proofOwner: message, proofKey: "transportOriginalTextSha256" } : {}) });
      }
    }
    for (const group of item.activityGroups ?? []) {
      if (typeof group.reasoning === "string") {
        slots.push({ read: () => group.reasoning, write: (value) => { group.reasoning = value; } });
      }
    }
  }
  return slots;
}

function coldPageFinal(items, knownFinal) {
  const exact = knownFinal && items.find(item => item.id === knownFinal.turnId
    && item.provider === knownFinal.provider && item.threadId === knownFinal.threadId
    && (!knownFinal.revision || item.terminalRevision === knownFinal.revision));
  return exact ?? items.findLast(item => item.completed && (item.answer
    || item.messages?.some(message => message.text && isParentAgent(message)
      && (!message.phase || isFinalPhase(message)))));
}

function shrinkTextToBudget(page, excessBytes, minimum, proofs, protectedFinal, budget) {
  // Each slot is one JSON string. Updating its encoded byte delta avoids
  // serializing the entire page again for every shortened message.
  const slots = textSlots(page, Boolean(proofs), protectedFinal, budget)
    .map(slot => ({ slot, bytes: utf8ByteLength(slot.read()) }));
  while (excessBytes > 0) {
    let largest;
    for (const entry of slots) {
      if (entry.bytes > (largest?.bytes ?? minimum)) largest = entry;
    }
    if (!largest) break;
    const previous = largest.slot.read();
    const next = truncateUtf8(previous, Math.max(minimum, Math.floor(largest.bytes * 0.65)));
    const encodedPrevious = JSON.stringify(previous);
    const { proofOwner, proofKey } = largest.slot;
    if (proofOwner && !proofs.has(proofOwner)) {
      const digest = createHash("sha256").update(encodedPrevious).digest("hex");
      proofs.set(proofOwner, { key: proofKey, digest });
    }
    largest.slot.write(next);
    largest.bytes = utf8ByteLength(next);
    excessBytes -= utf8ByteLength(encodedPrevious) - jsonBytes(next);
  }
  return excessBytes;
}

function appendTruncationProofs(items, proofs, freeBytes) {
  // Proofs use only spare room and never cause another message to be cut.
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    for (const owner of [...(item.messages ?? []).toReversed(), item]) {
      const proof = proofs.get(owner);
      if (!proof) continue;
      // The owner already contains its text field, so add a comma and the key/value.
      const size = jsonBytes({ [proof.key]: proof.digest }) - 1;
      if (size > freeBytes) continue;
      owner[proof.key] = proof.digest;
      freeBytes -= size;
    }
  }
}

function fitColdWindow(page, sizes, budget, knownFinal) {
  const items = page.items;
  const envelope = { ...page, items: [] };
  let bytes = 0;
  let first = items.length - 1;
  for (let i = first; i >= 0; i -= 1) {
    envelope.start = page.start + i;
    envelope.nextBefore = envelope.start || null;
    bytes += sizes[i] + (i === items.length - 1 ? 0 : 1);
    if (bytes + jsonBytes(envelope) > budget) break;
    first = i;
  }
  const final = coldPageFinal(items, knownFinal);
  const anchor = final ? items.indexOf(final) : -1;
  if (anchor >= 0 && anchor < first) {
    // Paint the complete exchange first. The ordinary refresh loads newer requests.
    first = anchor;
    page.end = page.start + anchor + 1;
    page.items = [final];
    sizes = [sizes[anchor]];
  } else {
    page.items = items.slice(first);
    sizes = sizes.slice(first);
  }
  page.start += first;
  page.nextBefore = page.start || null;
  return sizes;
}

function trimActivities(entry) {
  const activities = entry.activities;
  const removed = Math.ceil(activities.length / 2);
  entry.activities = activities.slice(removed);
  // Measure the removed prefix only. A surviving suffix loses its leading comma.
  return jsonBytes(activities.slice(0, removed)) - 2 + (entry.activities.length ? 1 : 0);
}

function hasSharedHistoryRecords(items) {
  const seen = new Set();
  for (const item of items) {
    for (const record of [item, ...(item?.messages ?? []), ...(item?.activityGroups ?? [])]) {
      if (!record || typeof record !== "object") continue;
      if (seen.has(record)) return true;
      seen.add(record);
    }
  }
  return false;
}

export function fitTaskHistoryPayload(payload, {
  maxBytes,
  minimumTextBytes = 1_024,
  preferCompleteTail = false,
  knownFinal,
  reservedBytes = 0,
  ownedProjection = false,
  includeTruncationProof = false,
} = {}) {
  const budget = Math.max(64 * 1_024, Math.trunc(Number(maxBytes) || 0)) - reservedBytes;
  const result = ownedProjection ? payload : structuredClone(payload);
  if (!Array.isArray(result.items)) {
    if (jsonBytes(result) <= budget) return result;
    throw new TaskHistoryResponseBudgetError(budget);
  }
  const envelopeSize = () => jsonBytes({ ...result, items: [] });
  let sizes = Array.from(result.items, item => jsonBytes(item) || 4);
  if (envelopeSize() + itemListBytes(sizes) <= budget) return result;
  result.transportTruncated = true;
  if (preferCompleteTail && result.items.length > 1) {
    sizes = fitColdWindow(result, sizes, budget, knownFinal);
  }

  // The projected turns and messages are request-owned. Activity groups can
  // still refer to stored history; detach only the records we may shorten.
  if (ownedProjection) {
    for (const item of result.items) {
      if (item.activityGroups?.length) item.activityGroups = item.activityGroups.map(group => ({ ...group }));
    }
  }

  // The copy API preserves aliases. In that case one mutation can change
  // several JSON occurrences, so measure the result after the change.
  const usesAliases = !ownedProjection && hasSharedHistoryRecords(result.items);
  const remaining = (estimate) => usesAliases ? jsonBytes(result) - budget : estimate;
  const proofs = includeTruncationProof && !usesAliases ? new Map() : null;
  let protectedFinal = coldPageFinal(result.items, knownFinal);
  if (protectedFinal?.completed !== true) protectedFinal = null;
  let excessBytes = envelopeSize() + itemListBytes(sizes) - budget;
  if (excessBytes > 0) {
    excessBytes = remaining(shrinkTextToBudget(result, excessBytes, minimumTextBytes, proofs, protectedFinal, budget));
  }
  while (excessBytes > 0) {
    const activityItem = result.items.find(item => (item.activities?.length ?? 0) > 0);
    if (activityItem) {
      excessBytes = remaining(excessBytes - trimActivities(activityItem));
      continue;
    }
    const groupedActivityItem = result.items.find((item) => (
      item.activityGroups?.some((group) => (group.activities?.length ?? 0) > 0)
    ));
    if (groupedActivityItem) {
      const group = groupedActivityItem.activityGroups.find((entry) => (entry.activities?.length ?? 0) > 0);
      excessBytes = remaining(excessBytes - trimActivities(group));
      continue;
    }
    if (protectedFinal && result.items[0] === protectedFinal) {
      // The page has shed optional detail and older turns. Only now may
      // fitting shorten a final that could fit on its own.
      protectedFinal = null;
      excessBytes = remaining(shrinkTextToBudget(result, excessBytes, minimumTextBytes, proofs));
      if (excessBytes <= 0) break;
    }
    if (result.items.length > 1) {
      const previousEnvelopeSize = envelopeSize();
      const removed = result.items.shift();
      result.start += 1;
      result.nextBefore = result.start > 0 ? result.start : null;
      excessBytes = remaining(excessBytes + envelopeSize() - previousEnvelopeSize - (jsonBytes(removed) || 4) - 1);
      continue;
    }
    break;
  }
  if (excessBytes > 0) {
    throw new TaskHistoryResponseBudgetError(budget);
  }
  if (proofs?.size && excessBytes < 0) appendTruncationProofs(result.items, proofs, -excessBytes);
  return result;
}
