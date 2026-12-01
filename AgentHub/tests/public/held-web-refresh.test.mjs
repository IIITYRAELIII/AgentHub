import assert from 'node:assert/strict';
import test from 'node:test';
import { launchBrowser, openFixture, snapshot, submit } from './composer-production.fixture.mjs';

test('accepted Web send reads ready content while its earlier snapshot is held', { timeout: 30000 }, async () => {
  const browser = await launchBrowser();
  const releaseSnapshot = Promise.withResolvers();
  const snapshotHeld = Promise.withResolvers();
  const stale = snapshot();
  const text = 'New exact command during a snapshot';
  const answer = 'Ready while the earlier snapshot is held';
  let heldRequest;
  let fresh;
  let sendCount = 0;
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = await openFixture(page, { surface: 'web', localWeb: true, fixtureSnapshot: stale });
    await page.route(/\/api\/(snapshot|control)(?:\?|$)/u, async route => {
      const request = route.request();
      const body = request.method() === 'POST' ? request.postDataJSON() : null;
      const action = body?.action ?? 'snapshot';
      if (action === 'snapshot') {
        if (!heldRequest) {
          heldRequest = request;
          snapshotHeld.resolve();
          await releaseSnapshot.promise;
          await route.fulfill({ json: stale }).catch(() => {});
        } else if (fresh) {
          await route.fulfill({ json: body ? { ok: true, result: fresh } : fresh });
        } else {
          await route.fallback();
        }
        return;
      }
      if (action !== 'send-message') {
        await route.fallback();
        return;
      }
      sendCount++;
      const { clientUserMessageId, streamId, threadId, provider } = body.params;
      const identity = { streamId, threadId, provider };
      const turnId = 'ready-turn-during-held-snapshot';
      const completedAt = new Date().toISOString();
      const receipt = { ...identity, clientUserMessageId, accepted: true, providerAccepted: true,
        turnId, completed: true, displayText: text, submittedAt: completedAt, startedAt: completedAt, completedAt };
      fresh = snapshot([receipt]);
      Object.assign(fresh.tasks[0], { lastAnswer: answer, lastAnswerAt: completedAt, lastAnswerTurnId: turnId,
        lastAnswerRevision: 1, latestFinal: { ...identity, turnId, revision: 1, completedAt } });
      await route.fulfill({ json: { ok: true, receiptId: body.commandId, result: {
        ...identity, clientUserMessageId, accepted: true, providerAccepted: false,
      } } });
    });
    await page.locator('[data-provider-connection-retry]').evaluate(button => button.click());
    await snapshotHeld.promise;
    const cancelled = page.waitForEvent('requestfailed', { predicate: request => request === heldRequest, timeout: 10000 });
    const cancellation = cancelled.then(() => true, () => false);
    await submit(page, { text });
    const reply = page.getByText(answer, { exact: true });
    await reply.waitFor({ state: 'visible', timeout: 8000 });
    assert.ok(await cancellation, 'the earlier HTTP read was retired by the accepted send');
    releaseSnapshot.resolve();
    assert.equal(await reply.count(), 1);
    assert.equal(await page.getByText(text, { exact: true }).count(), 1);
    assert.equal(sendCount, 1);
    assert.deepEqual(errors, []);
  } finally {
    releaseSnapshot.resolve();
    await browser.close();
  }
});
