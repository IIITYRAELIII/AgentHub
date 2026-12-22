import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mergeActiveTaskHistory, mergeCompletedTaskHistory } from "../../src/application/task-history.mjs";
import { createInterstreamMessage } from "../../src/domain/interstream-message.mjs";
import { fitTaskHistoryPayload } from "../../src/domain/response-budget.mjs";
import { messageWithTaskReferences } from "../../src/domain/task-board-task.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { createDesktopSnapshotFactory } from "../../src/interfaces/desktop/desktop-snapshot.mjs";
import { createDesktopTaskHistoryFactory } from "../../src/interfaces/desktop/desktop-task-history.mjs";
import { DesktopTaskService } from "../../src/interfaces/desktop/desktop-task-service.mjs";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const author = "Служебное · Agent HUB - Arch (Sol)";
const completedAt = "2026-12-22T08:00:00.000Z";

for (const provider of ["opencode", "codex"]) {
  test(`${provider} Dashboard Start paints one service card live and after addressed reload`, { timeout: 35_000 }, async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-dashboard-start-"));
    const store = new LocalTaskSyncStore({ filePath: path.join(dataDir, "tasks.json") });
    let browser;
    try {
      await store.load();
      const initial = snapshot();
      const task = initial.tasks[0];
      Object.assign(task, { provider, projectRoot: dataDir });
      initial.selected.provider = provider;
      const { threadId, streamId } = task;
      const identity = { provider, threadId, turnId: "start-turn" };
      const origin = {
        workspaceId: "workspace-1", workspaceName: "Agent HUB", streamId: "stream-arch",
        streamName: "Arch", provider: "codex", model: "gpt-6.2-sol", sourceThreadId: "arch-thread", requestId: "start-request",
      };
      const clientUserMessageId = `mcp:${origin.requestId}`;
      const reference = { kind: "task", taskId: "attached-task", taskNumber: "HUB-1",
        title: "Example", intent: "start", workflowStatus: "new" };
      const request = provider === "codex" ? "Review the implementation." : "";
      const text = messageWithTaskReferences(request, [reference]);
      const prompt = createInterstreamMessage({ ...origin, text });
      const receipts = {
        forCommand: id => id === clientUserMessageId
          ? { provider, threadId, clientUserMessageId, result: { turnId: identity.turnId, runId: "start-run",
            origin, displayText: "Task: Example", attachments: [], steered: false } }
          : null,
        forMessage: key => key.provider === provider && key.threadId === threadId
          ? receipts.forCommand(key.clientUserMessageId) : null,
      };
      const { desktopRunSnapshot } = createDesktopSnapshotFactory({
        receipts, runs: { titleFor: () => "Example" },
        context: { latestUsage: () => null, compactionFor: () => null, isCompacting: () => false },
      });
      const run = { ...identity, id: "start-run", status: "running",
        promptPreview: prompt, messageAttachments: [reference], startedAt: completedAt };
      const startUser = { role: "user", itemId: "start-user", clientUserMessageId, text, origin };
      const literal = { role: "user", itemId: "literal-user", clientUserMessageId: "manual", text: prompt };
      const projectRun = value => ({ ...desktopRunSnapshot(value, { operationKind: "user-turn" }), projectionState: "active" });
      Object.assign(task, { running: true, run: projectRun(run) });
      let currentSnapshot = initial;
      const history = createDesktopTaskHistoryFactory({
        selection: { activeProvider: () => provider, threadId: () => threadId, chatId: () => null },
        catalog: { entries: () => initial.tasks },
        historyReader: { readPage: (keys, opts) => store.historyPage(keys, opts), readTurn: key => store.historyTurn(key) },
        historyMerger: { mergeActive: mergeActiveTaskHistory, mergeCompleted: mergeCompletedTaskHistory },
        receipts, runs: { forTask: () => null }, responseBudget: { fit: fitTaskHistoryPayload },
      });
      const service = new DesktopTaskService({
        catalog: () => initial.tasks, refreshCatalog: async () => initial.tasks,
        snapshot: async () => currentSnapshot, activateBinding: async () => ({ changed: true }),
        currentThread: () => task, threadsForStream: () => [task], taskHistory: history,
        readTurn: key => {
          const turn = store.historyTurn(key);
          return turn && { taskThreadId: threadId, prompt: turn.prompt, body: turn.answer, completedAt, status: "completed" };
        },
        dispatchCommand: (_name, params) => service.select(params),
        commandTaskTarget: value => value, samePath: (left, right) => left === right, chatId: () => null,
      });

      browser = await launchBrowser();
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.setDefaultTimeout(7_000);
      await page.addInitScript(() => {
        const sample = () => {
          const rows = [...document.querySelectorAll('[data-turn-id="start-turn"][data-role="user"]')]
            .filter(row => row.getClientRects().length);
          if (!rows.length) return requestAnimationFrame(sample);
          window.firstStartFrame = rows.map(row => ({
            author: row.querySelector(".msg-author")?.textContent,
            body: row.querySelector(".msg-body")?.textContent,
            cards: [...row.querySelectorAll(".attachment-task-reference")].filter(card => card.getClientRects().length).length,
          }));
        };
        requestAnimationFrame(sample);
      });
      const diagnostics = await openFixture(page, {
        surface: "browser", localWeb: true, fixtureSnapshot: initial, initialHash: "#/chat/stream/stream-a",
        beforeNavigation: () => page.route("**/api/control", async route => {
          const { action, params } = route.request().postDataJSON();
          if (!["open-turn", "task-history"].includes(action)) return route.fallback();
          const result = await (action === "open-turn" ? service.openTurn(params) : history(params));
          await route.fulfill({ json: { ok: true, result } });
        }),
      });
      const checkFirstFrame = async () => {
        await page.waitForFunction(() => window.firstStartFrame);
        const [first, ...duplicates] = await page.evaluate(() => window.firstStartFrame);
        assert.deepEqual({
          author: first.author,
          cards: first.cards,
          raw: /agent-hub-stream-message|My request|Attached Agent Hub Tasks/u.test(first.body),
        }, { author, cards: 1, raw: false });
        assert.equal(first.body.trim(), request);
        assert.deepEqual(duplicates, []);
      };
      await checkFirstFrame();

      const publish = async value => {
        const received = page.waitForResponse(async response => (
          new URL(response.url()).pathname === "/api/snapshot" && (await response.json()).version === value.version
        ));
        currentSnapshot = value;
        await Promise.all([received, page.evaluate(next => {
          window.__agentHubFixture.snapshot = next;
          localStorage.setItem("fixture:snapshot", JSON.stringify(next));
          document.querySelector("[data-provider-connection-retry]").click();
        }, value)]);
      };
      const enriched = structuredClone(initial);
      enriched.version = "enriched-start";
      enriched.tasks[0].run = projectRun({ ...run, clientUserMessageId, messageOrigin: origin, userMessages: [startUser] });
      await publish(enriched);
      const start = page.locator('[data-turn-id="start-turn"][data-role="user"]');
      await start.and(page.locator('[data-item-id="start-user"]')).waitFor();
      assert.equal(await start.count(), 1);
      assert.equal(await start.locator(".msg-author").textContent(), author);
      assert.equal(await start.locator(".attachment-task-reference").count(), 1);

      const cleanRoot = { ...startUser, text: request, attachments: [reference], turnUserSlot: "root" };
      await store.recordHistory(task, [{ id: identity.turnId, prompt, completedAt, completed: true,
        answer: "Ready", messages: [cleanRoot] },
      { id: "literal-turn", prompt, completedAt, completed: true, answer: "Ready", messages: [literal] }]);
      const idle = structuredClone(initial);
      idle.version = "completed-start";
      Object.assign(idle.tasks[0], { run: null, running: false });
      await publish(idle);
      const address = `#/chat/${provider}/${threadId}/turn/${threadId}/${identity.turnId}`;
      const opened = page.waitForResponse(response => response.request().method() === "POST"
        && new URL(response.url()).pathname === "/api/control"
        && response.request().postDataJSON()?.action === "open-turn");
      const [response] = await Promise.all([opened, page.evaluate(hash => { location.hash = hash; }, address)]);
      const { result } = await response.json();
      const addressed = result.history.focusedItem.messages.filter(message => message.role === "user");
      assert.deepEqual(addressed.map(({ clientUserMessageId: id, text: body, attachments }) => (
        { id, body, tasks: attachments.map(attachment => attachment.taskId) }
      )), [{ id: clientUserMessageId, body: request, tasks: ["attached-task"] }]);
      await start.locator(".attachment-task-reference").waitFor();
      await page.reload();
      await checkFirstFrame();
      assert.equal(await start.count(), 1);
      assert.equal(await start.locator(".msg-author").textContent(), author);
      const manual = page.locator('[data-item-id="literal-user"]');
      assert.equal(await manual.locator(".msg-author").textContent(), "Вы");
      assert.match(await manual.locator(".msg-body").textContent(), /agent-hub-stream-message/u);
      assert.equal(await manual.locator(".attachment-task-reference").count(), 0);
      assert.equal(store.historyTurn(identity).prompt, prompt);
      assert.deepEqual(diagnostics, []);
    } finally {
      await browser?.close();
      store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
}
