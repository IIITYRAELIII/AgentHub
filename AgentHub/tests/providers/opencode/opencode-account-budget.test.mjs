import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openCodeBillingCycle, openCodeBudgetBalance, openCodeUsagePeriod } from "../../../src/domain/opencode-billing-cycle.mjs";
import { OpenCodeBudgetSettings } from "../../../src/infrastructure/filesystem/opencode-budget-settings.mjs";
import { OpenCodeAccountSpend } from "../../../src/infrastructure/persistence/opencode-account-spend.mjs";
import { createOpenCodeProvider } from "../../../src/providers/opencode/opencode-provider.mjs";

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
    await reopened.set("openai", "200", 31);
    await reopened.set("openai", "200.00");
    assert.deepEqual((await settings.withBudgets(accounts))[0].monthlyBudget,
      { source: "manual", cents: 20_000, resetDay: 31 });
    await reopened.set("openai", "");
    assert.deepEqual((await settings.withBudgets(accounts)).map(row => row.monthlyBudget), [
      null, { source: "manual", cents: 12_345 }, null,
    ]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("UTC budget resets clamp to short months and calculate exhaustion and overspend", () => {
  const iso = value => new Date(value).toISOString();
  const dates = ({ from, to }) => [iso(from), iso(to)];
  assert.deepEqual(dates(openCodeBillingCycle(Date.parse("2028-02-28T23:59:59Z"), 31)),
    ["2028-01-31T00:00:00.000Z", "2028-02-29T00:00:00.000Z"]);
  assert.deepEqual(dates(openCodeBillingCycle(Date.parse("2028-02-29T00:00:00Z"), 31)),
    ["2028-02-29T00:00:00.000Z", "2028-03-31T00:00:00.000Z"]);
  assert.equal(openCodeBudgetBalance(20_000, null), null);
  assert.deepEqual(openCodeBudgetBalance(20_000, 50), {
    spentUsd: 50, remainingUsd: 150, spentPercent: 25, remainingPercent: 75, exhausted: false,
  });
  assert.equal(openCodeBudgetBalance(20_000, 200).exhausted, true);
  assert.equal(openCodeBudgetBalance(20_000, 250).remainingPercent, -25);
  assert.equal(openCodeBudgetBalance(0, 0.02).remainingPercent, null);
  assert.throws(() => openCodeUsagePeriod({ range: "dates", fromDay: "2026-02-29", throughDay: "2026-03-01" }));
});

test("limits and statistics reconcile identical exact steps without guessing the date or scope of legacy data", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "opencode-legacy-spend-"));
  const now = Date.parse("2026-12-26T12:00:00Z");
  const spend = new OpenCodeAccountSpend(directory, { now: () => now });
  try {
    const legacy = new DatabaseSync(path.join(directory, "account-spend.sqlite"));
    legacy.exec(`CREATE TABLE step_estimate (
      credential_generation TEXT NOT NULL, step_id TEXT NOT NULL, utc_month TEXT, usd REAL,
      PRIMARY KEY (credential_generation, step_id)
    );
    INSERT INTO step_estimate VALUES
      ('active', 'prt_legacy', '2026-12', 4), ('active', 'prt_unknown', NULL, NULL), ('other', 'prt_legacy', '2026-12', 99);`);
    legacy.close();
    const step = (id, cost) => ({ id: `prt_${id}`, type: "step-finish", cost,
      tokens: { input: 20, output: 13, reasoning: 3, cache: { read: 8, write: 2 } } });
    const scope = { workspaceId: "workspace-a", streamId: "stream-a" };
    const cycle = openCodeBillingCycle(now, 15);
    await spend.record("active", step("before", 5), cycle.from - 1, scope);
    await spend.record("active", step("a", 50), cycle.from, scope);
    await spend.record("active", step("a", 50), cycle.from, scope);
    await spend.record("active", step("b", 0), now, { workspaceId: "workspace-b", streamId: "stream-b" });
    await spend.record("other", step("c", 30), now, scope);
    await spend.record("active", step("next", 1), cycle.to, scope);
    const limits = await spend.usage("active", cycle);
    assert.deepEqual(await spend.usage("active", openCodeUsagePeriod({ range: "cycle" }, now, 15)), limits);
    assert.deepEqual({
      observed: limits.observed, priced: limits.priced, usd: limits.usd, tokens: limits.inputTokens,
      legacyExcluded: limits.legacyExcluded, unassigned: limits.unassigned,
    }, { observed: 2, priced: 1, usd: 50, tokens: 60, legacyExcluded: 1, unassigned: 1 });
    const scoped = await spend.usage("active", { ...cycle, ...scope });
    assert.deepEqual([scoped.observed, scoped.usd, scoped.cachedTokens, scoped.outputTokens, scoped.reasoningTokens],
      [1, 50, 10, 16, 3]);
    assert.equal((await spend.usage("active", { ...cycle, ...scope, workspaceId: "workspace-b" })).observed, 0);
    assert.equal((await spend.usage("active", openCodeBillingCycle(now, 1))).usd, 59);
  } finally { await spend.close(); await rm(directory, { recursive: true, force: true }); }
});

test("scoped usage reports only exact steps that could belong to the requested slice", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "opencode-spend-scope-"));
  const spend = new OpenCodeAccountSpend(directory);
  const from = Date.parse("2026-12-01T00:00:00Z");
  const to = Date.parse("2027-01-01T00:00:00Z");
  try {
    const record = (id, cost, workspaceId, streamId, time = from, generation = "active") =>
      spend.record(generation, { id: `prt_${id}`, type: "step-finish", cost,
        tokens: { input: 20, output: 13, reasoning: 0, cache: { read: 8, write: 2 } } },
      time, { workspaceId, streamId });
    await record("known", 0.02, "workspace-a", "stream-a");
    await record("unknown", 0.03, null, null);
    await record("partial", 0.04, "workspace-a", null);
    await record("foreign-workspace", 0.05, "workspace-b", null);
    await record("foreign-stream", 0.06, null, "stream-b");
    await record("out-of-period", 0.07, null, null, to);
    await record("other-key", 0.08, null, null, from, "replaced");
    const scope = { from, to, workspaceId: "workspace-a", streamId: "stream-a" };
    const scoped = await spend.usage("active", scope);
    assert.deepEqual([scoped.observed, scoped.usd, scoped.scopeExcluded], [1, 0.02, 2]);
    const workspace = await spend.usage("active", { from, to, workspaceId: "workspace-a" });
    assert.deepEqual([workspace.observed, workspace.usd, workspace.scopeExcluded], [2, 0.06, 2]);
    const global = await spend.usage("active", { from, to });
    assert.deepEqual([global.observed, global.usd, global.scopeExcluded], [5, 0.2, 0]);
    await record("unknown", 0.03, "workspace-a", "stream-a");
    const repaired = await spend.usage("active", scope);
    assert.deepEqual([repaired.observed, repaired.usd, repaired.scopeExcluded], [2, 0.05, 1]);
  } finally { await spend.close(); await rm(directory, { recursive: true, force: true }); }
});

test("one native step belongs to the same month after a live event, POST reply, or exact readback", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "opencode-rollover-"));
  const stepTime = Date.parse("2026-11-30T23:59:59.900Z");
  const completed = Date.parse("2026-12-01T00:00:00.100Z");
  const stepTimestamp = ((BigInt(stepTime) << 12n) + 1n) & ((1n << 48n) - 1n);
  const partId = `prt_${stepTimestamp.toString(16).padStart(12, "0")}fixtureStepId0`;
  const sessionID = "ses_utc_rollover";
  try {
    for (const mode of ["event", "reply", "readback", "unknown-date"]) {
      let now = completed;
      const spend = new OpenCodeAccountSpend(path.join(directory, mode), { now: () => now });
      const terminal = Promise.withResolvers();
      let messages, feed, calls = 0;
      const connection = {
        lifetime: new AbortController().signal,
        credentialGenerations: new Map([["openai", "fixture-generation"]]),
        async request(route, { method, body } = {}) {
          if (route === "/global/event") return new Response(new ReadableStream({ start(value) { feed = value; } }));
          if (route.endsWith("?limit=1")) return [];
          if (route.endsWith("?limit=32")) return [messages];
          if (method !== "POST") return { id: sessionID, directory };
          calls++;
          const messageID = "msg_native_assistant";
          const info = {
            id: messageID, sessionID, role: "assistant", providerID: "openai", parentID: body.messageID,
            finish: "stop", time: { created: stepTime - 25, completed },
          };
          const part = {
            id: mode === "unknown-date" ? "prt_missing_timestamp" : partId, type: "step-finish",
            sessionID, messageID, cost: 0.02, tokens: { input: 24, output: 9, reasoning: 0, cache: { read: 8, write: 0 } },
          };
          messages = { info, parts: [part] };
          if (mode === "event") {
            for (const [type, properties] of [
              ["message.updated", { info }],
              ["message.part.updated", { part, time: stepTime }],
              ["message.part.updated", { part, time: stepTime }],
            ]) feed.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ directory, payload: { type, properties } })}\n\n`));
            await new Promise(resolve => setImmediate(resolve));
          }
          feed.close();
          if (mode === "readback") throw new Error("Synthetic lost POST reply");
          return Response.json(messages);
        },
      };
      try {
        const adapter = createOpenCodeProvider({
          server: { spend, connect: () => connection, ownsConnection: value => value === connection,
            assertDirectory: async value => value },
          saveState: async () => {}, reindexRun: () => {}, complete: async (_run, value) => terminal.resolve(value),
        });
        await adapter.launchTurn({ id: mode, threadId: sessionID, clientUserMessageId: mode,
          projectRoot: directory, provider: "opencode", status: "running" }, "fixture");
        assert.equal((await terminal.promise).status, "completed");
        assert.equal(calls, 1);
        assert.equal((await spend.estimate("fixture-generation")).usd, null);
        now = stepTime;
        const november = await spend.estimate("fixture-generation");
        assert.equal(november.usd, mode === "unknown-date" ? null : 0.02, mode);
        assert.equal(november.unassigned, mode === "unknown-date" ? 1 : 0, mode);
      } finally { await spend.close(); }
    }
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
      month: "2026-12", source: "opencode-observed", observed: 0, priced: 0, usd: null, unassigned: 0,
    });
    await spend.record("old", step("prior-month", 1), now - 1);
    await spend.record("old", step("duplicate", 0.02), now);
    await spend.record("old", step("duplicate", 0.02), now);
    await spend.record("old", step("no-rate", 0), now);
    await spend.record("old", step("no-usage", 1, {}), now);
    await spend.record("new", step("duplicate", 0.002), now);
    await spend.record("old", step("no-date", 0.30));
    await spend.record("old", step("late-date", 0.25));
    await spend.record("old", step("late-date", 0.25), now - 1);
    await spend.close();
    assert.deepEqual(await reopened.estimate("old"), {
      month: "2026-12", source: "opencode-observed", observed: 3, priced: 1, usd: 0.02, unassigned: 1,
    });
    assert.deepEqual(await reopened.estimate("new"), {
      month: "2026-12", source: "opencode-observed", observed: 1, priced: 1, usd: 0.002, unassigned: 0,
    });
    now = Date.parse("2026-11-30T00:00:00Z");
    assert.equal((await reopened.estimate("old")).usd, 1.25);
    now = Date.parse("2027-01-01T00:00:00Z");
    assert.equal((await reopened.estimate("old")).usd, null);
  } finally {
    await spend.close();
    await reopened.close();
    await rm(directory, { recursive: true, force: true });
  }
});
