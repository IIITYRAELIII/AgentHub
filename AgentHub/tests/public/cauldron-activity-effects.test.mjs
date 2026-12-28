import { launchTestChromium } from "../../src/infrastructure/process/test-chromium.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = new URL("../../assets/web-app/", import.meta.url);
const { loadThemeRegistry, renderThemeHtml } = createRequire(import.meta.url)("../../theme-registry.cjs");
const registry = loadThemeRegistry(fileURLToPath(ROOT));
const TAB = '.stream-tab[data-stream-tab-id="stream-0"]';
const RAIL = '.activity-stream-item[data-activity-task-id="task-0"]';


async function frames(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function setting(page, key, value) {
  await page.evaluate((detail) => document.dispatchEvent(new CustomEvent("agenthub:stream-view-settings-change", { detail })), { key, value });
  await frames(page);
}

async function publish(page, { tick = 0, running = true, otherRunning = false, unread = false, revision = 0, interstreamCompaction = false, interstreamRun = false } = {}) {
  await page.evaluate(({ tick, running, otherRunning, unread, revision, interstreamCompaction, interstreamRun }) => {
    window.AgentHub.setWorkspaces([{ id: "workspace-0", name: "Workspace", settings: {} }], ["workspace:workspace-0", "notes"]);
    window.AgentHub.setTasks([0, 1].map((index) => ({
      id: `task-${index}`, provider: "codex", agentLabel: "Codex",
      workspaceId: "workspace-0", workspaceName: "Workspace", streamId: `stream-${index}`,
      streamName: index ? "Idle" : "Active", streamOrdinal: index + 1, selected: index === 0,
      status: (index ? otherRunning : running) ? "running" : "ready", running: index ? otherRunning : running,
      unread: index === 0 && unread, openQuestion: index === 0 && unread,
      interstreamRun: index === 0 && interstreamRun,
      streamSettings: {}, progressStage: `stage-${tick}`,
      lastActivity: new Date().toISOString(),
      context: index === 0 && interstreamCompaction ? { compaction: { status: "running" } } : undefined,
      latestFinal: index === 0 && revision ? { provider: "codex", threadId: "thread-0", turnId: "turn-0", revision, interstreamOnly: interstreamCompaction } : null,
    })));
  }, { tick, running, otherRunning, unread, revision, interstreamCompaction, interstreamRun });
  await frames(page);
}

async function open(page) {
  const nonce = "dHJhaWwtdGVzdA==";
  const snapshot = { apiVersion: 3, server: { status: "online" }, tasks: [], workspaces: [],
    archivedWorkspaces: [], boardTasks: [], boardLayout: { columnOrder: [] }, deferredInputs: [],
    messageReceipts: [], pendingApprovals: [], settings: { provider: "codex", models: [],
      modelOptionsByProvider: {}, reasoningOptions: [], reasoningOptionsByProvider: {}, modeOptions: [],
      quickMessages: { global: [], workspaces: {}, streams: {} } } };
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== "agent-hub.test") return route.abort();
    if (url.pathname === "/") {
      const html = renderThemeHtml(await readFile(new URL("index.html", ROOT), "utf8"), registry, { nonce })
        .replace("</head>", `<style nonce="${nonce}">.task-time, .provider-dot { visibility: hidden !important; }</style></head>`)
        .replace(/\s*<script src="https:\/\/telegram\.org\/[^>]+><\/script>/u, "")
        .replace(/\s*<script src="\/(?:browser-device-auth|hub-client)\.js" defer><\/script>/gu, "");
      return route.fulfill({ contentType: "text/html", body: html,
        headers: { "Content-Security-Policy": `style-src 'self' 'nonce-${nonce}'` } });
    }
    if (url.pathname === "/api/snapshot" || url.pathname === "/api/control") {
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(url.pathname.endsWith("control") ? { ok: true, result: snapshot } : snapshot) });
    }
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    if (relative.split("/").some((part) => !part || part === "." || part === "..")) return route.fulfill({ status: 404 });
    try {
      const type = relative.endsWith(".css") ? "text/css" : /\.(?:m?js)$/u.test(relative) ? "text/javascript" : relative.endsWith(".svg") ? "image/svg+xml" : relative.endsWith(".png") ? "image/png" : "application/octet-stream";
      return route.fulfill({ contentType: type, body: await readFile(new URL(relative, ROOT)) });
    } catch { return route.fulfill({ status: 404 }); }
  });
  await page.goto("https://agent-hub.test/");
  await page.waitForFunction(() => typeof window.AgentHub === "object");
  await page.locator("[data-theme-select]").selectOption("cauldron", { force: true });
  await publish(page);
}

async function launch() {
  const { chromium } = await import("playwright");
  return launchTestChromium(chromium, { headless: true });
}

async function paintChange(page, before, after, { inset = 8, minBrightContrast = 0 } = {}) {
  return page.evaluate(async ({ encoded, inset, minBrightContrast }) => {
    const images = await Promise.all(encoded.map(async (value) => createImageBitmap(await (await fetch(`data:image/png;base64,${value}`)).blob())));
    const [image] = images;
    const canvas = new OffscreenCanvas(image.width, image.height);
    const ctx = canvas.getContext("2d");
    const data = images.map((value) => { ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.drawImage(value, 0, 0); return ctx.getImageData(0, 0, canvas.width, canvas.height).data; });
    let changed = 0;
    function luminance(pixels, offset) {
      const linear = channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
      return [0.2126, 0.7152, 0.0722].reduce((sum, weight, k) => sum + weight * linear(pixels[offset + k] / 255), 0);
    }
    for (let y = inset; y < image.height - inset; y += 1) for (let x = inset; x < image.width - inset; x += 1) {
      const i = (y * image.width + x) * 4;
      if (Math.max(...[0, 1, 2].map(channel => Math.abs(data[0][i + channel] - data[1][i + channel]))) <= 8) continue;
      if (!minBrightContrast || (luminance(data[0], i) + .05) / (luminance(data[1], i) + .05) >= minBrightContrast) changed += 1;
    }
    for (const value of images) value.close();
    return changed;
  }, { encoded: [before.toString("base64"), after.toString("base64")], inset, minBrightContrast });
}

async function evidence(name, bytes) {
  const directory = process.env.AGENT_HUB_TEST_EVIDENCE_DIR;
  if (directory) { await mkdir(directory, { recursive: true }); await writeFile(join(directory, name), bytes); }
}

test("The inner rail frame follows the selected stream when both streams are running", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await open(page);
    await page.locator("[data-theme-select]").selectOption("nexus", { force: true });
    await publish(page, { otherRunning: true });
    const cards = [page.locator(RAIL), page.locator('.activity-stream-item[data-activity-task-id="task-1"]')];
    for (const selected of [0, 1, 0]) {
      await cards[selected].click();
      await frames(page);
      for (const [index, card] of cards.entries()) {
        assert.equal(await card.locator(".activity-run-frame-inner").isVisible(), index === selected);
        assert.equal(await card.getAttribute("aria-pressed"), String(index === selected));
        assert.equal(await card.locator(":is(.stream-run-track, .stream-run-compositor):visible").count(), 1);
      }
    }
    await publish(page, { running: false, otherRunning: true });
    assert.ok(await cards[0].locator(".activity-run-frame-inner").isVisible());
    assert.equal(await cards[0].locator(":is(.stream-run-track, .stream-run-compositor):visible").count(), 0);
    await page.evaluate(() => {
      const stream = { workspaceId: "workspace-0", streamId: "stream-0", provider: "codex" };
      window.AgentHub.setTasks([
        { ...stream, id: "live", threadId: "current-thread", status: "running", running: true, selected: true },
        { ...stream, id: "history", threadId: "older-thread", status: "ready" },
      ]);
      window.AgentHub.selectTask("history");
    });
    await frames(page);
    const representative = page.locator('.activity-stream-item[data-activity-task-id="live"]');
    assert.ok(await representative.locator(".activity-run-frame-inner").isVisible());
    assert.equal(await representative.getAttribute("aria-pressed"), "true");
  } finally { await browser.close(); }
});

test("Jedi Archives Default leaves a clear pixel inside both running rail borders", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 844 } });
    await open(page);
    await page.locator("[data-theme-select]").selectOption("jedi-archives", { force: true });
    await publish(page, { otherRunning: true });
    for (const effect of ["static", "dynamic"]) {
      await setting(page, "streamStatusEffect", effect);
      const gaps = await page.locator(".activity-stream-item[data-running]").evaluateAll(cards => cards.map(card => {
        const line = card.querySelector(".stream-run-solid");
        const path = line.getBoundingClientRect();
        const box = card.getBoundingClientRect();
        const halfStroke = parseFloat(getComputedStyle(line).strokeWidth) / 2;
        return [path.left - box.left, box.right - path.right, path.top - box.top, box.bottom - path.bottom]
          .map(distance => distance - halfStroke);
      }));
      assert.equal(gaps.length, 2);
      for (const gap of gaps) assert.ok(gap.every(px => Math.abs(px - 2) < .05), effect + " rail gaps " + gap);
    }
  } finally { await browser.close(); }
});

test("Nexus: both outer rail edges stay visible beside the elapsed time", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    await open(page);
    await page.locator("[data-theme-select]").selectOption("nexus", { force: true });
    await setting(page, "streamStatusEffect", "static");
    const card = page.locator(RAIL);
    const capture = async () => {
      const box = await card.boundingBox();
      const images = [];
      for (const x of [box.x, box.x + box.width - 7]) {
        const clip = { x, y: box.y + box.height / 2 - 4, width: 7, height: 8 };
        images.push(await page.screenshot({ clip, scale: "device" }));
      }
      return images;
    };
    const visible = await capture();
    await card.locator(".activity-run-frame use").first().evaluate(node => node.setAttribute("opacity", "0"));
    const hidden = await capture();
    for (const [i, side] of ["left", "right"].entries()) {
      const pixels = await paintChange(page, visible[i], hidden[i], { inset: 0, minBrightContrast: 2.5 });
      assert.ok(pixels >= 16, `${side} outer edge has only ${pixels} contrasting pixels`);
    }
    await card.locator(".activity-run-frame use").first().evaluate(node => node.removeAttribute("opacity"));
    for (const running of [false, true]) {
      await publish(page, { running, otherRunning: true });
      const edges = await capture();
      for (const [i, side] of ["left", "right"].entries()) {
        // The card changes rows. Exclude the wallpaper at the crop boundary.
        assert.equal(await paintChange(page, visible[i], edges[i], { inset: 2 }), 0,
          `${side} selected rim changed when running=${running}`);
      }
    }
  } finally { await browser.close(); }
});

test("Cauldron: solid and dotted paths follow the painted tile through its corner", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1000 } });
    await open(page);
    for (const selector of [TAB, RAIL]) {
      const card = page.locator(selector);
      for (const dotted of [false, true]) {
        await card.evaluate((node, dotted) => node.toggleAttribute("data-interstream-run", dotted), dotted);
        await frames(page);
        const distances = await card.evaluate(node => {
          const tile = node.matches(".activity-stream-item") ? node : node.querySelector(".stream-tab-card");
          const box = tile.getBoundingClientRect();
          const style = getComputedStyle(tile);
          const rim = getComputedStyle(tile, "::after");
          const right = box.right - parseFloat(style.borderRightWidth) - parseFloat(rim.right);
          const top = box.top + parseFloat(style.borderTopWidth) + parseFloat(rim.top);
          // Sample the center of the grey band in tile-frame.svg's 16-unit corner slice.
          const scale = parseFloat(rim.borderImageWidth) / 16;
          const targets = [[18, 4.5], [7.5, 7.5], [4.5, 18]]
            .map(([x, y]) => ({ x: right - x * scale, y: top + y * scale }));
          const path = node.querySelector(".stream-frame-outline");
          const matrix = path.ownerSVGElement.getScreenCTM().multiply(path.transform.baseVal.consolidate().matrix);
          const length = path.getTotalLength();
          const nearest = targets.map(() => Infinity);
          for (let offset = 0; offset < length; offset += .25) {
            const sample = path.getPointAtLength(offset).matrixTransform(matrix);
            targets.forEach(({ x, y }, index) => {
              nearest[index] = Math.min(nearest[index], Math.hypot(sample.x - x, sample.y - y));
            });
          }
          return nearest;
        });
        assert.ok(distances.every(value => value < .6), selector + " tile-edge distances " + distances);
      }
    }
  } finally { await browser.close(); }
});

test("Meadow: dotted ready and compaction tracks contrast with a sunlit background", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1000 } });
    await open(page);
    await page.locator("[data-theme-select]").selectOption("meadow", { force: true });
    await setting(page, "streamStatusEffect", "static");
    await publish(page, { unread: true, revision: 1, interstreamCompaction: true });
    const card = page.locator(RAIL);
    // Use one bright field so a dark patch in the photograph cannot mask a regression.
    await card.locator(".stream-tab-card").evaluate(node => node.style.setProperty("background", "#d7c568", "important"));
    for (const selector of [".stream-ready-strike", ".stream-maintenance-track"]) {
      const track = card.locator(selector);
      const visible = await card.screenshot();
      await track.evaluate(node => node.style.visibility = "hidden");
      const background = await card.screenshot();
      await track.evaluate(node => node.style.visibility = "");
      // Meadow uses dark green ink on a light field. Compare brighter pixels first.
      assert.ok(await paintChange(page, background, visible, { inset: 3, minBrightContrast: 3 }) > 12, selector);
    }
  } finally { await browser.close(); }
});

test("Ready strike remains visible on every theme", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1000 } });
    const errors = []; page.on("pageerror", (error) => errors.push(error.message));
    await open(page);
    await setting(page, "streamStatusEffect", "static");
    await publish(page, { running: true, unread: true, revision: 1 });
    for (const theme of registry.themes) {
      await page.locator("[data-theme-select]").selectOption(theme.id, { force: true });
      await frames(page);
      const card = page.locator(RAIL);
      const eyes = await page.locator(".activity-read-button svg").evaluateAll(nodes =>
        nodes.map(node => getComputedStyle(node.querySelector("path")).fill));
      assert.equal(eyes.length, 2);
      const opaque = await page.locator(".activity-read-button").evaluateAll(buttons => {
        const ctx = new OffscreenCanvas(1, 1).getContext("2d");
        return buttons.every(button => {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = getComputedStyle(button).backgroundColor;
          ctx.fillRect(0, 0, 1, 1);
          return ctx.getImageData(0, 0, 1, 1).data[3] === 255;
        });
      });
      assert.ok(opaque, theme.id + ": opaque read button backgrounds");
      const reachable = await page.locator(".activity-read-button").evaluateAll(buttons =>
        buttons.every(button => {
          const box = button.getBoundingClientRect();
          return [box.left + 2, box.right - 2].every(x =>
            button.contains(document.elementFromPoint(x, box.top + box.height / 2)));
        }));
      assert.ok(reachable, theme.id + ": both edges of each read button receive clicks");
      for (const selector of [TAB, RAIL]) {
        const target = page.locator(selector);
        const clearance = await target.evaluate(node => {
          const strike = node.querySelector(".stream-ready-strike");
          const line = strike.getBoundingClientRect();
          const probe = document.createElement("span");
          probe.style.color = "var(--accent)";
          node.append(probe);
          const accent = getComputedStyle(probe).color;
          probe.remove();
          const title = node.querySelector(".stream-tab-title");
          const time = node.querySelector(".task-time");
          return {
            accent,
            readyColor: getComputedStyle(strike).stroke,
            maintenanceColor: getComputedStyle(node.querySelector(".stream-maintenance-track")).stroke,
            question: Boolean(title.querySelector(".stream-attention-question")?.getBoundingClientRect().width),
            gap: line.top - Math.max(title.getBoundingClientRect().bottom, time.getBoundingClientRect().bottom),
          };
        });
        assert.equal(clearance.question, true);
        const eyeColor = theme.id === "jedi-archives" ? "rgb(48, 95, 135)" : clearance.accent;
        assert.deepEqual(eyes, [eyeColor, eyeColor], theme.id + ": read buttons");
        assert.equal(clearance.readyColor, clearance.accent, `${theme.id}/${selector}: ready color`);
        assert.equal(clearance.maintenanceColor, clearance.accent, `${theme.id}/${selector}: maintenance color`);
        assert.ok(clearance.gap >= 2, `${theme.id}/${selector}: ready line clearance ${clearance.gap}px`);
      }
      const strike = card.locator(".stream-ready-strike");
      const geometry = await card.boundingBox();
      const visible = await card.screenshot();
      await strike.evaluate(node => { node.style.visibility = "hidden"; });
      const hidden = await card.screenshot();
      await strike.evaluate(node => { node.style.visibility = ""; });
      assert.ok(await paintChange(page, visible, hidden) > 6, theme.id);
      assert.deepEqual(await card.boundingBox(), geometry);
      await evidence(theme.id + "-ready.png", visible);
    }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

test("Cauldron: rail keeps node/finite-final identity and idle/reduced-motion rules", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1000 } }); await open(page);
    await page.evaluate(() => { document.documentElement.dataset.streamStatusEffect = "dynamic"; window.keptRail = document.querySelector('.activity-stream-item[data-activity-task-id="task-0"]'); });
    await frames(page);
    const initial = await page.locator(RAIL).evaluate((node) => Number(node.getAnimations({ subtree: true })[0].currentTime));
    for (let tick = 1; tick <= 3; tick += 1) await publish(page, { tick });
    await page.waitForFunction(({ selector, initial }) => Number(document.querySelector(selector).getAnimations({ subtree: true })[0]?.currentTime) > initial + 100, { selector: RAIL, initial });
    assert.equal(await page.locator(RAIL).evaluate((node) => node === window.keptRail), true);
    assert.equal(await page.locator(TAB).getAttribute("data-running"), "");
    assert.equal(await page.locator('.stream-tab[data-stream-tab-id="stream-1"]').getAttribute("data-running"), null);
    assert.equal(await page.locator('.activity-stream-item[data-activity-task-id="task-1"][data-running]').count(), 0);
    await publish(page, { tick: 4, running: false, unread: true, revision: 1 });
    await page.waitForFunction((selector) => document.querySelector(selector).getAnimations({ subtree: true }).length > 0, RAIL);
    await page.waitForFunction((selector) => Number(document.querySelector(selector).getAnimations({ subtree: true })[0]?.currentTime) > 250, RAIL);
    const arrivalImage = await page.locator(RAIL).screenshot({ animations: "allow" });
    await evidence("finite-arrival.png", arrivalImage);
    const finalTime = await page.locator(RAIL).evaluate((node) => Number(node.getAnimations({ subtree: true })[0].currentTime));
    await publish(page, { tick: 5, running: false, unread: true, revision: 1 });
    assert.equal(await page.locator(RAIL).evaluate((node) => node === window.keptRail), true);
    await page.waitForFunction(({ selector, finalTime }) => Number(document.querySelector(selector).getAnimations({ subtree: true })[0]?.currentTime) > finalTime + 100, { selector: RAIL, finalTime });
    await page.waitForFunction((selector) => document.querySelector(selector).getAnimations({ subtree: true }).every((a) => a.playState === "finished"), RAIL, { timeout: 5000 });
    await publish(page, { tick: 6, running: false, unread: true, revision: 1 });
    assert.equal(await page.locator(RAIL).evaluate((node) => node.getAnimations({ subtree: true }).length), 0, "same completed final must not replay");
    await publish(page, { tick: 7, running: false, unread: true, revision: 2 });
    assert.ok(await page.locator(RAIL).evaluate((node) => node.getAnimations({ subtree: true }).some((a) => a.playState === "running")));
    await publish(page, { tick: 8, running: false, unread: false, revision: 2 });
    assert.equal(await page.locator(RAIL).evaluate((node) => node.getAnimations({ subtree: true }).length), 0);
    const readImage = await page.locator(RAIL).screenshot({ animations: "allow" });
    assert.ok(await paintChange(page, readImage, arrivalImage) > 6, "finite arrival must be visible inside the frame");
    await evidence("read.png", readImage);
    await page.emulateMedia({ reducedMotion: "reduce" }); await publish(page, { tick: 9 });
    assert.equal(await page.locator(RAIL).evaluate((node) => node.getAnimations({ subtree: true }).length), 0);
    await page.locator(RAIL).click();
    assert.equal(await page.locator(RAIL).getAttribute("aria-pressed"), "true", "status paint must leave the original button clickable");
  } finally { await browser.close(); }
});

test("The head leads a fading trail and the lower ready line fades at both ends", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1000 } });
    await open(page);
    await page.locator("[data-theme-select]").selectOption("nexus", { force: true });
    await setting(page, "streamStatusEffect", "static");
    await publish(page, { running: true, unread: true, revision: 1 });
    const card = page.locator('.task-workspace-item[data-running]').first();
    const probes = await card.evaluate(node => {
      const layer = node.querySelector(".stream-effect-layer");
      const frame = node.getBoundingClientRect();
      const line = node.querySelector(".stream-ready-strike").getBoundingClientRect();
      const path = node.querySelector(".stream-frame-outline");
      const matrix = layer.getScreenCTM().multiply(path.transform.baseVal.consolidate().matrix);
      const trail = [.025, .15, .28].map(fraction => {
        const p = path.getPointAtLength(path.getTotalLength() * fraction).matrixTransform(matrix);
        return [p.x - frame.left, p.y - frame.top];
      });
      const ready = [.04, .5, .96].map(fraction => [line.left + line.width * fraction - frame.left, line.top - frame.top]);
      return [...trail, ...ready];
    });
    const painted = await card.screenshot();
    await card.locator(".stream-effect-layer").evaluate(node => { node.style.visibility = "hidden"; });
    const background = await card.screenshot();
    const samples = await page.evaluate(async ({ pngs, probes }) => {
      const rasters = await Promise.all(pngs.map(async png => {
        const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64," + png)).blob());
        const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
        ctx.drawImage(bitmap, 0, 0);
        bitmap.close();
        return ctx;
      }));
      return probes.map(([x, y]) => {
        const [a, b] = rasters.map(ctx => ctx.getImageData(Math.round(x) - 1, Math.round(y) - 1, 3, 3).data);
        return a.reduce((max, channel, i) => i % 4 === 3 ? max : Math.max(max, Math.abs(channel - b[i])), 0);
      });
    }, { pngs: [painted, background].map(bytes => bytes.toString("base64")), probes });
    const [tail, body, head, left, center, right] = samples;
    assert.ok(tail < body && body < head, `trail intensity: ${samples}`);
    assert.ok(center > 2 * Math.max(left, right) && center > 10, `ready intensity: ${samples}`);
  } finally { await browser.close(); }
});

test("Running frames follow the saved effect in both system motion modes", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    await open(page);
    await page.locator('[data-panel-open="settings"]').click();
    const prefs = page.locator("[data-stream-preferences]");
    const dynamic = prefs.getByRole("button", { name: "Динамичный" });
    const stationary = prefs.getByRole("button", { name: "Статичный" });
    const cards = [TAB, ".task-workspace-item[data-running]"];
    const sample = (card, compositor) => card.evaluate((node, compositor) => {
      const track = node.querySelector(".stream-run-track");
      const sprite = node.querySelector(".stream-run-sprite");
      const svgShown = getComputedStyle(track).display !== "none";
      const compositorShown = sprite && getComputedStyle(sprite.parentElement).display !== "none";
      if (svgShown === compositor || Boolean(compositorShown) !== compositor) {
        throw new Error("Unexpected running frame layer");
      }
      const position = () => compositor
        ? getComputedStyle(sprite, "::before").transform
        : getComputedStyle(track).strokeDashoffset;
      const before = position();
      return new Promise(resolve => {
        const start = performance.now();
        function nextFrame(now) {
          if (now - start < 100) requestAnimationFrame(nextFrame);
          else resolve([before, position()]);
        }
        requestAnimationFrame(nextFrame);
      });
    }, compositor);
    // With no saved choice, the default still follows reduced motion.
    for (const selector of cards) {
      const [before, after] = await sample(page.locator(selector).first(), false);
      assert.equal(before, after, `${selector}: implicit default under reduce`);
    }
    // The default looks selected, but the first click must still be saved.
    await dynamic.click();
    assert.equal(await page.evaluate(() => localStorage.getItem("agent-hub-stream-status-effect")), "dynamic");

    for (const theme of ["cauldron", "nexus"]) {
      await page.locator("[data-theme-select]").selectOption(theme, { force: true });
      for (const preference of ["reduce", "no-preference", "reduce"]) {
        await page.emulateMedia({ reducedMotion: preference });
        await frames(page);
        assert.equal(await dynamic.getAttribute("aria-pressed"), "true");
        assert.equal(await page.locator('.stream-tab[data-stream-tab-id="stream-1"] .stream-run-track').isVisible(), false);
        for (const selector of cards) {
          const [before, after] = await sample(page.locator(selector).first(), theme === "nexus");
          assert.notEqual(before, after, `${theme}/${preference}/${selector}: dynamic`);
        }
      }
      await stationary.click();
      for (const preference of ["reduce", "no-preference"]) {
        await page.emulateMedia({ reducedMotion: preference });
        for (const selector of cards) {
          const [before, after] = await sample(page.locator(selector).first(), false);
          assert.equal(before, after, `${theme}/${preference}/${selector}: static`);
        }
      }
      assert.equal(await stationary.getAttribute("aria-pressed"), "true");
      await dynamic.click();
    }
    const note = prefs.getByText("Эффект показан без анимации", { exact: false });
    assert.equal(await note.count(), 0);

    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.reload();
    await page.waitForFunction(() => typeof window.AgentHub === "object");
    await publish(page);
    await page.locator("[data-theme-select]").selectOption("nexus", { force: true });
    await frames(page);
    for (const selector of cards) {
      const [before, after] = await sample(page.locator(selector).first(), true);
      assert.notEqual(before, after, `${selector}: saved dynamic after reload`);
    }
  } finally { await browser.close(); }
});

test("Every theme keeps the first and adjacent Stream tabs on their own edges", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1379, height: 900 } });
    await open(page);
    await page.evaluate(() => window.AgentHub.setSelection({
      streamCardGapEnabled: true, streamOrderMode: "manual", streamCardWidthMode: "fixed", streamCardFixedWidth: 120,
    }));
    await publish(page, { running: false, interstreamCompaction: true });
    const track = page.locator('.stream-tabs[data-stream-card-gap-mode="on"] .stream-tabs-track');
    for (const theme of registry.themes) {
      await page.locator("[data-theme-select]").selectOption(theme.id, { force: true });
      await frames(page);
      const geometry = await track.evaluate(strip => {
        const [first, second] = [...strip.querySelectorAll(".stream-tab")].map(tab => tab.getBoundingClientRect());
        const tab = strip.querySelector("[data-maintenance]");
        const bounds = tab.getBoundingClientRect();
        const line = tab.querySelector(".stream-maintenance-track").getBoundingClientRect();
        const idle = getComputedStyle(strip.querySelector(".stream-tab:not([data-current])"), "::before");
        return {
          start: first.left - strip.getBoundingClientRect().left,
          gap: second.left - first.right,
          sides: [idle.left, idle.right, idle.borderLeftWidth, idle.borderRightWidth],
          inset: [line.left - bounds.left, bounds.right - line.right],
        };
      });
      assert.equal(geometry.start, 0, theme.id);
      assert.equal(geometry.gap, 3, theme.id);
      assert.deepEqual(geometry.sides, ["0px", "0px", "1px", "1px"], theme.id);
      // The ceramic rim is wider than a plain two-pixel stroke.
      const axis = theme.id === "cauldron" ? 2 : 1;
      assert.ok(geometry.inset.every(value => Math.abs(value - axis) < .1),
        theme.id + ": compaction offsets " + geometry.inset);
    }
  } finally { await browser.close(); }
});

test("Turning off Stream gaps restores the original compaction contour", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1379, height: 900 } });
    await open(page);
    await page.evaluate(() => window.AgentHub.setSelection({
      streamCardGapEnabled: true, streamCardWidthMode: "fixed", streamCardFixedWidth: 120,
    }));
    await publish(page, { running: false, interstreamCompaction: true });
    await page.evaluate(() => window.AgentHub.setSelection({ streamCardGapEnabled: false }));
    const card = page.locator('.stream-tabs[data-stream-card-gap-mode="off"] .stream-tab[data-maintenance]');
    for (const [theme, axis] of [["notebook", 4.5], ["one-c", 4.5], ["cauldron", 6.5], ["nexus", 1]]) {
      await page.locator("[data-theme-select]").selectOption(theme, { force: true });
      await frames(page);
      const offsets = await card.evaluate(tab => {
        const bounds = tab.getBoundingClientRect();
        const line = tab.querySelector(".stream-maintenance-track").getBoundingClientRect();
        return [line.left - bounds.left, bounds.right - line.right];
      });
      assert.ok(offsets.every(value => Math.abs(value - axis) < .1), theme + ": " + offsets);
    }
  } finally { await browser.close(); }
});

test("Nexus: tab edges and the running highlight stay aligned through hover and selection", async () => {
  const browser = await launch();
  try {
    const scale = 4;
    const page = await browser.newPage({ viewport: { width: 1379, height: 900 }, deviceScaleFactor: scale });
    await open(page);
    await setting(page, "streamStatusEffect", "dynamic");
    await publish(page, { otherRunning: true });
    const first = page.locator(TAB);
    const second = page.locator('.stream-tab[data-stream-tab-id="stream-1"]');
    const axis = tab => tab.evaluate(node => {
      const compositor = node.querySelector(".stream-run-compositor");
      const rect = compositor.getBoundingClientRect();
      const inset = parseFloat(getComputedStyle(compositor).paddingLeft) / 2;
      return { x: rect.left + inset, right: rect.right - inset };
    });
    const svgLeftAxis = tab => tab.locator(".stream-frame-outline").evaluate(path => {
      const length = path.getTotalLength();
      const left = Math.min(...Array.from({ length: 64 }, (_, index) => path.getPointAtLength(length * index / 64).x));
      return path.ownerSVGElement.getBoundingClientRect().left + path.transform.baseVal.getItem(0).matrix.e + left;
    });
    async function paintedSide(tab, x, time) {
      const bounds = await tab.boundingBox();
      const ring = tab.locator(".stream-run-compositor");
      const clip = { x: Math.floor(x) - 2, y: Math.floor(bounds.y + bounds.height / 2) - 2, width: 5, height: 4 };
      await ring.evaluate((node, at) => {
        const [animation] = node.getAnimations({ subtree: true });
        animation.pause();
        animation.currentTime = at;
        node.style.opacity = "0";
      }, time);
      const idle = await page.screenshot({ clip });
      await ring.evaluate(node => { node.style.opacity = ""; });
      const active = await page.screenshot({ clip });
      await ring.evaluate(node => node.getAnimations({ subtree: true })[0].play());
      return await paintChange(page, idle, active, { inset: 0 }) / (clip.height * scale);
    }
    for (const theme of ["nexus", "nexus-sky"]) {
      await page.locator("[data-theme-select]").selectOption(theme, { force: true });
      await page.evaluate(() => window.AgentHub.setSelection({
        streamCardGapEnabled: true, streamOrderMode: "manual", streamCardWidthMode: "fixed", streamCardFixedWidth: 112,
      }));
      await page.locator('.stream-tabs[data-stream-card-gap-mode="on"]').waitFor();
      const positions = await Promise.all([first, second].map(tab => tab.boundingBox()));
      for (const current of [first, second]) {
        await current.click();
        await frames(page);
        if (current === first) {
          // A fresh snapshot refreshes the tab in place without changing its size.
          await publish(page, { otherRunning: true, tick: 1 });
        }
        for (const [index, tab] of [first, second].entries()) {
          await tab.locator(".stream-run-compositor").waitFor();
          await page.mouse.move(2, 2);
          const atRest = await axis(tab);
          await tab.hover();
          await frames(page);
          const highlight = await axis(tab);
          const bounds = positions[index];
          const expected = bounds.x + 1;
          assert.deepEqual(await tab.boundingBox(), bounds, `${theme}: tab layout is fixed`);
          assert.deepEqual(highlight, atRest, `${theme}: hover does not move the outline`);
          assert.ok(Math.abs(highlight.x - expected) < .1,
            `${theme}: left edge at ${expected}, highlight at ${highlight.x}`);
          assert.ok(Math.abs(highlight.right - (bounds.x + bounds.width - 1)) < .1);
          assert.ok(Math.abs(await svgLeftAxis(tab) - expected) < .1, `${theme}: SVG and animated axes agree`);
          const leftWidth = await paintedSide(tab, highlight.x, 967);
          const rightWidth = await paintedSide(tab, highlight.right, 0);
          assert.ok(leftWidth >= 2 * scale - 1 && Math.abs(leftWidth - rightWidth) <= 1,
            `${theme}: painted widths left=${leftWidth}, right=${rightWidth}`);
        }
      }
      await publish(page, { running: false, otherRunning: true, interstreamCompaction: true });
      for (const current of [first, second]) {
        await current.click();
        await frames(page);
        const bounds = await first.boundingBox();
        const [left, right] = await first.locator(".stream-maintenance-track").evaluate(node => {
          const box = node.getBoundingClientRect();
          return [box.left, box.right];
        });
        assert.ok(Math.abs(left - (bounds.x + 1)) < .1, `${theme}: compaction starts at ${left}, frame at ${bounds.x + 1}`);
        assert.ok(Math.abs(right - (bounds.x + bounds.width - 1)) < .1, `${theme}: compaction ends at ${right}, frame at ${bounds.x + bounds.width - 1}`);
      }
      await publish(page, { otherRunning: true });
      await page.evaluate(() => window.AgentHub.setSelection({ streamCardGapEnabled: false }));
      await frames(page);
      assert.ok(Math.abs((await axis(first)).x - ((await first.boundingBox()).x + 1)) < .1);
    }
  } finally { await browser.close(); }
});

test("Nexus: the running highlight follows the full frame without resetting on snapshots", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await open(page);
    await page.locator("[data-theme-select]").selectOption("nexus", { force: true });
    await setting(page, "streamStatusEffect", "dynamic");
    const cards = [TAB, RAIL, ".task-workspace-item[data-running]"];
    for (const selector of cards) {
      const card = page.locator(selector).first();
      const moving = card.locator(".stream-run-compositor");
      await moving.waitFor();
      assert.equal(await card.locator(".stream-run-track").isVisible(), false);
      const [frame, ring] = await Promise.all([card.boundingBox(), moving.boundingBox()]);
      for (const key of ["x", "y", "width", "height"]) {
        assert.ok(Math.abs(frame[key] - ring[key]) < .2, `${selector}: ${key}`);
      }
      assert.equal(await moving.evaluate(node => getComputedStyle(node).pointerEvents), "none");
      const positions = await moving.evaluate(node => {
        const [animation] = node.getAnimations({ subtree: true });
        animation.currentTime = 5000;
        const angles = [];
        for (const time of [5000, 5500, 6000, 6500]) {
          animation.currentTime = time;
          angles.push(getComputedStyle(node.firstElementChild, "::before").transform);
        }
        return angles;
      });
      assert.equal(new Set(positions).size, 4, selector);
    }

    const tabCompositor = page.locator(TAB).locator(".stream-run-compositor");
    const tabAnimation = await tabCompositor.evaluateHandle(node => node.getAnimations({ subtree: true })[0]);
    try {
      for (const tick of [1, 2, 3]) {
        await publish(page, { tick });
        assert.ok(await tabCompositor.evaluate((node, expected) =>
          node.getAnimations({ subtree: true }).includes(expected), tabAnimation),
        "snapshot refresh keeps the tab animation itself running");
      }
    } finally {
      await tabAnimation.dispose();
    }
    for (const selector of cards) {
      assert.ok(await page.locator(selector).first().locator(".stream-run-compositor").evaluate(node =>
        node.getAnimations({ subtree: true })[0]?.currentTime >= 6500));
    }
    await evidence("nexus-dynamic-full.png", await page.screenshot());

    await page.setViewportSize({ width: 1100, height: 800 });
    await frames(page);
    const rail = page.locator(RAIL);
    assert.ok(await rail.locator(".stream-run-compositor").isVisible());
    await page.emulateMedia({ reducedMotion: "reduce" });
    await frames(page);
    assert.ok(await rail.locator(".stream-run-compositor").isVisible());
    assert.equal(await rail.locator(".stream-run-track").isVisible(), false);
    assert.ok(await rail.evaluate(node =>
      node.getAnimations({ subtree: true })[0]?.currentTime >= 6500));
  } finally { await browser.close(); }
});

test("A new unread final restarts only the tab flash while a previous flash is active", async (t) => {
  const browser = await launch();
  try {
    for (const theme of ["nexus", "nexus-sky"]) await t.test(theme, async () => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      try {
        await open(page);
        await page.locator("[data-theme-select]").selectOption(theme, { force: true });
        await setting(page, "streamStatusEffect", "dynamic");
        const tab = page.locator(TAB);
        await publish(page, { tick: 1, unread: true, revision: 101 });
        await tab.evaluate(async node => {
          const animations = node.getAnimations({ subtree: true });
          window.firstAnswerFlash = animations.find(a => a.animationName === "stream-answer-arrival");
          window.runningHighlight = animations.find(a => a.animationName === "stream-sprite-clockwise");
          window.firstAnswerFlash.pause();
          await window.firstAnswerFlash.ready;
          window.firstAnswerFlash.currentTime = 890;
        });
        await publish(page, { tick: 2, unread: true, revision: 101 });
        const repeat = await tab.evaluate(node => {
          const flash = node.getAnimations({ subtree: true }).find(a => a.animationName === "stream-answer-arrival");
          return { same: flash === window.firstAnswerFlash, time: flash?.currentTime };
        });
        assert.deepEqual(repeat, { same: true, time: 890 });

        await publish(page, { tick: 3, unread: true, revision: 102 });
        const arrival = await tab.evaluate(node => {
          const animations = node.getAnimations({ subtree: true });
          const flash = animations.find(a => a.animationName === "stream-answer-arrival");
          return {
            sameFlash: flash === window.firstAnswerFlash, time: flash?.currentTime,
            sameRunning: animations.includes(window.runningHighlight),
          };
        });
        assert.equal(arrival.sameRunning, true);
        assert.equal(arrival.sameFlash, false, "the newer final needs its own flash");
        assert.ok(arrival.time >= 0 && arrival.time < repeat.time);

        await publish(page, { tick: 4, unread: false, revision: 102 });
        assert.deepEqual(await tab.evaluate(node => {
          const animations = node.getAnimations({ subtree: true });
          return { flash: animations.some(a => a.animationName === "stream-answer-arrival"),
            sameRunning: animations.includes(window.runningHighlight) };
        }), { flash: false, sameRunning: true });
      } finally { await page.close(); }
    });
  } finally { await browser.close(); }
});

test("Inter-stream dots stay separated through a full lap under the server style policy", async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1000 } });
    await open(page);
    await page.locator("[data-theme-select]").selectOption("nexus", { force: true });
    await setting(page, "streamStatusEffect", "dynamic");
    await publish(page, { interstreamRun: true });
    for (const selector of [TAB, RAIL]) {
      const card = page.locator(selector);
      for (const time of [0, 250, 500, 750, 1000, 1250, 1500, 1750]) {
        const offsets = await card.evaluate((node, time) => {
          const track = node.querySelector(".stream-run-track");
          const [animation] = track.getAnimations();
          animation.pause();
          animation.currentTime = time;
          return [...track.querySelectorAll(".stream-run-dot")].map(dot =>
            parseFloat(getComputedStyle(dot).strokeDashoffset));
        }, time);
        assert.equal(new Set(offsets).size, 6, selector + " at " + time + " ms: " + offsets);
      }
      const positions = await card.evaluate(node => {
        const track = node.querySelector(".stream-run-track");
        const [animation] = track.getAnimations();
        const dot = track.querySelector(".stream-run-dot");
        return [404, 418, 480].map(time => {
          animation.currentTime = time;
          return [track, dot].map(part => parseFloat(getComputedStyle(part).strokeDashoffset));
        });
      });
      assert.deepEqual(positions[0], positions[1], selector + " holds the trail within a 30 Hz paint step");
      assert.ok(positions[2].every((position, index) => position < positions[1][index]),
        selector + " advances the entire trail on the next step");
    }
  } finally { await browser.close(); }
});
