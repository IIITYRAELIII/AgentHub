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

test("Inter-Stream reports start at two lines and keep their full bodies deferred", { timeout: 35_000 }, async (t) => {
  const taskId = "11111111-1111-4111-8111-111111111111";
  const uri = "agent-hub://task/" + taskId;
  const taskLink = '[Task](' + uri + ' "With \\"quotes\\"")';
  const inlineTaskLink = '[HUB-123](' + uri + ' "Review task")';
  const codeLink = "[Literal](" + uri + ")";
  const titleTail = " · " + "with extra detail ".repeat(30).trimEnd();
  const full = ["SOURCE ACCEPT · " + inlineTaskLink + titleTail, "", taskLink, "", "~~~text", codeLink, "~~~", "", "full body ".repeat(500),
    "", "FULL-REPORT-TAIL"].join("\n");
  const short = ["Short report", "", taskLink].join("\r");
  const literalPreview = ["\x60" + codeLink + "\x60", "\\" + codeLink, "!" + codeLink, "[Other](https://example.com/)"].join(" ");
  const longCode = codeLink + " " + "x".repeat(1650);
  const clippedCode = "\x60" + longCode + "\x60";
  const attachment = { id: "missing-file", name: "missing.txt", missing: true };
  const turn = (id, text, kind = "interstream", attachments = []) => ({
    id, completed: true, status: "completed", terminalRevision: 1,
    messages: [{ itemId: id + "-user", role: "user", kind, author: kind ? "S8" : "Вы", text, attachments }],
  });
  const history = {
    provider: "codex", streamId: "stream-a", threadId: "thread-a",
    start: 0, end: 6, total: 6, messageTotal: 6, version: "compact-reports",
    items: [
      turn("long-report", full), turn("ordinary-user", full, ""),
      turn("short-report", short, "interstream", [attachment]), turn("short-user", short, ""),
      turn("literal-report", literalPreview), turn("clipped-code", clippedCode),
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
        assert.match(await page.title(), /Agent Hub/u);
        const card = id => page.locator('[data-chat-log] [data-turn-id="' + id + '"][data-role="user"]');
        const report = card("long-report");
        const preview = report.locator(".msg-deferred-preview");
        const disclosure = report.getByRole("button", { name: "Показать ещё", exact: true });
        const compactLink = preview.getByRole("link", { name: "HUB-123", exact: true });
        await preview.waitFor();
        const assertCollapsed = async () => {
          assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
          assert.equal(await preview.textContent(), "SOURCE ACCEPT · HUB-123" + titleTail);
          assert.equal(await report.locator(".msg-author").textContent(), "Служебное · S8");
          assert.equal(await report.getByRole("link").count(), 1);
          assert.equal(await compactLink.getAttribute("href"), uri);
          assert.equal(await compactLink.getAttribute("title"), "Review task");
          assert.equal(await report.getByText("FULL-REPORT-TAIL", { exact: true }).count(), 0);
        };
        await assertCollapsed();
        const geometry = await preview.evaluate(node => {
          const previewBounds = node.getBoundingClientRect();
          const buttonBounds = node.closest("article").querySelector("[data-message-disclosure]").getBoundingClientRect();
          const linkBounds = node.querySelector("a").getBoundingClientRect();
          return {
            line: parseFloat(getComputedStyle(node).lineHeight), height: previewBounds.height,
            previewRight: previewBounds.right, buttonLeft: buttonBounds.left,
            linkFits: linkBounds.width > 0 && linkBounds.right <= previewBounds.right - parseFloat(getComputedStyle(node).fontSize),
            sameRow: previewBounds.top < buttonBounds.bottom && buttonBounds.top < previewBounds.bottom,
          };
        });
        assert.ok(Math.abs(geometry.line - geometry.height) <= 1, JSON.stringify(geometry));
        assert.ok(geometry.linkFits, JSON.stringify(geometry));
        assert.ok(geometry.sameRow && geometry.previewRight <= geometry.buttonLeft, JSON.stringify(geometry));
        const screenshotDir = process.env.AGENT_HUB_QA_SCREENSHOT_DIR;
        if (screenshotDir) {
          await report.scrollIntoViewIfNeeded();
          await report.screenshot({ path: screenshotDir + "/collapsed-report-" + width + ".png" });
        }

        await compactLink.click();
        assert.deepEqual(await page.evaluate(() => window.__openedReportTasks), [taskId]);
        await assertCollapsed();
        assert.equal(await card("literal-report").locator(".msg-deferred-preview").textContent(), literalPreview);
        assert.equal(await card("literal-report").getByRole("link").count(), 0);

        const codeReport = card("clipped-code");
        assert.equal(await codeReport.locator(".msg-deferred-preview").textContent(), clippedCode.slice(0, 1600));
        assert.equal(await codeReport.getByRole("link").count(), 0);
        await codeReport.getByRole("button", { name: "Показать ещё", exact: true }).click();
        assert.equal(await codeReport.locator(".msg-body code").textContent(), longCode);
        assert.equal(await codeReport.getByRole("link").count(), 0);

        const ordinaryUser = card("ordinary-user");
        assert.ok((await ordinaryUser.locator(".msg-deferred-preview").textContent()).includes(taskLink));
        assert.ok((await ordinaryUser.locator(".msg-deferred-preview").boundingBox()).height > geometry.height);
        assert.equal(await card("short-user").locator("[data-message-disclosure]").count(), 0);
        assert.equal(await card("short-user").getByRole("link", { name: "Task" }).getAttribute("href"), uri);

        const shortReport = card("short-report");
        assert.equal(await shortReport.locator(".msg-deferred-preview").textContent(), "Short report");
        assert.equal(await shortReport.getByRole("link").count(), 0);
        assert.equal(await shortReport.locator(".attachment-missing").isVisible(), false);
        await shortReport.getByRole("button", { name: "Показать ещё", exact: true }).click();
        assert.equal(await shortReport.locator(".attachment-missing").isVisible(), true);
        assert.equal(await shortReport.getByRole("link", { name: "Task" }).getAttribute("href"), uri);

        await disclosure.click();
        const collapse = report.getByRole("button", { name: "Свернуть", exact: true });
        assert.equal(await collapse.getAttribute("aria-expanded"), "true");
        const link = report.getByRole("link", { name: "Task", exact: true });
        assert.equal(await link.getAttribute("title"), 'With "quotes"');
        assert.equal(await report.locator("pre code").textContent(), codeLink);
        assert.equal(await report.getByText("FULL-REPORT-TAIL", { exact: true }).count(), 1);
        await link.click();
        assert.deepEqual(await page.evaluate(() => window.__openedReportTasks), [taskId, taskId]);
        await report.locator("..").locator("[data-message-copy]").dispatchEvent("click");
        await page.waitForFunction(text => window.__reportCopies[0] === text, full);
        await collapse.click();
        await assertCollapsed();
        await page.reload();
        await report.locator(".msg-deferred-preview").waitFor();
        await assertCollapsed();
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });
  }
});

test("Inter-Stream local file links work in compact and expanded cards", { timeout: 35_000 }, async (t) => {
  const file = "/D:/Synthetic/audits/dev-review/INSTALL-VERIFY-FAILED.json";
  const localPath = file.slice(1);
  const fileLink = "[INSTALL-VERIFY-FAILED.json](" + file + ")";
  const literals = ["`" + fileLink + "`", "\\" + fileLink, "!" + fileLink, "[Unsafe](javascript:void(0))",
    "[FTP](ftp://example.invalid/report.pdf)", "[Email](mailto:report@example.invalid.txt)",
    "[FTP with port](ftp://example.invalid/report.pdf:42)", "[Number](tel:42:7)"].join(" ");
  const codeSpan = "example ` before " + fileLink;
  const doubleTickCode = "``" + codeSpan + "``";
  const clipped = "``" + codeSpan + " " + "x".repeat(1650) + "``";
  const fileUri = "[File URI](file://" + file + ")";
  const positionedFiles = ["README.md:42", "app.js:42:7", "src/app.js:42:7", "README:2-3", "build:9:4"];
  const messages = [["report", fileLink + "\n\nFull report"], ["literals", literals],
    ["double-tick", doubleTickCode], ["clipped-code", clipped], ["file-uri", fileUri],
    ...positionedFiles.map((target, index) => ["positioned-" + index, "[Source](" + target + ")"])];
  const history = {
    provider: "codex", streamId: "stream-a", threadId: "thread-a",
    start: 0, end: messages.length, total: messages.length, messageTotal: messages.length, version: "compact-files",
    items: messages.map(([id, text]) => ({
      id, completed: true, status: "completed", terminalRevision: 1,
      messages: [{ itemId: id + "-user", role: "user", kind: "interstream", author: "S8", text }],
    })),
  };
  const initial = snapshot();
  for (const task of initial.tasks) task.projectRoot = "D:/Synthetic/audits/dev-review";
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const width of [1280, 390]) {
    await t.test(String(width), async () => {
      const mobile = width === 390;
      const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: mobile, hasTouch: mobile });
      page.setDefaultTimeout(5000);
      try {
        const errors = await openFixture(page, { surface: "web", localWeb: true, fixtureSnapshot: initial, fixtureHistory: history,
          initialHash: "#/chat/codex/thread-a" });
        const revealed = [];
        const source = '{"status":"failed"}';
        await page.route(url => url.pathname === "/api/workspace-file" && url.searchParams.get("preview") === "document",
          async route => {
            assert.equal(new URL(route.request().url()).searchParams.get("path"), localPath);
            await route.fulfill({ contentType: "application/octet-stream", body: source });
          });
        await page.route("**/api/workspace-file/reveal", async (route) => {
          revealed.push(route.request().postDataJSON().path);
          await route.fulfill({ json: { ok: true } });
        });
        await page.evaluate(() => window.AgentHub.showSelectedTask());
        const card = (id) => page.locator('[data-chat-log] [data-turn-id="' + id + '"][data-role="user"]');
        const report = card("report");
        const fileAnchor = report.getByRole("link", { name: "INSTALL-VERIFY-FAILED.json", exact: true });
        const menuItem = page.getByRole("menuitem", { name: "Показать в Проводнике" });
        const reveal = async () => {
          assert.equal(await fileAnchor.getAttribute("data-agent-hub-local-link"), localPath);
          await fileAnchor.scrollIntoViewIfNeeded();
          // Let scroll events settle before opening the menu, which closes on scroll.
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          await fileAnchor.click({ button: "right" });
          const response = page.waitForResponse((response) => response.url().endsWith("/api/workspace-file/reveal"));
          await menuItem.click();
          assert.equal((await response).status(), 200);
        };
        const preview = report.locator(".msg-deferred-preview");
        await preview.waitFor();
        assert.equal(await preview.textContent(), "INSTALL-VERIFY-FAILED.json");
        assert.equal(await fileAnchor.count(), 1);
        const geometry = await preview.evaluate((node) => {
          const previewBounds = node.getBoundingClientRect();
          const linkBounds = node.querySelector("a").getBoundingClientRect();
          return {
            linkFits: linkBounds.width > 0 && linkBounds.right <= previewBounds.right,
            oneLine: Math.abs(previewBounds.height - parseFloat(getComputedStyle(node).lineHeight)) <= 1,
          };
        });
        assert.deepEqual(geometry, { linkFits: true, oneLine: true });
        const screenshotDir = process.env.AGENT_HUB_QA_SCREENSHOT_DIR;
        if (screenshotDir) await report.screenshot({ path: screenshotDir + "/compact-local-file-" + width + ".png" });
        await fileAnchor.click();
        const viewerSource = page.locator("[data-attachment-viewer-document] pre");
        assert.equal(await viewerSource.textContent(), source);
        await page.keyboard.press("Escape");
        await viewerSource.waitFor({ state: "hidden" });
        await reveal();
        const disclosure = report.getByRole("button", { name: "Показать ещё", exact: true });
        assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
        await disclosure.click();
        await report.getByText("Full report", { exact: true }).waitFor();
        if (screenshotDir) await report.screenshot({ path: screenshotDir + "/expanded-local-file-" + width + ".png" });
        await reveal();
        assert.deepEqual(revealed, [localPath, localPath]);
        for (const [id, text] of [["literals", literals], ["double-tick", doubleTickCode], ["clipped-code", clipped]]) {
          assert.equal(await card(id).locator(".msg-deferred-preview").textContent(), text.slice(0, 1600));
          assert.equal(await card(id).getByRole("link").count(), 0);
        }
        assert.equal(await card("file-uri").getByRole("link", { name: "File URI" })
          .getAttribute("data-agent-hub-local-link"), localPath);
        for (const [index, target] of positionedFiles.entries()) {
          const positioned = card("positioned-" + index);
          const expected = initial.tasks[0].projectRoot + "/" + target;
          const anchor = (scope) => positioned.locator(scope).getByRole("link", { name: "Source" });
          assert.equal(await anchor(".msg-deferred-preview").getAttribute("data-agent-hub-local-link"), expected);
          await positioned.getByRole("button", { name: "Показать ещё", exact: true }).click();
          assert.equal(await anchor(".msg-body").getAttribute("data-agent-hub-local-link"), expected);
        }
        await card("double-tick").getByRole("button", { name: "Показать ещё", exact: true }).click();
        assert.equal(await card("double-tick").locator(".msg-body code").textContent(), codeSpan);
        assert.equal(await card("double-tick").getByRole("link").count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });
  }
});
