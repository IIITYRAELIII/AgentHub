import { normalizedResponseAnnotations } from "./response-annotation-source.mjs";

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

export function responseAnnotationDetails(value) {
  const text = String(value ?? "");
  const block = text.match(/<response-annotations>\s*([\s\S]*?)\s*<\/response-annotations>/i);
  if (!block) return null;

  let annotations = [];
  try {
    const parsed = JSON.parse(block[1]);
    if (Array.isArray(parsed)) annotations = parsed;
  } catch {
    // A malformed annotation container falls back to the explicit request text.
  }

  const items = normalizedResponseAnnotations(annotations);
  const comments = items.flatMap((item, index) => (
    item.annotation ? [{ index: index + 1, annotation: item.annotation }] : []
  ));
  const requestTail = text.slice((block.index ?? 0) + block[0].length);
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
