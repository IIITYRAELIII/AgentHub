export function isCodexAsyncReply(item) {
  return item?.delivery === "async" && !item.questions?.length;
}

export function codexAgentMessagePhase(item) {
  if (item?.type === "plan") return "final_answer";
  // Async delivery finishes a visible message while Codex continues the turn.
  if (isCodexAsyncReply(item)) return "partial_answer";
  return String(item?.phase ?? "").trim();
}
