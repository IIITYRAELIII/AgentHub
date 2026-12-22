export function codexAgentMessagePhase(item) {
  if (item?.type === "plan") return "final_answer";
  // Async delivery finishes a visible message while Codex continues the turn.
  if (item?.delivery === "async" && !item.questions?.length) return "partial_answer";
  return String(item?.phase ?? "").trim();
}
