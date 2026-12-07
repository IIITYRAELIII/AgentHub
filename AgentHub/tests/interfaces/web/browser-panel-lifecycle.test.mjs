import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../../../assets/web-app/browser-panel.js", import.meta.url), "utf8");

function fixture() {
  const elements = new Map();
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, {
      listeners: new Map(),
      querySelector: element,
      contains() { return false; },
      append(child) { child.parentElement = this; },
      replaceChildren() {},
      querySelectorAll(selector) {
        return selector.startsWith("button[data-browser-action]") ? [element('[data-browser-action="retry"]')] : [];
      },
      textContent: "",
      addEventListener(event, callback) { this.listeners.set(event, callback); },
    });
    return elements.get(selector);
  };
  const window = {};
  const calls = [];
  let state = "idle";
  let scheduled;
  let loseStart = false;
  const document = {
    querySelector: selector => selector === "[data-activity-browser]" ? null : element(selector),
    addEventListener() {}, hidden: false,
  };
  element('[data-browser-action="retry"]').dataset = { browserAction: "retry" };
  runInNewContext(source, {
    AbortController, document, window,
    setTimeout(callback) { scheduled = callback; return 1; },
    clearTimeout() { scheduled = null; },
  });
  const controller = window.AgentHubBrowserPanel;
  controller.bind(async ({ action }, signal) => {
    calls.push(action);
    if (action === "start") {
      if (loseStart) {
        loseStart = false;
        controller.setActive(false);
        signal.throwIfAborted();
      }
      if (state === "idle" || state === "failed") state = "starting";
    }
    return { state, tabs: [] };
  });
  return {
    controller, calls, status: () => element("[data-browser-status]").textContent,
    retry: () => element('[data-browser-action="retry"]'),
    owner(value) { state = value; },
    loseNextStart() { loseStart = true; },
    async tick() {
      const current = scheduled;
      assert.equal(typeof current, "function", "visible panel scheduled a poll");
      scheduled = null;
      await current();
    },
  };
}

test("returning to the panel starts Chromium after the first request was aborted before admission", async () => {
  const f = fixture();
  f.loseNextStart();
  f.controller.setActive(true);
  await f.tick();
  f.controller.setActive(true);
  await f.tick();
  assert.equal(f.calls.filter(action => action === "start").length, 2);
  assert.match(f.status(), /Запускается Chromium/u);
  f.owner("ready");
  await f.tick();
  assert.match(f.status(), /Открой вкладку/u);
});

test("a new idle Hub gets one start while the same visible panel remains open", async () => {
  const f = fixture();
  f.controller.setActive(true);
  await f.tick();
  await f.tick();
  assert.equal(f.calls.filter(action => action === "start").length, 1);
  f.owner("ready");
  await f.tick();
  f.owner("idle");
  await f.tick();
  await f.tick();
  assert.equal(f.calls.filter(action => action === "start").length, 2);
  assert.match(f.status(), /Запускается Chromium/u);
});

test("an explicit failure stays visible until the user retries", async () => {
  const f = fixture();
  f.controller.setActive(true);
  await f.tick();
  f.owner("failed");
  await f.tick();
  await f.tick();
  assert.equal(f.calls.filter(action => action === "start").length, 1);
  assert.equal(f.retry().hidden, false);
  f.retry().listeners.get("click")();
  await f.tick();
  assert.equal(f.calls.filter(action => action === "start").length, 2);
  assert.equal(f.retry().hidden, true);
});
