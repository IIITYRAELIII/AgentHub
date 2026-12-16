import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const context = {};
for (const file of ["rate-limit-series.js", "current-limits-controller.js"]) {
  vm.runInNewContext(await readFile(new URL(`../../assets/web-app/${file}`, import.meta.url), "utf8"), context);
}
const { knownRemaining, normalizeCurrentLimits, sortCurrentLimits, headerCandidates,
  partitionCurrentLimits, headerFits, createController, measureHeader } = context.AgentHubCurrentLimits;
const plain = value => JSON.parse(JSON.stringify(value));
const series = (id, name, remaining, extra = {}) => ({ id, name, label: name,
  point: { remainingPercent: remaining, resetsAt: "2030-01-01T00:00:00Z" }, ...extra });
const six = () => [series("codex:primary", "CODEX", 70, { windowLabel: "5 ч." }),
  series("codex:secondary", "CODEX", 0, { windowLabel: "7 д." }),
  series("spark:primary", "Spark", 40), series("claude:week", "Claude", 30),
  series("claude:session", "Claude", 20, { label: "Claude session" }),
  series("claude:model:sonnet", "Claude", null, { label: "Sonnet" })];
const ids = values => Array.from(values, item => item.id);

test("unknown is distinct from zero, finite percentages are bounded", () => {
  for (const value of [undefined, null, "", "  ", false, true, {}, NaN, Infinity, -1, 101, "bad"]) {
    assert.equal(knownRemaining(value), null);
  }
  for (const [value, expected] of [[0, 0], [100, 100], [12.34, 12.34], ["0", 0], [" 20.25 ", 20.25]]) {
    assert.equal(knownRemaining(value), expected);
  }
});

for (const count of [0, 1, 2, 3, 6]) {
  test(`${count} sources keep full Settings alongside at most three header providers`, () => {
    const items = normalizeCurrentLimits(six().slice(0, count));
    const { header, settings } = partitionCurrentLimits(items, true);
    assert.ok(header.length <= 3);
    assert.equal(new Set(header.map(item => item.provider)).size, header.length);
    assert.equal(new Set([...ids(header), ...ids(settings)]).size, count);
    assert.deepEqual(ids(settings).sort(), ids(items).sort());
    assert.equal(settings.length, count);
    assert.equal(partitionCurrentLimits(items, false).settings.length, count);
  });
}

test("representatives and remaining windows use raw ascending order with stable ties", () => {
  const items = normalizeCurrentLimits([
    series("codex:primary", "CODEX", 12.49), series("codex:secondary", "CODEX", 12.1),
    series("claude:week", "Claude", 12.1), series("spark:primary", "Spark", 12.01),
  ], { provider: "opencode", label: "OpenCode → OpenAI", remaining: 12.1 });
  assert.deepEqual(ids(headerCandidates(items)), ["spark:primary", "codex:secondary", "claude:week"]);
  assert.deepEqual(ids(partitionCurrentLimits(items, true).settings), ["spark:primary", "codex:secondary", "claude:week", "opencode:openai", "codex:primary"]);
  assert.deepEqual(ids(sortCurrentLimits(items)), ["spark:primary", "codex:secondary", "claude:week", "opencode:openai", "codex:primary"]);
});

test("canonical account/window selection still precedes the shared projection", () => {
  const selected = context.AgentHubRateLimitSeries.selectCurrentLimitSeries({ currentAccount: { key: "current" }, series: [
    { id: "codex:primary", name: "CODEX", window: "primary", points: [
      { accountKey: "current", remainingPercent: 90, windowDurationMins: 300 },
      { accountKey: "foreign", remainingPercent: 1, windowDurationMins: 300 },
    ] },
    { id: "codex:secondary", name: "CODEX", window: "secondary", points: [
      { accountKey: "current", remainingPercent: 0, windowDurationMins: 10080 },
    ] },
  ] });
  const items = normalizeCurrentLimits(selected);
  assert.deepEqual(plain(items.map(({ label, remaining }) => [label, remaining])), [["CODEX · 5 ч.", 90], ["CODEX · 7 д.", 0]]);
  assert.deepEqual(ids(partitionCurrentLimits(items, true).header), ["codex:secondary"]);
  assert.deepEqual(ids(partitionCurrentLimits(items, true).settings), ["codex:secondary", "codex:primary"]);
});

// Layout-free DOM double: executes production rendering/observers, but makes
// no claim about browser CSS, painted geometry, native input or screen readers.
class Node {
  constructor(tag = "span", attrs = {}, children = []) {
    this.tag = tag; this.attrs = {}; this.children = []; this.hidden = false;
    this.dataset = {}; this.style = { cssText: "", values: {}, setProperty(key, value) { this.values[key] = value; } };
    for (const [key, value] of Object.entries(attrs)) {
      if (value == null || value === false) continue;
      if (key === "text") this.text = value;
      else if (key === "class") this.className = value;
      else this.setAttribute(key, value);
    }
    this.replaceChildren(...children.filter(Boolean));
  }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  getAttribute(key) { return this.attrs[key] ?? null; }
  toggleAttribute(key, enabled) { if (enabled) this.setAttribute(key, ""); else delete this.attrs[key]; }
  replaceChildren(...children) { this.children = children; for (const node of children) node.parentElement = this; }
  closest() { return this.shell; }
  querySelector(selector) { return all(this).find(node => node.className?.split(" ").includes(selector.slice(1))) ?? null; }
  getBoundingClientRect() { return this.rect ?? { left: 0, right: 0, top: 0, bottom: 0, width: 0 }; }
  compareDocumentPosition(node) { return this.parentElement.children.indexOf(this) < this.parentElement.children.indexOf(node) ? 4 : 2; }
}
const el = (tag, attrs, children = []) => new Node(tag, attrs, children);
function all(node) { return [node, ...node.children.flatMap(all)]; }
const texts = node => all(node).filter(n => n.text !== undefined).map(n => n.text);
const limits = node => node.children.filter(n => n.className?.split(" ").includes("current-limit"));
const nameOf = node => node.querySelector(".current-limit-name")?.text ?? node.getAttribute("aria-label");
function fixture({ entries = six(), apiLimit = null, status = "ready", theme = "orange", surface = "desktop", width = 1920,
  availableWidth = 600, requiredWidth = 400 } = {}) {
  const root = new Node("html");
  root.dataset = { theme, surface }; root.clientWidth = width;
  const header = new Node();
  const settings = new Node(); settings.dataset.currentLimits = "settings";
  const statistics = new Node(); statistics.dataset.currentLimits = "statistics";
  const callbacks = {};
  class Observer { constructor(fn) { this.fn = fn; callbacks[this.constructor.name] = fn; } observe() {} disconnect() {} }
  const view = { ResizeObserver: class ResizeObserver extends Observer {}, MutationObserver: class MutationObserver extends Observer {},
    addEventListener(name, fn) { callbacks[name] = fn; }, removeEventListener() {} };
  const model = { series: entries, apiLimit, status };
  const geometry = { availableWidth, requiredWidth, sameRow: true };
  const controller = createController({ root, header, slots: [settings, statistics], el,
    formatResetCountdown: point => point?.resetsAt ? "2 ч." : "", getState: () => model, view,
    measure: () => ({ theme: root.dataset.theme, surface: root.dataset.surface, viewportWidth: root.clientWidth, ...geometry }) });
  controller.render();
  return { root, header, settings, statistics, controller, callbacks, model, geometry };
}

test("production DOM renders meter semantics and exact 0/100 progress", () => {
  const f = fixture({ entries: [series("codex:secondary", "CODEX", 0, { windowLabel: "7 д." }),
    series("claude:week", "Claude", 100)] });
  assert.equal(f.header.hidden, false);
  assert.equal(f.root.getAttribute("data-header-current-limits-active"), "");
  assert.deepEqual(limits(f.header).map(nameOf), ["CODEX · 7 д.", "Claude"]);
  for (const [node, value] of limits(f.header).map((node, i) => [node, i * 100])) {
    assert.equal(node.getAttribute("role"), "meter");
    assert.equal(node.getAttribute("aria-valuenow"), String(value));
    assert.equal(node.getAttribute("aria-valuemin"), "0");
    assert.equal(node.getAttribute("aria-valuemax"), "100");
    assert.equal(node.getAttribute("aria-valuetext"), `Осталось ${value} процентов`);
    assert.equal(node.querySelector(".current-limit-ring").style.values["--current-limit-progress"], `${value}%`);
    assert.equal(node.getAttribute("tabindex"), null);
    assert.equal(node.getAttribute("aria-live"), null);
    assert.match(node.getAttribute("title"), /2 ч\./u);
  }
  assert.equal(limits(f.settings).length, 2);
  assert.deepEqual(limits(f.settings).map(node => node.getAttribute("aria-valuenow")), ["0", "100"]);
  assert.ok(limits(f.settings).every(node => node.getAttribute("role") === "meter"));
  assert.ok(limits(f.statistics).every(node => node.getAttribute("role") === null));
  assert.equal(limits(f.statistics).length, 2);
});

test("payload update resorts both projections and preserves statistics order/reset", () => {
  const f = fixture({ apiLimit: { provider: "opencode", label: "OpenCode → OpenAI", remaining: 99 } });
  assert.deepEqual(limits(f.header).map(nameOf), ["CODEX · 7 д.", "Claude session", "Spark"]);
  assert.deepEqual(limits(f.settings).map(nameOf), ["CODEX · 7 д.", "Claude session", "Claude", "Spark", "CODEX · 5 ч.", "OpenCode → OpenAI", "Sonnet"]);
  assert.deepEqual(limits(f.statistics).map(nameOf), ["CODEX · 5 ч.", "CODEX · 7 д.", "Spark", "Claude", "Claude session", "Sonnet", "OpenCode → OpenAI"]);
  f.model.apiLimit.remaining = 1.1;
  f.controller.render();
  assert.deepEqual(limits(f.header).map(nameOf), ["CODEX · 7 д.", "OpenCode → OpenAI", "Claude session"]);
  assert.deepEqual(limits(f.settings).map(nameOf), ["CODEX · 7 д.", "OpenCode → OpenAI", "Claude session", "Claude", "Spark", "CODEX · 5 ч.", "Sonnet"]);
  assert.ok(texts(f.statistics).includes("2 ч."));
  assert.ok(texts(f.statistics).includes("1.1%"));
});

test("an explicit current snapshot renders in the header and Settings without replacing the fallback", () => {
  const f = fixture({ entries: [series("codex:primary", "CODEX", 42)] });
  f.controller.render({ status: "ready", series: [series("codex:primary", "CODEX", 17)], apiLimit: null });
  f.controller.syncLayout();
  assert.equal(limits(f.header)[0].getAttribute("aria-valuenow"), "17");
  assert.equal(limits(f.settings)[0].getAttribute("aria-valuenow"), "17");
  f.controller.render();
  assert.equal(limits(f.header)[0].getAttribute("aria-valuenow"), "42");
});

test("unknown remains in Settings with its original status, never a zero ring", () => {
  const f = fixture({ entries: [series("codex:primary", "CODEX", null)], apiLimit: {
    provider: "opencode", label: "OpenCode → OpenAI", remaining: null, status: "Ориентир не задан" } });
  assert.equal(f.header.hidden, true);
  assert.equal(limits(f.settings).length, 2);
  assert.ok(texts(f.settings).includes("Ориентир не задан"));
  assert.ok(texts(f.settings).includes("—"));
  assert.ok(!texts(f.settings).includes("0%"));
  assert.ok(limits(f.settings).every(node => node.getAttribute("aria-valuenow") === null));
});

test("a selected Claude model retains provider identity and its original Statistics label", () => {
  const f = fixture({ entries: [series("claude:model:sonnet", "Claude", 1, { label: "Sonnet" })] });
  assert.equal(nameOf(limits(f.header)[0]), "Claude · Sonnet");
  assert.equal(nameOf(limits(f.statistics)[0]), "Sonnet");
});

test("OpenCode-only header retains its full Settings miniature and Statistics state", () => {
  const f = fixture({ entries: [], apiLimit: { provider: "opencode", label: "OpenCode → OpenAI", remaining: 75 } });
  assert.equal(f.header.hidden, false);
  assert.equal(limits(f.settings).length, 1);
  assert.ok(texts(f.settings).includes("75%"));
  assert.ok(texts(f.statistics).includes("Нет данных"));
  assert.equal(limits(f.statistics).length, 1);
  f.root.clientWidth = 520; f.callbacks.resize();
  assert.ok(texts(f.settings).includes("Нет данных"));
  assert.equal(limits(f.settings).length, 1);
});

for (const [surface, widths] of [["desktop", [320, 390, 430, 520, 1280, 1439]], ["mobile", [320, 390, 430, 1920]]]) {
  for (const width of widths) test(`${surface} ${width}: complete Settings fallback, unchanged Statistics`, () => {
    const f = fixture({ surface, width });
    assert.equal(f.header.hidden, true);
    assert.equal(f.root.getAttribute("data-header-current-limits-active"), null);
    assert.equal(limits(f.settings).length, 6);
    assert.equal(limits(f.statistics).length, 6);
  });
}

test("wide Web/WebView boundary, other themes and measured overflow restore full Settings", () => {
  const f = fixture({ width: 1440 });
  assert.equal(f.header.hidden, false);
  assert.equal(f.root.getAttribute("data-header-current-limits-active"), "");
  const statisticsNodes = [...f.statistics.children];
  for (const theme of ["nexus", "orbit", "nebula"]) {
    f.root.dataset.theme = theme; f.callbacks.MutationObserver();
    assert.equal(f.header.hidden, true);
    assert.equal(f.root.getAttribute("data-header-current-limits-active"), null);
    assert.equal(limits(f.settings).length, 6);
  }
  f.root.dataset.theme = "orange"; f.callbacks.MutationObserver();
  assert.equal(f.header.hidden, false);
  assert.equal(f.root.getAttribute("data-header-current-limits-active"), "");
  for (const available of [401, 0, NaN]) {
    f.geometry.availableWidth = available; f.callbacks.ResizeObserver();
    assert.equal(f.header.hidden, true);
    assert.equal(f.root.getAttribute("data-header-current-limits-active"), null);
    assert.equal(limits(f.settings).length, 6);
  }
  f.geometry.availableWidth = 402; f.callbacks.resize();
  assert.equal(f.header.hidden, false);
  assert.equal(f.root.getAttribute("data-header-current-limits-active"), "");
  f.geometry.sameRow = false; f.callbacks.resize();
  assert.equal(f.header.hidden, true);
  assert.equal(f.root.getAttribute("data-header-current-limits-active"), null);
  f.geometry.sameRow = true; f.root.dataset.surface = "mobile"; f.callbacks.MutationObserver();
  assert.equal(f.header.hidden, true);
  assert.equal(f.root.getAttribute("data-header-current-limits-active"), null);
  f.root.dataset.surface = "desktop"; f.callbacks.MutationObserver();
  assert.equal(f.header.hidden, false);
  assert.equal(f.root.getAttribute("data-header-current-limits-active"), "");
  f.root.clientWidth = 1439; f.callbacks.resize();
  assert.equal(f.header.hidden, true);
  assert.equal(f.root.getAttribute("data-header-current-limits-active"), null);
  assert.equal(limits(f.settings).length, 6);
  f.root.clientWidth = 1440; f.callbacks.resize();
  assert.equal(f.header.hidden, false);
  assert.equal(f.root.getAttribute("data-header-current-limits-active"), "");
  assert.deepEqual(f.statistics.children, statisticsNodes, "layout-only changes do not rebuild statistics");
  f.controller.dispose();
  assert.equal(f.root.getAttribute("data-header-current-limits-active"), null);
  assert.equal(f.header.hidden, true);
  assert.equal(limits(f.settings).length, 6);
});

for (const [status, message] of [["idle", "Загрузка…"], ["loading", "Загрузка…"], ["error", "Лимиты недоступны"], ["empty", "Нет данных"]]) {
  test(`${status}: retained empty/loading/error semantics with OpenCode status`, () => {
    const f = fixture({ status, entries: [], apiLimit: { provider: "opencode", label: "OpenCode → OpenAI",
      remaining: null, status: "Расход неизвестен" } });
    assert.equal(f.header.hidden, true);
    for (const node of [f.settings, f.statistics]) {
      assert.ok(texts(node).includes(message));
      assert.ok(texts(node).includes("Расход неизвестен"));
    }
  });
}

test("known OpenCode does not display a header while loading or in error", () => {
  for (const status of ["idle", "loading", "error"]) {
    const f = fixture({ status, apiLimit: { provider: "opencode", label: "OpenCode → OpenAI", remaining: 10 } });
    assert.equal(f.header.hidden, true);
    assert.ok(limits(f.settings).some(node => nameOf(node) === "OpenCode → OpenAI"));
  }
});

test("measurement uses the existing Settings position and restores the passive node", () => {
  const root = { dataset: { theme: "orange", surface: "desktop" }, clientWidth: 1920 };
  const rect = (left, right, top = 0, bottom = 50) => ({ left, right, top, bottom, width: right - left });
  const brand = new Node(), nav = new Node(), toolbar = new Node(), banner = new Node(), header = new Node(), settings = new Node();
  const shell = new Node("header", {}, [brand, nav, toolbar]);
  toolbar.replaceChildren(banner, header, settings); header.shell = shell;
  brand.rect = rect(50, 200); nav.rect = rect(216, 720); toolbar.rect = rect(736, 1870);
  settings.className = "view-settings"; settings.rect = rect(1830, 1870); shell.rect = rect(0, 1920);
  header.rect = rect(0, 400); banner.rect = rect(736, 900);
  header.hidden = true; header.style.cssText = "color:inherit";
  const view = { getComputedStyle: () => ({ columnGap: "10px" }) };
  const result = measureHeader({ root, header, view });
  assert.equal(result.availableWidth, 910);
  assert.equal(result.requiredWidth, 400);
  assert.equal(headerFits(result), true);
  assert.equal(header.hidden, true);
  assert.equal(header.style.cssText, "color:inherit");
  assert.deepEqual(settings.rect, rect(1830, 1870));
  nav.rect = rect(216, 1800); toolbar.rect = rect(1816, 1870);
  assert.equal(headerFits(measureHeader({ root, header, view })), false);
  root.clientWidth = 520;
  assert.equal(headerFits(measureHeader({ root, header, view })), false);
});
