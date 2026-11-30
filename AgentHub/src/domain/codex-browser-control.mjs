import { assistantTraceAnnotationPresentation } from "./codex-response-annotation.mjs";

const COMPLETION_PREFIX = '::browser-complete{title="';
const COMPLETION = /^::browser-complete\{title="(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-f]{4}))*"\}$/iu;
const PARTIAL_TITLE = /^(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-f]{4}))*(?:\\(?:u[0-9a-f]{0,3})?|")?$/iu;

export function isCodexBrowserCompletion(value, phase, streaming = false) {
  if (phase !== "commentary" && (phase || !streaming)) return false;
  const text = String(value ?? "").trimEnd();
  if (!text || text[0] !== ":") return false;
  if (text.startsWith(COMPLETION_PREFIX) && COMPLETION.test(text)) return true;
  return streaming && (COMPLETION_PREFIX.startsWith(text)
    || (text.startsWith(COMPLETION_PREFIX) && PARTIAL_TITLE.test(text.slice(COMPLETION_PREFIX.length))));
}

export function codexCommentaryTraceText(value) {
  const text = String(value ?? "").trimEnd();
  // Trimming an indented literal would turn it into a control item on reopen.
  return /^(?: {4}|\t)/u.test(text) && isCodexBrowserCompletion(text.trimStart(), "commentary")
    ? text : text.trimStart();
}

export function presentAssistantTraceGroup(group, provider) {
  if (provider === "codex" && isCodexBrowserCompletion(group?.reasoning, group?.phase)) {
    const { responseAnnotationPresentation: _presentation, ...visible } = group;
    return { ...visible, reasoning: "" };
  }
  return assistantTraceAnnotationPresentation(group);
}
