import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { launchBrowser, openFixture } from "./composer-production.fixture.mjs";

test("live Markdown keeps completed blocks on append and matches a full render", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  for (const width of [1280, 390]) {
    await t.test(String(width), async () => {
      const page = await browser.newPage({ viewport: { width, height: 840 } });
      try {
        const diagnostics = await openFixture(page, { surface: "browser", localWeb: true });
        const result = await page.evaluate(() => {
          const live = { provider: "codex", threadId: "thread-a", turnId: "turn-a",
            itemId: "item-a", responsePhase: "final_answer", author: "Codex" };
          const show = (text, owner = live) => {
            window.AgentHub.setLive("stream-a", { ...owner, text });
            return document.querySelector("[data-live-body]");
          };
          const stable = "## First block\r\n\r\n[safe](https://example.test/one)\r\n\r\n";
          const states = [
            stable + "- first\r\n\r\n-",
            stable + "- first\r\n\r\n- second",
            stable + "- first\r\n\r\n- second\r\n\r\n~~~js\r\nx",
            stable + "- first\r\n\r\n- second\r\n\r\n~~~js\r\nx\r\n~~~\r\n\r\n| A | B |\r\n| --- | --- |",
            stable + "- first\r\n\r\n- second\r\n\r\n~~~js\r\nx\r\n~~~\r\n\r\n| A | B |\r\n| --- | --- |\r\n| one | two |",
          ];
          const heading = show(states[0]).firstChild;
          const firstLink = show(states[0]).querySelector("a");
          const observed = states.slice(1).map((text) => {
            const body = show(text);
            return { html: body.innerHTML, sameHeading: body.firstChild === heading, sameLink: body.querySelector("a") === firstLink };
          });
          const last = states.at(-1);
          const changedPhase = show(last + "\r\n\r\nFinal text", { ...live, responsePhase: "commentary" });
          const phaseRetiredPrefix = changedPhase.firstChild !== heading;
          const phaseHeading = changedPhase.firstChild;
          const changedTurn = show(last + "\r\n\r\nFinal text plus", { ...live, responsePhase: "commentary", turnId: "turn-b" });
          const turnRetiredPrefix = changedTurn.firstChild !== phaseHeading;
          const rewrite = show(last.replace("First block", "Rewritten"), live);
          const rewrittenHeading = rewrite.firstChild?.textContent;
          const partialDetails = last + "\r\n\r\n<details><summary>Open</summary>\r\nHidden";
          show(partialDetails, live);
          const completed = show(partialDetails + "\r\n</details>", live);
          const disclosure = completed.querySelector("details.markdown-details");
          const disclosureBound = disclosure?.querySelector(".markdown-details-body").textContent === "Hidden";
          disclosure.open = true;
          const disclosureKeptOpen = show(partialDetails + "\r\n</details>\r\n\r\nAfter", live)
            .querySelector("details.markdown-details").open;
          // Give the renderer no native item identity and force the full path
          // for every comparison. Both paths still use the production parser.
          const expected = states.slice(1).map((text, i) =>
            show(text, { ...live, itemId: null, turnId: "control-" + i }).innerHTML);
          return { observed, expected, phaseRetiredPrefix, turnRetiredPrefix, rewrittenHeading, disclosureBound, disclosureKeptOpen };
        });
        assert.deepEqual(result.observed.map(({ html }) => html), result.expected);
        assert.ok(result.observed.every(({ sameHeading, sameLink }) => sameHeading && sameLink));
        assert.ok(result.phaseRetiredPrefix && result.turnRetiredPrefix);
        assert.equal(result.rewrittenHeading, "Rewritten");
        assert.ok(result.disclosureBound && result.disclosureKeptOpen);
        assert.deepEqual(diagnostics, []);
      } finally {
        await page.unrouteAll({ behavior: "ignoreErrors" });
        await page.close();
      }
    });
  }
});

test("an exact live visualization that was unavailable can load on the next append", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  const diagnostics = await openFixture(page, { surface: "browser", localWeb: true, directTransport: true });
  const frame = await readFile(new URL("../../assets/web-app/visualization-frame.html", import.meta.url), "utf8");
  await page.route("**/visualization-frame.html", (route) => route.fulfill({ contentType: "text/html", body: frame }));

  const requests = [];
  let artifact = null;
  await page.route("**/api/control", (route) => {
    const { action, params } = route.request().postDataJSON();
    if (action !== "task-history" || !params?.visualization) return route.fallback();
    const { provider, threadId, streamId, visualization } = params;
    const address = { provider, threadId, streamId, ...visualization };
    requests.push(address);
    return route.fulfill({ json: { ok: true, result: { ...address, html: artifact } } });
  });

  const identity = { provider: "codex", streamId: "stream-a", threadId: "thread-a", turnId: "visualization-turn",
    itemId: "visualization-answer", responsePhase: "final_answer", author: "Codex" };
  const marker = "\uE200visualize\uE202" + JSON.stringify({ path: "chart.html", title: "Chart" }) + "\uE201";
  const initial = "Stable paragraph\n\n" + marker + "\n\nWriting";
  const publish = (text, owner = identity) => page.evaluate(({ owner, text }) => {
    window.AgentHub.setLive("stream-a", { ...owner, text });
  }, { owner, text });
  const body = page.locator("[data-live-body]");
  const card = body.locator("hub-message-visualization");
  await publish(initial);
  await card.scrollIntoViewIfNeeded();
  await card.getByText("Визуализация недоступна").waitFor();
  assert.equal(requests.length, 1);
  await body.evaluate((node) => { window.__liveMarkdownBeforeChart = node.firstElementChild; });

  artifact = "<p>Visible chart</p>";
  await publish(initial + " is done");
  await card.scrollIntoViewIfNeeded();
  await card.frameLocator("iframe").frameLocator("iframe").getByText("Visible chart").waitFor();
  await page.waitForFunction(() => Number(document.querySelector("[data-live-body] hub-message-visualization iframe")?.height) < 180);
  assert.equal(await body.evaluate((node) => node.firstElementChild === window.__liveMarkdownBeforeChart), true);
  assert.match(await body.textContent(), /Writing is done/u);
  const [{ markerHash }] = requests;
  assert.match(markerHash, /^[a-f0-9]{64}$/u);
  const { provider, streamId, threadId, turnId, itemId } = identity;
  assert.deepEqual(requests, Array.from({ length: 2 }, () => ({ provider, streamId, threadId, turnId, itemId, markerHash })));
  assert.equal(await card.locator("iframe").getAttribute("sandbox"), "allow-scripts");

  await card.evaluate((node) => { window.liveChartFrame = node.querySelector("iframe"); });
  await publish(initial + " is done now");
  assert.equal(await card.evaluate((node) => node.querySelector("iframe") === window.liveChartFrame), true);
  assert.match(await body.textContent(), /Writing is done now/u);
  await card.frameLocator("iframe").frameLocator("iframe").getByText("Visible chart").waitFor();
  assert.equal(requests.length, 2);

  const nextItemId = "another-visualization-answer";
  await publish(initial + " is done now too", { ...identity, itemId: nextItemId });
  await card.scrollIntoViewIfNeeded();
  await card.frameLocator("iframe").frameLocator("iframe").getByText("Visible chart").waitFor();
  assert.equal(await card.evaluate((node) => node.querySelector("iframe") === window.liveChartFrame), false);
  assert.deepEqual(requests.slice(2), [{ provider, streamId, threadId, turnId, itemId: nextItemId, markerHash }]);
  assert.deepEqual(diagnostics.filter((error) => !error.includes("The document is sandboxed and lacks")), []);
});

test("a failed visualization shell is retried on append before the frame can be reused", async (t) => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
  const diagnostics = await openFixture(page, { surface: "browser", localWeb: true, directTransport: true });
  const shell = await readFile(new URL("../../assets/web-app/visualization-frame.html", import.meta.url), "utf8");
  let shellReads = 0;
  await page.route("**/visualization-frame.html", (route) => {
    shellReads += 1;
    return route.fulfill({
      status: shellReads === 1 ? 503 : 200, contentType: "text/html",
      body: shellReads === 1 ? "<main>Temporary shell failure</main>" : shell,
    });
  });
  const reads = [];
  await page.route("**/api/control", (route) => {
    const { action, params } = route.request().postDataJSON();
    if (action !== "task-history" || !params?.visualization) return route.fallback();
    const { provider, threadId, streamId, visualization } = params;
    const address = { provider, threadId, streamId, ...visualization };
    reads.push(address);
    return route.fulfill({ json: { ok: true, result: { ...address, html: "<p>Rendered artifact</p>" } } });
  });

  const identity = { provider: "codex", streamId: "stream-a", threadId: "thread-a", turnId: "shell-turn",
    itemId: "shell-answer", responsePhase: "final_answer", author: "Codex" };
  const marker = "\uE200visualize\uE202" + JSON.stringify({ path: "chart.html", title: "Chart" }) + "\uE201";
  const initial = marker + "\n\nWriting";
  const publish = (text) => page.evaluate(({ owner, text }) => {
    window.AgentHub.setLive("stream-a", { ...owner, text });
  }, { owner: identity, text });
  const card = page.locator("[data-live-body] hub-message-visualization");
  const shellFrame = card.locator("iframe");
  await publish(initial);
  await card.scrollIntoViewIfNeeded();
  await card.frameLocator("iframe").getByText("Temporary shell failure").waitFor();
  assert.equal(await shellFrame.getAttribute("height"), "180");
  await shellFrame.evaluate((node) => {
    window.failedShell = node;
    window.dispatchEvent(new MessageEvent("message", {
      source: window, origin: "null", data: { kind: "agent-hub-visualization-size", height: 64 },
    }));
  });
  assert.equal(await shellFrame.getAttribute("height"), "180");

  await publish(initial + " again");
  await card.scrollIntoViewIfNeeded();
  await card.frameLocator("iframe").frameLocator("iframe").getByText("Rendered artifact").waitFor();
  await page.waitForFunction(() => Number(document.querySelector("[data-live-body] hub-message-visualization iframe")?.height) < 180);
  assert.equal(await shellFrame.evaluate((node) => {
    window.confirmedShell = node;
    return node !== window.failedShell;
  }), true);
  assert.equal(shellReads, 2);
  assert.equal(reads.length, 2);
  assert.deepEqual(reads[1], reads[0]);
  assert.equal(await shellFrame.getAttribute("sandbox"), "allow-scripts");

  await publish(initial + " again, finished");
  assert.equal(await shellFrame.evaluate((node) => node === window.confirmedShell), true);
  await card.frameLocator("iframe").frameLocator("iframe").getByText("Rendered artifact").waitFor();
  assert.equal(shellReads, 2);
  assert.equal(reads.length, 2);
  assert.deepEqual(diagnostics.filter((error) => !error.includes("The document is sandboxed and lacks")
    && !error.includes("503")), []);
});
