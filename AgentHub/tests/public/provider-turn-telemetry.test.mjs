import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

async function telemetryApi(runtime = {}) {
  const source = await readFile(new URL("../../assets/web-app/provider-turn-telemetry.js", import.meta.url), "utf8");
  const window = runtime.window ?? {};
  vm.runInNewContext(source, { ...runtime, window });
  return window.AgentHubProviderTurnTelemetry;
}

test("legacy zero content timestamps remain unknown instead of a claimed browser-visible answer", async () => {
  const { providerStartFromTelemetry } = await telemetryApi();
  const restored = providerStartFromTelemetry({ provider: "codex", threadId: "thread-1", turnId: "turn-1",
    status: "completed", firstContentAtMs: 0, firstVisibleAtMs: 0, lastContentAtMs: 0, lastVisibleAtMs: 0 });
  assert.equal(restored.firstContentAtMs, null);
  assert.equal(restored.firstVisibleAtMs, null);
  assert.equal(restored.lastContentAtMs, null);
  assert.equal(restored.lastVisibleAtMs, null);
});

test("legacy zero clocks cannot shift the receipt baseline or supply a first event", async () => {
  const window = {};
  const { providerStartFromTelemetry, derivedTimeline } = await telemetryApi({ window });
  vm.runInNewContext(await readFile(new URL("../../assets/web-app/connection-quality.js", import.meta.url), "utf8"), { window });
  const acceptedAt = 1_796_849_000_000;
  const restored = providerStartFromTelemetry({ turnId: "turn-legacy", status: "completed",
    requestedAtMs: 0, acceptedAtMs: acceptedAt, turnStartedAtMs: 0, firstEventAtMs: 0, lastEventAtMs: 0,
    firstContentAtMs: acceptedAt + 300, firstVisibleAtMs: 0, lastContentAtMs: 0, lastVisibleAtMs: 0,
    completedAtMs: acceptedAt + 900, timeline: [{ atMs: 0, type: "phase", phase: "starting" }],
  });
  const measure = window.AgentHubConnectionQuality.modelResponseMeasurement;
  for (const data of [restored, { ...restored, requestedAt: 0, turnStartedAtMs: 0, firstEventAt: 0 }]) {
    const result = measure(data, acceptedAt + 900);
    assert.equal(result.firstContentMs, 300);
    assert.equal(result.firstEventMs, null);
    assert.equal(result.firstVisibleMs, null);
  }
  assert.deepEqual(Array.from(derivedTimeline(restored, measure(restored)), (row) => row.elapsed), [0, 300]);
  const requestOnly = providerStartFromTelemetry({ requestedAtMs: acceptedAt, acceptedAtMs: 0, turnStartedAtMs: 0 });
  assert.deepEqual(Array.from(derivedTimeline(requestOnly, measure(requestOnly)), (row) => row.label), ["Запрос отправлен"]);
});

function fakeElement({ open = false, hidden = false } = {}) {
  const listeners = new Map();
  return {
    open,
    hidden,
    dataset: {},
    style: {},
    attributes: new Map(),
    children: [],
    textContent: "",
    offsetWidth: 120,
    offsetHeight: 40,
    addEventListener(type, listener) {
      const entries = listeners.get(type) ?? [];
      entries.push(listener);
      listeners.set(type, entries);
    },
    emit(type) {
      for (const listener of listeners.get(type) ?? []) listener({ target: this });
    },
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    },
    replaceChildren(...children) {
      this.children = children;
    },
    toggleAttribute(name, force) {
      if (force) this.attributes.set(name, "");
      else this.attributes.delete(name);
    },
    append(...children) {
      this.children.push(...children);
    },
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
    getBoundingClientRect() {
      return { left: 0, bottom: 0 };
    },
  };
}

test("turn timeline stays ordered and uses the provider baseline", async () => {
  const { derivedTimeline } = await telemetryApi();
  const rows = derivedTimeline({
    turnStartedAtMs: 1_000,
    timeline: [
      { atMs: 4_000, type: "first-visible" },
      { atMs: 2_000, type: "first-content" },
    ],
  }, {});
  assert.deepEqual(rows.map((row) => row.elapsed), [1_000, 3_000]);
  assert.deepEqual(rows.map((row) => row.label), ["Первый текст получен Hub", "Первый текст ответа получен Hub"]);
});

test("persisted telemetry restores the provider-start timeline after reload", async () => {
  const { providerStartFromTelemetry, derivedTimeline } = await telemetryApi();
  const providerStart = providerStartFromTelemetry({
    turnId: "turn-1",
    requestedAtMs: 1_000,
    acceptedAtMs: 1_100,
    turnStartedAtMs: 1_200,
    firstEventAtMs: 1_500,
    completedAtMs: 3_000,
    finalPhase: "completed",
    timeline: [
      { atMs: 1_500, type: "phase", phase: "reasoning" },
      { atMs: 3_000, type: "completed", phase: "completed" },
    ],
  });
  assert.equal(providerStart.state, "completed");
  assert.equal(providerStart.firstEventAt, 1_500);
  assert.deepEqual(derivedTimeline(providerStart, {}).map((item) => item.elapsed), [300, 1_800]);
});

test("turn history is populated immediately when the indicator opens it", async () => {
  const indicator = fakeElement();
  const tooltip = fakeElement({ hidden: true });
  const tooltipText = fakeElement();
  const dialog = fakeElement();
  const summary = fakeElement();
  const metrics = fakeElement();
  const timeline = fakeElement();
  const close = fakeElement();
  const window = { innerWidth: 1_000, innerHeight: 800, addEventListener() {} };
  const document = { createElement: () => fakeElement() };
  const { createController } = await telemetryApi({
    window,
    document,
    clearTimeout,
    setTimeout,
    requestAnimationFrame: (callback) => callback(),
  });
  const controller = createController({ indicator, tooltip, tooltipText, dialog, summary, metrics, timeline, close });
  controller.update({
    title: "Codex ↔ модель: отличная\nФаза: завершён",
    providerStart: { turnStartedAtMs: 1_000, timeline: [{ atMs: 2_000, type: "first-content" }] },
    measurement: { firstContentMs: 1_000 },
  });

  indicator.emit("click");

  assert.equal(dialog.open, true);
  assert.equal(summary.textContent, "Codex ↔ модель: отличная");
  assert.deepEqual(metrics.children.map((item) => item.textContent), ["Фаза: завершён"]);
  assert.equal(timeline.children.length, 1);
});
