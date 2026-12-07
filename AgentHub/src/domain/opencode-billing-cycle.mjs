export function openCodeBillingCycle(now, resetDay = 1) {
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const reset = offset => Date.UTC(year, month + offset, Math.min(
    resetDay, new Date(Date.UTC(year, month + offset + 1, 0)).getUTCDate(),
  ));
  const shift = now < reset(0) ? -1 : 0;
  return { from: reset(shift), to: reset(shift + 1) };
}

export function openCodeBudgetBalance(cents, usd) {
  if (!Number.isSafeInteger(cents) || typeof usd !== "number" || !Number.isFinite(usd)) return null;
  const budgetUsd = cents / 100;
  const difference = budgetUsd - usd;
  const remainingUsd = Math.abs(difference) <= Number.EPSILON * Math.max(1, budgetUsd, usd) * 4 ? 0 : difference;
  return {
    spentUsd: usd, remainingUsd,
    spentPercent: budgetUsd ? usd / budgetUsd * 100 : null,
    remainingPercent: budgetUsd ? remainingUsd / budgetUsd * 100 : null,
    exhausted: remainingUsd <= 0,
  };
}

const DAY_MS = 86_400_000;

function utcDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && time >= 0 && new Date(time).toISOString().slice(0, 10) === value ? time : null;
}

export function openCodeUsagePeriod({ range = "cycle", fromDay, throughDay } = {}, now, resetDay) {
  if (range === "all") return {};
  if (range === "cycle") return openCodeBillingCycle(now, resetDay);
  if (range === "dates") {
    const from = utcDay(fromDay);
    const through = utcDay(throughDay);
    if (from !== null && through !== null && through >= from && through < Date.UTC(9998, 0, 1)) {
      return { from, to: through + DAY_MS };
    }
    throw new Error("Укажите допустимый диапазон дат UTC.");
  }
  const span = { "6h": DAY_MS / 4, "24h": DAY_MS, "7d": 7 * DAY_MS, "15d": 15 * DAY_MS, "30d": 30 * DAY_MS }[range];
  if (typeof span !== "number") throw new Error("Неизвестный период статистики OpenCode.");
  return { from: now - span, to: now + 1 };
}
