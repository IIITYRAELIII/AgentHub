import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const stream = '[data-stream-task-id="stream-b"]:visible';
const otherStream = '[data-stream-task-id="stream-a"]:visible';
const selected = '[data-chat-pane][data-stream-chat-task-id="stream-b"]';
const binding = { provider: "codex", threadId: "thread-b", streamId: "stream-b" };
const completedAt = "2026-12-01T09:00:00.000Z";
const turn = index => ({
  id: `turn-${index}`, ...binding, status: "completed", completed: true, terminalRevision: 1, completedAt,
  prompt: `Question ${index}`, answer: `Answer ${index}\n\n${"Repeated visible paragraph.\n\n".repeat(44)}`,
});
const history = (start, end, version) => ({
  ...binding, start, end, total: 30, nextBefore: start || null, version,
  items: Array.from({ length: end - start }, (_, index) => turn(start + index)),
});

function flushTraces(page) {
  return page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const trace = window.AgentHubCommandTrace;
    while (trace.diagnostics().pending || trace.diagnostics().flushing) {
      await trace.flush();
      if (trace.diagnostics().flushing) await new Promise(requestAnimationFrame);
    }
    return window.__focusedTraces.splice(0);
  });
}

for (const reason of ["saved anchor", "unread final", "replacement unread revision", "unread final with a retained tail"]) {
  test(`Stream opens its ${reason} before the ordered selection reply`, { timeout: 20_000 }, async t => {
    const browser = await launchBrowser();
    const gate = Promise.withResolvers();
    const before = snapshot();
    before.openTurnHistoryOnly = true;
    const final = { ...binding, turnId: "turn-4", revision: 1, completedAt };
    const replacement = reason === "replacement unread revision";
    const preloadedUnread = reason === "unread final with a retained tail";
    const destination = preloadedUnread ? '[data-workspace-select="workspace-2"]' : stream;
    if (preloadedUnread) {
      const target = before.workspaces[0].streams.pop();
      before.workspaces.push({ id: "workspace-2", name: "Workspace B", kind: "project", streams: [target] });
      Object.assign(before.tasks[1], { workspaceId: "workspace-2", workspaceName: "Workspace B" });
    }
    if (reason !== "saved anchor") Object.assign(before.tasks[1], {
      unread: true, readyAnswers: [final], latestFinal: { ...final, turnId: "turn-29" },
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5500);
    const calls = [];
    let measured = false;
    let releaseTimer;
    let released = false;
    const staleRead = Promise.withResolvers();
    const staleReply = Promise.withResolvers();
    const originalRead = Promise.withResolvers();
    const originalReply = Promise.withResolvers();
    let holdAnchor = false;
    let preloadTail = false;
    try {
      const errors = await openFixture(page, { surface: "web", fixtureSnapshot: before });
      await page.route(url => url.pathname === "/api/control", async route => {
        const { action, params } = route.request().postDataJSON();
        if (params?.streamId !== "stream-b" || !["select-task", "open-task", "task-history", "open-turn"].includes(action)) {
          return route.fallback();
        }
        const selects = action === "select-task" || action === "open-task" || (action === "open-turn" && !params.historyOnly);
        if (measured) calls.push({ action, selects, params });
        const focusedItem = { ...turn(4), terminalRevision: params.answerRevision };
        const response = action === "open-turn" ? {
          history: { ...history(28, 30, `focused-${params.answerRevision}`), focusedItem },
          focusedTurn: { provider: "codex", taskThreadId: "thread-b", turnThreadId: "thread-b",
            turnId: "turn-4", terminalRevision: params.answerRevision, status: "completed", completedAt,
            answer: focusedItem.answer },
        } : action === "select-task" ? { selectionChanged: true, snapshotDeferred: true }
          : action === "open-task" ? { history: history(28, 30, "latest") }
            : params.before ? history(0, Math.min(12, params.before), "around")
              : measured || preloadTail ? history(28, 30, "latest") : history(0, 12, "initial");
        if (measured && selects) await gate.promise;
        if (replacement && action === "open-turn" && params.answerRevision === 1) {
          originalRead.resolve();
          await originalReply.promise;
        }
        if (holdAnchor && action === "task-history" && params.before) {
          staleRead.resolve();
          await staleReply.promise;
          return route.fulfill({ json: { ok: true, result: response } }).catch(() => {});
        }
        await route.fulfill({ json: { ok: true, result: response } });
      });

      let anchor;
      if (reason === "saved anchor") {
        await page.locator(stream).click();
        await page.locator(`${selected} [data-turn-id="turn-4"][data-role="agent"]`).waitFor();
        const composer = page.locator("[data-composer-input]:visible").first();
        await composer.fill("Draft B stays here");
        await page.locator(`${selected} [data-turn-id="turn-4"][data-role="agent"]`).evaluate(node => {
          const scroll = node.closest("[data-chat-scroll]");
          scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top + 32;
        });
        await page.locator(otherStream).click();
        anchor = await page.evaluate(() => {
          window.emit("history:close", { id: "stream-b" });
          return window.AgentHub.savedChatPosition("stream-b");
        });
        assert.equal(anchor?.turnId, "turn-4");
        assert.ok(Number.isSafeInteger(anchor.historyOrder));
        preloadTail = true;
        await page.evaluate(() => {
          const app = window.AgentHub;
          for (const name of ["setMessages", "setMessagesPreservingScroll"]) {
            const publish = app[name];
            app[name] = function (id, messages, ...rest) {
              if (id === "stream-b" && messages.some(message => message.turnId === "turn-29")) {
                window.__retainedTailTurns = [...new Set(messages.map(message => message.turnId))];
              }
              return publish.call(this, id, messages, ...rest);
            };
          }
          window.emit("workspace:visible-streams", { taskIds: ["stream-a", "stream-b"],
            retainedTaskIds: ["stream-a", "stream-b"] });
        });
        await page.waitForFunction(() => Array.isArray(window.__retainedTailTurns));
        assert.deepEqual(await page.evaluate(() => window.__retainedTailTurns), ["turn-28", "turn-29"]);
      }
      if (preloadedUnread) {
        preloadTail = true;
        await page.evaluate(() => {
          const app = window.AgentHub;
          const publish = app.setMessages.bind(app);
          app.setMessages = (id, messages, ...rest) => {
            if (id === "stream-b" && messages.length) {
              window.__retainedTailTurns = [...new Set(messages.map(message => message.turnId))];
            }
            return publish(id, messages, ...rest);
          };
          window.emit("workspace:visible-streams", { taskIds: ["stream-a", "stream-b"],
            retainedTaskIds: ["stream-a", "stream-b"] });
        });
        await page.waitForFunction(() => Array.isArray(window.__retainedTailTurns));
        assert.deepEqual(await page.evaluate(() => window.__retainedTailTurns), ["turn-28", "turn-29"]);
      }
      await page.evaluate(destinationSelector => {
        window.__focusedTraces = [];
        const fetch = window.fetch;
        window.fetch = function(input, init) {
          if (init?.body && new URL(input, location.href).pathname === "/api/control") {
            const request = JSON.parse(init.body);
            const exactRead = (request.action === "task-history" && request.params?.before)
              || (request.action === "open-turn" && request.params?.historyOnly);
            if (exactRead && request.params?.streamId === "stream-b") {
              window.__focusedDispatch ??= {
                id: request.params.clientTraceId,
                elapsedMs: performance.now() - window.__focusedClickAt,
                mountedTask: document.querySelector("[data-chat-pane]").dataset.streamChatTaskId,
              };
            }
          }
          return fetch.call(this, input, init);
        };
        window.AgentHubCommandTrace.bindReporter(async batch => window.__focusedTraces.push(...batch.events));
        document.addEventListener("click", event => {
          if (event.target.closest(destinationSelector.replace(":visible", ""))) {
            window.__focusedClickAt = performance.now();
            window.__focusedDispatch = null;
          }
        }, { capture: true });
      }, destination);
      await flushTraces(page);
      measured = true;
      if (!replacement) releaseTimer = setTimeout(() => { released = true; gate.resolve(); }, 2000);
      await page.locator(destination).first().click();
      if (replacement) {
        await originalRead.promise;
        const updated = structuredClone(before);
        updated.version = "replacement";
        updated.tasks[1].readyAnswers = [{ ...final, revision: 2 }];
        const catalogStream = updated.workspaces[0].streams[1];
        catalogStream.name = catalogStream.displayName = "Stream B revised";
        await page.evaluate(snapshot => {
          window.__agentHubFixture.snapshot = snapshot;
          window.emit("connection:retry", {});
        }, updated);
        await page.waitForFunction(selected => document.querySelector(`${selected} [data-stream-header-name]`)
          ?.textContent.includes("Stream B revised"), selected);
        originalReply.resolve();
      }
      const painted = await page.waitForFunction(({ selected, anchor, revision }) => {
        const pane = document.querySelector(selected);
        const card = pane && (anchor
          ? pane.querySelector(`[data-message-id="${CSS.escape(anchor.anchor.id)}"]`)
          : pane.querySelector(`[data-role="agent"][data-turn-id="turn-4"][data-terminal-revision="${revision}"]`));
        if (!card?.getClientRects().length) return null;
        const paneRect = card.closest("[data-chat-scroll]").getBoundingClientRect();
        const rect = card.getBoundingClientRect();
        if (rect.bottom <= paneRect.top || rect.top >= paneRect.bottom) return null;
        return { milliseconds: performance.now() - window.__focusedClickAt, offset: rect.top - paneRect.top };
      }, { selected, anchor, revision: replacement ? 2 : 1 });
      const evidence = await painted.jsonValue();
      t.diagnostic(JSON.stringify({ reason, ...evidence, selectionReleased: released,
        actions: calls.map(call => [call.action, call.params.historyOnly ?? null, call.params.before ?? null]) }));
      assert.equal(released, false, "visible exact message must be independent of selection");
      if (anchor) {
        assert.ok(Math.abs(evidence.offset - anchor.anchor.offset) < 3, "restores the exact offset");
        assert.equal(await page.locator("[data-composer-input]:visible").first().inputValue(), "Draft B stays here");
      }
      const spans = await flushTraces(page);
      const selection = calls.find(call => call.selects);
      const read = calls.find(call => !call.selects);
      assert.ok(selection?.params.clientTraceId);
      assert.equal(read?.params.clientTraceId, selection.params.clientTraceId);
      if (anchor || preloadedUnread) {
        const dispatch = await page.evaluate(() => window.__focusedDispatch);
        assert.equal(dispatch?.id, selection.params.clientTraceId);
        t.diagnostic(JSON.stringify({ focusedRequestMs: dispatch.elapsedMs,
          firstVisibleMs: evidence.milliseconds, mountedTask: dispatch.mountedTask }));
        assert.equal(dispatch.mountedTask, "stream-a", "dispatches the exact read before preparing the target chat");
      }
      const matching = spans.filter(span => span.commandId === selection.params.clientTraceId);
      const paint = action => matching.find(span => span.metadata?.action === action && span.outcome === "succeeded");
      const shell = paint("stream-shell-paint");
      const firstPage = paint("history-page-paint");
      assert.ok(shell && firstPage, JSON.stringify(spans.filter(span => [
        "select-task", "stream-open", "stream-shell-paint", "history-page-paint",
      ].includes(span.metadata?.action)).map(span => ({
        id: span.commandId, action: span.metadata.action, outcome: span.outcome, trigger: span.metadata.trigger,
      }))));
      t.diagnostic(JSON.stringify({ traceId: selection.params.clientTraceId,
        clickHandlerMs: paint("stream-open")?.monotonicDurationMs, shellPaintMs: shell.monotonicDurationMs,
        firstPagePaintMs: firstPage.monotonicDurationMs, historyControlMs: paint(read.action)?.monotonicDurationMs }));
      assert.equal(calls.filter(call => call.selects).length, 1);
      if (replacement) {
        const turnReads = calls.filter(call => call.action === "open-turn");
        assert.deepEqual(turnReads.map(call => call.params.answerRevision), [1, 2]);
        assert.ok(turnReads.every(call => call.params.historyOnly && call.params.clientTraceId === selection.params.clientTraceId));
        assert.equal(await page.locator(`${selected} [data-turn-id="turn-4"][data-terminal-revision="1"]`).count(), 0);
      }

      if (anchor) {
        clearTimeout(releaseTimer);
        gate.resolve();
        await page.locator(otherStream).click();
        await page.evaluate(() => window.emit("history:close", { id: "stream-b" }));
        const aborted = page.waitForEvent("requestfailed", {
          predicate: request => request.url().includes("/api/control")
            && request.postDataJSON()?.params?.streamId === "stream-b" && request.postDataJSON()?.params?.before > 0,
        });
        holdAnchor = true;
        await page.locator(stream).click();
        await staleRead.promise;
        await page.locator(otherStream).click();
        await aborted;
        staleReply.resolve();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await page.locator(selected).count(), 0);
        assert.equal(new URL(page.url()).hash, "#/chat/stream/stream-a");
      }
      assert.deepEqual(errors, []);
    } finally {
      clearTimeout(releaseTimer);
      gate.resolve();
      staleReply.resolve();
      originalReply.resolve();
      await browser.close();
    }
  });
}
