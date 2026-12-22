import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, selectMessageText } from "./composer-production.fixture.mjs";

async function clickQuote(page, text) {
  const source = "First source text. Second source text. Delayed source text.";
  await selectMessageText(page, source);
  const body = page.locator(".msg-body").filter({ hasText: source });
  await body.scrollIntoViewIfNeeded();
  const point = await body.evaluate((element, quote) => {
    const start = element.textContent.indexOf(quote);
    const range = window.AgentHubMessageDisclosure.domRangeFromOffsets(element, start, start + quote.length);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const rect = range.getClientRects()[0];
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }, text);
  await page.mouse.click(point.x, point.y, { button: "right" });
  await page.getByRole("menuitem", { name: "Цитировать выделение" }).click();
}

test("quote menu puts keyboard input in the newest comment", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    page.setDefaultTimeout(5000);
    const diagnostics = await openFixture(page, { localWeb: true, surface: "browser" });
    const comments = page.getByPlaceholder("Комментарий к этой цитате…");

    await clickQuote(page, "First source text");
    await comments.first().waitFor();
    await page.keyboard.type("First comment");
    assert.equal(await comments.first().inputValue(), "First comment");

    await page.evaluate(() => {
      const files = window.AgentHubComposerFiles;
      window.AgentHubComposerFiles = { ...files, prepare: (...args) => new Promise(resolve => {
        window.finishAttachment = () => resolve(files.prepare(...args));
      }) };
    });
    await page.locator("[data-file-input]").setInputFiles({
      name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes"),
    });
    await page.waitForFunction(() => window.finishAttachment);
    await clickQuote(page, "Second source text");
    await comments.nth(1).waitFor();
    await page.keyboard.type("Second");

    await page.evaluate(() => window.finishAttachment());
    await page.locator("[data-attachments] [data-attachment-index]").waitFor();
    await page.keyboard.type(" comment");
    assert.deepEqual(await comments.evaluateAll(nodes => nodes.map(node => node.value)),
      ["First comment", "Second comment"]);
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});

test("a delayed quote keeps the caret in the field chosen during verification", async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    page.setDefaultTimeout(5000);
    const diagnostics = await openFixture(page, { localWeb: true, surface: "browser" });
    const composer = page.locator("[data-composer-input]");
    await composer.fill("Existing draft");
    await page.evaluate(() => {
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      window.quoteHashesStarted = 0;
      const gate = new Promise(resolve => { window.releaseQuoteHashes = resolve; });
      crypto.subtle.digest = async (...args) => {
        window.quoteHashesStarted++;
        await gate;
        return digest(...args);
      };
    });

    await clickQuote(page, "Delayed source text");
    await page.waitForFunction(() => window.quoteHashesStarted === 3);
    await composer.click();
    await page.keyboard.press("Home");
    await page.evaluate(() => window.releaseQuoteHashes());
    const comment = page.getByPlaceholder("Комментарий к этой цитате…");
    await comment.waitFor();
    await page.keyboard.type("Keep ");
    assert.equal(await composer.inputValue(), "Keep Existing draft");
    assert.equal(await comment.inputValue(), "");
    assert.deepEqual(diagnostics, []);
  } finally { await browser.close(); }
});

test("annotation menu escapes clipped themes and stays inside the chat edge", async () => {
  const browser = await launchBrowser();
  try {
    for (const width of [1366, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const diagnostics = await openFixture(page);
      if (width < 960) await page.locator('[data-mobile-button="chat"]').click();
      await selectMessageText(page);
      const body = page.locator('.msg-body').filter({ hasText: "Alpha source text" });
      const chat = page.locator('[data-chat]');
      if (width > 960) await chat.evaluate((element) => { element.style.width = "520px"; });
      const box = await chat.boundingBox();
      if (width > 960) assert.ok(box.x + box.width < width - 100, "fixture must distinguish chat and viewport edges");
      await body.evaluate((element, bounds) => {
        // A clipped themed parent must not clip a floating menu.
        element.closest('[data-chat]').style.overflow = "hidden";
        element.dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true, cancelable: true, clientX: bounds.x + bounds.width - 1, clientY: 895,
        }));
      }, box);
      const menu = page.locator('[data-annotation-context-menu]');
      await menu.waitFor({ state: "visible" });
      const rect = await menu.boundingBox();
      assert.ok(rect.x >= box.x - 1 && rect.x + rect.width <= box.x + box.width + 1);
      assert.ok(rect.x >= 0 && rect.x + rect.width <= width);
      assert.ok(rect.y >= 0 && rect.y + rect.height <= 900);
      assert.equal(await menu.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(rect.x + 5, rect.y + 5));
      }), true, "menu must be hit-testable outside the clipped theme");
      await menu.locator('[data-action="annotate-selection"]').click();
      await page.locator('[data-annotation-comment-index="0"]').waitFor({ state: "visible" });
      assert.equal(await menu.isVisible(), false);
      assert.deepEqual(diagnostics, []);
      await page.close();
    }
  } finally { await browser.close(); }
});
