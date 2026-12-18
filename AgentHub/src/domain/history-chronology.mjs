export function historyTurnTimestamp(turn) {
  const startedAt = Date.parse(String(turn?.startedAt ?? ""));
  if (Number.isFinite(startedAt)) return startedAt;
  const times = [
    turn?.time, turn?.completedAt, turn?.createdAt, turn?.updatedAt,
    ...(Array.isArray(turn?.messages) ? turn.messages.map(message => message?.time) : []),
  ].map(value => Date.parse(String(value ?? ""))).filter(Number.isFinite);
  return times.length ? Math.min(...times) : null;
}

// Keep an undated turn with the next dated turn in the source sequence.
// Only the trailing undated turns inherit the last preceding date.
export function historyChronologyAnchors(timestamps) {
  const last = timestamps.findLast(time => time !== null) ?? null;
  const anchors = timestamps.slice();
  let next = last;
  for (let index = anchors.length - 1; index >= 0; index -= 1) {
    next = anchors[index] ?? next;
    anchors[index] = next;
  }
  return anchors;
}
