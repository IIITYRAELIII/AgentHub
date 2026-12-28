import { normalizedResponseAnnotations } from "./response-annotation-source.mjs";
import { taskReferencePromptDetails } from "./task-board-task.mjs";

export function stripInlineImageTags(value) {
  return String(value ?? "")
    .replace(/<image\b[^>]*>\s*(?:<\/image>)?/giu, "")
    .trim();
}

export function stripUserServiceMarkup(value) {
  return stripInlineImageTags(value)
    .replace(/<ide_[^>]+>[\s\S]*?<\/ide_[^>]+>/gi, "")
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "")
    .trim();
}

function responseAnnotationOpening(text) {
  const opening = /<response-annotations>/iu.exec(text);
  if (!opening) return null;
  const prefix = text.slice(0, opening.index);
  // Only a leading legacy container or the generated service heading frames
  // the protocol. A marker in ordinary prose/fenced examples is literal data.
  return !prefix.trim() || (/^\s*#\s*Response annotations:\s*\r?\n[\s\S]*$/iu.test(prefix)
    && !/^\s*(?:```|~~~)/mu.test(prefix)) ? opening : null;
}

export function parseResponseAnnotationEnvelope(value) {
  const text = String(value ?? "");
  const opening = responseAnnotationOpening(text);
  if (!opening) return null;
  let start = opening.index + opening[0].length;
  while (/\s/u.test(text[start] ?? "") && start < text.length) start++;
  if (text[start] !== "[") return null;
  let depth = 0, quoted = false, escaped = false, end = -1;
  for (let at = start; at < text.length; at++) {
    const char = text[at];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "[") depth++;
    else if (char === "]" && --depth === 0) { end = at + 1; break; }
  }
  if (end < 0 || quoted) return null;
  const closing = /^\s*<\/response-annotations>/iu.exec(text.slice(end));
  if (!closing) return null;
  const tail = text.slice(end + closing[0].length);
  if (/^\s*<\/?response-annotations>/iu.test(tail)) return null;
  let items;
  try { items = JSON.parse(text.slice(start, end)); } catch { return null; }
  return Array.isArray(items) ? { items, tail } : null;
}

function responseAnnotationPromptRequest(value, options) {
  const unwrapped = attachmentPromptRequest(value);
  return taskReferencePromptDetails(unwrapped, options)?.request ?? unwrapped;
}

export function parseResponseAnnotationPromptEnvelope(value) {
  return parseResponseAnnotationEnvelope(responseAnnotationPromptRequest(value, { preserveRequestText: true }));
}

export function responseAnnotationDetails(value) {
  const text = responseAnnotationPromptRequest(value);
  const envelope = parseResponseAnnotationEnvelope(text);
  if (!envelope) {
    // Retain the old readable request-only projection of damaged legacy input;
    // it supplies no parsed item, source locator or context authority.
    const opening = responseAnnotationOpening(text);
    const fallback = opening && /<\/response-annotations>\s*##\s*My request(?: for Codex)?:\s*([\s\S]*)$/iu.exec(text.slice(opening.index + opening[0].length));
    if (!fallback) return null;
    const request = stripUserServiceMarkup(fallback[1]);
    return { items: [], request, displayText: request || "Аннотация к предыдущему ответу" };
  }
  const annotations = envelope.items;
  let items;
  try { items = normalizedResponseAnnotations(annotations); } catch { items = []; }
  const comments = items.flatMap((item, index) => (
    item.annotation ? [{ index: index + 1, annotation: item.annotation }] : []
  ));
  const requestTail = envelope.tail;
  const request = stripUserServiceMarkup(requestTail
    .replace(/^\s*##\s*My request(?: for Codex)?:\s*/i, ""));
  const selections = items
    .map((item) => item.text)
    .filter(Boolean);
  const annotationText = comments.length === 1
    ? comments[0].annotation
    : comments
      .map((item) => `Аннотация ${item.index}: ${item.annotation}`)
      .join("\n");
  const selectedText = !annotationText && !request
    ? selections.length === 1
      ? `Выделено: ${selections[0]}`
      : selections.map((selection, index) => `Выделено ${index + 1}: ${selection}`).join("\n")
    : "";
  const displayText = [annotationText, selectedText, request]
    .filter(Boolean)
    .join("\n\n")
    .trim() || "Аннотация к предыдущему ответу";
  return { items, request, displayText };
}

// Desktop file input wraps the existing request, including its context. Only
// admit the generated leading files frame; markers in ordinary prose stay data.
function attachmentPromptRequest(value) {
  const text = String(value ?? "");
  const frame = /^\s*# Files mentioned by the user:\s*\r?\n((?:\s*## [^:\r\n]+: [^\r\n]+\r?\n)+)\s*## My request(?: for Codex)?:\s*\r?\n/iu.exec(text);
  return frame ? text.slice(frame[0].length) : text;
}

// Callers bind the user message before projecting its own annotation container.
// An explicit list, including [], wins over the admitted receipt and raw input.
export function responseAnnotationFields(message, text = message?.text, receipt) {
  const projected = message?.responseAnnotations;
  const hasProjection = Array.isArray(projected);
  const annotations = hasProjection ? projected : receipt?.responseAnnotations;
  const request = message?.responseAnnotationRequest
    ?? (hasProjection && !projected.length ? undefined : receipt?.responseAnnotationRequest);
  if (Array.isArray(annotations)) {
    return {
      responseAnnotations: normalizedResponseAnnotations(annotations),
      ...(typeof request === "string" ? { responseAnnotationRequest: stripUserServiceMarkup(request) } : {}),
    };
  }
  const embedded = responseAnnotationDetails(text);
  return embedded?.items.length
    ? { responseAnnotations: embedded.items, responseAnnotationRequest: String(request ?? embedded.request).trim() }
    : {};
}
