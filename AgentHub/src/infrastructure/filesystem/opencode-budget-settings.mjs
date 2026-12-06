import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicAccountFile } from "./github-account-vault.mjs";
import { openCodeProviderId } from "./opencode-credential-vault.mjs";
import { protectRuntimeDirectory } from "./runtime-security.mjs";

const maxBudgetCents = 99_999_999_999;

function validBudget(cents) {
  return Number.isSafeInteger(cents) && cents >= 0 && cents <= maxBudgetCents;
}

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
      const { version, budgets } = JSON.parse(await readFile(this.file, "utf8"));
      if (version !== 1 || !budgets || Array.isArray(budgets) || typeof budgets !== "object"
        || Object.entries(budgets).some(([id, cents]) => !openCodeProviderId(id) || !validBudget(cents))) {
        throw new Error("Invalid OpenCode budgets");
      }
      return new Map(Object.entries(budgets));
    } catch (error) {
      if (error.code === "ENOENT") return new Map();
      throw new Error("Не удалось прочитать месячные ориентиры OpenCode.");
    }
  }

  async withBudgets(providers) {
    await this.#pending;
    const budgets = await this.#read().catch(() => null);
    return providers.map(provider => {
      if (!budgets) return { ...provider, monthlyBudgetUnavailable: true };
      const cents = budgets.get(provider.id);
      return { ...provider, monthlyBudget: cents === undefined ? null : { source: "manual", cents } };
    });
  }

  async set(provider, amount) {
    if (!openCodeProviderId(provider)) throw new Error("Некорректный API-провайдер OpenCode");
    const cents = parseBudget(amount);
    const write = this.#pending.then(async () => {
      const budgets = await this.#read();
      if (cents === null) budgets.delete(provider);
      else budgets.set(provider, cents);
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await protectRuntimeDirectory(this.directory);
      await atomicAccountFile(this.file, JSON.stringify({ version: 1, budgets: Object.fromEntries(budgets) }));
    });
    this.#pending = write.catch(() => {});
    await write;
  }
}
