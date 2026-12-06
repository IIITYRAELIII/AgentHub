import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OpenCodeBudgetSettings } from "../../../src/infrastructure/filesystem/opencode-budget-settings.mjs";
import { OpenCodeAccountSpend } from "../../../src/infrastructure/persistence/opencode-account-spend.mjs";

test("manual USD monthly budgets persist independently by connection name", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "opencode-budget-"));
  try {
    const accounts = [{ id: "openai" }, { id: "anthropic" }, { id: "unconfigured" }];
    const settings = new OpenCodeBudgetSettings(directory);
    await Promise.all([settings.set("openai", "200"), settings.set("anthropic", "123,45")]);
    for (const bad of [200, "200.001", "-200", "Infinity", "1e2", "1000000000"]) {
      await assert.rejects(settings.set("openai", bad), /Введите сумму в USD/u);
    }
    const reopened = new OpenCodeBudgetSettings(directory);
    assert.deepEqual((await reopened.withBudgets(accounts)).map(row => row.monthlyBudget), [
      { source: "manual", cents: 20_000 }, { source: "manual", cents: 12_345 }, null,
    ]);
    await reopened.set("openai", "");
    assert.deepEqual((await settings.withBudgets(accounts)).map(row => row.monthlyBudget), [
      null, { source: "manual", cents: 12_345 }, null,
    ]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("OpenCode estimates replay one step, preserve unknowns, and scope by credential generation and UTC month", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "opencode-estimate-"));
  let now = Date.parse("2026-12-01T00:00:00Z");
  const spend = new OpenCodeAccountSpend(directory, { now: () => now });
  const reopened = new OpenCodeAccountSpend(directory, { now: () => now });
  const step = (id, cost, tokens = { input: 400, output: 100, reasoning: 0, cache: { read: 10, write: 0 } }) =>
    ({ type: "step-finish", id: `prt_${id}`, cost, tokens });
  try {
    assert.deepEqual(await spend.estimate("old"), {
      month: "2026-12", source: "opencode-observed", observed: 0, priced: 0, usd: null,
    });
    await spend.record("old", step("prior-month", 1), now - 1);
    await spend.record("old", step("duplicate", 0.02));
    await spend.record("old", step("duplicate", 0.02));
    await spend.record("old", step("no-rate", 0));
    await spend.record("old", step("no-usage", 1, {}));
    await spend.record("new", step("duplicate", 0.002));
    await spend.close();
    assert.deepEqual(await reopened.estimate("old"), {
      month: "2026-12", source: "opencode-observed", observed: 3, priced: 1, usd: 0.02,
    });
    assert.deepEqual(await reopened.estimate("new"), {
      month: "2026-12", source: "opencode-observed", observed: 1, priced: 1, usd: 0.002,
    });
    now = Date.parse("2027-01-01T00:00:00Z");
    assert.equal((await reopened.estimate("old")).usd, null);
  } finally {
    await spend.close();
    await reopened.close();
    await rm(directory, { recursive: true, force: true });
  }
});
