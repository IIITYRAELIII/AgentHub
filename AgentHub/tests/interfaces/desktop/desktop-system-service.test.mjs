import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { buildWorkLogUsageHistory } from "../../../src/application/work-log-usage-projection.mjs";
import { usageSyncThreadKey } from "../../../src/domain/work-log-usage-sync.mjs";
import { DesktopSystemService } from "../../../src/interfaces/desktop/desktop-system-service.mjs";

function fixture(overrides = {}) {
  const calls = [];
  const service = new DesktopSystemService({
    activeProvider: () => "codex",
    isCodex: () => true,
    preferences: () => ({ model: "sol", reasoningEffort: "high", collaborationMode: "work" }),
    codexModelLabel: (value) => `Model ${value}`,
    claudeModelLabels: { opus: "Opus" },
    reasoningLabels: { high: "High" },
    collaborationModeLabels: { work: "Work" },
    formattedRateLimits: async () => "limits",
    activeRunCount: () => 2,
    backgroundJobCount: () => 3,
    readRateLimitHistory: async (params) => ({ params }),
    readUsageHistory: async (params) => ({ params }),
    refreshCatalog: async () => [{
      streamId: "stream-1", provider: "codex", threadId: "thread-1", projectRoot: "C:\\repo", title: "Task",
    }],
    searchTurns: async () => [{
      provider: "codex", threadId: "thread-1", projectRoot: "C:\\repo", taskTitle: "Old", matches: [],
    }],
    workspaceHierarchy: () => [{
      id: "workspace-1",
      streams: [{
        id: "stream-1", displayName: "API", ordinal: 1,
        threads: [{ provider: "codex", threadId: "thread-1" }],
      }],
    }],
    searchMessages: () => ({
      total: 1,
      results: [{
        id: "message-1", provider: "codex", threadId: "thread-1",
        turnThreadId: "thread-1", turnId: "turn-1", itemId: "user-1",
        role: "user", matchedField: "text", snippet: "точное сообщение", occurredAt: null,
      }],
    }),
    projectRoots: () => ["C:\\repo"],
    samePath: (left, right) => left.toLowerCase() === right.toLowerCase(),
    trustedDeviceManager: () => ({
      list: async () => ["device"],
      createPairing: async () => ({ code: "123" }),
      revoke: async (id) => calls.push(id),
    }),
    resolveTask: async () => ({ provider: "codex", threadId: "thread-1" }),
    lastTaskMessage: () => ({ text: "answer" }),
    enqueueSpeech: async (...args) => {
      calls.push(["speech", ...args]);
      return { id: "job-1" };
    },
    maxSpeechJobs: 10,
    ...overrides,
  });
  return { service, calls };
}

test("Desktop system status composes provider settings and live counters", async () => {
  const { service } = fixture();
  assert.deepEqual(await service.statusDetails(), {
    provider: "codex",
    model: "Model sol",
    reasoning: "High",
    mode: "Work",
    limits: "limits",
    activeCount: 2,
    backgroundJobs: 3,
  });
});

test("Desktop usage history forwards provider and turn-time filters", async () => {
  const rateLimitCalls = [];
  const { service } = fixture({
    readRateLimitHistory: async (params) => {
      rateLimitCalls.push(params);
      return { accountActivity: [{ accountKey: "chatgpt:active", intervals: [] }] };
    },
  });
  const result = await service.usageHistory({
    range: "30d", maxPoints: 600, provider: "codex", turnTimeMode: "middle",
  });
  const now = rateLimitCalls[0].nowMs;
  assert.ok(Number.isFinite(now));
  assert.deepEqual(rateLimitCalls, [{ range: "30d", nowMs: now, activityOnly: true }]);
  assert.deepEqual(result.params, {
    range: "30d",
    maxPoints: 600,
    provider: "codex",
    accountKey: undefined,
    accountActivity: [{ accountKey: "chatgpt:active", intervals: [] }],
    turnTimeMode: "middle",
    now,
  });
});

test("Desktop comparison reads limits once and uses their activity and clock for usage", async () => {
  const limits = { range: "7d", currentAccount: { key: "current" }, accountActivity: [{ accountKey: "current", intervals: [] }] };
  const reads = [];
  const { service } = fixture({
    readRateLimitHistory: async (params, report) => {
      reads.push({ limits: params });
      report?.({ workerReadMs: 2 });
      return limits;
    },
    readUsageHistory: async (params, traceId) => {
      reads.push({ usage: params, traceId });
      return { range: params.range, totalCredits: 1 };
    },
  });
  for (const [filters, display, usageAccount] of [[{}, "current", "current"],
    [{ accountKey: "selected" }, "selected", "selected"], [{ comparisonAllAccounts: true }, "all", ""]]) {
    const timings = [];
    const result = await service.usageHistory({
      range: "7d", turnTimeMode: "middle", includeComparisonLimits: true, ...filters,
    }, { commandId: "chart-intent", onTiming: value => timings.push(value) });
    const [limitRead, usageRead] = reads.splice(0);
    assert.deepEqual(result, { range: "7d", accountKey: display, limits, usage: { range: "7d", totalCredits: 1 } });
    assert.equal(usageRead.usage.now, limitRead.limits.nowMs);
    assert.equal(usageRead.usage.accountActivity, limits.accountActivity);
    assert.equal(usageRead.usage.accountKey, usageAccount);
    assert.equal(usageRead.usage.provider, "codex");
    assert.equal(usageRead.traceId, "chart-intent");
    assert.equal(timings[0].workerReadMs, 2);
    assert.equal(timings[0].outcome, "succeeded");
  }
});

test("Desktop usage history rejects forged activity and preserves an explicit account filter", async () => {
  const deviceId = "24ab5532-0bbe-4e9a-b5a4-b5f93cfbec53";
  const runtimeHomeId = "1".repeat(64);
  const threadId = "forged-activity-thread";
  const turnId = "forged-activity-turn";
  const accountKey = "chatgpt:target";
  const forgedActivity = [{
    accountKey,
    intervals: [{ from: "2026-09-02T10:00:00.000Z", to: "2026-09-02T11:00:00.000Z" }],
  }];
  const { service } = fixture({
    readRateLimitHistory: async () => ({ accountActivity: [] }),
    readUsageHistory: async (params) => buildWorkLogUsageHistory({}, {
      ...params,
      now: Date.parse("2026-09-02T12:00:00.000Z"),
      localDeviceId: "local-device",
      syncedUsageEvents: [{
        schemaVersion: 2,
        type: "turn",
        eventId: `usage:${createHash("sha256").update(`codex:${threadId}:${turnId}`).digest("hex")}`,
        deviceId,
        provider: "codex",
        runtimeHomeId,
        threadKey: usageSyncThreadKey({ provider: "codex", threadId }),
        taskKey: usageSyncThreadKey({ provider: "codex", threadId }),
        startedAt: "2026-09-02T10:05:00.000Z",
        completedAt: "2026-09-02T10:10:00.000Z",
        observedAt: "2026-09-02T10:10:01.000Z",
        estimatedCredits: 23,
        usage: {},
        usageReported: true,
      }, {
        schemaVersion: 2,
        type: "auth_observation",
        deviceId,
        installationInstanceId: "45de580f-ef40-4fac-8d2d-7a76febdc398",
        provider: "codex",
        runtimeHomeId,
        accountKey,
        accountLabel: "target@example.test",
        accountType: "chatgpt",
        accountPlan: "pro",
        observedAt: "2026-09-02T10:00:00.000Z",
        evidenceSource: "account-read",
        authFingerprint: "fingerprint",
      }],
    }),
  });
  const result = await service.usageHistory({
    range: "6h",
    accountKey,
    accountActivity: forgedActivity,
  });

  assert.equal(result.accountKey, accountKey);
  assert.equal(result.otherDeviceCredits, 0);
  assert.equal(result.totalCredits, 0);
});

test("Desktop search returns the stable Hub task identity", async () => {
  const { service } = fixture();
  const result = await service.search({ query: "task" });
  assert.equal(result.results[0].id, "stream-1");
  assert.equal(result.results[0].streamId, "stream-1");
});

test("Desktop workspace message search maps every historical Thread to its Stream", async () => {
  const { service } = fixture();
  const result = await service.workspaceMessageSearch({
    workspaceId: "workspace-1", query: "точное", limit: 40,
  });
  assert.equal(result.total, 1);
  assert.equal(result.results[0].streamId, "stream-1");
  assert.equal(result.results[0].streamName, "API");
  assert.equal(result.results[0].itemId, "user-1");
});

test("Desktop workspace search backfills pending provider histories in the background", async () => {
  const indexed = [];
  const { service } = fixture({
    messageSearchStatus: (references) => ({
      totalThreads: references.length,
      completedThreads: 0,
      failedThreads: 0,
      threads: references.map((reference) => ({ ...reference, state: "pending" })),
    }),
    refreshHistory: async (reference) => indexed.push(["refresh", reference.threadId]),
    markMessageSearchThread: (reference) => indexed.push(["ready", reference.threadId]),
  });
  const result = await service.workspaceMessageSearch({
    workspaceId: "workspace-1", query: "точное", limit: 40,
  });
  assert.equal(result.indexing.state, "indexing");
  await service.messageSearchIndexTail;
  assert.deepEqual(indexed, [["refresh", "thread-1"], ["ready", "thread-1"]]);
});

test("Desktop trusted-device mutations validate and delegate", async () => {
  const { service, calls } = fixture();
  await service.revokeDevice({ deviceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, {});
  assert.equal(calls.length, 1);
  assert.throws(() => service.revokeDevice({ deviceId: "bad" }, {}), /Некорректный/u);
});

test("Desktop speech addresses the selected task and enqueues one job", async () => {
  const { service, calls } = fixture();
  const result = await service.speakLastAnswer({ streamId: "stream-1" });
  assert.equal(result.accepted, true);
  assert.equal(calls.some((value) => Array.isArray(value) && value[0] === "speech"), true);
});
