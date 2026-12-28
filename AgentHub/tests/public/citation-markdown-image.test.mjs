import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("saved citations map exact offsets across Markdown thumbnail decoding", { timeout: 25_000 }, async () => {
  const initial = snapshot();
  const owner = initial.tasks[0];
  const { provider, threadId, streamId } = owner;
  const identity = { provider, threadId, turnId: "image-source", itemId: "msg_image-source", role: "agent" };
  const messageKey = ["provider", provider, threadId, identity.turnId, identity.itemId, "agent"].join("\u001f");
  const label = "Diagram.png";
  const quote = "Exact fragment";
  const otherLabel = "Second.png";
  const text = [
    `![${label}](</C:/hub/data/task-artifacts/task/diagram.png> "hub-result")`,
    `![${otherLabel}](</C:/hub/data/task-artifacts/task/second.png> "hub-result")`,
    quote,
  ].join("\n\n");
  const hash = value => "sha256:" + createHash("sha256").update(value).digest("hex");
  const contentHash = hash(JSON.stringify({ version: 2, ...identity, messageKey, text }));
  const withLabel = `${label}⋯${otherLabel}⋯${quote}`;
  const withoutLabel = `⋯${otherLabel}⋯${quote}`;
  const locator = surface => {
    const start = surface.indexOf(quote);
    return { version: 2, ...identity, messageKey, surfaceKind: "message-body", surfaceIndex: 0,
      start, end: start + quote.length, contentHash, surfaceHash: hash(surface), selectionHash: hash(quote) };
  };
  const citations = [locator(withoutLabel), locator(withLabel), { ...locator(withoutLabel), surfaceHash: hash("mismatch") }];
  const proof = { ...identity, messageKey, text };
  const focusedItem = { provider, threadId, id: identity.turnId, status: "completed", completed: true,
    messages: [{ itemId: identity.itemId, role: "agent", phase: "final", text }] };
  const fixtureHistory = { provider, threadId, streamId, start: 0, end: 1, total: 1, nextBefore: null,
    items: [{ id: "quoting-image", status: "completed", completed: true, messages: [{
      role: "user", itemId: "quoting-item", text: "Verify exact Markdown image citations",
      responseAnnotations: citations.map(source => ({ text: quote, source })),
    }] }] };
  const browser = await launchBrowser();
  const allowImage = Promise.withResolvers();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await openFixture(page, { fixtureSnapshot: initial, fixtureHistory, localWeb: true, surface: "browser",
      annotationSourceReader: () => ({ provider, threadId, streamId, messageKey, annotationSource: proof }),
      focusedHistoryReader: () => ({ ...fixtureHistory, focusedItem }),
    });
    await page.route("**/api/workspace-file?*", async route => {
      if (!new URL(route.request().url()).searchParams.get("path")?.endsWith("diagram.png")) {
        await route.fulfill({ status: 404 });
        return;
      }
      await allowImage.promise;
      await route.fulfill({ contentType: "image/png", body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL5sAAAAASUVORK5CYII=", "base64") });
    });
    await page.evaluate(() => window.AgentHub.showSelectedTask());
    const click = index => page.locator(`[data-response-annotation-source][data-response-annotation-index="${index}"]`).click();
    const original = page.locator(`[data-item-id="${identity.itemId}"]`);
    const highlight = original.locator(".msg-source-citation-highlight");
    const refused = page.getByText("Не удалось подтвердить исходный фрагмент цитаты.", { exact: true });

    await click(1);
    await highlight.or(refused).waitFor();
    assert.equal(await highlight.textContent({ timeout: 1000 }), quote);
    assert.equal(await original.locator("a.inline-image-link img").count(), 0);

    allowImage.resolve();
    await original.locator("a.inline-image-link img").waitFor();
    await click(2);
    await highlight.or(refused).waitFor();
    assert.equal(await highlight.textContent({ timeout: 1000 }), quote);

    await click(3);
    await refused.waitFor();
    assert.equal(await highlight.count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    allowImage.resolve();
    await browser.close();
  }
});
