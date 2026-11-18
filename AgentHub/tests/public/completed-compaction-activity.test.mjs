import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { CodexCatalogProjectionService } from "../../src/providers/provider-catalog-services.mjs";
import { codexCatalogEntry, selectExactActiveCodexTurnId } from "../../src/providers/codex/codex-rollout-activity.mjs";
import { createDesktopSnapshotFactory } from "../../src/interfaces/desktop/desktop-snapshot.mjs";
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

test("completed compaction leaves Active while unknown and new native activity remain visible after reconnect", { timeout: 35_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub342-compaction-catalog-"));
  let store = new TaskReadStateStore({ dataDir: directory });
  const browser = await launchBrowser();
  const final = { provider: "codex", threadId: "thread-b", turnId: "user-final", terminalRevision: 1,
    updatedAt: "2026-11-18T09:21:45.987Z", text: "Completed answer" };
  const idle = { running: false, activeTurnIds: [], internalTurnIds: [], startedAtMsByTurnId: {}, lastActivityAtMs: Date.parse("2026-11-18T09:24:05.767Z") };
  let activity = idle;
  let turns = [{ id: "compaction-turn", status: "inProgress" }];
  const provider = new CodexCatalogProjectionService({
    readTitleHistories: async () => new Map(), findProject: () => ({ path: directory, name: "Work" }), rememberRolloutPath() {},
    readActivity: async () => activity, runForTask: () => null, selectActiveTurnId: selectExactActiveCodexTurnId,
    capturedOwner: () => null, runtimeActive: async () => true, agentHubPid: () => 1, resolveOwner: async () => "vscode",
    catalogEntry: codexCatalogEntry, modelLabel: x => x, threadResponseTitle: () => "", confirmationKey: () => "", expectedTitle: () => "",
    clearExpectedTitle() {}, preferredTitle: () => "A1", pinnedTitle: () => "", setThreadName: async () => {},
    reconcilePinnedTitle: (_p, _t, title) => ({ title, changed: false }), savePinnedTitles: async () => {}, saveState: async () => {},
  });
  const { desktopTaskSnapshot } = createDesktopSnapshotFactory({
    runs: { forTask: () => null, titleFor: () => "A1" },
    context: { latestUsage: () => null, isCompacting: () => false,
      compactionFor: () => ({ id: "compaction", turnId: "compaction-turn", status: "completed", beforePercent: 77, afterPercent: 17 }) },
    selection: { selectedTask: () => ({ streamId: "stream-a" }) },
    tasks: { savedLastMessage: value => value.threadId === "thread-b" ? final : null,
      entryIsSelected: value => value.streamId === "stream-a", projectNameFor: () => "Work", orderingActivityAtMs: () => Date.parse(final.updatedAt),
      executionRuntimeLabel: value => value },
  });
  let version = 0;
  const readModel = new DesktopReadModelService({
    snapshot: async ({ projectTask }) => {
      const base = snapshot();
      const [entry] = await provider.project([{ id: "thread-b", cwd: directory, path: "controlled", turns }]);
      const b = { ...task("stream-b"), ...entry, title: "A1", streamName: "A1", workspaceName: "Controlled workspace" };
      return { ...base, version: `compaction-${++version}`, tasks: [base.tasks[0], projectTask(desktopTaskSnapshot(b))] };
    },
    resolveReadTask: () => null, readStateStore: store, trustedDeviceUserId: () => "local",
    lastTaskMessage: value => value.threadId === "thread-b" ? final : null, hasUnread: taskHasUnreadAnswer,
  });
  try {
    await store.initialize();
    await store.markRead({ accountId: "local", provider: "codex", threadId: "thread-b", answerAt: final.updatedAt, answerTurnId: final.turnId, answerRevision: 1 });
    const originalCursor = store.get({ accountId: "local", provider: "codex", threadId: "thread-b" });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }); page.setDefaultTimeout(3_000);
    const active = '[data-activity-stream-list] [data-activity-task-id="stream-b"]';
    const recent = '[data-activity-recent-list] [data-activity-task-id="stream-b"]';
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot: await readModel.snapshot() });
    await page.locator(active).waitFor();
    activity = { ...idle, terminalStatusesByTurnId: { "compaction-turn": "completed" } };
    const completed = await readModel.snapshot();
    assert.equal(completed.tasks[1].activityUnknown, false); assert.equal(completed.tasks[1].unread, false);
    await applyFixtureSnapshot(page, completed);
    assert.equal(await page.locator(active).count(), 0); await page.locator(recent).waitFor();
    // The retained old provider inProgress is replayed under current exact native terminal proof.
    await applyFixtureSnapshot(page, await readModel.snapshot());
    assert.equal(await page.locator(active).count(), 0);
    activity = { ...idle, terminalStatusesByTurnId: { foreign: "completed" } };
    await applyFixtureSnapshot(page, await readModel.snapshot()); await page.locator(active).waitFor();
    activity = { ...idle, running: true, activeTurnIds: ["new-native-turn"], startedAtMsByTurnId: { "new-native-turn": Date.now() },
      terminalStatusesByTurnId: { "compaction-turn": "completed" } };
    turns = [{ id: "compaction-turn", status: "inProgress" }, { id: "new-native-turn", status: "inProgress" }];
    const live = await readModel.snapshot(); assert.equal(live.tasks[1].running, true); assert.equal(live.tasks[1].run.turnId, "new-native-turn");
    await applyFixtureSnapshot(page, live); await page.locator(active + '[data-running]').waitFor();
    activity = { ...idle, terminalStatusesByTurnId: { "compaction-turn": "completed" } };
    turns = [{ id: "compaction-turn", status: "inProgress" }];
    await applyFixtureSnapshot(page, await readModel.snapshot()); await page.locator(recent).waitFor();
    // Re-enter the existing refresh/reconnect handler through the fixture bridge;
    // the healthy runtime's retry button is intentionally not user-visible.
    await applyFixtureSnapshot(page, await readModel.snapshot());
    await page.waitForLoadState("networkidle");
    await page.reload({ waitUntil: "load" }); await page.locator(recent).waitFor();
    assert.equal(await page.locator(active).count(), 0);
    assert.equal((await bridgeCalls(page, "send-message")).length, 0);
    assert.equal((await bridgeCalls(page, "mark-task-read")).length, 0);
    assert.deepEqual(store.get({ accountId: "local", provider: "codex", threadId: "thread-b" }), originalCursor);
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }); mobile.setDefaultTimeout(3_000);
    try {
      activity = { ...idle, terminalStatusesByTurnId: { foreign: "completed" } };
      const mobileErrors = await openFixture(mobile, { surface: "web", fixtureSnapshot: await readModel.snapshot() });
      const openMobileSwitcher = async () => {
        await mobile.evaluate(() => window.AgentHub.showSelectedTask());
        await mobile.locator('[data-mobile-stream-switch]').click();
      };
      await openMobileSwitcher();
      await mobile.locator('[data-mobile-stream-id="stream-b"][data-state="unknown"]').waitFor();
      activity = { ...idle, terminalStatusesByTurnId: { "compaction-turn": "completed" } };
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
    assert.deepEqual(store.get({ accountId: "local", provider: "codex", threadId: "thread-b" }), originalCursor);
    if (process.env.AGENT_HUB_UI_EVIDENCE_DIR) {
      await mkdir(process.env.AGENT_HUB_UI_EVIDENCE_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.AGENT_HUB_UI_EVIDENCE_DIR, "completed-compaction-1280.png") });
    }
    assert.deepEqual(errors, []); await page.close();
  } finally { await browser.close(); await store.close(); await rm(directory, { recursive: true, force: true }); }
});
