import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { launchBrowser, openFixture, snapshot, bridgeCalls, submit } from "./composer-production.fixture.mjs";

const webAppRoot = process.env.AGENT_HUB_EDIT_TEST_WEB_APP_ROOT
  ? pathToFileURL(`${process.env.AGENT_HUB_EDIT_TEST_WEB_APP_ROOT.replace(/[\\/]+$/u, "")}/`)
  : new URL("../../assets/web-app/", import.meta.url);
const originalId = "original-edit-command";
const originalItem = "original-queue-item";
const oldReceipt = {
  provider: "codex", threadId: "thread-a", streamId: "stream-a",
  clientUserMessageId: originalId, id: originalItem,
  accepted: false, providerAccepted: false, queued: true,
  deferred: true, pending: false, clientProjectionIntent: "queue",
  displayText: "Original queued text",
};

async function openEditFixture(page) {
  const initial = snapshot([oldReceipt]);
  initial.deferredInputs = [{
    id: originalItem, clientUserMessageId: originalId,
    provider: "codex", threadId: "thread-a", streamId: "stream-a",
    state: "queued", text: oldReceipt.displayText, clientProjectionIntent: "queue",
  }];
  const source = await readFile(new URL("hub-client.js", webAppRoot), "utf8");
  const boundary = source.lastIndexOf("})();");
  // References only: retained legacy client state is seeded in the isolated
  // browser. Production code still owns every projection and DOM transition.
  const hooks = `window.__editQueue = { rememberOutgoing, deliveryPatch,
    optimisticDeferredClientUserMessageIds, deferredIds: () => deferredClientUserMessageIds,
    renderTaskQueue, renderTaskMessages, applySnapshotContent, updateOutgoing,
    snapshot: () => lastSnapshot, outgoingByTask };`;
  const errors = await openFixture(page, { fixtureSnapshot: initial, webAppRoot,
    assetOverrides: { "hub-client.js": source.slice(0, boundary) + hooks + source.slice(boundary) } });
  await page.evaluate(({ originalId, originalItem }) => {
    const prior = window.__fixtureBridge.postMessage.bind(window.__fixtureBridge);
    const fixture = window.__agentHubFixture;
    const respond = (message, result, error = "") => window.dispatchEvent(new MessageEvent("message", {
      data: { type: "agenthub:control-result", id: message.id, ok: !error, result, error },
    }));
    window.__fixtureBridge.postMessage = (message) => {
      if (!["deferred-input", "send-message"].includes(message.action)) return prior(message);
      fixture.log.push(structuredClone(message));
      localStorage.setItem("fixture:bridge-log", JSON.stringify(fixture.log));
      const params = message.params;
      if (message.action === "deferred-input") {
        if (params.id !== originalItem) return respond(message, {}, "Saved message already processed");
        if (params.action === "composer-prepare") return respond(message, {
          token: "transfer-token", binding: { provider: "codex", threadId: "thread-a", streamId: "stream-a" },
          draft: { text: "Original queued text", attachments: [], taskReferences: [], annotations: [] },
        });
        if (params.action === "composer-commit" || params.action === "cancel") {
          fixture.snapshot.deferredInputs = [];
          fixture.snapshot.messageReceipts[0] = {
            ...fixture.snapshot.messageReceipts[0], cancelled: true,
          };
          fixture.snapshot.version = "canonical-old-cancelled";
          return respond(message, { accepted: true, id: originalItem, committed: true });
        }
        return respond(message, {});
      }
      const replacement = {
        provider: "codex", threadId: "thread-a", streamId: "stream-a",
        clientUserMessageId: params.clientUserMessageId,
        accepted: true, providerAccepted: true, steered: true,
        queued: false, deferred: false, pending: false,
        turnId: "replacement-turn", runId: "replacement-run",
        displayText: params.displayText,
      };
      fixture.snapshot.messageReceipts.push(replacement);
      fixture.snapshot.version = "canonical-replacement-accepted";
      respond(message, replacement);
    };
    const local = {
      id: `local:${originalId}`, role: "user", provider: "codex", threadId: "thread-a", streamId: "stream-a",
      clientUserMessageId: originalId, text: "Original queued text", providerAccepted: false,
      projectionState: "queued", ...window.__editQueue.deliveryPatch("queued"),
    };
    window.__editQueue.rememberOutgoing("stream-a", local);
    window.__editQueue.optimisticDeferredClientUserMessageIds.add(originalId);
    window.__editQueue.renderTaskQueue("stream-a");
  }, { originalId, originalItem });
  return errors;
}

test("edit and accepted resend keep the cancelled original retired on cached receipt restoration", { timeout: 30_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const errors = await openEditFixture(page);
    await page.locator(`[data-queue-id='${originalItem}'] [data-action='queue-edit']`).click();
    await page.waitForFunction(() => document.querySelector("[data-composer-input]")?.value === "Original queued text");
    await page.locator("[data-composer-input]").fill("Edited replacement text");
    await submit(page, { text: "Edited replacement text" });
    await page.waitForFunction(() => window.__agentHubFixture.snapshot.messageReceipts.length === 2);
    await page.waitForFunction(() => document.querySelector("[data-composer-input]")?.value === "");
    const sends = await bridgeCalls(page, "send-message");
    assert.equal(sends.length, 1);
    assert.notEqual(sends[0].params.clientUserMessageId, originalId);
    assert.deepEqual(sends[0].params.composerTransfer, { id: originalItem, token: "transfer-token" });
    assert.equal(sends[0].params.displayText, "Edited replacement text");
    await page.evaluate((id) => {
      const h = window.__editQueue;
      // A prior client record can finish restoration after canonical receipt
      // materialization. Reconcile using the already-cached exact receipt.
      h.rememberOutgoing("stream-a", {
        id: `local:${id}`, role: "user", provider: "codex", threadId: "thread-a", streamId: "stream-a",
        clientUserMessageId: id, text: "Original queued text", projectionState: "queued",
        providerAccepted: false, ...h.deliveryPatch("queued"),
      });
      h.optimisticDeferredClientUserMessageIds.add(id);
      h.deferredIds().add(id);
      h.applySnapshotContent(h.snapshot());
      h.renderTaskQueue("stream-a"); h.renderTaskMessages("stream-a");
    }, originalId);
    assert.equal(await page.locator("[data-queue-id]").count(), 0,
      "cancelled original returned as a queue card with an unusable cancel action");
    assert.equal(await page.locator("[data-chat-pane]").getByText("Edited replacement text", { exact: true }).count(), 1);
    assert.equal((await bridgeCalls(page, "send-message")).length, 1);
    assert.equal((await bridgeCalls(page, "deferred-input")).filter((entry) => entry.params.action === "cancel").length, 0);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
