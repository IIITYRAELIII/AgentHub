import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { CodexCatalogProjectionService } from "../../src/providers/provider-catalog-services.mjs";
import { codexCatalogEntry, readCodexRolloutActivityOnCurrentThread, selectExactActiveCodexTurnId } from "../../src/providers/codex/codex-rollout-activity.mjs";
import { createDesktopSnapshotFactory } from "../../src/interfaces/desktop/desktop-snapshot.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { DesktopReadModelService } from "../../src/interfaces/desktop/desktop-read-model-service.mjs";
import { TaskReadStateStore, taskHasUnreadAnswer } from "../../src/infrastructure/persistence/task-read-state-store.mjs";
import { launchBrowser, openFixture, snapshot, task, bridgeCalls } from "./composer-production.fixture.mjs";

async function applyFixtureSnapshot(page, value) {
  await page.evaluate(next => {
    window.__agentHubFixture.snapshot = next;
    localStorage.setItem("fixture:snapshot", JSON.stringify(next));
  }, value);
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/snapshot"),
    page.evaluate(() => document.querySelector('[data-provider-connection-retry]').click()),
  ]);
}

for (const cold of [false, true]) {
  test(cold ? "a durable S1 terminal absorbs stale native activity on a cold rollout after reconnect"
    : "completed compaction leaves Active while unknown and new native activity remain visible after reconnect",
  { timeout: 35_000 }, () => checkCompletedActivity({ cold }));
}

async function checkCompletedActivity({ cold }) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub342-compaction-catalog-"));
  let store = new TaskReadStateStore({ dataDir: directory });
  const browser = await launchBrowser();
  const now = Date.now();
  const terminalStore = new ProviderTurnTerminalStore({ dataDir: directory });
  const threadId = cold ? "01a20c85-60cc-7252-9596-db59c057bffc" : "thread-b";
  const earlierTurnId = cold ? "01a217b4-2177-76d2-8ae2-301947c0fd76" : "compaction-turn";
  const finalTurnId = cold ? "01a217bb-ed0e-7453-8ea0-cf625c2f3848" : "user-final";
  const terminalAt = now - 14 * 60_000;
  const final = { provider: "codex", threadId, turnId: finalTurnId, terminalRevision: 1,
    updatedAt: new Date(terminalAt).toISOString(), text: "Completed answer" };
  const idle = { running: false, activeTurnIds: [], internalTurnIds: [], startedAtMsByTurnId: {}, lastActivityAtMs: terminalAt };
  let activity = idle;
  let turns = [{ id: earlierTurnId, status: "inProgress" }];
  const recordTerminal = (turnId, identity = {}) => terminalStore.commit({
    provider: "codex", threadId, turnId, status: "completed",
    finalAnswer: "Terminal fixture", usageIdentity: turnId, ...identity,
  });
  const provider = new CodexCatalogProjectionService({
    readTitleHistories: async () => new Map(), findProject: () => ({ path: directory, name: "Work" }), rememberRolloutPath() {},
    readActivity: async () => activity, runForTask: () => null, selectActiveTurnId: selectExactActiveCodexTurnId,
    readTerminalStatuses: value => terminalStore.readStatuses(value),
    capturedOwner: () => null, runtimeActive: async () => true, agentHubPid: () => 1, resolveOwner: async () => "vscode",
    catalogEntry: codexCatalogEntry, modelLabel: x => x, threadResponseTitle: () => "", confirmationKey: () => "", expectedTitle: () => "",
    clearExpectedTitle() {}, preferredTitle: () => "A1", pinnedTitle: () => "", setThreadName: async () => {},
    reconcilePinnedTitle: (_p, _t, title) => ({ title, changed: false }), savePinnedTitles: async () => {}, saveState: async () => {},
  });
  const { desktopTaskSnapshot } = createDesktopSnapshotFactory({
    runs: { forTask: () => null, titleFor: () => "A1" },
    context: { latestUsage: () => null, isCompacting: () => false,
      compactionFor: () => cold ? null : ({ id: "compaction", turnId: earlierTurnId, status: "completed", beforePercent: 77, afterPercent: 17 }) },
    selection: { selectedTask: () => ({ streamId: "stream-a" }) },
    tasks: { savedLastMessage: value => value.threadId === threadId ? final : null,
      entryIsSelected: value => value.streamId === "stream-a", projectNameFor: () => "Work", orderingActivityAtMs: () => Date.parse(final.updatedAt),
      executionRuntimeLabel: value => value },
  });
  let version = 0;
  const readModel = new DesktopReadModelService({
    snapshot: async ({ projectTask }) => {
      const base = snapshot();
      const [entry] = await provider.project([{ id: threadId, cwd: directory, path: "controlled", turns }]);
      base.workspaces[0].streams[1].threads[0].id = threadId;
      const b = { ...task("stream-b"), ...entry, title: "A1", streamName: "A1", workspaceName: "Controlled workspace" };
      return { ...base, version: `compaction-${++version}`, tasks: [base.tasks[0], projectTask(desktopTaskSnapshot(b))] };
    },
    resolveReadTask: () => null, readStateStore: store, trustedDeviceUserId: context => context?.userId ?? "local",
    lastTaskMessage: value => value.threadId === threadId ? final : null, hasUnread: taskHasUnreadAnswer,
  });
  try {
    await store.initialize();
    if (cold) {
      const rollout = path.join(directory, "s1-rollout.jsonl");
      const record = (type, turn_id, at) => JSON.stringify({
        timestamp: new Date(at).toISOString(), type: "event_msg", payload: { type, turn_id },
      });
      await writeFile(rollout, [
        record("task_started", earlierTurnId, terminalAt - 8 * 60_000),
        record("task_complete", earlierTurnId, terminalAt - 7 * 60_000),
        record("task_started", finalTurnId, terminalAt - 15_000),
        record("task_complete", finalTurnId, terminalAt),
      ].join("\n") + "\n", "utf8");
      const lastWrite = new Date(terminalAt);
      await utimes(rollout, lastWrite, lastWrite);
      activity = await readCodexRolloutActivityOnCurrentThread(rollout, { nowMs: now });
      assert.deepEqual(activity.terminalStatusesByTurnId, {}, "Cold ordinary read has no terminal cache");
      assert.deepEqual(activity.activeTurnIds, []);
      await recordTerminal(earlierTurnId, { threadId: "foreign-thread" });
      await recordTerminal(earlierTurnId, { provider: "claude" });
      await recordTerminal(finalTurnId);
      const unconfirmed = (await readModel.snapshot()).tasks[1];
      assert.equal(unconfirmed.activityUnknown, true, "Foreign or later final does not absorb earlier inProgress");
      assert.equal(unconfirmed.unread, true);
    }
    await store.markRead({ accountId: "local", provider: "codex", threadId, answerAt: final.updatedAt, answerTurnId: final.turnId, answerRevision: 1 });
    const originalCursor = store.get({ accountId: "local", provider: "codex", threadId });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }); page.setDefaultTimeout(3_000);
    const active = '[data-activity-stream-list] [data-activity-task-id="stream-b"]';
    const recent = '[data-activity-recent-list] [data-activity-task-id="stream-b"]';
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot: await readModel.snapshot() });
    await page.locator(active).waitFor();
    const terminalVisibleAt = performance.now();
    if (cold) await recordTerminal(earlierTurnId);
    else activity = { ...idle, terminalStatusesByTurnId: { [earlierTurnId]: "completed" } };
    const completed = await readModel.snapshot();
    assert.equal(completed.tasks[1].activityUnknown, false);
    assert.equal(completed.tasks[1].running, false);
    assert.equal(completed.tasks[1].run, null);
    assert.equal(completed.tasks[1].unread, false);
    if (cold) {
      const unread = await readModel.snapshot({}, { userId: "another-account" });
      assert.equal(unread.tasks[1].activityUnknown, false);
      assert.equal(unread.tasks[1].unread, true);
      assert.equal(unread.tasks[1].latestFinal.turnId, finalTurnId);
      const unreadPage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      try {
        unreadPage.setDefaultTimeout(3_000);
        const unreadErrors = await openFixture(unreadPage, { surface: "web", fixtureSnapshot: unread });
        await unreadPage.locator(active + "[data-answer-ready]").waitFor();
        assert.deepEqual(unreadErrors, []);
      } finally { await unreadPage.close(); }
    }
    await applyFixtureSnapshot(page, completed);
    assert.equal(await page.locator(active).count(), 0); await page.locator(recent).waitFor();
    if (cold) {
      console.log(JSON.stringify({ scenario: "cold durable S1 terminal", terminalToRecentMs: performance.now() - terminalVisibleAt,
        activityUnknownBefore: 1, activityUnknownAfter: 0 }));
    }
    // The retained old provider inProgress is replayed under current exact native terminal proof.
    await applyFixtureSnapshot(page, await readModel.snapshot());
    assert.equal(await page.locator(active).count(), 0);
    activity = { ...idle, terminalStatusesByTurnId: { foreign: "completed" } };
    turns = [{ id: "unconfirmed-turn", status: "inProgress" }];
    await applyFixtureSnapshot(page, await readModel.snapshot()); await page.locator(active).waitFor();
    activity = { ...idle, running: true, activeTurnIds: ["new-native-turn"], startedAtMsByTurnId: { "new-native-turn": Date.now() },
      terminalStatusesByTurnId: { [earlierTurnId]: "completed" } };
    turns = [{ id: earlierTurnId, status: "inProgress" }, { id: "new-native-turn", status: "inProgress" }];
    const live = await readModel.snapshot(); assert.equal(live.tasks[1].running, true); assert.equal(live.tasks[1].run.turnId, "new-native-turn");
    await applyFixtureSnapshot(page, live); await page.locator(active + '[data-running]').waitFor();
    activity = cold ? idle : { ...idle, terminalStatusesByTurnId: { [earlierTurnId]: "completed" } };
    turns = [{ id: earlierTurnId, status: "inProgress" }];
    await applyFixtureSnapshot(page, await readModel.snapshot()); await page.locator(recent).waitFor();
    // Re-enter the existing refresh/reconnect handler through the fixture bridge;
    // the healthy runtime's retry button is intentionally not user-visible.
    await applyFixtureSnapshot(page, await readModel.snapshot());
    await page.waitForLoadState("networkidle");
    await page.reload({ waitUntil: "load" }); await page.locator(recent).waitFor();
    assert.equal(await page.locator(active).count(), 0);
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    assert.equal((await bridgeCalls(page, "mark-task-read")).length, 0);
    assert.deepEqual(store.get({ accountId: "local", provider: "codex", threadId }), originalCursor);
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }); mobile.setDefaultTimeout(3_000);
    try {
      activity = { ...idle, terminalStatusesByTurnId: { foreign: "completed" } };
      turns = [{ id: "unconfirmed-turn", status: "inProgress" }];
      const mobileErrors = await openFixture(mobile, { surface: "web", fixtureSnapshot: await readModel.snapshot() });
      const openMobileSwitcher = async () => {
        await mobile.evaluate(() => window.AgentHub.showSelectedTask());
        await mobile.locator('[data-mobile-stream-switch]').click();
      };
      await openMobileSwitcher();
      await mobile.locator('[data-mobile-stream-id="stream-b"][data-state="unknown"]').waitFor();
      activity = cold ? idle : { ...idle, terminalStatusesByTurnId: { [earlierTurnId]: "completed" } };
      turns = [{ id: earlierTurnId, status: "inProgress" }];
      await applyFixtureSnapshot(mobile, await readModel.snapshot());
      await mobile.waitForFunction(() => {
        const row = document.querySelector('[data-mobile-stream-id="stream-b"]');
        return row && !['unknown', 'running'].includes(row.dataset.state);
      });
      await mobile.waitForLoadState("networkidle");
      await mobile.reload({ waitUntil: "load" }); await openMobileSwitcher();
      assert.notEqual(await mobile.locator('[data-mobile-stream-id="stream-b"]').getAttribute('data-state'), 'unknown');
      assert.equal((await bridgeCalls(mobile, "mark-task-read")).length, 0);
      assert.equal((await bridgeCalls(mobile, "send-message")).length, 0);
      assert.deepEqual(mobileErrors, []);
      if (process.env.AGENT_HUB_UI_EVIDENCE_DIR) {
        await mkdir(process.env.AGENT_HUB_UI_EVIDENCE_DIR, { recursive: true });
        await mobile.screenshot({ path: path.join(process.env.AGENT_HUB_UI_EVIDENCE_DIR, "completed-compaction-390.png") });
      }
    } finally { await mobile.close(); }
    await store.close(); store = new TaskReadStateStore({ dataDir: directory }); await store.initialize();
    assert.deepEqual(store.get({ accountId: "local", provider: "codex", threadId }), originalCursor);
    if (process.env.AGENT_HUB_UI_EVIDENCE_DIR) {
      await mkdir(process.env.AGENT_HUB_UI_EVIDENCE_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.AGENT_HUB_UI_EVIDENCE_DIR, "completed-compaction-1280.png") });
    }
    assert.deepEqual(errors, []); await page.close();
  } finally { await browser.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
}
