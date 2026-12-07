import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const ownershipTool = "browser_run_code_unsafe";
export const profileProofUrlPrefix = "about:blank#AgentHub-Chrome-";

// This fixed program runs in Playwright's own process. Page identities never
// enter page JavaScript. No agent-supplied code or filename reaches the tool.
async function tabOperation(page, [action, id, url]) {
  const context = page.context();
  const key = Symbol.for("agent-hub.shared-playwright-pages");
  const ids = context[key] ??= new WeakMap();
  const identify = candidate => {
    if (!ids.has(candidate)) ids.set(candidate, globalThis.crypto.randomUUID());
    return ids.get(candidate);
  };
  let created;
  if (action === "new") {
    const tab = await context.newPage();
    try {
      if (url) await tab.evaluate(hash => { location.hash = hash; }, new URL(url).hash);
      created = identify(tab);
    } catch (error) {
      await tab.close();
      throw error;
    }
  }
  if (action === "close") {
    const target = context.pages().find(candidate => identify(candidate) === id);
    if (!target) throw new Error("The requested browser tab has already closed.");
    await target.close();
  }
  const tabs = context.pages().map(candidate => ({
    id: identify(candidate),
    url: candidate.url(),
  }));
  return { tabs, current: tabs.some(tab => tab.id === identify(page)) ? identify(page) : null, created };
}

function inputError(text) {
  return { isError: true, content: [{ type: "text", text }] };
}

export function tabListResult(tabs, selected) {
  const lines = tabs.map((tab, index) => `- ${index}: ${tab.id === selected ? "(current) " : ""}${tab.url}`);
  return { content: [{ type: "text", text: lines.length ? "### Open tabs\n" + lines.join("\n") : "No open tabs." }] };
}

function safeOutputPath(directory, filename) {
  const target = path.resolve(directory, filename);
  const relative = path.relative(directory, target);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)
      || (process.platform === "win32" && relative.includes(":"))) {
    throw new Error("Browser output must stay within the Stream output directory.");
  }
  return target;
}

export async function browserOutputArguments(directory, name, args) {
  if (name !== "browser_take_screenshot" && name !== "browser_snapshot") return args;
  if (name === "browser_snapshot" && args.filename === undefined) return args;
  const filename = args.filename ?? `screenshot-${randomUUID()}.${args.type === "jpeg" ? "jpeg" : "png"}`;
  const output = safeOutputPath(directory, filename);
  await mkdir(path.dirname(output), { recursive: true });
  return { ...args, filename: output };
}

export class SharedPlaywrightTabs {
  #work = Promise.resolve();
  #owners = new Map();
  #profileMarkers = new Set();
  #empty = false;

  constructor(client, signal) {
    this.client = client;
    this.signal = signal;
  }

  get empty() {
    return this.#empty;
  }

  invoke(session, streamId, name, args) {
    return this.#enqueue(async () => {
      session.controller.signal.throwIfAborted();
      if (this.#empty) return inputError("The group has no open tabs. Reconnect before creating another tab.");
      const state = await this.#inspect("list");
      this.#forgetClosed(state.tabs);
      if (name === "browser_tabs") return this.#handleTabs(session, streamId, args, state);
      const tabs = this.#visibleTabs(state);
      const target = session.activeTab ? tabs.find(tab => tab.id === session.activeTab) : tabs[0];
      if (!target) return inputError("The selected tab closed. List the group tabs and select one before continuing.");
      await this.#select(session, state, target);
      const options = await browserOutputArguments(session.output, name, args);
      return this.#call(name, options);
    });
  }

  async attestProfile(prove, streamId, signal = this.signal) {
    const marker = profileProofUrlPrefix + randomUUID();
    const id = await this.#enqueue(async () => {
      this.signal.throwIfAborted();
      signal.throwIfAborted();
      if (this.#empty) throw new Error("Reconnect the Agent Hub group before verifying its profile.");
      const { created } = await this.#inspect("new", null, marker);
      this.#profileMarkers.add(created);
      if (streamId) this.#owners.set(created, streamId);
      return created;
    });
    try {
      signal.throwIfAborted();
      return await prove(marker);
    } finally {
      await this.#enqueue(() => this.#close(id));
    }
  }

  claimInitialTokenTab(streamId) {
    return this.#enqueue(async () => {
      const state = await this.#inspect("list");
      // The pinned extension's token route only grants a newly opened blank page.
      if (state.tabs.length === 1 && state.tabs[0].url === "about:blank") {
        this.#owners.set(state.tabs[0].id, streamId);
      }
    });
  }

  closeOwned(streamId) {
    return this.#enqueue(async () => {
      for (const [id, owner] of this.#owners) {
        if (owner !== streamId || this.#empty) continue;
        const state = await this.#inspect("list");
        this.#forgetClosed(state.tabs);
        if (state.tabs.some(tab => tab.id === id)) await this.#close(id);
      }
    });
  }

  #enqueue(operation) {
    const pending = this.#work.then(operation);
    this.#work = pending.then(() => {}, () => {});
    return pending;
  }

  #call(name, args) {
    return this.client.callTool({ name, arguments: args }, undefined, { timeout: 45_000, signal: this.signal });
  }

  async #inspect(action, id = null, url = null) {
    const code = `page => (${tabOperation.toString()})(page, ${JSON.stringify([action, id, url])})`;
    const response = await this.#call(ownershipTool, { code });
    const value = response.isError !== true && response.content?.find(part => part.type === "text")?.text
      ?.match(/^### Result\r?\n([^\r\n]+)/u)?.[1];
    if (!value) throw new Error("Playwright could not verify the shared group tabs.");
    return JSON.parse(value);
  }

  #forgetClosed(tabs) {
    for (const id of this.#owners.keys()) {
      if (!tabs.some(tab => tab.id === id)) this.#owners.delete(id);
    }
    for (const id of this.#profileMarkers) {
      if (!tabs.some(tab => tab.id === id)) this.#profileMarkers.delete(id);
    }
  }

  async #close(id) {
    const updated = await this.#inspect("close", id);
    this.#owners.delete(id);
    this.#profileMarkers.delete(id);
    this.#empty = updated.tabs.length === 0;
    return updated;
  }

  async #select(session, state, target) {
    if (state.current !== target.id) {
      const selected = await this.#call("browser_tabs", { action: "select", index: state.tabs.indexOf(target) });
      if (selected.isError === true) throw new Error("Playwright could not select the requested shared tab.");
      const checked = await this.#inspect("list");
      if (checked.current !== target.id) throw new Error("The selected shared tab changed. List the group tabs and select again.");
    }
    session.activeTab = target.id;
  }

  async #handleTabs(session, streamId, args, state) {
    const tabs = this.#visibleTabs(state);
    if (args.action === "list") {
      // Bind index actions to the IDs in the last list this Stream saw.
      return this.#presentTabs(session, tabs, session.activeTab ?? state.current);
    }
    if (args.action === "new") {
      if (args.isolatedContext && args.isolatedContext !== "default") return inputError("Use a separate browser for an isolated context.");
      const updated = await this.#inspect("new");
      this.#owners.set(updated.created, streamId);
      const created = updated.tabs.find(tab => tab.id === updated.created);
      if (!created) return inputError("The new browser tab closed before it could be selected.");
      await this.#select(session, updated, created);
      const listing = this.#presentTabs(session, this.#visibleTabs(updated), session.activeTab);
      if (args.url) return this.#call("browser_navigate", { url: args.url });
      return listing;
    }
    const id = args.index === undefined ? session.activeTab : session.listedTabs?.[args.index];
    const tab = tabs.find(candidate => candidate.id === id);
    if (!tab) return inputError("List the group tabs before selecting or closing a tab.");
    if (args.action === "select") {
      await this.#select(session, state, tab);
      return this.#presentTabs(session, tabs, tab.id);
    }
    if (args.action === "close") {
      if (this.#owners.get(id) !== streamId) return inputError("This Stream can only close browser tabs that it opened.");
      const updated = await this.#close(id);
      if (session.activeTab === id) session.activeTab = undefined;
      return this.#presentTabs(session, this.#visibleTabs(updated), session.activeTab);
    }
    return inputError("Unknown browser tab action.");
  }

  #visibleTabs({ tabs }) {
    return tabs.filter(tab => !this.#profileMarkers.has(tab.id));
  }

  #presentTabs(session, tabs, selected) {
    session.listedTabs = tabs.map(tab => tab.id);
    return tabListResult(tabs, selected);
  }
}
