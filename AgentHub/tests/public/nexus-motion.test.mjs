import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { launchBrowser } from "./composer-production.fixture.mjs";

test("Nexus light follows panel geometry and retires with motion, visibility or theme", { timeout: 25_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, reducedMotion: "no-preference" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("http://nexus.test/**", route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
    await page.goto("http://nexus.test/");
    await page.setContent(`<html data-theme="nexus" data-view="chat" data-surface="desktop"><head><style>
      body { margin: 0; } .app-header { height: 60px; position: relative; }
      main { display: flex; gap: 12px; } main > section { height: 600px; }
      .task-rail { width: 250px; } .chat { flex: 1; } .activity-rail { width: 250px; }
    </style></head><body><header class="app-header"></header><main>
      <section class="task-rail"></section><section class="chat"></section><section class="activity-rail"></section>
    </main></body></html>`);
    const assets = new URL("../../assets/web-app/", import.meta.url);
    await page.addStyleTag({ content: await readFile(new URL("themes/nexus/theme.css", assets), "utf8") });
    await page.addScriptTag({ content: await readFile(new URL("background-motion-preference.js", assets), "utf8") });
    await page.addScriptTag({ content: await readFile(new URL("themes/nexus/motion.js", assets), "utf8") });
    const count = n => page.waitForFunction(n => document.querySelectorAll(".nexus-contour-light").length === n, n);
    await count(4);
    const firstTransform = await page.locator(".nexus-edge-glint").first().evaluate(n => getComputedStyle(n).transform);
    await page.waitForFunction(previous => getComputedStyle(document.querySelector(".nexus-edge-glint")).transform !== previous, firstTransform);
    const paths = [];
    for (const scene of ["nexus", "nexus-refraction", "nexus-field"]) {
      await page.evaluate(scene => document.documentElement.dataset.background = scene, scene);
      await page.waitForFunction(scene => [...document.querySelectorAll(".nexus-contour-light")].every(n => n.dataset.scene === scene), scene);
      paths.push(await page.locator(".nexus-contour-scene").first().evaluate(n => getComputedStyle(n).maskImage));
      const projected = await page.locator(".nexus-contour-scene").evaluateAll(nodes => nodes.map(n => {
        const b = n.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height };
      }));
      for (const box of projected) {
        assert.ok(Math.abs(box.x - projected[0].x) < 1 && Math.abs(box.y - projected[0].y) < 1);
        assert.ok(box.w >= 1200 && box.h >= 800);
      }
    }
    assert.equal(new Set(paths).size, 3, "Each image has its own edge routes");
    await page.evaluate(() => { document.documentElement.dataset.theme = "orbit"; });
    await count(0);
    const loadingLayers = await page.evaluate(async () => {
      const root = document.documentElement;
      root.dataset.theme = "nexus-sky";
      root.dataset.backgroundLoading = "true";
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return document.querySelectorAll(".nexus-contour-light").length;
    });
    assert.equal(loadingLayers, 0, "the previous background must not construct an animation for the new theme");
    await page.evaluate(() => {
      document.documentElement.dataset.background = "nexus-sky-refraction";
      delete document.documentElement.dataset.backgroundLoading;
    });
    await count(4);
    assert.deepEqual(await page.locator(".nexus-contour-light").evaluateAll(nodes => nodes.map(n => n.dataset.scene)),
      Array(4).fill("nexus-refraction"));
    await page.evaluate(() => {
      window.pendingBackgroundScenes = [...document.querySelectorAll(".nexus-contour-scene")];
      window.pendingBackgroundAnimations = window.pendingBackgroundScenes.map(scene =>
        [...scene.querySelectorAll(".nexus-edge-glint")].flatMap(glint => glint.getAnimations()));
      document.documentElement.dataset.backgroundLoading = "true";
      document.querySelector(".task-rail").style.width = "380px";
    });
    await page.setViewportSize({ width: 1500, height: 900 });
    const resizedWhileLoading = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const scenes = [...document.querySelectorAll(".nexus-contour-scene")];
      return scenes.map((scene, index) => {
        const { x, y, width, height } = scene.getBoundingClientRect();
        const animations = [...scene.querySelectorAll(".nexus-edge-glint")].flatMap(glint => glint.getAnimations());
        const original = window.pendingBackgroundAnimations[index];
        return {
          aligned: width >= innerWidth - 1 && height >= innerHeight - 1
            && Math.abs(2 * x + width - innerWidth) < 2 && Math.abs(2 * y + height - innerHeight) < 2,
          sameScene: scene === window.pendingBackgroundScenes[index],
          sameAnimations: animations.length === original.length
            && animations.every((animation, i) => animation === original[i]),
        };
      });
    });
    assert.deepEqual(resizedWhileLoading, Array(4).fill({ aligned: true, sameScene: true, sameAnimations: true }));
    await page.evaluate(() => { delete document.documentElement.dataset.backgroundLoading; });
    await page.waitForFunction(() => [...document.querySelectorAll(".nexus-contour-light")].every(n => {
      const style = getComputedStyle(n), box = n.getBoundingClientRect();
      return Math.abs(box.left - parseFloat(style.getPropertyValue("--nexus-left"))) < 1
        && Math.abs(box.top - parseFloat(style.getPropertyValue("--nexus-top"))) < 1;
    }));
    assert.ok(await page.locator(".nexus-contour-light").evaluateAll(nodes => nodes.every(n => getComputedStyle(n).pointerEvents === "none" && n.getAttribute("aria-hidden") === "true")));
    await page.evaluate(() => {
      window.retiredNexusAnimations = [...document.querySelectorAll(".nexus-edge-glint")].flatMap(n => n.getAnimations());
      document.documentElement.dataset.backgroundMotion = "off";
    });
    await count(0);
    assert.ok(await page.evaluate(() => retiredNexusAnimations.every(animation => animation.playState === "idle")), "Removed glints stop their animations");
    await page.evaluate(() => document.documentElement.dataset.backgroundMotion = "on");
    await count(4);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await count(0);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await count(4);
    await page.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await count(0);
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event("visibilitychange"));
      document.documentElement.dataset.view = "dashboard";
    });
    await count(2);
    assert.equal(await page.locator("body > .nexus-contour-light").count(), 1);
    await page.evaluate(() => document.documentElement.dataset.theme = "orbit");
    await count(0);
    assert.deepEqual(errors, []);
    await page.close();
  } finally { await browser.close(); }
});

test("Nexus lights traverse the upper ribbon without flashing the neighboring edge", { timeout: 25_000 }, async () => {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1672, height: 941 }, reducedMotion: "no-preference" });
    await page.route("http://nexus.test/**", route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
    await page.goto("http://nexus.test/");
    await page.setContent(`<html data-theme="nexus" data-background="nexus" data-view="chat" data-surface="desktop">
      <style>body { margin: 0 } .chat { width: 100vw; height: 100vh }</style><body><main class="chat"></main></body></html>`);
    const assets = new URL("../../assets/web-app/", import.meta.url);
    await page.addStyleTag({ content: await readFile(new URL("themes/nexus/theme.css", assets), "utf8") });
    await page.addScriptTag({ content: await readFile(new URL("background-motion-preference.js", assets), "utf8") });
    await page.addScriptTag({ content: await readFile(new URL("themes/nexus/motion.js", assets), "utf8") });
    const glints = page.locator(".chat .nexus-edge-glint");
    assert.equal(await glints.count(), 6);
    const focus = async (progress, lightIndex = 4) => {
      await glints.evaluateAll(async (nodes, { progress, lightIndex }) => {
        nodes.forEach((node, index) => {
          const [animation] = node.getAnimations();
          const { duration } = animation.effect.getTiming();
          animation.pause();
          animation.effect.updateTiming({ delay: 0 });
          animation.currentTime = index === lightIndex ? progress * duration : 0;
        });
        await Promise.all(nodes.map(node => node.getAnimations()[0].ready));
        await new Promise(resolve => requestAnimationFrame(resolve));
      }, { progress, lightIndex });
    };
    const crop = (x, y) => page.screenshot({ clip: { x: x - 1, y: y - 1, width: 3, height: 3 } });
    await focus(0);
    const own = await crop(1347, 587);
    const neighbor = await crop(1365, 584);
    const seam = await crop(680, 676);
    // Sample the same light before, inside and past the former 12-unit break.
    for (const [phase, expectedX] of [[0.152, 668], [0.162, 680], [0.175, 695]]) {
      await focus(phase, 3);
      const center = await glints.nth(3).evaluate(node => {
        const box = node.getBoundingClientRect();
        return { x: box.x + box.width / 2, opacity: Number(getComputedStyle(node).opacity) };
      });
      assert.ok(Math.abs(center.x - expectedX) < 2 && center.opacity > 0.99, "the same bright glint crosses the seam");
      if (expectedX === 680) assert.notDeepEqual(await crop(680, 676), seam, "the mask passes light through the join");
    }
    // The fifth glint passes a separate ribbon here on its way to the right.
    await focus(0.763);
    assert.notDeepEqual(await crop(1347, 587), own, "the moving glint illuminates its own ribbon");
    assert.deepEqual(await crop(1365, 584), neighbor, "the neighboring ribbon retains its original brightness");
  } finally { await browser.close(); }
});
