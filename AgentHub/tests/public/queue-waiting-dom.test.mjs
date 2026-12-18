import assert from "node:assert/strict";
import test from "node:test";
import {
  applyFixtureSnapshot, launchBrowser, openFixture, setSelectedTask, snapshot,
} from "./composer-production.fixture.mjs";

const binding = { provider: "codex", threadId: "thread-a", streamId: "stream-a" };
const report = 'See [HUB-1](agent-hub://task/11111111-1111-4111-8111-111111111111 "Task")'
  + ' and [report.md](</D:/Fixture/report.md:12>) for `abc123`.';
const attachments = [1, 2].map((number) => ({
  id: `file-${number}`, name: `image-${number}.png`, type: "image/png", kind: "image",
}));
const first = {
  ...binding, id: "queue-report", clientUserMessageId: "report", text: report,
  state: "paused", manualPaused: false, waitReason: "provider-thread-active",
  queueOrder: 1, createdAt: "2026-09-04T08:01:00Z",
};
const second = {
  ...binding, id: "queue-follower", clientUserMessageId: "follower", text: "Two screenshots",
  state: "queued", conflictKind: "queue-backlog", clientProjectionIntent: "conversation",
  queueOrder: 2, createdAt: "2026-09-04T08:01:01Z", attachments,
};
const intake = {
  ...binding, id: second.id, clientUserMessageId: second.clientUserMessageId,
  queued: true, deferred: true, accepted: true, providerAccepted: false,
  reason: "message-intake", clientProjectionIntent: "conversation",
};

test("mobile chat keeps the exact queue visible until each command is accepted", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(7_000);
  const initial = { ...snapshot([intake]), deferredInputs: [second, first] };
  await openFixture(page, { fixtureSnapshot: initial });
  await setSelectedTask(page, "stream-a");
  await page.locator('[data-mobile-button="chat"]:visible').click();

  const queue = page.locator(".queue-item:visible");
  await queue.first().waitFor();
  assert.deepEqual(await queue.evaluateAll(rows => rows.map(row => row.dataset.queueId)), [first.id, second.id]);
  const auto = queue.filter({ hasText: "abc123" });
  assert.equal(await auto.locator('a[data-agent-hub-task-reference]').textContent(), "HUB-1");
  assert.equal(await auto.locator('a[data-agent-hub-local-link]').textContent(), "report.md");
  assert.equal(await auto.locator("code").textContent(), "abc123");
  assert.match(await page.locator(".queue-head:visible").textContent(), /В очереди: 2/u);
  assert.equal(await auto.getByRole("button", { name: "Проверить снова" }).count(), 1);
  const follower = queue.filter({ hasText: "Two screenshots" });
  assert.equal(await follower.getByRole("button", { name: "Изменить" }).count(), 1);
  assert.equal(await follower.getByRole("button", { name: "Отменить" }).count(), 1);
  assert.equal(await page.locator(".msg-body").filter({ hasText: "Two screenshots" }).count(), 0);

  await page.reload();
  await setSelectedTask(page, "stream-a");
  await page.locator('[data-mobile-button="chat"]:visible').click();
  await queue.first().waitFor();
  assert.deepEqual(await queue.evaluateAll(rows => rows.map(row => row.dataset.queueId)), [first.id, second.id]);

  await applyFixtureSnapshot(page, {
    ...initial, version: "manual-pause", deferredInputs: [{ ...first, manualPaused: true }, second],
  });
  await auto.getByRole("button", { name: "Продолжить" }).waitFor();
  assert.match(await auto.locator(".queue-status").textContent(), /на паузе/u);

  const providerAccepted = (item) => ({
    ...binding, id: item.id, clientUserMessageId: item.clientUserMessageId,
    providerAccepted: true, accepted: true, displayText: item.text, attachments: item.attachments,
    runId: `run-${item.id}`, turnId: `turn-${item.id}`,
  });
  await applyFixtureSnapshot(page, {
    ...initial, version: "report-accepted", messageReceipts: [providerAccepted(first), intake],
    deferredInputs: [first, second],
  });
  await page.locator(".msg-body").filter({ hasText: "abc123" }).waitFor();
  assert.deepEqual(await queue.evaluateAll(rows => rows.map(row => row.dataset.queueId)), [second.id]);

  await applyFixtureSnapshot(page, {
    ...initial, version: "follower-accepted", messageReceipts: [providerAccepted(first), providerAccepted(second)],
    deferredInputs: [second],
  });
  const delivered = page.locator(".msg-body").filter({ hasText: "Two screenshots" });
  await delivered.waitFor();
  assert.equal(await delivered.count(), 1);
  assert.equal(await queue.count(), 0);

  await page.evaluate(({ binding, turns }) => {
    window.__agentHubFixture.history = {
      ...binding, items: turns, start: 0, end: 2, total: 2, messageTotal: 2,
      nextBefore: null, version: "accepted-history",
    };
  }, {
    binding,
    turns: [first, second].map((item) => ({
      ...binding, id: providerAccepted(item).turnId, completed: true, terminalRevision: 1,
      messages: [{
        role: "user", itemId: `history-${item.id}`, clientUserMessageId: item.clientUserMessageId,
        text: item.text, time: item.createdAt, attachments: item.attachments,
      }],
    })),
  });
  await setSelectedTask(page, "stream-b");
  await setSelectedTask(page, "stream-a");
  await page.locator('[data-item-id="history-queue-follower"]').waitFor();
  assert.equal(await page.locator(".msg-body").filter({ hasText: "abc123" }).count(), 1);
  assert.equal(await delivered.count(), 1);
  assert.equal(await queue.count(), 0);
  for (const attachment of attachments) {
    assert.equal(await delivered.locator("..").getByRole("button", { name: attachment.name, exact: false }).count(), 1);
  }
});

test("message actions keep accessible names and use icons on mobile only", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const width of [390, 1280]) {
    const mobile = width === 390;
    const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(7_000);
    const initial = snapshot();
    initial.settings.quickMessages = {
      global: [{ id: "quick-fixture", title: "Быстрая команда", text: "Synthetic command" }],
    };
    await openFixture(page, { fixtureSnapshot: initial });
    await setSelectedTask(page, "stream-a");
    if (mobile) await page.locator('[data-mobile-button="chat"]:visible').click();
    await page.evaluate(({ binding, report }) => {
      window.AgentHub.setMessages("stream-a", [
        { ...binding, id: "own", itemId: "own", turnId: "turn", role: "user", text: report,
          pinEligible: true, messageKey: "own", time: "2026-09-04T08:01:00Z" },
        { ...binding, id: "answer", itemId: "answer", turnId: "turn", role: "agent", text: "Synthetic answer",
          pinEligible: true, messageKey: "answer", time: "2026-09-04T08:01:01Z" },
      ]);
    }, { binding, report });
    const actions = page.locator(".msg-actions");
    for (const action of ["Копировать", "Закрепить", "Редактировать", "Повторить"]) {
      const button = actions.getByRole("button", { name: `${action} сообщение`, exact: true }).first();
      assert.equal(await button.locator("svg").isVisible(), true, action);
      assert.equal(await button.locator("span").isVisible(), !mobile, action);
      if (mobile) {
        const area = await button.boundingBox();
        assert.ok(area.width >= 44 && area.height >= 44, action);
      }
    }
    const reply = actions.getByRole("button", { name: "Ответить на сообщение", exact: true }).first();
    if (process.env.AGENT_HUB_TEST_REQUIRE_REPLY === "1" || await reply.count()) {
      assert.equal(await reply.locator("svg").isVisible(), true);
      assert.equal(await reply.locator("span").isVisible(), !mobile);
      if (mobile) {
        const area = await reply.boundingBox();
        assert.ok(area.width >= 44 && area.height >= 44);
      }
    }
    assert.equal(await page.getByRole("button", { name: /Быстрая команда/u }).locator(".composer-quick-message-label").isVisible(), true);
    const edit = actions.getByRole("button", { name: "Редактировать сообщение" });
    if (mobile) await edit.click();
    else await edit.press("Enter");
    assert.equal(await page.locator("[data-composer-input]").inputValue(), report);
    await page.close();
  }
});
