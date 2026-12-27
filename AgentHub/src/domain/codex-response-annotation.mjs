import { Buffer } from "node:buffer";
import { responseAnnotationDetails } from "./response-annotation-prompt.mjs";

const MARKER_HEAD = ":(?:agent|codex)-annotation";
const MARKER_FIELDS = String.raw`index="([^"\r\n]*)"(?:[ \t]+batch="[^"\r\n]*")?`;
const MARKER_ADDRESS = new RegExp(
  String.raw`^[ \t]*${MARKER_HEAD}(?:\{|\[)index="[^"\r\n]*"[ \t]+batch="([^"\r\n]*)"`, "u",
);
const MARKER_BODY = String.raw`(?:\{${MARKER_FIELDS}\}|\[${MARKER_FIELDS}\])`;
const COMPLETE_MARKER = new RegExp(String.raw`^([ \t]*)${MARKER_HEAD}${MARKER_BODY}(?:[ \t]+(.*)|[ \t]*$)`, "u");
const INLINE_MARKER = new RegExp(String.raw`${MARKER_HEAD}${MARKER_BODY}[ \t]*`, "gu");
const MARKER_PREFIXES = [
  ':agent-annotation{index="', ':agent-annotation[index="',
  ':codex-annotation{index="', ':codex-annotation[index="',
];
const PARTIAL_BATCH = String.raw`(?:[ \t]+(?:b|ba|bat|batc|batch|batch=|batch="[^"\r\n]*"?)?)?`;
const PARTIAL_MARKER = new RegExp(
  String.raw`^${MARKER_HEAD}(?:\{|\[)index="[^"\r\n]*(?:"${PARTIAL_BATCH})?$`, "u",
);
const DECIMAL_INDEX = /^\d+$/u;
const BATCH_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/u;
const UUID_BATCH_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const COMPACT_BATCH_ID = /^~[A-Za-z0-9_-]{21}[AQgw]$/u;
const COMPACT_BATCH_CASE_FORM = /^~[A-Za-z0-9_-]{21}[AaQqGgWw]$/u;
const PROMPT_MARKER_HEADING = "Copy the complete reference marker for each item you answer:\n";
const FENCE_START = /^[ \t]{0,3}(`{3,}|~{3,})/u;

export const MAX_CODEX_RESPONSE_ANNOTATION_INDEX = 20;

export function codexAnnotationPromptReferences(text, clientUserMessageId, annotationCount) {
  if (!annotationCount || !UUID_BATCH_ID.test(clientUserMessageId)
    || !text.startsWith("# Response annotations:\n")) return text;
  const legacy = `To refer to an item from this message, use :agent-annotation{index="N" batch="${clientUserMessageId}"}`
    + " with the item's 1-based position in this list. Keep the batch ID, even when other messages also have an item at that position.";
  const annotationBlock = text.indexOf("\n<response-annotations>\n");
  const instructionStart = annotationBlock - legacy.length;
  if (instructionStart < 1 || text[instructionStart - 1] !== "\n"
    || text.slice(instructionStart, annotationBlock) !== legacy) return text;

  const batch = compactAnnotationBatch(clientUserMessageId);
  const markers = Array.from({ length: annotationCount }, (_, offset) =>
    promptAnnotationMarker(offset + 1, batch));
  return text.slice(0, instructionStart)
    + PROMPT_MARKER_HEADING
    + markers.join("\n") + text.slice(annotationBlock);
}

function compactAnnotationBatch(clientUserMessageId) {
  return UUID_BATCH_ID.test(clientUserMessageId ?? "")
    ? "~" + Buffer.from(clientUserMessageId.replaceAll("-", ""), "hex").toString("base64url") : "";
}

function promptAnnotationMarker(index, batch) {
  return `Item ${index}: :agent-annotation{index="${index}" batch="${batch}"}`;
}

export function codexCitationBatchMarkers(messages) {
  return (messages ?? []).flatMap(message => {
    if (message.role !== "user" || message.intakeRejected || message.providerAccepted === false) return [];
    const batch = compactAnnotationBatch(message.clientUserMessageId);
    if (!batch || typeof message.text !== "string") return [];
    const heading = message.text.indexOf(PROMPT_MARKER_HEADING);
    const opening = heading < 0 ? -1 : message.text.indexOf("\n<response-annotations>", heading);
    if (opening < 0) return [];
    const markerLines = message.text.slice(heading + PROMPT_MARKER_HEADING.length, opening).split("\n");
    const sentAnnotations = responseAnnotationDetails(message.text)?.items ?? [];
    const annotations = Array.isArray(message.responseAnnotations) ? message.responseAnnotations : sentAnnotations;
    return annotations.slice(0, MAX_CODEX_RESPONSE_ANNOTATION_INDEX).flatMap((annotation, offset) => {
      const index = offset + 1;
      return annotation && sentAnnotations[offset] && markerLines[offset] === promptAnnotationMarker(index, batch)
        ? [{ index, batch, clientUserMessageId: message.clientUserMessageId }] : [];
    });
  });
}

function caseChangedCitationSource(reference, batch, markers, hasExact) {
  if (!batch) return null;
  const folded = batch.toLowerCase();
  const matches = markers.filter(marker => marker.index === reference.index
    && marker.batch.toLowerCase() === folded);
  if (matches.length !== 1 || matches[0].batch === batch) return null;
  const id = reference.target.clientUserMessageId;
  return id && hasExact(id) ? null : matches[0];
}

export function hasLegacyCodexCitationBatchCandidate(references, markers, hasExact) {
  return markers.length > 0 && references.some(reference => {
    const target = reference.target;
    return reference.position && target?.explicitBatch && !target.compactBatch && !target.literalBatch
      && caseChangedCitationSource(reference, compactAnnotationBatch(target.clientUserMessageId), markers, hasExact);
  });
}

export function restoreCodexCitationBatchReferences(references, markers, hasExact, nativeReferences = []) {
  if (!markers.length) return references;
  return references.map(reference => {
    const target = reference.target;
    if (!target?.explicitBatch || target.literalBatch) return reference;
    // Legacy storage erased the distinction between compact and literal UUIDs.
    // A native marker must prove the same address at the same projected range.
    const native = !target.compactBatch && reference.position && nativeReferences.find(candidate =>
      candidate.index === reference.index && candidate.target?.clientUserMessageId === target.clientUserMessageId
      && candidate.position?.start === reference.position.start && candidate.position?.end === reference.position.end);
    const match = caseChangedCitationSource(reference, target.compactBatch ?? native?.target?.compactBatch, markers, hasExact);
    return match ? { ...reference, target: { clientUserMessageId: match.clientUserMessageId,
      batchScoped: true, explicitBatch: true } } : reference;
  });
}

function explicitAnnotationBatchId(batch) {
  if (BATCH_ID.test(batch)) return batch;
  if (!COMPACT_BATCH_ID.test(batch)) return "";
  const hex = Buffer.from(batch.slice(1), "base64url").toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function normalizedResponseAnnotationLocator(value) {
  if (!value || typeof value !== "object") return null;
  const target = {};
  for (const key of ["clientUserMessageId", "sourceOccurrenceId", "itemId"]) {
    const id = String(value[key] ?? "").trim();
    if (id && id.length <= 300 && !/[\u0000-\u001f]/u.test(id)) target[key] = id;
  }
  if (!Object.keys(target).length) return null;
  if (value.origin === "native-item") target.origin = "native-item";
  if (value.batchScoped === true) target.batchScoped = true;
  if (value.explicitBatch === true && BATCH_ID.test(target.clientUserMessageId ?? "")) {
    target.explicitBatch = true;
    if (value.literalBatch === true && UUID_BATCH_ID.test(target.clientUserMessageId)) target.literalBatch = true;
    if (!target.literalBatch && COMPACT_BATCH_ID.test(value.compactBatch ?? "")
      && explicitAnnotationBatchId(value.compactBatch) === target.clientUserMessageId) target.compactBatch = value.compactBatch;
  }
  return target;
}

export function normalizedResponseAnnotationTarget(value) {
  const origin = value?.origin === "native-item" ? { origin: "native-item" } : {};
  if (Array.isArray(value?.byIndex) && value.byIndex.length
    && value.byIndex.length <= MAX_CODEX_RESPONSE_ANNOTATION_INDEX) {
    return { byIndex: value.byIndex.map(normalizedResponseAnnotationLocator), ...origin };
  }
  if (value?.unresolved === true) return {
    unresolved: true, ...origin, ...(value.explicitBatch === true ? { explicitBatch: true } : {}),
    ...(value.explicitBatch === true && COMPACT_BATCH_CASE_FORM.test(value.compactBatch ?? "")
      ? { compactBatch: value.compactBatch } : {}),
  };
  return normalizedResponseAnnotationLocator(value);
}

export function responseAnnotationTargetAtIndex(value, index) {
  const target = normalizedResponseAnnotationTarget(value);
  if (!target?.byIndex) return target;
  const locator = target.byIndex[index - 1];
  return {
    ...(locator ? { ...locator, batchScoped: true } : { unresolved: true }),
    ...(target.origin ? { origin: target.origin } : {}),
  };
}

export function preferredResponseAnnotationTarget(existing, incoming) {
  const previous = normalizedResponseAnnotationTarget(existing);
  const next = normalizedResponseAnnotationTarget(incoming);
  if (previous?.explicitBatch || next?.explicitBatch) return previous?.explicitBatch ? previous : next;
  return next?.origin === "native-item" && previous?.origin !== "native-item"
    ? next : previous ?? next;
}

export function responseAnnotationTargetForMessages(messages) {
  const users = (Array.isArray(messages) ? messages : []).filter(message =>
    message?.role === "user" && Array.isArray(message.responseAnnotations) && message.responseAnnotations.length);
  if (users.length <= 1) {
    const locator = normalizedResponseAnnotationLocator(users[0]);
    return locator && { ...locator, batchScoped: true };
  }

  const candidates = Array.from({ length: MAX_CODEX_RESPONSE_ANNOTATION_INDEX }, () => []);
  for (const user of users) {
    const locator = normalizedResponseAnnotationLocator(user);
    for (const [offset, annotation] of user.responseAnnotations.slice(0, candidates.length).entries()) {
      if (annotation?.source?.version === 3 || String(annotation?.text ?? "").trim() || String(annotation?.annotation ?? "").trim()) {
        candidates[offset].push(locator);
      }
    }
  }
  // A bare marker supplies only its local index. Multiple eligible messages
  // cannot be resolved by choosing the most recent message or marker order.
  return { byIndex: candidates.map(matches => matches.length === 1 ? matches[0] : null) };
}

export function bindResponseAnnotationTarget(projection, value) {
  const target = normalizedResponseAnnotationTarget(value);
  if (!target) return projection;
  return {
    ...projection,
    responseAnnotationTarget: target,
    responseAnnotationReferences: (projection.responseAnnotationReferences ?? []).map(reference => ({
      ...reference,
      target: preferredResponseAnnotationTarget(reference.target, responseAnnotationTargetAtIndex(target, reference.index)),
    })),
  };
}

function annotationLocatorKey(target) {
  if (target?.unresolved) return target.compactBatch ? `compact\u001f${target.compactBatch}` : "unresolved";
  for (const key of ["clientUserMessageId", "sourceOccurrenceId", "itemId"]) {
    if (target?.[key]) return `${key}\u001f${target[key]}`;
  }
  return "";
}

export function retainedResponseAnnotationTarget(references, reference) {
  const matches = references.filter(candidate => candidate.index === reference.index);
  const sameOccurrence = reference.position && matches.filter(candidate =>
    candidate.position?.start === reference.position.start && candidate.position?.end === reference.position.end);
  if (sameOccurrence?.length === 1 && sameOccurrence[0].target?.origin === "native-item") {
    return sameOccurrence[0].target;
  }
  const key = annotationLocatorKey(reference.target);
  const exact = key ? matches.find(candidate => annotationLocatorKey(candidate.target) === key) : null;
  if (exact) return exact.target;
  if (matches.length === 1 && matches[0].target?.origin === "native-item"
    && reference.target?.origin !== "native-item" && !reference.target?.batchScoped) return matches[0].target;
  // Historical callers send one unscoped reference per index. Keep an exact
  // native capture where it can only describe that one reference.
  if (matches.length === 1 && !matches[0].target?.batchScoped && !reference.target?.batchScoped
    && !reference.target?.unresolved) return matches[0].target;
  return !key && matches.length === 1 ? matches[0].target : null;
}

export function normalizedCodexResponseAnnotationReferences(references) {
  const normalized = [];
  const seen = new Map();
  const addressed = new Map();
  for (const reference of Array.isArray(references) ? references : []) {
    const index = Number(reference?.index);
    if (!Number.isSafeInteger(index) || index < 1
      || index > MAX_CODEX_RESPONSE_ANNOTATION_INDEX) continue;
    const target = normalizedResponseAnnotationTarget(reference.target);
    const key = `${index}\u001f${annotationLocatorKey(target)}`;
    const position = reference?.position;
    const range = Number.isSafeInteger(position?.start) && Number.isSafeInteger(position?.end) && position.start >= 0
      && position.end === position.start + `Цитата ${index}`.length ? { start: position.start, end: position.end } : null;
    // A damaged explicit address cannot fall back to an unrelated bare marker.
    if (Object.hasOwn(reference, "position") && !range) continue;
    const retained = seen.get(key);
    if (retained) {
      const preferred = preferredResponseAnnotationTarget(retained.target, target);
      if (preferred) retained.target = preferred;
      if (!retained.position && range) retained.position = range;
      continue;
    }
    const entry = { index, ...(target ? { target } : {}), ...(range ? { position: range } : {}) };
    seen.set(key, entry);
    normalized.push(entry);
    if (target) {
      const entries = addressed.get(index) ?? [];
      entries.push(entry);
      addressed.set(index, entries);
    }
  }
  // A projection of raw markup may accompany a saved address. Coalesce a
  // uniquely matching address without merging references to different batches.
  const replaced = new Set();
  for (const entry of normalized) {
    const candidates = !entry.target && addressed.get(entry.index);
    if (!candidates?.length) continue;
    const exact = entry.position && candidates.filter(candidate => candidate.position?.start === entry.position.start);
    const single = candidates.length === 1 ? candidates[0] : null;
    const match = exact?.length === 1 ? exact[0] : single && (!entry.position || !single.position) ? single : null;
    if (match) {
      entry.target = match.target;
      entry.position ??= match.position;
      if (!entry.position) delete entry.position;
      replaced.add(match);
    }
  }
  return normalized.filter(entry => !replaced.has(entry));
}

export function codexAssistantResponseProjection(value, references = []) {
  const text = String(value ?? "");
  if (!text.includes(":codex") && !text.includes(":agent")) {
    return { text, responseAnnotationReferences: normalizedCodexResponseAnnotationReferences(references) };
  }
  const outputNewline = text.includes("\r\n") ? "\r\n" : "\n";
  const newline = "\n";
  let fence = "";
  let inlineTicks = 0;
  const responseAnnotationReferences = [];
  const referencedIndices = new Set();
  const referencedAddresses = new Set();
  const supplied = normalizedCodexResponseAnnotationReferences(references);
  const suppliedAt = new Map();
  const suppliedCounts = new Map();
  for (const reference of supplied) {
    suppliedCounts.set(reference.index, (suppliedCounts.get(reference.index) ?? 0) + 1);
    if (!reference.position || !reference.target) continue;
    const key = `${reference.index}:${reference.position.start}`;
    // Two addresses at one source coordinate are ambiguous.
    suppliedAt.set(key, suppliedAt.has(key) ? null : reference.target);
  }
  let firstVisible = null;
  const rememberText = (value, start) => {
    if (firstVisible !== null) return;
    const offset = value.search(/\S/u);
    if (offset >= 0) firstVisible = start + offset;
  };
  const addReference = (index, start, batch) => {
    const clientUserMessageId = batch === undefined ? "" : explicitAnnotationBatchId(batch);
    const target = batch === undefined
      ? suppliedAt.get(`${index}:${start - (firstVisible ?? start)}`)
      : clientUserMessageId
        ? { clientUserMessageId, batchScoped: true, explicitBatch: true,
          ...(COMPACT_BATCH_ID.test(batch) ? { compactBatch: batch } : {}),
          ...(UUID_BATCH_ID.test(batch) ? { literalBatch: true } : {}) }
        : { unresolved: true, explicitBatch: true,
          ...(COMPACT_BATCH_CASE_FORM.test(batch) ? { compactBatch: batch } : {}) };
    const locator = (!target?.unresolved || target.compactBatch) && annotationLocatorKey(target);
    const address = locator && `${index}\u001f${locator}`;
    if (address ? referencedAddresses.has(address) : referencedIndices.has(index)) return false;
    if (address) referencedAddresses.add(address);
    referencedIndices.add(index);
    firstVisible ??= start;
    responseAnnotationReferences.push({
      index, position: { start, end: start + `Цитата ${index}`.length }, ...(target ? { target } : {}),
    });
    return true;
  };
  const escapedAt = (value, offset) => {
    let slashes = 0;
    while (offset > 0 && value[--offset] === "\\") slashes++;
    return slashes % 2 === 1;
  };
  const inlinePlain = (segment, segmentOffset, outputOffset, listLine) => {
    const tail = Math.max(segment.lastIndexOf(":codex"), segment.lastIndexOf(":agent"));
    if (tail >= 0 && !escapedAt(segment, tail)) {
      const candidate = segment.slice(tail);
      if (!COMPLETE_MARKER.test(candidate)
        && (MARKER_PREFIXES.some((prefix) => prefix.startsWith(candidate)) || PARTIAL_MARKER.test(candidate))) segment = segment.slice(0, tail);
    }
    let difference = 0;
    return segment.replace(INLINE_MARKER, (marker, curlyIndex, squareIndex, offset) => {
      const batch = MARKER_ADDRESS.exec(marker)?.[1];
      if (escapedAt(segment, offset)) return marker;
      const raw = curlyIndex ?? squareIndex;
      const index = DECIMAL_INDEX.test(raw) ? Number(raw) : Number.NaN;
      const valid = Number.isSafeInteger(index) && index >= 1 && index <= MAX_CODEX_RESPONSE_ANNOTATION_INDEX;
      const before = !listLine && segmentOffset + offset > 0 ? newline : "";
      const after = offset + marker.length < segment.length ? (listLine ? " " : newline) : "";
      const label = valid ? `Цитата ${index}` : "Цитата";
      const start = outputOffset + offset + difference + before.length;
      rememberText(segment.slice(0, offset), outputOffset);
      if (valid && !addReference(index, start, batch)) { difference -= marker.length; return ""; }
      rememberText(label, start);
      const replacement = `${before}${label}${after}`;
      difference += replacement.length - marker.length;
      return replacement;
    });
  };
  const ticksByLength = new Map();
  for (const match of text.matchAll(/`+/gu)) {
    const positions = ticksByLength.get(match[0].length) ?? [];
    positions.push(match.index);
    ticksByLength.set(match[0].length, positions);
  }
  const hasClosingTicks = (start, length) => {
    const positions = ticksByLength.get(length) ?? [];
    let low = 0, high = positions.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (positions[middle] < start) low = middle + 1;
      else high = middle;
    }
    const end = positions[low];
    return end !== undefined && !/\r?\n[ \t]*\r?\n/u.test(text.slice(start, end));
  };
  const inlineProjection = (line, textOffset, outputOffset) => {
    const listPrefix = line.match(/^[ \t]*(?:[-+*]|\d+\.)[ \t]+/u)?.[0];
    let result = "", offset = 0;
    for (const match of line.matchAll(/`+/gu)) {
      const segment = line.slice(offset, match.index);
      result += inlineTicks ? segment : inlinePlain(segment, offset, outputOffset + result.length, Boolean(listPrefix));
      result += match[0];
      rememberText(result, outputOffset);
      let slashes = 0;
      for (let index = match.index - 1; index >= 0 && line[index] === "\\"; index--) slashes++;
      const openingLength = match[0].length - slashes % 2;
      if (!inlineTicks && openingLength > 0
        && hasClosingTicks(textOffset + match.index + match[0].length, openingLength)) inlineTicks = openingLength;
      else if (inlineTicks === match[0].length) inlineTicks = 0;
      offset = match.index + match[0].length;
    }
    const projected = result + (inlineTicks ? line.slice(offset)
      : inlinePlain(line.slice(offset), offset, outputOffset + result.length, Boolean(listPrefix)));
    return listPrefix && projected === listPrefix && projected !== line ? "" : projected;
  };
  let nextLineOffset = 0;
  let outputOffset = 0;
  const projectLine = (line) => {
    const textOffset = nextLineOffset;
    nextLineOffset += line.length + (text[textOffset + line.length] === "\r" ? 2 : 1);
    const fenceMatch = inlineTicks ? null : FENCE_START.exec(line);
    if (fence) {
      if (fenceMatch?.[1]?.[0] === fence[0] && fenceMatch[1].length >= fence.length) fence = "";
      return line;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      return line;
    }
    const complete = inlineTicks ? null : COMPLETE_MARKER.exec(line);
    if (complete) {
      const [, indent, curlyIndex, squareIndex, rest] = complete;
      const raw = curlyIndex ?? squareIndex;
      const index = DECIMAL_INDEX.test(raw) ? Number(raw) : Number.NaN;
      const valid = Number.isSafeInteger(index) && index >= 1
        && index <= MAX_CODEX_RESPONSE_ANNOTATION_INDEX;
      const batch = MARKER_ADDRESS.exec(line)?.[1];
      if (valid && !addReference(index, outputOffset + indent.length, batch)) {
        return rest ? `${indent}${inlineProjection(rest, textOffset + line.length - rest.length, outputOffset + indent.length)}` : indent;
      }
      const label = valid ? `${indent}Цитата ${index}` : `${indent}Цитата`;
      rememberText(label, outputOffset);
      return rest ? `${label}${newline}${indent}${inlineProjection(rest, textOffset + line.length - rest.length, outputOffset + label.length + newline.length + indent.length)}` : label;
    }
    return inlineProjection(line, textOffset, outputOffset);
  };
  const visible = text.split(/\r?\n/u).map((line) => {
    const result = projectLine(line);
    rememberText(result, outputOffset);
    outputOffset += result.length + newline.length;
    return result;
  }).join(newline);
  // Coordinates belong to this exact projected assistant text, normalized to LF
  // and trimmed at its boundary like the existing live/history consumers.
  for (const reference of responseAnnotationReferences) {
    reference.position.start -= firstVisible;
    reference.position.end -= firstVisible;
  }
  const legacy = supplied.filter(reference => !referencedIndices.has(reference.index)
    || (!reference.position && suppliedCounts.get(reference.index) === 1));
  return {
    text: outputNewline === newline ? visible : visible.replace(/\n/gu, outputNewline),
    responseAnnotationReferences: normalizedCodexResponseAnnotationReferences([...responseAnnotationReferences, ...legacy]),
  };
}

/**
 * Converts the agent response-annotation locator (including the legacy Codex alias) into a readable label
 * only at the trusted provider-assistant boundary. Callers must not apply this
 * to user-authored text. Markdown code fences and inline-code literals remain
 * untouched.
 */
export function visibleCodexAssistantText(value) {
  return codexAssistantResponseProjection(value).text;
}

// Read-surface presentation only. Keep the canonical reasoning and its source
// hashes intact; both live previews and addressed trace pages use this parser.
export function assistantTraceAnnotationPresentation(group) {
  const text = String(group?.reasoning ?? "");
  const { responseAnnotationTarget: _capture, ...projection } = bindResponseAnnotationTarget(
    codexAssistantResponseProjection(text), group?.responseAnnotationTarget);
  return projection.text === text && !projection.responseAnnotationReferences.length
    ? group
    : { ...group, responseAnnotationPresentation: projection };
}
