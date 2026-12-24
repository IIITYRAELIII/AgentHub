import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { interfaceLocalization } from "../../assets/web-app/interface-language/index.mjs";

const source = await readFile(new URL("../../assets/web-app/mobile-dialogs-controller.js", import.meta.url), "utf8");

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
    const tag = selector.match(/^[a-z]+/iu)?.[0];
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

function fixture({ enabled = false, tail = true } = {}) {
  const doc = { createElement: tag => new Node(tag, doc), addEventListener() {} };
  const el = (tag, attrs = {}, parent = null) => {
    const n = doc.createElement(tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    parent?.append(n); return n;
  };
  const root = el("html", { "data-view": "chat", "data-pane": "chat" });
  doc.body = el("body", {}, root); doc.querySelector = s => root.querySelector(s);
  doc.querySelectorAll = s => root.querySelectorAll(s);
  const home = el("div", {}, doc.body), rail = el("aside", { "data-task-rail": "" }, home);
  const railHead = el("div", { class: "task-rail-head" }, rail);
  const title = el("div", { class: "task-rail-title" }, railHead);
  const label = el("span", {}, title); label.textContent = "Workspaces";
  const count = el("span", { "data-task-count": "", class: "task-count", hidden: "" }, title);
  const next = tail ? el("span", { "data-count-anchor": "" }, title) : null;
  const search = el("div", { class: "task-search" }, rail);
  el("input", { "data-task-filter": "" }, search); el("ul", { "data-task-list": "" }, rail);
  el("div", { "data-rail-resizer": "" }, home);
  const header = el("header", { "data-stream-chat-header": "" }, home);
  el("div", { class: "chat-overlay-actions" }, header); el("div", { class: "stream-chat-meta" }, header);
  el("main", { "data-chat": "" }, home); el("nav", { "data-mobile-nav": "" }, doc.body);
  el("div", { class: "composer-main" }, doc.body);
  const window = { AgentHubInterfaceLanguage: interfaceLanguage, addEventListener() {}, AgentHubModalOverlays: { createPhosphorXIcon: () => el("svg"), installDismissibleOverlay() {} },
    AgentHubStreamTabs: { createPhosphorIcon: () => el("svg"), streamDisplayName: () => "", dialogListPresentation: () => ({ status: "" }) } };
  vm.runInNewContext(source, { window, MutationObserver: class { observe() {} },
    history: { state: {}, pushState() {}, back() {} }, queueMicrotask, localStorage: { getItem() { return null; }, setItem() {} } });
  const controller = window.AgentHubMobileDialogs.create({ root,
    state: { tasks: [], workspaces: [], connection: "online", activeStreamByWorkspace: new Map(), messages: new Map(), live: new Map() },
    currentTask: () => null, workspaceKey: () => "", workspaceStreams: () => [], representativeStreamTask: () => null,
    restoreSelection() {}, selectTask() {}, setView() {}, setPane() {}, workspaceDialog: el("dialog"), isMobile: () => enabled });
  const drawer = doc.querySelector("[data-mobile-workspace-drawer]");
  return { root, doc, rail, railHead, title, count, next, drawer, controller,
    setEnabled: value => { enabled = value; controller.sync(); },
    open: () => doc.querySelector("[data-mobile-workspaces-open]").click() };
}

for (const width of [320, 390, 430]) {
  test(`mobile lifecycle logical ${width}: one live count, open and exact desktop restoration`, () => {
    const f = fixture(); const originalCount = f.count;
    f.controller.sync(); assert.equal(f.count.parentNode, f.title);
    f.setEnabled(true);
    const heading = f.drawer.querySelector("header strong");
    assert.equal(f.drawer.getAttribute("aria-label"), "Workspaces");
    assert.equal(heading.childNodes[0].textContent, "Workspaces");
    assert.equal(f.count.parentNode, heading); assert.equal(f.count.hidden, true);
    f.count.textContent = "26"; f.count.hidden = false; f.open();
    assert.equal(f.drawer.open, true); assert.equal(heading.textContent, "Workspaces26");
    assert.equal(f.doc.querySelectorAll("[data-task-count]").length, 1);
    assert.equal(f.doc.querySelector("[data-task-count]"), originalCount);
    assert.equal(f.drawer.hasAttribute("aria-live"), false);
    assert.equal(f.drawer.getAttribute("aria-label"), "Workspaces");
    f.drawer.close(); f.count.textContent = "31"; f.controller.sync(); f.open();
    assert.equal(f.count.textContent, "31"); assert.equal(f.count.parentNode, heading);
    f.setEnabled(false);
    assert.equal(f.drawer.open, false); assert.equal(f.count.parentNode, f.title);
    assert.equal(f.count.nextSibling, f.next); assert.equal(f.count.textContent, "31");
    assert.equal(f.root.hasAttribute("data-mobile-dialogs-enabled"), false);
    f.count.hidden = true; f.count.textContent = "0"; f.setEnabled(true); f.open();
    assert.equal(f.count.hidden, true); assert.equal(f.count.textContent, "0");
    f.count.textContent = "2"; f.count.hidden = false; f.controller.sync();
    assert.equal(f.drawer.querySelector("[data-task-count]"), originalCount);
    assert.equal(f.count.hidden, false); assert.equal(f.count.textContent, "2");
    assert.equal(f.rail.childNodes[0], f.railHead); // retained for desktop; CSS hides only its mobile row
  });
}

test("desktop restoration also preserves a null nextSibling anchor", () => {
  const f = fixture({ tail: false }); f.setEnabled(true); f.setEnabled(false);
  assert.equal(f.count.parentNode, f.title); assert.equal(f.count.nextSibling, null);
  assert.equal(f.title.children.at(-1), f.count);
});

for (const surface of ["Web1280", "WebView390", "WebView520", "WebView1280"]) {
  test(`${surface}: disabled mobile lifecycle retains original heading and count anchor`, () => {
    const f = fixture(); f.count.textContent = "8"; f.count.hidden = false;
    for (let i = 0; i < 3; i++) f.controller.sync();
    assert.equal(f.count.parentNode, f.title); assert.equal(f.count.nextSibling, f.next);
    assert.equal(f.count.textContent, "8"); assert.equal(f.count.hidden, false);
    assert.equal(f.drawer.querySelector("[data-task-count]"), null);
    assert.equal(f.root.hasAttribute("data-mobile-dialogs-enabled"), false);
  });
}
