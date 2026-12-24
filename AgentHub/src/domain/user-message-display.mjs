const IDENTITY_FIELDS = ["provider", "threadId", "clientUserMessageId"];

function sameIdentity(value, identity) {
  return IDENTITY_FIELDS.every((field) => (
    typeof identity?.[field] === "string" && identity[field].length > 0
    && value?.[field] === identity[field]
  ));
}

// Display data never supplies identity and never rewrites the provider payload.
export function receiptUserDisplay(receipt, identity) {
  if (!sameIdentity(receipt, identity) || typeof receipt?.result?.displayText !== "string") return null;
  return {
    provider: identity.provider,
    threadId: identity.threadId,
    clientUserMessageId: identity.clientUserMessageId,
    text: receipt.result.displayText,
  };
}

const ATTACHMENT_ONLY_DISPLAY = new Set(["Вложение", "Вложения", "Изображение", "Изображения"]);

// Older browser receipts store a caption in displayText and the exact typed input separately.
export function receiptHasAttachmentCaption(receipt, identity) {
  const display = receiptUserDisplay(receipt, identity);
  const result = receipt?.result;
  return Boolean(display && !result.origin
    && (result.clientProjectionIntent === "conversation" || result.clientProjectionIntent === "queue")
    && result.responseAnnotationRequest === "" && !result.responseAnnotations?.length
    && Array.isArray(result.attachments) && result.attachments.some(attachment => attachment && attachment.kind !== "task")
    && ATTACHMENT_ONLY_DISPLAY.has(display.text));
}

export function retainedReceiptUserDisplay(receipt, identity) {
  const display = receiptUserDisplay(receipt, identity);
  // Persist the empty body of an attachment-only input. History supplies the caption at read time.
  return display && receiptHasAttachmentCaption(receipt, identity) ? { ...display, text: "" } : display;
}

// The accepted receipt already owns the authoritative interstream origin of its
// exact message. Reading it under the same identity guard as the display text
// lets the first projected frame name its source instead of waiting for the
// provider echo to carry the origin back.
export function receiptUserOrigin(receipt, identity) {
  if (!sameIdentity(receipt, identity)) return null;
  const origin = receipt?.result?.origin;
  return origin && typeof origin === "object" && !Array.isArray(origin) ? origin : null;
}

export function userDisplayText(display, identity) {
  return sameIdentity(display, identity) && typeof display?.text === "string" ? display.text : null;
}
