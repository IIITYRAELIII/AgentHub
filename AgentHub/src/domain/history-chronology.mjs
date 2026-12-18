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
// The results index leaves a trailing run open until the Stream's Thread order is known.
export function historyChronologyAnchors(timestamps, trailingAnchor = timestamps.findLast(time => time !== null) ?? null) {
  const anchors = timestamps.slice();
  let next = trailingAnchor;
  for (let index = anchors.length - 1; index >= 0; index -= 1) {
    next = anchors[index] ?? next;
    anchors[index] = next;
  }
  return anchors;
}

export function sqliteHistoryTimestamp(julianDay) {
  return julianDay == null ? null : Math.round((julianDay - 2440587.5) * 86_400_000);
}
