import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicAccountFile } from "./github-account-vault.mjs";
import { openCodeProviderId } from "./opencode-credential-vault.mjs";
import { protectRuntimeDirectory } from "./runtime-security.mjs";

const maxBudgetCents = 99_999_999_999;

function validBudget(cents) {
  return Number.isSafeInteger(cents) && cents >= 0 && cents <= maxBudgetCents;
}
const validResetDay = value => Number.isSafeInteger(value) && value >= 1 && value <= 31;

function parseBudget(amount) {
  const text = typeof amount === "string" ? amount.trim() : null;
  if (text === "") return null;
  const match = text?.match(/^(\d{1,9})(?:[.,](\d{1,2}))?$/u);
  if (match) return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  throw new Error("Введите сумму в USD с точностью до двух знаков или оставьте поле пустым.");
}

export class OpenCodeBudgetSettings {
  #pending = Promise.resolve();

  constructor(directory) {
    this.directory = directory;
    this.file = path.join(directory, "monthly-budgets.json");
  }

  async #read() {
    try {
      const { version, budgets, resetDays = {} } = JSON.parse(await readFile(this.file, "utf8"));
      if (version !== 1 || !budgets || Array.isArray(budgets) || typeof budgets !== "object"
        || Object.entries(budgets).some(([id, cents]) => !openCodeProviderId(id) || !validBudget(cents))
        || !resetDays || Array.isArray(resetDays) || typeof resetDays !== "object"
        || Object.entries(resetDays).some(([id, day]) => !openCodeProviderId(id) || !validResetDay(day))) {
        throw new Error("Invalid OpenCode budgets");
      }
      return { budgets: new Map(Object.entries(budgets)), resetDays: new Map(Object.entries(resetDays)) };
    } catch (error) {
      if (error.code === "ENOENT") return { budgets: new Map(), resetDays: new Map() };
      throw new Error("Не удалось прочитать месячные ориентиры OpenCode.");
    }
  }

  async withBudgets(providers) {
    await this.#pending;
    const data = await this.#read().catch(() => null);
    return providers.map(provider => {
      if (!data) return { ...provider, monthlyBudgetUnavailable: true };
      const cents = data.budgets.get(provider.id);
      const resetDay = data.resetDays.get(provider.id);
      return { ...provider, monthlyBudget: cents === undefined ? null : {
        source: "manual", cents, ...(resetDay ? { resetDay } : {}),
      } };
    });
  }

  async set(provider, amount, resetDay) {
    if (!openCodeProviderId(provider)) throw new Error("Некорректный API-провайдер OpenCode");
    const cents = parseBudget(amount);
    if (resetDay !== undefined && !validResetDay(resetDay)) throw new Error("Выберите день сброса от 1 до 31.");
    const write = this.#pending.then(async () => {
      const { budgets, resetDays } = await this.#read();
      if (cents === null) { budgets.delete(provider); resetDays.delete(provider); }
      else budgets.set(provider, cents);
      if (cents !== null && resetDay !== undefined) resetDays.set(provider, resetDay);
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await protectRuntimeDirectory(this.directory);
      await atomicAccountFile(this.file, JSON.stringify({ version: 1, budgets: Object.fromEntries(budgets),
        resetDays: Object.fromEntries(resetDays) }));
    });
    this.#pending = write.catch(() => {});
    await write;
  }
}
