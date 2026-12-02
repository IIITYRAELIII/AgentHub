import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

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
    task.latestFinal = final(turnId, task);
    task.readyAnswers = [task.latestFinal];
    initial.version = turnId;
    await publish();
    await page.waitForFunction(count => window.replyNotices.length >= count && window.replySounds.length >= count, index + 1);
    await page.waitForFunction(() => document.querySelector("[data-answer-notification-sound]").ended);
  }
  initial.version = "duplicate";
  await publish();
  const result = await page.evaluate(() => ({ notices: window.replyNotices, sounds: window.replySounds }));
  assert.deepEqual(result.notices.map(n => n.title), ["Ответ готов · Workspace - Stream A", "Ответ готов · Workspace - Stream B"]);
  assert.equal(result.sounds.length, 2);
  assert.ok(result.notices.every(notice => notice.silent));
  assert.ok(result.sounds.every(url => url.endsWith("/reply-ready.wav")));
  assert.deepEqual(errors, []);
});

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
