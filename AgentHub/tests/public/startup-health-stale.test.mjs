import { launchTestChromium } from "../../src/infrastructure/process/test-chromium.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";

const INITIAL_GENERATION = Date.now() - 14000;
const health = (generation = INITIAL_GENERATION, ready = false) => ({ ready, status: ready ? "ready" : "starting",
  startup: { startedAtMs: generation, operations: Array.from({ length: 17 }, (_, i) => ({
    id: `stage-${i}`, label: i === 7 ? "Инициализация провайдера" : `Этап ${i + 1}`,
    state: ready || i < 7 ? "completed" : i === 7 ? "running" : "pending",
  })) } });

async function fixture({ preferPublic = false } = {}) {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
  const browser = await launchTestChromium(chromium, { headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.addInitScript(preferPublic => {
    window.authHealthCalls = 0;
    window.privateHealthRequests = [];
    if (preferPublic) {
      window.__agentHubStartupRuntimeHealth = Object.assign((_requestId, signal) => {
        authHealthCalls += 1;
        return new Promise(resolve => privateHealthRequests.push({ signal, resolve }));
      }, { preferPublic: true });
    }
    window.healthRequests = []; window.recoveryRequests = [];
    document.addEventListener("agenthub:startup-recovery", e => recoveryRequests.push(e.detail));
    window.fetch = (url, init) => new Promise((resolve, reject) => {
      const item = { url, signal: init.signal, resolve, reject };
      window.healthRequests.push(item);
      // Deliberately ignore abort: late transport callbacks still must be fenced.
    });
  }, preferPublic);
  await page.route("**/*", async route => {
    const u = new URL(route.request().url());
    if (u.hostname !== "startup.test") return route.abort();
    if (u.pathname === "/") return route.fulfill({ contentType: "text/html", body:
      '<title>Agent Hub startup health fixture</title><link rel="stylesheet" href="/startup-screen.css">'
      + '<main><button id="chat">Chat</button></main><script src="/command-trace.js" defer></script>'
      + '<script src="/interface-language.js"></script><script type="module" src="/startup-screen.js"></script>' });
    const name = u.pathname.slice(1);
    assert.ok(["startup-screen.js", "startup-screen-model.js", "startup-screen.css", "agent-hub-mark.png", "command-trace.js", "interface-language.js"].includes(name));
    return route.fulfill({ contentType: name.endsWith(".js") ? "text/javascript; charset=utf-8" : name.endsWith(".css") ? "text/css" : "image/png",
      body: await readFile(new URL(`../../assets/web-app/${name}`, import.meta.url)) });
  });
  await page.goto("https://startup.test/");
  const call = n => page.waitForFunction(n => window.healthRequests.length >= n, n);
  const answer = (n, snapshot, holdBody = false) => page.evaluate(({ n, snapshot, holdBody }) => {
    const request = healthRequests[n - 1];
    let finish;
    const body = holdBody ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(snapshot);
    request.finishBody = () => finish(snapshot);
    request.resolve({ ok: true, status: 200, json: () => body });
  }, { n, snapshot, holdBody });
  const capture = async name => {
    if (!process.env.STARTUP_HEALTH_QA_DIR) return;
    await mkdir(process.env.STARTUP_HEALTH_QA_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.STARTUP_HEALTH_QA_DIR, name + ".png") });
  };
  const refresh = () => page.evaluate(() => document.dispatchEvent(new CustomEvent("agenthub:startup-recovery-result", { detail: {} })));
  const answerPrivate = (index, snapshot) => page.evaluate(({ index, snapshot }) =>
    privateHealthRequests[index].resolve(snapshot), { index, snapshot });
  return { browser, page, errors, call, answer, answerPrivate, capture, refresh };
}

test("delayed JSON and failed health preserve stale stages/time, coalesce refreshes and recover", { timeout: 45000 }, async () => {
  const f = await fixture(); const { page } = f;
  try {
    await f.call(1); await f.answer(1, health());
    await page.waitForFunction(() => document.querySelectorAll(".hub-startup-completed-item").length === 7);
    await f.capture("fresh-desktop");
    await f.call(2); await f.answer(2, health(), true);
    await page.evaluate(() => { window.firstStage = document.querySelector(".hub-startup-completed-item"); });
    for (let n = 0; n < 4; n++) await f.refresh();
    await page.waitForFunction(() => document.querySelector(".hub-startup-screen").classList.contains("is-disconnected"));
    const stale = await page.evaluate(() => ({ completed: document.querySelectorAll(".hub-startup-completed-item").length,
      queue: document.querySelectorAll(".hub-startup-queue-item").length,
      label: document.querySelector(".hub-startup-stage-count").textContent,
      status: document.querySelector(".hub-startup-connection-status").textContent,
      timer: document.querySelector(".hub-startup-timer").textContent,
      sameNode: window.firstStage === document.querySelector(".hub-startup-completed-item"), requests: healthRequests.length }));
    assert.equal(stale.completed, 7); assert.equal(stale.queue, 10); assert.equal(stale.label, "8 из 17 этапов");
    assert.match(stale.status, /последние подтверждённые/u); assert.equal(stale.sameNode, true); assert.equal(stale.requests, 2);
    await f.capture("stale-desktop");
    await page.setViewportSize({ width: 390, height: 844 });
    const rowVisible = await page.evaluate(() => {
      const row = document.querySelector(".hub-startup-queue-item").getBoundingClientRect();
      const footer = document.querySelector(".hub-startup-recovery").getBoundingClientRect();
      return { visible: row.top >= 0 && row.bottom <= footer.top, rowTop: row.top, rowBottom: row.bottom, footerTop: footer.top };
    });
    await f.capture("stale-mobile");
    assert.equal(rowVisible.visible, true, `stale connection label leaves the last active stage visible on mobile: ${JSON.stringify(rowVisible)}`);
    await page.waitForTimeout(1200);
    assert.equal(await page.locator(".hub-startup-timer").textContent(), stale.timer, "stale elapsed observation is frozen");
    await page.evaluate(() => healthRequests[1].finishBody()); await f.call(3);
    await page.evaluate(() => healthRequests[2].reject(new Error("private failure")));
    await f.call(4); await page.waitForTimeout(1800);
    assert.equal(await page.locator(".hub-startup-completed-item").count(), 7, "prolonged outage retains observations");
    const retained = await page.evaluate(() => JSON.parse(localStorage.getItem("agent-hub-upload-trace-v1")));
    assert.ok(retained.some(e => e.metadata.action === "startup-health-read" && e.outcome === "failed"));
    const requestIds = await page.evaluate(() => healthRequests.map(r => new URL(r.url, location.href).searchParams.get("clientTraceId")));
    assert.ok(retained.every(e => requestIds.includes(e.commandId)), "all persisted phases keep their original health request ID");
    assert.doesNotMatch(JSON.stringify(retained), /private failure|Инициализация/u);
    await f.answer(4, health());
    await page.waitForFunction(() => !document.querySelector(".hub-startup-screen").classList.contains("is-disconnected"));
    assert.equal(await page.locator(".hub-startup-completed-item").count(), 7); assert.deepEqual(f.errors, []);
    assert.equal((await page.evaluate(() => recoveryRequests)).length, 0);
  } finally { await f.browser.close(); }
});

test("fresh canonical successful restart can settle a wait before the first health sample", { timeout: 30000 }, async () => {
  const f = await fixture(); const { page } = f;
  try {
    await f.call(1);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("agenthub:connection-state", { detail: { status: "restarting" } })));
    await f.call(2);
    const snapshot = health(INITIAL_GENERATION + 1000, true);
    snapshot.diagnostics = { restart: { operationId: "exact-canonical", status: "succeeded", completedAt: new Date().toISOString() } };
    await f.answer(2, snapshot);
    await page.locator(".hub-startup-screen").waitFor({ state: "hidden" });
    await f.answer(1, health());
    assert.equal(await page.locator(".hub-startup-screen").isHidden(), true);
    assert.deepEqual(f.errors, []);
  } finally { await f.browser.close(); }
});

test("a new restart after transient loss rejects a previous terminal and repeated events retain its boundary", { timeout: 30000 }, async () => {
  const f = await fixture(); const { page } = f;
  try {
    await f.call(1); await f.answer(1, health()); await f.call(2);
    await page.waitForFunction(() => document.querySelector(".hub-startup-screen").classList.contains("is-disconnected"));
    const previousTerminalAt = await page.evaluate(() => Date.now());
    await page.waitForFunction(at => Date.now() > at, previousTerminalAt);
    const restartStartedAt = await page.evaluate(() => {
      const at = Date.now();
      window.dispatchEvent(new CustomEvent("agenthub:connection-state", { detail: { status: "restarting" } }));
      return at;
    });
    await f.call(3);
    const previousReady = health(INITIAL_GENERATION, true);
    previousReady.diagnostics = { restart: { operationId: "previous-canonical", status: "succeeded",
      completedAt: new Date(previousTerminalAt).toISOString() } };
    await f.answer(3, previousReady); await f.call(4);
    assert.ok(previousTerminalAt < restartStartedAt);
    assert.equal(await page.locator(".hub-startup-screen").isVisible(), true,
      "a terminal before this replacement and unchanged generation cannot settle the new wait");
    assert.equal(await page.locator(".hub-startup-completed-item").count(), 0,
      "a real replacement does not inherit the previous startup stages");
    await f.capture("R1-prior-terminal-refused");

    const currentTerminalAt = await page.evaluate(() => Date.now());
    await page.waitForFunction(at => Date.now() > at, currentTerminalAt);
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("agenthub:connection-state", { detail: { status: "restarting" } }));
      window.dispatchEvent(new CustomEvent("agenthub:connection-state", { detail: { status: "restarting" } }));
    });
    assert.equal(await page.evaluate(() => healthRequests.length), 4, "same-wait events preserve the in-flight read");
    const currentReady = health(INITIAL_GENERATION, true);
    currentReady.diagnostics = { restart: { operationId: "current-canonical", status: "succeeded",
      completedAt: new Date(currentTerminalAt).toISOString() } };
    await f.answer(4, currentReady);
    await page.locator(".hub-startup-screen").waitFor({ state: "hidden" });
    await f.answer(2, previousReady);
    assert.equal(await page.locator(".hub-startup-screen").isHidden(), true, "late old read cannot reopen a settled wait");
    assert.equal((await page.evaluate(() => recoveryRequests)).length, 0);
    assert.deepEqual(f.errors, []);
  } finally { await f.browser.close(); }
});

test("restart fences late old requests and online cannot adopt the previous ready generation", { timeout: 30000 }, async () => {
  const f = await fixture(); const { page } = f;
  try {
    await f.call(1); await f.answer(1, health()); await f.call(2);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("agenthub:connection-state", { detail: { status: "restarting" } })));
    await f.call(3); assert.equal(await page.evaluate(() => healthRequests[1].signal.aborted), true);
    await f.answer(3, health(INITIAL_GENERATION, true));
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("agenthub:connection-state", { detail: { status: "online" } })));
    assert.equal(await page.locator(".hub-startup-screen").isVisible(), true);
    await f.call(4); await f.answer(4, health(INITIAL_GENERATION + 1000));
    await page.waitForFunction(() => document.querySelectorAll(".hub-startup-dial-segment").length === 17);
    await f.answer(2, health(INITIAL_GENERATION, true));
    await page.waitForTimeout(350);
    assert.equal(await page.locator(".hub-startup-screen").isVisible(), true, "late ready cannot hide replacement");
    await f.call(5); await f.answer(5, health(INITIAL_GENERATION, true));
    await page.waitForFunction(() => document.querySelector(".hub-startup-screen").classList.contains("is-disconnected"));
    assert.equal(await page.locator(".hub-startup-completed-item").count(), 7, "older received generation cannot roll back");
    await f.call(6); await f.answer(6, health(INITIAL_GENERATION + 1000, true));
    await page.locator(".hub-startup-screen").waitFor({ state: "hidden" });
    assert.equal((await page.evaluate(() => recoveryRequests)).length, 0); assert.deepEqual(f.errors, []);
  } finally { await f.browser.close(); }
});

test("first online working paint shares the confirmed Ready health request ID", { timeout: 20000 }, async () => {
  const f = await fixture();
  const { page } = f;
  try {
    await page.evaluate(() => {
      window.startupTraceEvents = [];
      window.AgentHubCommandTrace.bindReporter(async ({ events }) => {
        window.startupTraceEvents.push(...events);
      });
    });
    await f.call(1);
    await f.answer(1, health());
    await page.waitForFunction(() => document.querySelectorAll(".hub-startup-completed-item").length === 7);
    await f.call(2);
    await f.answer(2, health(INITIAL_GENERATION, true));
    await page.locator(".hub-startup-screen").waitFor({ state: "hidden" });
    const readyId = await page.evaluate(() => new URL(healthRequests[1].url, location.href).searchParams.get("clientTraceId"));
    assert.ok(readyId);
    const action = "startup-first-working-paint";
    await page.evaluate(() => window.AgentHubCommandTrace.flush());
    assert.equal(await page.evaluate(action => startupTraceEvents.filter(e => e.metadata.action === action).length, action), 0);
    await page.evaluate(() => {
      document.documentElement.dataset.connection = "online";
      for (let i = 0; i < 2; i++) {
        window.dispatchEvent(new CustomEvent("agenthub:connection-state", { detail: { status: "online" } }));
      }
    });
    await page.waitForFunction(action => {
      void window.AgentHubCommandTrace.flush();
      return startupTraceEvents.some(e => e.metadata.action === action && e.outcome === "succeeded");
    }, action);
    const working = await page.evaluate(action => startupTraceEvents
      .filter(e => e.metadata.action === action && e.outcome === "succeeded"), action);
    assert.equal(working.length, 1);
    assert.equal(working[0].commandId, readyId);
    assert.equal(working[0].metadata.httpRequestId, readyId);
    assert.equal(working[0].metadata.clientAssetRevision, "startup-unified.v1");
    assert.deepEqual(f.errors, []);
  } finally {
    await f.browser.close();
  }
});

test("a hidden tab retries the first working paint with the original Ready ID", { timeout: 20000 }, async () => {
  const f = await fixture();
  const { page } = f;
  try {
    await f.call(1);
    await page.evaluate(() => {
      window.startupTraceEvents = [];
      AgentHubCommandTrace.bindReporter(async ({ events }) => startupTraceEvents.push(...events));
      document.documentElement.dataset.connection = "online";
      const requestFrame = window.requestAnimationFrame.bind(window);
      let paused = true;
      let hidden = false;
      window.requestAnimationFrame = callback => paused ? -1 : requestFrame(callback);
      Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
      window.setStartupFixtureVisibility = value => {
        hidden = value;
        if (!hidden) paused = false;
        document.dispatchEvent(new Event("visibilitychange"));
      };
    });
    await f.answer(1, health(INITIAL_GENERATION, true));
    await page.waitForFunction(() => AgentHubCommandTrace.diagnostics().paintPending > 0,
      null, { polling: 25 });
    await page.evaluate(async () => {
      setStartupFixtureVisibility(true);
      await AgentHubCommandTrace.flush();
    });
    const readyId = await page.evaluate(() => new URL(healthRequests[0].url, location.href).searchParams.get("clientTraceId"));
    assert.ok(readyId);
    await page.waitForFunction(id => startupTraceEvents.some(event => event.commandId === id
      && event.metadata.action === "startup-first-working-paint" && event.outcome === "cancelled"
      && event.metadata.failureKind === "hidden"), readyId, { polling: 25 });

    await page.evaluate(() => {
      setStartupFixtureVisibility(false);
      for (let i = 0; i < 2; i++) {
        window.dispatchEvent(new CustomEvent("agenthub:connection-state", { detail: { status: "online" } }));
      }
    });
    await f.call(2);
    await f.answer(2, health(INITIAL_GENERATION, true));
    await page.waitForFunction(() => {
      void AgentHubCommandTrace.flush();
      return startupTraceEvents.some(event => event.metadata.action === "startup-first-working-paint"
        && event.outcome === "succeeded");
    });
    await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await AgentHubCommandTrace.flush();
    });
    const successful = await page.evaluate(() => startupTraceEvents.filter(event =>
      event.metadata.action === "startup-first-working-paint" && event.outcome === "succeeded"));
    assert.equal(successful.length, 1);
    assert.equal(successful[0].commandId, readyId);
    assert.equal(successful[0].metadata.httpRequestId, readyId);
    assert.equal(await page.locator("#chat").isEnabled(), true);
    assert.deepEqual(f.errors, []);
  } finally {
    await f.browser.close();
  }
});

test("an open browser shows the original copy progress and returns to Ready without navigation", { timeout: 35000 }, async () => {
  const f = await fixture({ preferPublic: true }); const { page } = f;
  const operationId = "owned-installer-original";
  const startedAtMs = Date.now();
  const projection = (phase, backup) => ({ ready: phase === "retiring",
    diagnostics: { restart: { status: "running", operationId, startedAtMs, phase, backup } } });
  try {
    await f.call(1); await f.answer(1, health(INITIAL_GENERATION, true));
    await f.call(2);
    await page.evaluate(() => healthRequests[1].reject(new Error("network interruption")));
    await f.call(3);
    const screen = page.locator(".hub-startup-screen");
    assert.equal(await screen.isHidden(), true);
    await page.evaluate(() => { window.originalDocument = document; window.originalScreen = document.querySelector(".hub-startup-screen"); });
    await f.answer(3, projection("retiring"));
    await screen.waitFor({ state: "visible" });
    await f.call(4); await f.answer(4, projection("backup",
      { state: "copying", filesCompleted: 2, filesTotal: 7, totalPages: 100, remainingPages: 40 }));
    await page.waitForFunction(() => document.querySelector(".hub-startup-stage-count").textContent.includes("60 из 100"));
    assert.match(await screen.textContent(), /Файлов: 2 из 7/);
    await f.call(5);
    await page.evaluate(() => healthRequests[4].reject(new Error("installer transitioning")));
    await f.call(6);
    assert.match(await screen.textContent(), /60 из 100/);
    assert.match(await screen.textContent(), /последние подтверждённые/);
    await f.answer(6, { ...health(INITIAL_GENERATION, true),
      diagnostics: { restart: { operationId: "foreign", status: "failed", completedAt: new Date().toISOString() } } });
    await f.call(7);
    assert.equal(await screen.isVisible(), true);
    const replacement = ready => {
      const sample = health(Date.now(), ready);
      sample.startup.operationId = operationId;
      return sample;
    };
    await f.answer(7, health(INITIAL_GENERATION + 5000, true));
    await f.call(8);
    assert.equal(await screen.isVisible(), true, "an unbound Ready before the backup original cannot close it");
    assert.match(await screen.textContent(), /60 из 100/);
    await f.answer(8, replacement(false));
    await page.waitForFunction(() => document.querySelectorAll(".hub-startup-dial-segment").length === 17);
    assert.equal(await screen.isVisible(), true);
    await f.call(9); await f.answer(9, replacement(true));
    await screen.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => document === originalDocument
      && document.querySelector(".hub-startup-screen") === originalScreen), true);
    assert.equal(await page.evaluate(() => authHealthCalls), 0);
    assert.deepEqual(f.errors, []);
  } finally { await f.browser.close(); }
});


test("held protected error details do not delay public failure, backup progress or Ready", { timeout: 20000 }, async () => {
  const f = await fixture({ preferPublic: true }); const { page } = f;
  const screen = page.locator(".hub-startup-screen");
  const operationId = "backup-after-public-failure";
  const failed = health(INITIAL_GENERATION + 1000);
  failed.startup.operationId = "first-failed-boot";
  failed.startup.operations[7].state = "failed";
  const details = (snapshot, message) => {
    const response = structuredClone(snapshot);
    response.startup.operations[7].error = message;
    return response;
  };
  try {
    await f.call(1); await f.answer(1, health(INITIAL_GENERATION, true));
    await screen.waitFor({ state: "hidden" });
    await f.refresh();
    await f.call(2); await f.answer(2, failed);
    await screen.getByText(/Этап не завершён/).waitFor();
    await page.waitForFunction(() => privateHealthRequests.length === 1);
    const currentDetail = "Protected detail for the current startup";
    await f.answerPrivate(0, details(failed, currentDetail));
    await screen.getByText(new RegExp(currentDetail)).waitFor();

    const nextFailure = structuredClone(failed);
    nextFailure.startup.startedAtMs += 1000;
    nextFailure.startup.operationId = "second-failed-boot";
    await f.refresh();
    await f.call(3); await f.answer(3, nextFailure);
    await screen.getByText(/Этап не завершён/).waitFor();
    await page.waitForFunction(() => privateHealthRequests.length === 2);
    const startedAtMs = Date.now();
    await f.refresh();
    await f.call(4); await f.answer(4, { ready: false, diagnostics: { restart: {
      status: "running", operationId, startedAtMs, phase: "backup",
      backup: { state: "copying", filesCompleted: 2, filesTotal: 7 },
    } } });
    await screen.getByText(/Файлов: 2 из 7/).waitFor();
    assert.equal(await page.evaluate(() => privateHealthRequests[1].signal.aborted), true);
    await f.answerPrivate(1, details(nextFailure, "Stale protected detail"));
    await f.refresh();
    await f.call(5);
    assert.doesNotMatch(await screen.textContent(), /Stale protected detail/);
    assert.match(await screen.textContent(), /Файлов: 2 из 7/);
    const ready = health(startedAtMs + 1, true);
    ready.startup.operationId = operationId;
    await f.answer(5, ready);
    await screen.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => authHealthCalls), 2);
    assert.deepEqual(f.errors, []);
  } finally { await f.browser.close(); }
});

test("Retry refreshes protected reasons for the same stage without sampling the running attempt", { timeout: 20000 }, async () => {
  const f = await fixture({ preferPublic: true }); const { page } = f;
  const screen = page.locator(".hub-startup-screen");
  const attempt = (number, error) => {
    const snapshot = health(INITIAL_GENERATION, true);
    snapshot.ready = false;
    snapshot.status = "unready";
    snapshot.startup.operationId = "retry-within-one-startup";
    Object.assign(snapshot.startup.operations[7], { state: "failed",
      startedAtMs: INITIAL_GENERATION + number * 1000,
      completedAtMs: INITIAL_GENERATION + number * 1000 + 500,
      ...(error ? { error } : {}),
    });
    return snapshot;
  };
  const showAttempt = async number => {
    await f.call(number); await f.answer(number, attempt(number));
    await screen.getByText(/Этап не завершён/).waitFor();
    await page.waitForFunction(number => privateHealthRequests.length === number, number);
  };
  const retry = async number => {
    await screen.locator("[data-startup-retry]").click();
    assert.deepEqual(await page.evaluate(() => recoveryRequests.at(-1)), {
      action: "retry-startup", startedAtMs: INITIAL_GENERATION,
    });
    await f.refresh();
    await showAttempt(number);
  };
  try {
    await showAttempt(1);
    await f.answerPrivate(0, attempt(1, "First protected reason"));
    await screen.getByText(/First protected reason/).waitFor();
    await retry(2);
    assert.doesNotMatch(await screen.textContent(), /First protected reason/);
    await retry(3);
    assert.equal(await page.evaluate(() => privateHealthRequests[1].signal.aborted), true);
    await f.answerPrivate(2, attempt(3, "Latest protected reason"));
    await screen.getByText(/Latest protected reason/).waitFor();
    await f.answerPrivate(1, attempt(2, "Late protected reason"));
    await f.refresh();
    await f.call(4); await f.answer(4, attempt(3));
    await f.call(5);
    assert.match(await screen.textContent(), /Latest protected reason/);
    assert.doesNotMatch(await screen.textContent(), /Late protected reason/);
    assert.equal(await page.evaluate(() => authHealthCalls), 3);
    assert.deepEqual(f.errors, []);
  } finally { await f.browser.close(); }
});

test("the matching failed original can return to the still-ready previous runtime", { timeout: 20000 }, async () => {
  const f = await fixture(); const { page } = f;
  const screen = page.locator(".hub-startup-screen");
  const prev = health(INITIAL_GENERATION, true);
  try {
    await f.call(1); await f.answer(1, prev);
    await f.call(2);
    const original = { operationId: "rollback-original", startedAtMs: Date.now() - 50, status: "running", phase: "retiring" };
    await f.answer(2, { ...prev, diagnostics: { restart: original } });
    await screen.waitFor({ state: "visible" });
    await f.call(3);
    await f.answer(3, { ...prev, diagnostics: { restart: {
      operationId: original.operationId, status: "failed", completedAt: new Date().toISOString(),
    } } });
    await screen.waitFor({ state: "hidden" });
    assert.deepEqual(f.errors, []);
  } finally { await f.browser.close(); }
});
