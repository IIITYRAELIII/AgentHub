export class EmptyRuleChangeTaskError extends Error {
  constructor() {
    super("Сохранённые правила совпадают со встроенными.");
  }
}

// If an author breaks a boundary, leave the orphaned text alone. Use a
// distinct pair for the replacement so future updates can still find it.
function boundaries(index) {
  const suffix = index === 1 ? "" : " №" + index;
  return ["## Изменения правил" + suffix, "Конец изменений правил" + suffix];
}

export function withRuleDelta(description, delta, index = 1) {
  const lines = description.split("\n");
  let [start, end] = boundaries(index);
  const first = lines.indexOf(start);
  const last = lines.indexOf(end);
  const body = delta || "Изменений нет";
  if (first >= 0 && last > first && first === lines.lastIndexOf(start) && last === lines.lastIndexOf(end)) {
    lines.splice(first + 1, last - first - 1, "", body, "");
    return { description: lines.join("\n"), index };
  }
  const occupied = new Set(lines);
  while (occupied.has(start) || occupied.has(end)) [start, end] = boundaries(++index);
  return { description: [description, start, body, end].filter(Boolean).join("\n\n"), index };
}
