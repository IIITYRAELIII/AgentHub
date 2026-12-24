import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { interfaceLocalization } from "../../assets/web-app/interface-language/index.mjs";
import { pathToFileURL } from "node:url";

const assets = process.env.AGENT_HUB_LIMITS_TEST_ASSET_ROOT
  ? pathToFileURL(`${process.env.AGENT_HUB_LIMITS_TEST_ASSET_ROOT.replace(/[\\/]+$/u, "")}/`)
  : new URL("../../assets/web-app/", import.meta.url);
const source = await readFile(new URL("mobile-dialogs-controller.js", assets), "utf8");

const translator = interfaceLocalization.forLocale("ru");
const interfaceLanguage = {
  text: translator.text,
  language: () => translator.language,
  bind(element, key, parameters, attributes = ["textContent"]) {
    const value = translator.text(key, parameters);
    for (const attribute of attributes) {
      if (attribute === "textContent") element.textContent = value;
      else element.setAttribute(attribute, value);
    }
    return element;
  },
};

// Layout-free DOM: execute the entire production controller, including its
// actual open/sync/restore lifecycle. No browser, CSSOM or geometry is simulated.
class Node {
  constructor(tag, doc, text = "") {
    this.tagName = tag?.toUpperCase(); this.ownerDocument = doc; this.childNodes = [];
    this.attributes = new Map(); this.events = new Map(); this.parentNode = null; this.value = "";
    this.style = { setProperty() {} }; this.text = text;
    this.dataset = new Proxy({}, {
      get: (_, key) => this.getAttribute(`data-${String(key).replace(/[A-Z]/gu, c => `-${c.toLowerCase()}`)}`),
      set: (_, key, value) => { this.setAttribute(`data-${String(key).replace(/[A-Z]/gu, c => `-${c.toLowerCase()}`)}`, value); return true; },
    });
  }
  get children() { return this.childNodes.filter(n => n.tagName); }
  get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
  get textContent() { return this.tagName ? this.childNodes.map(n => n.textContent).join("") : this.text; }
  set textContent(value) { this.replaceChildren(new Node(null, this.ownerDocument, String(value))); }
  get className() { return this.getAttribute("class") ?? ""; }
  set className(value) { this.setAttribute("class", value); }
  get hidden() { return this.hasAttribute("hidden"); }
  set hidden(value) { this.toggleAttribute("hidden", value); }
  get open() { return this.hasAttribute("open"); }
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  getAttribute(key) { return this.attributes.get(key) ?? null; }
  hasAttribute(key) { return this.attributes.has(key); }
  removeAttribute(key) { this.attributes.delete(key); }
  toggleAttribute(key, value = !this.hasAttribute(key)) { if (value) this.setAttribute(key, ""); else this.removeAttribute(key); }
  append(...nodes) { for (const n of nodes) this.insertBefore(n, null); }
  prepend(...nodes) { const next = this.childNodes[0] ?? null; for (const n of nodes) this.insertBefore(n, next); }
  insertBefore(node, next) {
    if (next !== null && next.parentNode !== this) throw new Error("Foreign anchor");
    node.remove(); const index = next === null ? this.childNodes.length : this.childNodes.indexOf(next);
    this.childNodes.splice(index, 0, node); node.parentNode = this; return node;
  }
  remove() { if (this.parentNode) { const p = this.parentNode; p.childNodes.splice(p.childNodes.indexOf(this), 1); this.parentNode = null; } }
  replaceChildren(...nodes) { for (const n of [...this.childNodes]) n.remove(); this.append(...nodes); }
  contains(node) { return this === node || this.children.some(n => n.contains(node)); }
  matches(selector) {
    const tag = selector.match(/^[a-z][a-z0-9-]*/iu)?.[0];
    if (tag && this.tagName !== tag.toUpperCase()) return false;
    for (const [, name] of selector.matchAll(/\.([\w-]+)/gu)) if (!this.className.split(/\s+/u).includes(name)) return false;
    for (const [, key, value] of selector.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/gu)) {
      if (!this.hasAttribute(key) || (value !== undefined && this.getAttribute(key) !== value)) return false;
    }
    return true;
  }
  querySelectorAll(selector) {
    const choices = selector.split(",").map(s => s.trim().split(/\s+/u));
    const result = [];
    const visit = node => { for (const child of node.children) {
      if (choices.some(parts => {
        if (!child.matches(parts.at(-1))) return false;
        let parent = child.parentNode;
        for (let i = parts.length - 2; i >= 0; i--) {
          while (parent && !parent.matches(parts[i])) parent = parent.parentNode;
          if (!parent) return false; parent = parent.parentNode;
        }
        return true;
      })) result.push(child);
      visit(child);
    } };
    visit(this); return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  addEventListener(name, callback) { const list = this.events.get(name) ?? []; list.push(callback); this.events.set(name, list); }
  dispatch(name) { for (const callback of this.events.get(name) ?? []) callback({ target: this, detail: 0 }); }
  click() { this.dispatch("click"); }
  focus() { this.ownerDocument.activeElement = this; }
  showModal() { this.setAttribute("open", ""); }
  close() { this.removeAttribute("open"); this.dispatch("close"); }
}


// DOM double adapted from the verified mobile header fixture (1959a04c).
const quotaSource = await readFile(new URL("current-limits-controller.js", assets), "utf8");
const overlaySource = await readFile(new URL("modal-overlays.js", assets), "utf8");
Object.defineProperty(Node.prototype, "isConnected", { get() { return this === this.ownerDocument.body || Boolean(this.parentNode?.isConnected); } });
Node.prototype.closest = function(selector) {
  for (let node = this; node; node = node.parentNode) {
    if (selector.split(",").some(choice => node.matches(choice.trim()))) return node;
  }
  return null;
};
Node.prototype.dispatch = function(name, extra = {}) {
  const event = { type: name, target: this, currentTarget: this, detail: 0,
    preventDefault() {}, stopPropagation() {}, ...extra };
  for (const callback of this.events.get(name) ?? []) callback(event);
  for (const callback of this.ownerDocument.events.get(name) ?? []) callback(event);
};
Node.prototype.showModal = function() { this.dispatch("beforetoggle", { newState: "open" }); this.setAttribute("open", ""); };
Node.prototype.close = function() { this.dispatch("beforetoggle", { newState: "closed" }); this.removeAttribute("open"); this.dispatch("close"); };

function fixture({ width = 390, mobile = true, vscode = false, tail = true, initialStatus = "ready", count = 6 } = {}) {
  const doc = { events: new Map(), createElement: tag => new Node(tag, doc), createElementNS: (_, tag) => new Node(tag, doc),
    addEventListener(name, fn) { const list = this.events.get(name) ?? []; list.push(fn); this.events.set(name, list); } };
  const el = (tag, attrs = {}, parent = null) => {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value == null || value === false) continue;
      if (key === "text") node.textContent = value; else node.setAttribute(key, value);
    }
    parent?.append(node); return node;
  };
  const quotaEl = (tag, attrs = {}, children = []) => { const node = el(tag, attrs); node.append(...children.filter(Boolean)); return node; };
  const root = el("html", { "data-view": "chat", "data-pane": "chat", "data-theme": "orange", "data-surface": mobile ? "mobile" : "desktop" });
  root.clientWidth = width; doc.body = el("body", {}, root); doc.querySelector = s => root.querySelector(s); doc.querySelectorAll = s => root.querySelectorAll(s);
  const home = el("div", {}, doc.body), rail = el("aside", { "data-task-rail": "" }, home);
  el("ul", { "data-task-list": "" }, rail);
  el("div", { "data-rail-resizer": "" }, home);
  const chatHeader = el("header", { "data-stream-chat-header": "" }, home);
  el("div", { class: "chat-overlay-actions" }, chatHeader); el("div", { class: "stream-chat-meta" }, chatHeader);
  el("main", { "data-chat": "" }, home); el("nav", { "data-mobile-nav": "" }, doc.body); el("div", { class: "composer-main" }, doc.body);
  const settings = el("div", { "data-settings-body": "" }, doc.body);
  const section = el("section", { class: "settings-section", "data-current-limits-section": "", "aria-labelledby": "settings-limits-title" }, settings);
  el("h3", { text: "Лимиты", id: "settings-limits-title" }, section);
  const card = el("div", { class: "settings-card" }, section);
  const slot = el("div", { class: "current-limits-settings", "data-current-limits": "settings" }, card);
  const anchor = tail ? el("section", { "data-interface-settings": "" }, settings) : null;
  const statistics = el("div", { "data-current-limits": "statistics" }, doc.body);
  const settingsButton = el("button", { "data-panel-open": "settings" }, doc.body);
  const window = { AgentHubInterfaceLanguage: interfaceLanguage, queueMicrotask, addEventListener() {},
    AgentHubStreamTabs: { createPhosphorIcon: () => el("svg"), streamDisplayName: () => "", dialogListPresentation: () => ({ status: "" }) } };
  const context = { window, document: doc, MutationObserver: class { observe() {} },
    history: { state: {}, pushState() {}, back() {} }, queueMicrotask, localStorage: { getItem() { return null; }, setItem() {} } };
  vm.runInNewContext(overlaySource, context);
  vm.runInNewContext(quotaSource, context);
  const model = { status: initialStatus, series: Array.from({ length: count }, (_, i) => ({
    id: `codex:${i}`, name: "CODEX", label: `Codex window ${i}`, point: { remainingPercent: i === 2 ? null : i * 10, resetsAt: "2030-01-01" },
  })), apiLimit: null };
  const quota = context.AgentHubCurrentLimits.createController({ root, header: null, slots: [slot, statistics], el: quotaEl,
    getState: () => model, formatResetCountdown: point => point?.resetsAt ? "2 ч." : "", view: window });
  quota.render();
  vm.runInNewContext(source, context);
  let openedSettings = 0;
  const controller = window.AgentHubMobileDialogs.create({ root,
    state: { tasks: [], workspaces: [], connection: "online", activeStreamByWorkspace: new Map(), messages: new Map(), live: new Map() },
    currentTask: () => null, workspaceKey: () => "", workspaceStreams: () => [], representativeStreamTask: () => null,
    restoreSelection() {}, selectTask() {}, setView() {}, setPane() {}, openSettings() { openedSettings++; },
    workspaceDialog: el("dialog"), isMobile: () => mobile && !vscode });
  controller.sync();
  const more = doc.querySelector("[data-mobile-more-sheet]");
  const opener = doc.querySelector('[data-mobile-dialogs-tab="more"]');
  return { root, doc, settings, section, slot, anchor, statistics, more, opener, controller, model, quota, settingsButton,
    openedSettings: () => openedSettings, open() { opener.focus(); opener.click(); },
    setMobile(value) { mobile = value; root.dataset.surface = value && !vscode ? "mobile" : "desktop"; controller.sync(); },
  };
}

for (const width of [320, 390, 430]) test(`mobile ${width}: first More holds the same full current slot, updates and restores`, async () => {
  const f = fixture({ width });
  assert.equal(f.openedSettings(), 0);
  assert.ok(f.section.parentNode === f.more, "the original section belongs to More");
  assert.equal(f.more.children[0].className, "mobile-navigation-head");
  assert.ok(f.more.children[1] === f.section, "the original section follows the More heading");
  assert.equal(f.more.children[2].className, "mobile-more-entry");
  assert.equal(f.settings.querySelector("[data-current-limits]"), null);
  assert.equal(f.slot.querySelectorAll(".current-limit").length, 6);
  assert.match(f.slot.textContent, /Codex window 0/u);
  f.open(); assert.equal(f.more.open, true);
  assert.ok(f.more.querySelector("[data-current-limits]") === f.slot, "More retains the original quota slot");
  assert.equal(f.section.querySelector("h3").textContent, "Лимиты");
  const meters = f.slot.querySelectorAll('[role="meter"]');
  assert.equal(meters[0].getAttribute("aria-valuenow"), "0");
  assert.equal(f.slot.querySelectorAll('[role="group"]')[0].hasAttribute("aria-valuenow"), false);
  f.model.series[0].point.remainingPercent = 77; f.quota.render();
  assert.match(f.slot.textContent, /77%/u);
  assert.ok(f.more.querySelector("[data-current-limits]") === f.slot, "the payload updates the original More slot");
  assert.equal(f.doc.querySelectorAll('[data-current-limits="settings"]').length, 1);
  f.more.querySelector("button").focus();
  f.more.dispatch("cancel"); await Promise.resolve();
  assert.equal(f.more.open, false);
  assert.equal(f.doc.activeElement, f.opener, "production overlay cancel returns focus to More");
  f.model.series[1].point.remainingPercent = 9; f.quota.render();
  f.open(); assert.match(f.slot.textContent, /77%/u);
  assert.match(f.slot.textContent, /9%/u);
  f.setMobile(false);
  assert.equal(f.more.open, false);
  assert.equal(f.section.parentNode, f.settings);
  assert.equal(f.section.nextSibling, f.anchor);
  f.setMobile(true); f.open();
  assert.equal(f.more.children[1], f.section);
  assert.equal(f.doc.querySelectorAll("[data-current-limits-section]").length, 1);
  f.controller.dispose();
  assert.equal(f.section.parentNode, f.settings);
  assert.equal(f.section.nextSibling, f.anchor);
  assert.equal(f.more.open, false);
  f.controller.sync(); assert.equal(f.section.parentNode, f.settings);
});

for (const [mobile, vscode, width] of [[false,false,1920],[false,false,1280],[false,true,390],[false,true,520],[false,true,1920]]) {
  test(`desktop/WebView ${width}, vscode=${vscode}: full Settings stays at its original anchor`, () => {
    const f = fixture({ mobile, vscode, width });
    assert.equal(f.section.parentNode, f.settings);
    assert.equal(f.section.nextSibling, f.anchor);
    assert.equal(f.slot.querySelectorAll(".current-limit").length, 6);
    assert.equal(f.more.querySelector("[data-current-limits]"), null);
    f.controller.dispose(); assert.equal(f.section.parentNode, f.settings);
  });
}

test("null tail anchor and repeated theme/large-list updates retain owners and order", () => {
  const f = fixture({ tail: false, count: 24 });
  for (const theme of ["orange", "nexus", "nebula", "orange"]) {
    f.root.dataset.theme = theme; f.controller.sync(); f.quota.render();
    assert.ok(f.more.children[1] === f.section, "theme changes retain the original section position");
    assert.equal(f.slot.querySelectorAll(".current-limit").length, 24);
    assert.equal(f.more.querySelectorAll(".mobile-more-entry").length, 3);
    assert.equal(f.statistics.querySelectorAll(".current-limit").length, 24);
  }
  f.setMobile(false); assert.equal(f.section.nextSibling, null);
});

for (const status of ["idle", "loading", "empty", "error"]) test(`first More presents current ${status} without opening Settings`, () => {
  const f = fixture({ initialStatus: status, count: 0 });
  f.open();
  assert.equal(f.openedSettings(), 0);
  const message = f.slot.querySelector('[role="status"]');
  assert.ok(message);
  assert.equal(message.textContent, ["idle","loading"].includes(status) ? "Загрузка…" : status === "error" ? "Лимиты недоступны" : "Нет данных");
  f.model.status = "ready";
  f.model.apiLimit = { provider: "opencode", label: "OpenCode → OpenAI", remaining: 100, point: { resetsAt: "2030-01-01" } };
  f.quota.render(); assert.match(f.slot.textContent, /100%/u);
  assert.ok(f.more.querySelector("[data-current-limits]") === f.slot, "the first response updates the original More slot");
});
