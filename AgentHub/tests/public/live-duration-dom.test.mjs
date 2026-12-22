import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, setSelectedTask } from "./composer-production.fixture.mjs";

const epoch = Date.UTC(2026, 11, 22, 7, 20, 20);

async function clockFixture(page) {
  await page.addInitScript(initial => {
    let now = initial;
    let hidden = false;
    let collect = false;
    let counts;
    const timers = new Map();
    const resets = () => ({ ticks: 0, documentScans: 0, cardWrites: 0,
      turnWrites: 0, turnVisibilityWrites: 0, headerClockWrites: 0, headerIdentityWrites: 0, activityRenders: 0 });
    Date.now = () => now;
    Object.defineProperties(document, {
      hidden: { get: () => hidden },
      visibilityState: { get: () => hidden ? "hidden" : "visible" },
    });
    const start = window.setInterval.bind(window);
    const stop = window.clearInterval.bind(window);
    window.setInterval = (fn, delay, ...args) => {
      if (fn.name !== "refreshTaskDurations") return start(fn, delay, ...args);
      const id = start(() => {}, delay);
      timers.set(id, fn);
      return id;
    };
    window.clearInterval = id => {
      timers.delete(id);
      stop(id);
    };
    const scan = document.querySelectorAll.bind(document);
    document.querySelectorAll = selector => {
      if (collect && /task-started-at|live-turn-duration/u.test(selector)) counts.documentScans++;
      return scan(selector);
    };
    const countSetter = (prototype, name, report) => {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
      Object.defineProperty(prototype, name, { ...descriptor, set(value) {
        if (collect && this instanceof HTMLElement) report(this);
        descriptor.set.call(this, value);
      } });
    };
    countSetter(Node.prototype, "textContent", node => {
      if (node.matches(".task-time[data-task-started-at]")) counts.cardWrites++;
      if (node.matches("[data-live-turn-duration]")) counts.turnWrites++;
      if (node.matches("[data-provider-connection-label]")) counts.headerClockWrites++;
      if (node.matches("[data-stream-header-workspace], [data-stream-header-name]")) counts.headerIdentityWrites++;
      if (node.matches("[data-activity-stream-heading]")) counts.activityRenders++;
    });
    countSetter(HTMLElement.prototype, "hidden", node => {
      if (node.matches("[data-live-turn-duration]")) counts.turnVisibilityWrites++;
    });
    window.durationProbe = {
      sample(time, action = "tick") {
        now = time;
        counts = resets();
        collect = true;
        try {
          if (action === "tick") for (const tick of timers.values()) {
            counts.ticks++;
            tick();
          }
          else {
            hidden = action === "hide";
            document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
          }
        } finally {
          collect = false;
        }
        return counts;
      },
    };
  }, epoch);
  assert.deepEqual(await openFixture(page), []);
}

function sample(page, at, action) {
  return page.evaluate(({ at, action }) => window.durationProbe.sample(at, action), { at, action });
}

test("live clocks update only visible projections and resume from their original starts", { timeout: 30000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    await clockFixture(page);
    await page.evaluate(now => {
      const binding = suffix => ({ id: `stream-${suffix}`, provider: "codex", threadId: `thread-${suffix}`,
        streamId: `stream-${suffix}`, streamName: `Stream ${suffix.toUpperCase()}`,
        title: `Thread ${suffix.toUpperCase()}`, workspaceId: "workspace-1", workspaceName: "Workspace" });
      const active = (suffix, age) => {
        const start = now - age * 1000;
        return { ...binding(suffix), running: true, status: "running",
          startedAt: new Date(start).toISOString(), selected: suffix === "a",
          providerStart: { requestedAt: start, acceptedAt: start, turnId: `turn-${suffix}`,
            state: "accepted-awaiting-first-event" } };
      };
      window.durationTasks = [active("a", 10), active("b", 30)];
      window.AgentHub.setTasks(window.durationTasks);
      window.AgentHub.setConnection("online");
      for (const task of window.durationTasks) window.AgentHub.setLive(task.id, {
        provider: task.provider, threadId: task.threadId, turnId: task.providerStart.turnId,
        turnStartedAt: task.startedAt, text: `Live ${task.id}`,
      });
    }, epoch);
    const turn = page.locator("[data-chat-live] [data-live-turn-duration]");
    const activeCard = page.locator("[data-activity-task-id='stream-a'] [data-task-started-at]");
    const otherCard = page.locator("[data-activity-task-id='stream-b'] [data-task-started-at]");
    const name = page.locator("[data-stream-header-name]");
    const link = page.locator("[data-provider-connection-label]");
    await turn.waitFor({ state: "visible" });
    await activeCard.waitFor({ state: "visible" });
    await sample(page, epoch);
    // Both cards stay in the DOM. Hide B with real CSS so its observer must retire it.
    await otherCard.evaluate(node => { node.closest("[data-activity-task-id]").style.display = "none"; });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const otherBefore = await otherCard.textContent();
    const visible = await sample(page, epoch + 1_000);
    const unchanged = await sample(page, epoch + 1_000);
    const visibleClock = await activeCard.textContent();
    const visibleHeader = await link.textContent();
    const hiddenCard = await otherCard.textContent();
    const hiddenEntry = await sample(page, epoch + 2_000, "hide");
    const hidden = await sample(page, epoch + 21_000);
    const hiddenClock = await activeCard.textContent();
    const hiddenHeader = await link.textContent();
    const resumed = await sample(page, epoch + 72_000, "show");
    const resumedClock = await activeCard.textContent();
    const resumedTurn = await turn.textContent();
    const resumedHeader = await link.textContent();

    console.log(JSON.stringify({ visible, unchanged, hiddenEntry, hidden, resumed, otherBefore, hiddenCard,
      visibleClock, hiddenClock, resumedClock, visibleHeader, hiddenHeader, resumedHeader, resumedTurn }));
    assert.deepEqual(visible, { ticks: 1, documentScans: 0, cardWrites: 1, turnWrites: 0,
      turnVisibilityWrites: 0, headerClockWrites: 1, headerIdentityWrites: 0, activityRenders: 0 });
    assert.deepEqual(unchanged, { ...visible, cardWrites: 0, headerClockWrites: 0 });
    assert.equal(hiddenCard, otherBefore);
    assert.ok(Object.values(hidden).every(count => count === 0));
    assert.equal(hiddenClock, visibleClock);
    assert.equal(hiddenHeader, visibleHeader);
    assert.equal(resumedClock, "1м 22с");
    assert.equal(resumedTurn, "1 мин");
    assert.equal(resumedHeader, "1:22");
    assert.equal(resumed.activityRenders, 1);
    assert.equal((await sample(page, epoch + 72_000)).activityRenders, 0);

    await sample(page, epoch + 72_000, "hide");
    await setSelectedTask(page, "stream-b");
    assert.equal(await name.textContent(), "Stream B");
    assert.equal(await link.textContent(), "1:42");
    assert.equal(await turn.textContent(), "1 мин");
    await page.evaluate(() => {
      window.AgentHub.setLive("stream-b", null);
      window.AgentHub.setTasks(window.durationTasks.map(task => task.id === "stream-b"
        ? { ...task, selected: true, running: false, status: "ready", providerStart: null }
        : { ...task, selected: false }));
    });
    await turn.waitFor({ state: "hidden" });
    assert.equal(await otherCard.count(), 0);
    await sample(page, epoch + 72_000, "show");
    const finished = await sample(page, epoch + 73_000);
    assert.equal(finished.turnWrites, 0);
    assert.equal(finished.headerClockWrites, 0);
  } finally {
    await browser.close();
  }
});

test("a live clock follows the replaced preview and does not rebuild provider history", { timeout: 30000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    page.setDefaultTimeout(5_000);
    await page.addInitScript(() => localStorage.setItem("agent-hub:workspace-open-streams:v3:vscode", JSON.stringify([{
      workspaceId: "workspace-1", streamIds: ["stream-a", "stream-b"], activeStreamId: "stream-a",
    }])));
    await clockFixture(page);
    await page.evaluate(now => {
      const task = window.__agentHubFixture.snapshot.tasks[0];
      window.AgentHub.setTasks([{ ...task, id: "stream-a", running: true, status: "running", selected: true,
        startedAt: new Date(now - 10_000).toISOString(),
        providerStart: { requestedAt: now - 10_000, turnId: "turn-a", state: "requesting" },
      }, { ...window.__agentHubFixture.snapshot.tasks[1], id: "stream-b", selected: false }]);
      window.AgentHub.setConnection("online");
      window.AgentHub.setLive("stream-b", {
        provider: "codex", threadId: "thread-b", turnId: "turn-b", text: "First preview",
        turnStartedAt: new Date(now - 59_000).toISOString(),
      });
    }, epoch);
    const preview = page.locator(".stream-chat-preview[data-stream-chat-task-id='stream-b']");
    const clock = preview.locator("[data-live-turn-duration]");
    await clock.waitFor({ state: "visible" });
    await clock.evaluate(node => { window.oldPreviewClock = node; });
    await page.evaluate(now => window.AgentHub.setLive("stream-b", {
      provider: "codex", threadId: "thread-b", turnId: "turn-b", text: "Replaced preview",
      turnStartedAt: new Date(now - 59_000).toISOString(),
    }), epoch);
    await preview.getByText("Replaced preview").waitFor();
    await page.locator("[data-provider-connection-quality]").click();
    const timeline = page.locator("[data-provider-turn-timeline]");
    await timeline.locator("li").first().waitFor();
    await timeline.evaluate(node => { window.oldTimelineItem = node.firstElementChild; });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await sample(page, epoch + 1_000);
    assert.equal(await timeline.evaluate(node => node.firstElementChild === window.oldTimelineItem), true);
    assert.equal(await clock.textContent(), "1 мин");
    assert.equal(await page.evaluate(() => window.oldPreviewClock.isConnected), false);
    assert.equal(await page.evaluate(() => window.oldPreviewClock.textContent), "<1 мин");
  } finally {
    await browser.close();
  }
});

test("provider overlays keep the stall summary current on a completed selected turn", { timeout: 30000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
    await clockFixture(page);
    await page.evaluate(now => {
      const [a, b] = window.__agentHubFixture.snapshot.tasks;
      window.AgentHub.setTasks([
        { ...a, id: "stream-a", provider: "codex", running: false, status: "ready", selected: true,
          providerStart: { turnId: "completed", state: "completed", phase: "completed",
            requestedAt: now - 60_000, acceptedAt: now - 59_000,
            firstEventAt: now - 58_000, completedAtMs: now - 50_000 } },
        { ...b, id: "stream-b", provider: "codex", running: true, status: "running", selected: false,
          startedAt: new Date(now - 125_000).toISOString(),
          providerStart: { turnId: "running", state: "working", phase: "working",
            requestedAt: now - 125_000, acceptedAt: now - 124_000,
            firstEventAt: now - 123_000, lastEventAtMs: now - 119_000 } },
      ]);
      window.AgentHub.setConnection("online");
    }, epoch);
    const indicator = page.locator("[data-provider-connection-quality]");
    const tooltip = page.locator("[data-provider-turn-tooltip]");
    const metrics = page.locator("[data-provider-turn-metrics]");
    const stall = /Зависание: 1 из 1 активных потоков/u;
    await indicator.hover();
    await tooltip.waitFor({ state: "visible" });
    assert.match(await tooltip.textContent(), /предыдущий ход/u);
    assert.doesNotMatch(await tooltip.textContent(), stall);
    const visible = await sample(page, epoch + 2_000);
    assert.match(await tooltip.textContent(), stall);
    assert.equal(visible.documentScans, 0);
    assert.equal(visible.headerClockWrites, 0);
    assert.equal(visible.activityRenders, 0);

    // Rewind the controlled clock to cross the same boundary in the open dialog.
    await sample(page, epoch);
    await indicator.click();
    await metrics.waitFor({ state: "visible" });
    assert.doesNotMatch(await metrics.textContent(), stall);
    const timeline = page.locator("[data-provider-turn-timeline]");
    await timeline.evaluate(node => { window.oldTimelineItem = node.firstElementChild; });
    await sample(page, epoch, "hide");
    const hidden = await sample(page, epoch + 2_000);
    assert.ok(Object.values(hidden).every(count => count === 0));
    assert.doesNotMatch(await metrics.textContent(), stall);
    const resumed = await sample(page, epoch + 2_000, "show");
    assert.match(await metrics.textContent(), stall);
    assert.equal(resumed.documentScans, 0);
    assert.equal(resumed.headerClockWrites, 0);
    assert.equal(resumed.activityRenders, 0);
    assert.equal(await timeline.evaluate(node => node.firstElementChild === window.oldTimelineItem), true);
    console.log(JSON.stringify({ providerStall: { visible, hidden, resumed } }));
  } finally {
    await browser.close();
  }
});
