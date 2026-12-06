import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
    await reopened.set("openai", "");
    assert.deepEqual((await settings.withBudgets(accounts)).map(row => row.monthlyBudget), [
      null, { source: "manual", cents: 12_345 }, null,
    ]);
  } finally { await rm(directory, { recursive: true, force: true }); }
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
