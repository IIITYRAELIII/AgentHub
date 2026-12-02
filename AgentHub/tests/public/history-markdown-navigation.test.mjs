import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

test("commit prose stays in the live answer and in reopened history", async () => {
  const sentence = "Коммит 646418d1 Integrate завершился за 64 секунды, уже в dev.";
  const url = "https://example.com/commit/646418d1";
  const text = sentence + "\n\nКоммит: `646418d1` — [описание](" + url + ")";
  const history = { provider: "codex", streamId: "stream-a", threadId: "thread-a",
    start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "commit-prose",
    items: [{ id: "stored", completed: true, terminalRevision: 1,
      messages: [{ itemId: "stored-final", phase: "final", role: "agent", text }] }] };
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const errors = await openFixture(page, { surface: "web", fixtureHistory: history });
    const stored = page.locator('[data-chat-log] [data-turn-id="stored"] .msg-body').last();
    await stored.waitFor();
    await page.evaluate(text => {
      window.AgentHub.setMessages("stream-a", []);
      window.AgentHub.setLive("stream-a", { provider: "codex", threadId: "thread-a", turnId: "active", text });
    }, text);
    async function check(body) {
      await body.waitFor();
      const paragraphs = await body.locator("p").allTextContents();
      assert.deepEqual(paragraphs, [sentence, "Коммит: 646418d1 — описание"]);
      assert.equal(await body.locator(".msg-technical").count(), 0);
      assert.equal(await body.locator("code").innerText(), "646418d1");
      assert.equal(await body.getByRole("link", { name: "описание" }).getAttribute("href"), url);
    }
    await check(page.locator("[data-chat-live] [data-live-body]"));
    await page.reload();
    await check(stored);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("unfinished Markdown block markers keep stored history and navigation responsive", { timeout: 30_000 }, async () => {
  const initial = snapshot();
  const history = {
    provider: "codex", streamId: "stream-a", threadId: "thread-a",
    start: 0, end: 1, total: 1, messageTotal: 2, nextBefore: null, version: "unfinished-markers",
    items: [{
      id: "marker-turn", completed: true, status: "completed", terminalRevision: 1,
      prompt: "Show the stored answer",
      answer: [
        "Leading text",
        "- ",
        "### ",
        "1. ",
        "+\t",
        "* ",
        "Text after the unfinished markers",
        "",
        "## A real heading",
        "- A real bullet",
        "3. A real ordered item",
        "> A real quotation",
        "",
        "```text",
        "- ",
        "```",
      ].join("\n"),
    }],
  };
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(6000);
    const errors = await openFixture(page, { surface: "web", fixtureSnapshot: initial,
      fixtureHistory: history, initialHash: "#/chat/codex/thread-a" });
    const response = page.locator('[data-chat-pane] [data-role="agent"][data-turn-id="marker-turn"]');
    await response.waitFor();
    const paragraph = (await response.locator("p").first().innerText()).replace(/\s+/gu, " ").trim();
    assert.equal(paragraph, "Leading text - ### 1. + * Text after the unfinished markers");
    assert.deepEqual(await response.locator("h2, ul li, ol li, blockquote").allTextContents(),
      ["A real heading", "A real bullet", "A real ordered item", "A real quotation"]);
    assert.equal(await response.locator("pre code").textContent(), "- ");
    await page.locator('[data-view-button="dashboard"]:visible').first().click();
    await page.waitForFunction(() => document.documentElement.dataset.view === "dashboard");
    await page.locator('[data-view-button="chat"]:visible').first().click();
    await response.waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("stored Markdown links render escaped quotes and recover after a malformed title", { timeout: 30_000 }, async () => {
  const taskId = "11111111-1111-4111-8111-111111111111";
  const taskUrl = "agent-hub://task/" + taskId;
  const quotedLink = '[Task](' + taskUrl + ' "Ускорить снятие \\"Ответ готов\\"")';
  const malformed = '[Broken](' + taskUrl + ' "' + '\\"'.repeat(32_768) + ')';
  const history = {
    provider: "codex", streamId: "stream-a", threadId: "thread-a",
    start: 0, end: 1, total: 1, messageTotal: 2, nextBefore: null, version: "escaped-link-title",
    items: [{
      id: "link-turn", completed: true, status: "completed", terminalRevision: 1,
      prompt: "Show the stored links",
      answer: [
        quotedLink + ' [Plain](https://example.com/ "Plain title")',
        "[File](<D:/Synthetic/report (1).xlsx>)",
        malformed + " [Next](https://example.com/next)",
      ].join("\n"),
    }],
  };
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(6000);
    await page.addInitScript(() => {
      document.addEventListener("agenthub:task-reference-open", (event) => {
        window.__openedTaskReference = event.detail.taskId;
      });
    });
    const errors = await openFixture(page, { surface: "web", fixtureHistory: history,
      initialHash: "#/chat/codex/thread-a" });
    const response = page.locator('[data-chat-pane] [data-role="agent"][data-turn-id="link-turn"]');
    const link = response.getByRole("link", { name: "Task", exact: true });
    assert.equal(await link.getAttribute("href"), taskUrl);
    assert.equal(await link.getAttribute("title"), 'Ускорить снятие "Ответ готов"');
    assert.equal(await response.getByRole("link", { name: "Plain" }).getAttribute("title"), "Plain title");
    assert.equal(await response.getByRole("link", { name: "File" }).getAttribute("data-agent-hub-local-link"),
      "D:/Synthetic/report (1).xlsx");
    assert.equal(await response.getByRole("link", { name: "Broken" }).count(), 0);
    assert.ok((await response.textContent()).includes(malformed));
    assert.equal(await response.getByRole("link", { name: "Next" }).getAttribute("href"), "https://example.com/next");
    await link.click();
    assert.equal(await page.evaluate(() => window.__openedTaskReference), taskId);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("collapsed Inter-Stream reports open complete Task links and keep their full bodies deferred", { timeout: 35_000 }, async (t) => {
  const taskId = "11111111-1111-4111-8111-111111111111";
  const uri = "agent-hub://task/" + taskId;
  const ordinary = '[Task](' + uri + ' "Plain title")';
  const quoted = '[Quoted](' + uri + ' "With \\"quotes\\"")';
  const escaped = '\\[Escaped](' + uri + ')';
  const image = '![Image](' + uri + ')';
  const inlineCode = '\x60[Code](' + uri + ')\x60';
  const fencedCode = '~~~text\n[Fenced](' + uri + ')\n~~~';
  const external = "[External](https://example.com/)";
  const prefix = [
    'Before  ' + ordinary + ' and **' + quoted + '**  after.',
    escaped + ' ' + image + ' ' + inlineCode + ' ' + external,
    fencedCode,
    "",
  ].join("\n");
  const cut = '[Cut](' + uri + ' "' + "title".repeat(50) + '")';
  const full = prefix + "Additional context. ".repeat(80).slice(0, 1480 - prefix.length) + " " + cut + "\n"
    + "full body ".repeat(500) + "\n\n~~~text\nFULL-REPORT-TAIL\n~~~";
  const insideCode = "[In code](agent-hub://task/22222222-2222-4222-8222-222222222222)";
  const crReport = [
    ordinary, "", "~~~text", insideCode, "~~~", "", "original ".repeat(540), "CR-REPORT-TAIL",
  ].join("\r");
  const turn = (id, text, kind = "interstream") => ({
    id, completed: true, status: "completed", terminalRevision: 1,
    messages: [{ itemId: id + "-user", role: "user", kind, author: "S8", text }],
  });
  const history = {
    provider: "codex", streamId: "stream-a", threadId: "thread-a",
    start: 0, end: 4, total: 4, messageTotal: 4, version: "collapsed-report-links",
    items: [
      turn("long-report", full), turn("ordinary-user", full, ""),
      turn("short-report", ordinary), turn("cr-report", crReport),
    ],
  };
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const width of [1280, 390]) {
    await t.test(String(width), async () => {
      const mobile = width === 390;
      const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: mobile, hasTouch: mobile });
      page.setDefaultTimeout(5000);
      try {
        await page.addInitScript(() => {
          window.__openedReportTasks = [];
          window.__reportCopies = [];
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText: async text => window.__reportCopies.push(text) },
          });
          document.addEventListener("agenthub:task-reference-open", (event) => {
            window.__openedReportTasks.push(event.detail.taskId);
          });
        });
        const errors = await openFixture(page, { surface: "web", fixtureHistory: history,
          initialHash: "#/chat/codex/thread-a" });
        await page.evaluate(() => window.AgentHub.showSelectedTask());
        const report = page.locator('[data-chat-log] [data-turn-id="long-report"][data-role="user"]');
        const preview = report.locator(".msg-deferred-preview");
        const disclosure = report.locator("[data-message-disclosure]");
        await preview.waitFor();
        const assertCollapsed = async () => {
          assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
          assert.deepEqual(await preview.locator("a").allTextContents(), ["Task", "Quoted"]);
          assert.equal(await preview.getByRole("link", { name: "Task", exact: true }).getAttribute("title"), "Plain title");
          assert.equal(await preview.getByRole("link", { name: "Quoted", exact: true }).getAttribute("title"), 'With "quotes"');
          const text = await preview.textContent();
          assert.ok(text.startsWith("Before  Task and **Quoted**  after.\n"));
          for (const literal of [escaped, image, inlineCode, fencedCode, external, "[Cut]("]) assert.ok(text.includes(literal));
          assert.ok(text.length <= 1602 && text.endsWith("\n…"));
          assert.equal(await report.getByText("FULL-REPORT-TAIL", { exact: true }).count(), 0);
        };
        await assertCollapsed();
        assert.match(await page.title(), /Agent Hub/u);
        const taskLink = preview.getByRole("link", { name: "Task", exact: true });
        const screenshotDir = process.env.AGENT_HUB_QA_SCREENSHOT_DIR;
        if (screenshotDir) {
          await taskLink.scrollIntoViewIfNeeded();
          await page.screenshot({ path: screenshotDir + "/collapsed-report-" + width + ".png" });
        }
        const ordinaryUser = page.locator('[data-chat-log] [data-turn-id="ordinary-user"][data-role="user"]');
        assert.equal(await ordinaryUser.locator(".msg-deferred-preview a").count(), 0);
        assert.ok((await ordinaryUser.locator(".msg-deferred-preview").textContent()).includes(ordinary));
        const short = page.locator('[data-chat-log] [data-turn-id="short-report"][data-role="user"]');
        assert.equal(await short.locator(".msg-deferred-preview").count(), 0);
        assert.equal(await short.getByRole("link", { name: "Task", exact: true }).getAttribute("href"), uri);

        await report.locator("..").locator("[data-message-copy]").dispatchEvent("click");
        await page.waitForFunction(text => window.__reportCopies.length === 1 && window.__reportCopies[0] === text, full);
        await disclosure.click();
        assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
        assert.equal(await report.getByRole("link", { name: "Cut", exact: true }).count(), 1);
        assert.equal(await report.getByText("FULL-REPORT-TAIL", { exact: true }).count(), 1);
        await disclosure.click();
        await assertCollapsed();

        const crCard = page.locator('[data-chat-log] [data-turn-id="cr-report"][data-role="user"]');
        const crPreview = crCard.locator(".msg-deferred-preview");
        const crLinkIds = () => crCard.locator("a[data-agent-hub-task-reference]").evaluateAll(
          links => links.map(link => link.dataset.agentHubTaskReference),
        );
        assert.deepEqual(await crLinkIds(), [taskId]);
        const crPreviewText = await crPreview.textContent();
        assert.ok(crPreviewText.startsWith("Task\r\r~~~text\r" + insideCode + "\r~~~"));
        assert.ok(crPreviewText.length <= 1602 && crPreviewText.endsWith("\n…"));
        assert.equal(await crCard.getByText("CR-REPORT-TAIL", { exact: false }).count(), 0);
        await crCard.locator("..").locator("[data-message-copy]").dispatchEvent("click");
        await page.waitForFunction(text => window.__reportCopies[1] === text, crReport);
        await crCard.locator("[data-message-disclosure]").click();
        assert.deepEqual(await crLinkIds(), [taskId]);
        assert.equal(await crCard.locator("pre code").textContent(), insideCode);

        await taskLink.click();
        assert.deepEqual(await page.evaluate(() => window.__openedReportTasks), [taskId]);
        assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });
  }
});
