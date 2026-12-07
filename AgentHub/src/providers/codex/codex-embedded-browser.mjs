import { createHash, randomUUID } from "node:crypto";
import { mkdir, lstat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { launchEmbeddedChromium } from "../../infrastructure/process/embedded-chromium.mjs";

const tabTool = {
  name: "browser_tabs",
  description: "List, create, select or close tabs in Hub. List before using an index. You may close only tabs you opened.",
  inputSchema: { type: "object", properties: {
    action: { enum: ["list", "new", "select", "close"] },
    index: { type: "integer", minimum: 0 }, url: { type: "string" },
  }, required: ["action"], additionalProperties: false },
};
const pageTools = new Set([
  "browser_navigate", "browser_navigate_back", "browser_navigate_forward",
  "browser_snapshot", "browser_click", "browser_drag", "browser_hover", "browser_fill_form",
  "browser_type", "browser_press_key", "browser_select_option", "browser_handle_dialog",
  "browser_wait_for", "browser_take_screenshot",
]);
const tabActions = new Set(tabTool.inputSchema.properties.action.enum);
const noPage = () => new Error("The browser tab has closed. List the Hub tabs again.");
const unavailable = () => new Error("The Hub browser is not ready");
const inputError = error => ({ isError: true, content: [{ type: "text", text: error.message }] });

function assertCaller(context) {
  if (context?.provider !== "codex" || !context.workspaceId || !context.streamId) {
    throw new Error("An authenticated Codex Stream is required");
  }
}

function navigationUrl(value) {
  const url = new URL(value);
  if (url.href !== "about:blank" && !["https:", "http:"].includes(url.protocol)) {
    throw new Error("The Hub browser accepts HTTP and HTTPS addresses");
  }
  return url.href;
}

// Each official client gets one real Page in the shared context. A closed
// page must fail even if another tab opens between an agent's list and click.
function selectedContext(context, page) {
  return new Proxy(context, {
    get(target, key) {
      if (key === "pages") return () => page && !page.isClosed() ? [page] : [];
      if (key === "newPage" || key === "newContext" || key === "close") {
        return () => { throw noPage(); };
      }
      // Hub observes Chromium lifetime. The per-tab views have no browser
      // controller and cannot start another context or listen for its pages.
      if (key === "browser") return () => null;
      if (key === "on" || key === "off" || key === "addListener" || key === "removeListener" || key === "once") {
        return (event, listener) => {
          if (event !== "page" && event !== "close") target[key](event, listener);
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function openOfficialClient(context, page, output) {
  const [{ createConnection }, { Client }, { InMemoryTransport }, { ListRootsRequestSchema }] = await Promise.all([
    import("@playwright/mcp"), import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/inMemory.js"), import("@modelcontextprotocol/sdk/types.js"),
  ]);
  const server = await createConnection({ outputDir: output, timeouts: { navigation: 25_000 } },
    async () => selectedContext(context, page));
  const client = new Client({ name: "Agent Hub browser", version: "1.0.0" }, { capabilities: { roots: {} } });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(output).href }] }));
  const [clientPort, serverPort] = InMemoryTransport.createLinkedPair();
  await server.connect(serverPort);
  try {
    await client.connect(clientPort, { timeout: 8_000 });
    return client;
  } catch (error) {
    await server.close();
    throw error;
  }
}

async function outputArguments(directory, name, args) {
  if (name !== "browser_take_screenshot" && (name !== "browser_snapshot" || args.filename === undefined)) return args;
  const filename = args.filename ?? `screenshot-${randomUUID()}.${["jpeg", "webp"].includes(args.type) ? args.type : "png"}`;
  if (typeof filename !== "string" || !filename || path.basename(filename) !== filename || /[:\\/]/u.test(filename)
    || filename === "." || filename === "..") {
    throw new Error("Use a filename in the Stream's browser output directory");
  }
  const target = path.join(directory, filename);
  const existing = await lstat(target).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error("Browser output must be a regular file");
  }
  return { ...args, filename: target };
}

export class CodexEmbeddedBrowser {
  #work = new Map();
  #streams = new Map();
  #tabs = new Map();
  #pageTabs = new WeakMap();
  #opening = new Set();
  #context;
  #starting;
  #closing;
  #idleTimer;
  #idleGraceMs;
  #abort;
  #error;
  #accepting = true;

  constructor({ dataDir, launch = launchEmbeddedChromium, idleGraceMs = 15_000 }) {
    this.directory = path.resolve(dataDir, "embedded-browser");
    this.launch = launch;
    this.#idleGraceMs = idleGraceMs;
  }

  resume() { this.#accepting = true; }

  async stop() {
    this.#accepting = false;
    this.#cancelIdle();
    this.#abort?.abort();
    await this.#starting;
    // Closing the context also releases pending page operations and the process.
    await (this.#closing ?? this.#context?.close());
    await Promise.allSettled(this.#work.values());
    await this.#closeClients();
    this.#tabs.clear();
    this.#context = null;
    this.#error = null;
  }

  async #closeClients() {
    const streams = [...this.#streams.values()];
    this.#streams.clear();
    await Promise.allSettled(streams.map(({ client }) => client?.close()));
  }

  #cancelIdle() {
    clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
  }

  #scheduleIdle() {
    if (!this.#accepting || !this.#context || this.#starting || this.#closing
        || this.#work.size || this.#tabs.size || this.#idleTimer) return;
    const context = this.#context;
    // A caller can discover readiness and open its first tab after connect.
    // Once there are no pages or admitted commands, this is a one-shot grace.
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (!this.#accepting || this.#context !== context || this.#work.size || this.#tabs.size) return;
      this.#closing = Promise.resolve().then(async () => {
        await context.close();
        await this.#closeClients();
      }).catch(() => {
        this.#error = "Could not release the idle Hub browser";
      }).finally(() => { this.#closing = null; });
    }, this.#idleGraceMs);
    this.#idleTimer.unref();
  }

  #start() {
    if (!this.#accepting) throw new Error("The Hub browser is stopping");
    if (this.#starting) return;
    this.#cancelIdle();
    if (this.#context && !this.#closing) {
      this.#scheduleIdle();
      return;
    }
    this.#error = null;
    const controller = new AbortController();
    this.#abort = controller;
    this.#starting = (async () => {
      await this.#closing;
      controller.signal.throwIfAborted();
      if (this.#context) return;
      const context = await this.launch(this.directory, controller.signal);
      try {
        controller.signal.throwIfAborted();
        context.setDefaultTimeout(10_000);
        // Chromium may create its own startup page. Only use pages opened by
        // the Hub session, including reopened session work after joining.
        await Promise.all(context.pages().map(page => page.close()));
        controller.signal.throwIfAborted();
        context.on("page", page => this.#register(context, page));
        context.once("close", () => {
          if (this.#context !== context) return;
          this.#context = null;
          this.#cancelIdle();
          this.#tabs.clear();
          if (!this.#closing && this.#accepting) {
            this.#error = "Chromium disconnected. Reconnect to restart the Hub browser.";
          }
        });
        this.#context = context;
      } catch (error) {
        await context.close();
        throw error;
      }
    })().catch(() => {
      if (!controller.signal.aborted) this.#error = "Could not start Chromium. Check the browser download and retry.";
    }).finally(() => {
      this.#abort = null;
      this.#starting = null;
      this.#scheduleIdle();
    });
  }

  #status() {
    const state = this.#starting ? "starting" : this.#closing ? "idle"
      : this.#context ? "ready" : this.#error ? "failed" : "idle";
    return { route: "embedded", state, ...(this.#error && { error: this.#error }) };
  }

  #register(context, page) {
    const tab = { id: randomUUID(), page, owner: null, ownership: Promise.withResolvers() };
    this.#pageTabs.set(page, tab);
    page.once("close", () => {
      tab.ownership.resolve(null);
      this.#tabs.delete(tab.id);
      this.#scheduleIdle();
    });
    void this.#inheritPopup(context, tab);
  }

  #assignTab(tab, owner) {
    tab.owner = owner;
    this.#tabs.set(tab.id, tab);
    tab.ownership.resolve(owner);
    this.#cancelIdle();
  }

  async #inheritPopup(context, tab) {
    const { page } = tab;
    const opener = await page.opener().catch(() => null);
    const parent = this.#pageTabs.get(opener);
    const owner = await parent?.ownership.promise;
    if (tab.owner || this.#context !== context || page.isClosed() || this.#closing) return;
    if (owner && !owner.retiring) {
      this.#assignTab(tab, owner);
      return;
    }
    if (!parent) {
      // Playwright may publish an explicit open before returning its exact Page.
      // Only orphan cleanup waits for unassigned opens; those opens own no tabs yet.
      await Promise.allSettled(this.#opening);
    }
    if (tab.owner || this.#context !== context || page.isClosed() || this.#closing) return;
    tab.ownership.resolve(null);
    // Unverified pages never enter the working tab list. Context retirement
    // releases them even when an individual close is still pending.
    void page.close().catch(() => {});
  }

  async #open(owner) {
    const context = this.#context;
    if (!context || this.#closing) throw unavailable();
    const opening = context.newPage().then(page => {
      const tab = this.#pageTabs.get(page);
      if (!tab || page.isClosed() || this.#context !== context || !this.#accepting) throw noPage();
      this.#assignTab(tab, owner);
      return tab;
    });
    this.#opening.add(opening);
    try {
      return await opening;
    } finally {
      this.#opening.delete(opening);
    }
  }

  #tab(id) {
    const tab = this.#tabs.get(id);
    if (!tab || tab.page.isClosed()) throw noPage();
    return tab;
  }

  #inStream(id, fn) {
    this.#cancelIdle();
    const result = (this.#work.get(id) ?? Promise.resolve()).then(() => {
      if (!this.#accepting) throw new Error("The Hub browser is stopping");
      return fn();
    });
    const tail = result.catch(() => {});
    this.#work.set(id, tail);
    void tail.then(() => {
      if (this.#work.get(id) !== tail) return;
      this.#work.delete(id);
      this.#scheduleIdle();
    });
    return result;
  }

  async manage(context, { action }) {
    assertCaller(context);
    const id = context.streamId;
    if (action === "status") return this.#status();
    if (action === "connect") {
      this.#start();
      return this.#status();
    }
    if (action === "disconnect") return this.#inStream(id, async () => {
      await this.#closing;
      const stream = this.#streams.get(id);
      if (stream) {
        stream.retiring = true;
        try {
          const tabs = [...this.#tabs.values()].filter(tab => tab.owner === stream);
          await Promise.all(tabs.map(tab => tab.page.close()));
          await stream.client?.close();
          this.#streams.delete(id);
        } catch (error) {
          stream.retiring = false;
          throw error;
        }
      }
      return { ...this.#status(), disconnected: true };
    });
    if (action === "tools") return this.#inStream(id, async () => {
      if (!this.#context || this.#closing) return this.#status();
      const stream = await this.#stream(id);
      const selected = this.#tabs.get(stream.selected)?.page ?? null;
      const { tools } = await (await this.#client(stream, selected)).listTools();
      return { ...this.#status(), tools: [tabTool, ...tools.filter(tool => pageTools.has(tool.name))] };
    });
    throw new Error("Unknown Hub browser session action");
  }

  async #stream(id) {
    let stream = this.#streams.get(id);
    if (!stream) {
      const output = path.join(this.directory, "outputs", createHash("sha256").update(id).digest("hex"));
      await mkdir(output, { recursive: true });
      stream = { id, output, listed: [], selected: null, client: null, clientPage: null, retiring: false };
      this.#streams.set(id, stream);
    }
    return stream;
  }

  async #client(stream, page) {
    const context = this.#context;
    if (!context) throw unavailable();
    if (stream.client && stream.clientPage === page && stream.clientContext === context) return stream.client;
    await stream.client?.close();
    stream.client = null;
    const client = await openOfficialClient(context, page, stream.output);
    stream.client = client;
    stream.clientPage = page;
    stream.clientContext = context;
    return client;
  }

  async #manageTabs(stream, { action, index, url }) {
    if (!tabActions.has(action)) throw new Error("Unknown browser tab action");
    if (action === "new") {
      const address = url === undefined ? null : navigationUrl(url);
      const tab = await this.#open(stream);
      stream.selected = tab.id;
      if (address) await tab.page.goto(address, { waitUntil: "domcontentloaded" });
    }
    if (action === "select" || action === "close") {
      const id = index === undefined && action === "close" ? stream.selected : stream.listed[index];
      const tab = this.#tab(id);
      if (action === "select") stream.selected = tab.id;
      else {
        if (tab.owner !== stream) throw new Error("A Stream may close only tabs it opened");
        await tab.page.close();
        if (stream.selected === id) stream.selected = null;
      }
    }
    stream.listed = [...this.#tabs.keys()];
    const lines = stream.listed.map((id, i) => `- ${i}: ${id === stream.selected ? "(current) " : ""}${this.#tab(id).page.url()}`);
    return { content: [{ type: "text", text: lines.length ? "### Open tabs\n" + lines.join("\n") : "No open tabs." }] };
  }

  async call(context, { name, arguments: args = {} }) {
    assertCaller(context);
    return this.#inStream(context.streamId, async () => {
      try {
        if (!this.#context || this.#closing) throw unavailable();
        const stream = await this.#stream(context.streamId);
        if (name === "browser_tabs") return await this.#manageTabs(stream, args);
        if (!pageTools.has(name)) throw new Error("Unknown Hub browser tool");
        if (name === "browser_navigate") navigationUrl(args.url);
        const tab = stream.selected ? this.#tab(stream.selected) : await this.#open(stream);
        stream.selected = tab.id;
        const client = await this.#client(stream, tab.page);
        const toolArgs = await outputArguments(stream.output, name, args);
        // SDK metadata is private to the adapter (in particular its cwd).
        const { _meta, ...input } = toolArgs;
        return await client.callTool({ name, arguments: input }, undefined, { timeout: 30_000 });
      } catch (error) {
        return inputError(error);
      }
    });
  }
}
