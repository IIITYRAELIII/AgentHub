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

export function presentCodexHistoryMessages(turn, messages) {
  const answer = String(turn.answer ?? "");
  const groups = Array.isArray(turn.activityGroups) ? turn.activityGroups : [];
  const controlItemIds = new Set();
  for (const group of groups) {
    if (group?.sourceItemId && isCodexBrowserCompletion(group.reasoning, group.phase)) {
      controlItemIds.add(group.sourceItemId);
    }
  }
  // Older managed history copied the selected commentary item into the answer
  // and a phase-less agent message. Only the same turn's native item proves it.
  const answerText = answer.trimEnd();
  let removedAnswerCopy = false;
  const visible = messages.filter(message => {
    if (message?.role !== "agent") return true;
    const parentAgent = message.kind !== "subagent";
    const phase = message.phase || (parentAgent && controlItemIds.has(message.itemId) ? "commentary" : "");
    if (!isCodexBrowserCompletion(message.text, phase)) return true;
    if (parentAgent && String(message.text).trimEnd() === answerText) removedAnswerCopy = true;
    return false;
  });
  const otherAnswerSource = removedAnswerCopy && visible.some(message =>
    message?.role === "agent" && message.kind !== "subagent"
    && message.phase !== "partial_answer"
    && String(message.text ?? "").trimEnd() === answerText);
  return { messages: visible, answer: removedAnswerCopy && !otherAnswerSource ? "" : answer };
}
