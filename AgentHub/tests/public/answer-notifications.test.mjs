import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("ready-answer summaries catch up unseen revisions from addressed pages", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await openFixture(page);
  const result = await page.evaluate(async () => {
    const calls = [];
    const notices = [];
    const startedAt = "2026-12-01T10:00:00.000Z";
    const identity = { provider: "codex", threadId: "thread", streamId: "stream" };
    const final = turnId => ({ ...identity, turnId, revision: 1, completedAt: startedAt });
    const queue = [final("first"), final("middle"), final("last")];
    const observe = window.AgentHubAnswerNotifications.create({
      notify: (_kind, _task, key) => notices.push(key),
      finalIdentity: value => value?.turnId,
      questionsForTask: () => [],
      async loadPage(task, after, since) {
        calls.push([task.threadId, after?.turnId ?? null, since]);
        return after ? { answers: queue.slice(2), next: null } : { answers: queue.slice(0, 2), next: queue[1] };
      },
    });
    observe({ generatedAt: startedAt, tasks: [{ ...identity }] });
    const update = { tasks: [{ ...identity, latestFinal: queue[2],
      readyAnswerQueue: { version: "answers.1", count: 3, first: queue[0], tail: queue[2] } }] };
    observe(update);
    await new Promise(resolve => setTimeout(resolve, 0));
    observe(update);
    await new Promise(resolve => setTimeout(resolve, 0));
    return { calls, notices };
  });
  assert.deepEqual(result.calls, [
    ["thread", null, Date.parse("2026-12-01T10:00:00.000Z")],
    ["thread", "middle", Date.parse("2026-12-01T10:00:00.000Z")],
  ]);
  assert.deepEqual(result.notices.sort(), ["first", "last", "middle"]);
});

test("browser denial explains how to restore permission without requesting again", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.permissionRequests = 0;
    window.Notification = class {
      static permission = "default";
      static async requestPermission() {
        window.permissionRequests++;
        if (window.permissionRequests === 2) this.permission = "denied";
        return this.permission;
      }
    };
  });
  const errors = await openFixture(page, { surface: "web", localWeb: true });
  await page.locator('[data-panel-open="settings"]:visible').first().click();
  const section = page.locator("[data-notice-section]");
  const allow = section.getByRole("button", { name: "Разрешить", exact: true });
  const denied = section.getByText(/Заблокировано браузером/);
  assert.equal(await allow.isVisible(), false);
  await section.getByText("Подробно", { exact: true }).press("Enter");
  await allow.click();
  assert.equal(await allow.isEnabled(), true);
  await allow.click();
  await denied.waitFor({ state: "visible" });
  assert.match(await denied.innerText(), /разрешениях сайта.*включи уведомления/iu);
  assert.equal(await allow.isVisible(), false);
  assert.equal(await section.locator('[data-notice-switch="system"]').isChecked(), true);
  await page.evaluate(() => {
    Notification.permission = "granted";
    window.dispatchEvent(new Event("focus"));
  });
  await denied.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.permissionRequests), 2);
  assert.deepEqual(errors, []);
});

test("ready answers notify and play once in the current chat and in the background", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.replyNotices = [];
    window.replySounds = [];
    window.Notification = class {
      static permission = "granted";
      constructor(title, options) { window.replyNotices.push({ title, silent: options.silent }); }
    };
    document.addEventListener("playing", event => {
      if (event.target.matches("[data-answer-notification-sound]")) window.replySounds.push(event.target.currentSrc);
    }, true);
  });
  const initial = snapshot();
  initial.generatedAt = new Date().toISOString();
  const final = (turnId, task) => ({ provider: task.provider, threadId: task.threadId,
    turnId, revision: 1, completedAt: initial.generatedAt });
  initial.tasks[0].latestFinal = final("existing", initial.tasks[0]);
  const errors = await openFixture(page, { surface: "web", fixtureSnapshot: initial, localWeb: true });
  await page.locator("[data-composer-input]").click();
  async function publish() {
    const response = page.waitForResponse(r => new URL(r.url()).pathname === "/api/snapshot");
    await page.evaluate(value => {
      window.__agentHubFixture.snapshot = value;
      document.querySelector("[data-provider-connection-retry]").click();
    }, initial);
    await response;
  }
  for (const [index, turnId] of ["selected", "other"].entries()) {
    if (index) await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const task = initial.tasks[index];
    task.latestFinal = { ...final(turnId, task), ...(index ? { status: "failed" } : {}) };
    task.readyAnswers = [task.latestFinal];
    initial.version = turnId;
    await publish();
    await page.waitForFunction(count => window.replyNotices.length >= count && window.replySounds.length >= count, index + 1);
    await page.waitForFunction(() => document.querySelector("[data-answer-notification-sound]").ended);
  }
  initial.version = "duplicate";
  await publish();
  const result = await page.evaluate(() => ({ notices: window.replyNotices, sounds: window.replySounds }));
  assert.deepEqual(result.notices.map(n => n.title), ["Ответ готов · Workspace - Stream A", "Ошибка хода · Workspace - Stream B"]);
  assert.equal(result.sounds.length, 2);
  assert.ok(result.notices.every(notice => notice.silent));
  assert.ok(result.sounds.every(url => url.endsWith("/sounds/ocean-reply.wav")));
  assert.deepEqual(errors, []);
});

test("legacy sound choices use Ocean and preserve independent sound and system settings", async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    const key = "agentHub.notifications.v1";
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ bank: "prism", volume: 39, sound: false }));
    window.notices = [];
    window.sounds = [];
    window.permissionRequests = 0;
    window.Notification = class {
      static permission = "default";
      static async requestPermission() {
        window.permissionRequests++;
        this.permission = "granted";
        return this.permission;
      }
      constructor(title, options) { window.notices.push([title, options.silent]); }
    };
    HTMLMediaElement.prototype.play = function () {
      window.sounds.push([this.dataset.answerNotificationSound, this.volume]);
      return Promise.resolve();
    };
  });
  const initial = snapshot();
  initial.generatedAt = new Date().toISOString();
  const question = key => ({ key, streamId: "stream-a", kind: "async-user-input", state: "pending",
    questions: [{ id: "q", question: "Продолжить?" }] });
  initial.pendingApprovals = [question("baseline")];
  const errors = await openFixture(page, { surface: "web", fixtureSnapshot: initial, localWeb: true });
  const open = () => page.locator('[data-panel-open="settings"]:visible').first().click();
  const switches = page.locator("[data-notice-switch]");
  const toggle = (key, options) => page.locator(`label:has([data-notice-switch="${key}"]) .switch-track`).click(options);
  const section = page.locator("[data-notice-section]");
  const details = section.getByText("Подробно", { exact: true });
  const volume = section.getByRole("slider");
  const task = initial.tasks[1];
  async function publish(tag) {
    initial.version = tag;
    const painted = page.waitForResponse(r => new URL(r.url()).pathname === "/api/snapshot");
    await page.evaluate(value => {
      window.__agentHubFixture.snapshot = value;
      document.querySelector("[data-provider-connection-retry]").click();
    }, initial);
    await painted;
  }
  function final(id, interstreamOnly) {
    task.latestFinal = { provider: task.provider, threadId: task.threadId, turnId: id,
      revision: 1, completedAt: initial.generatedAt, interstreamOnly };
  }
  await open();
  assert.equal(await section.evaluate(el => el.previousElementSibling.querySelector("h3").textContent), "Потоки");
  assert.equal(await volume.isVisible(), false);
  await details.click();
  assert.deepEqual(await switches.evaluateAll(els => els.map(el => el.checked)), [true, true, true, false, true]);
  assert.equal(await volume.inputValue(), "0");
  assert.equal(await section.getByRole("combobox").count(), 0);
  assert.equal(await section.getByRole("button", { name: /Прослушать/ }).count(), 0);
  const help = section.getByLabel("Что такое системные уведомления");
  const hint = section.getByRole("tooltip");
  await help.hover();
  await hint.waitFor({ state: "visible" });
  assert.match(await hint.innerText(), /рабочем столе.*вкладка Hub в фоне.*VS Code/u);
  const triggerBox = await help.boundingBox();
  const hintBox = await hint.boundingBox();
  assert.ok(hintBox.y >= triggerBox.y + triggerBox.height - 1);
  await page.mouse.move(triggerBox.x + triggerBox.width / 2, hintBox.y + hintBox.height / 2, { steps: 20 });
  assert.equal(await hint.isVisible(), true);
  await volume.hover();
  await hint.waitFor({ state: "hidden" });
  await help.focus();
  await help.press("Enter");
  assert.equal(await help.locator("..").getAttribute("open"), "");
  await help.press("Escape");
  await hint.waitFor({ state: "hidden" });
  assert.equal(await help.evaluate(el => el === document.activeElement), true);
  assert.equal(await help.locator("..").getAttribute("open"), null);
  const allow = section.getByRole("button", { name: "Разрешить", exact: true });
  await toggle("enabled");
  async function checkReadOnly() {
    assert.equal(await details.isVisible(), true);
    assert.equal(await switches.first().isEnabled(), true);
    assert.deepEqual(await switches.evaluateAll(els => els.map(el => el.matches(":disabled"))),
      [false, true, true, true, true]);
    assert.deepEqual(await switches.evaluateAll(els => els.map(el => el.checked)), [false, true, true, false, true]);
    assert.equal(await volume.isVisible(), true);
    assert.equal(await volume.isDisabled(), true);
    assert.equal(await volume.inputValue(), "0");
    assert.equal(await allow.isVisible(), true);
    assert.equal(await allow.isDisabled(), true);
  }
  await checkReadOnly();
  await toggle("reply", { force: true });
  await allow.click({ force: true });
  assert.equal(await page.evaluate(() => window.permissionRequests), 0);
  await checkReadOnly();
  await details.click();
  assert.equal(await volume.isVisible(), false);
  await details.press("Enter");
  await checkReadOnly();
  await page.reload();
  await open();
  await details.click();
  await checkReadOnly();
  await toggle("enabled");
  assert.equal(await volume.inputValue(), "0");
  await volume.focus();
  await volume.press("ArrowRight");
  await allow.click();
  await allow.waitFor({ state: "hidden" });
  initial.pendingApprovals.push(question("new"));
  final("disabled-by-default", true);
  await publish("question-only");
  await page.waitForFunction(() => window.notices.length === 1);
  assert.deepEqual(await page.evaluate(() => window.sounds), [["ocean-question", .01]]);
  await toggle("interstream");
  await toggle("reply");
  await volume.focus();
  await volume.press("Home");
  await volume.press("ArrowRight");
  await toggle("system");
  final("sound-only", true);
  await publish("sound-only");
  await page.waitForFunction(() => window.sounds.length === 2);
  assert.deepEqual(await page.evaluate(() => window.sounds.at(-1)), ["ocean-interstream", .01]);
  assert.equal(await page.evaluate(() => window.notices.length), 1);
  await page.reload();
  await open();
  await details.click();
  assert.deepEqual(await switches.evaluateAll(els => els.map(el => el.checked)), [true, false, true, true, false]);
  await allow.click();
  await toggle("system");
  assert.equal(await volume.inputValue(), "1");
  await volume.focus();
  await volume.press("Home");
  initial.pendingApprovals = [question("baseline")];
  final("visual-only", true);
  await publish("visual-only");
  await page.waitForFunction(() => window.notices.length === 1);
  assert.deepEqual(await page.evaluate(() => window.sounds), []);
  assert.equal(await page.evaluate(() => window.notices[0][1]), true);
  await toggle("enabled");
  initial.pendingApprovals.push(question("master-off"));
  await publish("master-off");
  await page.locator('[data-approval-id="master-off"]').first().waitFor({ state: "attached" });
  await toggle("enabled");
  final("direct-off", false);
  initial.pendingApprovals.push(question("master-on"));
  await publish("master-on");
  await page.waitForFunction(() => window.notices.length >= 2);
  assert.deepEqual(await page.evaluate(() => window.notices.map(n => n[0])), [
    "Межпоточный ответ · Workspace - Stream B", "Вопрос агента · Workspace - Stream A",
  ]);
  assert.deepEqual(errors, []);
});

for (const outcome of ["playing", "timeout"]) {
  test(`muting a pending WAV silences the media and the ${outcome} notification`, async t => {
    const browser = await launchBrowser();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.context().grantPermissions(["notifications"]);
    await page.addInitScript(() => {
      window.observedVolumes = [];
      window.observedNotices = [];
      document.addEventListener("playing", ({ target }) => {
        if (target.matches("[data-answer-notification-sound]")) window.observedVolumes.push(target.volume);
      }, true);
      window.Notification = new Proxy(window.Notification, {
        construct(target, args) {
          const notice = Reflect.construct(target, args);
          window.observedNotices.push([notice.title, notice.silent]);
          return notice;
        },
      });
    });
    const initial = snapshot();
    initial.generatedAt = new Date().toISOString();
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot: initial, localWeb: true });
    await page.locator('[data-panel-open="settings"]:visible').first().click();
    await page.locator("[data-notice-section]").getByText("Подробно", { exact: true }).click();
    const slider = page.locator("[data-notice-volume]");
    await slider.focus();
    const held = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route("**/sounds/ocean-reply.wav", async route => {
      held.resolve();
      await release.promise;
      await route.fallback().catch(() => {});
    });
    try {
      const task = initial.tasks[0];
      task.latestFinal = { provider: task.provider, threadId: task.threadId, turnId: "pending",
        revision: 1, completedAt: initial.generatedAt };
      initial.version = "pending-reply";
      await page.evaluate(value => {
        window.__agentHubFixture.snapshot = value;
        document.querySelector("[data-provider-connection-retry]").click();
      }, initial);
      await Promise.race([held.promise, new Promise((_, reject) => {
        setTimeout(() => reject(new Error("Missing WAV request")), 5000).unref();
      })]);
      await slider.press("Home");
      assert.equal(await slider.inputValue(), "0");
      assert.deepEqual(await page.evaluate(() => window.observedNotices), []);
      if (outcome === "playing") release.resolve();
      await page.waitForFunction(() => window.observedNotices.length > 0);
      assert.deepEqual(await page.evaluate(() => window.observedNotices), [["Ответ готов · Workspace - Stream A", true]]);
      assert.deepEqual(await page.evaluate(() => window.observedVolumes), outcome === "playing" ? [0] : []);
      assert.deepEqual(errors, []);
    } finally {
      release.resolve();
    }
  });
}

for (const outcome of ["denied", "deferred"]) {
  test(`system notification keeps its sound when WAV playback is ${outcome}`, async t => {
    const browser = await launchBrowser();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.addInitScript(outcome => {
      window.replyNotices = [];
      window.playAttempts = 0;
      Object.defineProperty(navigator, "userActivation", { value: { hasBeenActive: false } });
      window.Notification = class {
        static permission = "granted";
        constructor(title, options) { window.replyNotices.push(options.silent); }
      };
      HTMLMediaElement.prototype.play = () => {
        window.playAttempts++;
        return outcome === "denied" ? Promise.reject(new DOMException("Blocked", "NotAllowedError")) : new Promise(() => {});
      };
    }, outcome);
    const initial = snapshot();
    initial.generatedAt = new Date().toISOString();
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot: initial, localWeb: true });
    const task = initial.tasks[0];
    task.latestFinal = { provider: task.provider, threadId: task.threadId, turnId: "reply",
      revision: 1, completedAt: initial.generatedAt };
    initial.version = "new-reply";
    await page.evaluate(value => {
      window.__agentHubFixture.snapshot = value;
      document.querySelector("[data-provider-connection-retry]").click();
    }, initial);
    await page.waitForFunction(() => window.replyNotices.length > 0);
    assert.deepEqual(await page.evaluate(() => [window.playAttempts, window.replyNotices]), [1, [false]]);
    assert.deepEqual(errors, []);
  });
}
