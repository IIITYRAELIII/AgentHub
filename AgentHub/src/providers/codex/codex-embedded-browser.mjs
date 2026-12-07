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
  const filename = args.filename ?? `screenshot-${randomUUID()}.${args.type === "jpeg" ? "jpeg" : "png"}`;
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
  #context;
  #starting;
  #abort;
  #error;
  #accepting = true;

  constructor({ dataDir, launch = launchEmbeddedChromium }) {
    this.directory = path.resolve(dataDir, "embedded-browser");
    this.launch = launch;
  }

  resume() { this.#accepting = true; }

  async stop() {
    this.#accepting = false;
    this.#abort?.abort();
    await this.#starting;
    // Closing the context also releases pending page operations and the process.
    const context = this.#context;
    await context?.close();
    await Promise.allSettled(this.#work.values());
    await Promise.allSettled([...this.#streams.values()].map(({ client }) => client?.close()));
    this.#streams.clear();
    this.#tabs.clear();
    this.#context = null;
    this.#error = null;
  }

  #start() {
    if (!this.#accepting) throw new Error("The Hub browser is stopping");
    if (this.#context || this.#starting) return;
    this.#error = null;
    const controller = new AbortController();
    this.#abort = controller;
    this.#starting = (async () => {
      const context = await this.launch(this.directory, controller.signal);
      try {
        controller.signal.throwIfAborted();
        context.setDefaultTimeout(10_000);
        // Chromium may create its own startup page. Only use pages opened by
        // the Hub session, including reopened session work after joining.
        await Promise.all(context.pages().map(page => page.close()));
        controller.signal.throwIfAborted();
        context.on("page", page => this.#register(page));
        context.once("close", () => {
          if (this.#context !== context) return;
          this.#context = null;
          this.#tabs.clear();
          this.#error = "Chromium disconnected. Reconnect to restart the Hub browser.";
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
    });
  }

  #status() {
    return { route: "embedded", state: this.#context ? "ready" : this.#starting ? "starting" : this.#error ? "failed" : "idle",
      ...(this.#error && { error: this.#error }) };
  }

  #register(page) {
    const tab = { id: randomUUID(), page, owner: null, streamId: null, frame: null, capture: null };
    this.#tabs.set(tab.id, tab);
    page.once("close", () => this.#tabs.delete(tab.id));
    tab.opener = page.opener().then(async opener => {
      if (!opener) return;
      const parent = [...this.#tabs.values()].find(candidate => candidate.page === opener);
      await parent?.opener;
      tab.owner ??= parent?.owner ?? null;
      tab.streamId ??= parent?.streamId ?? null;
    }).catch(() => {});
    return tab;
  }

  async #open(owner, streamId = owner) {
    const context = this.#context;
    if (!context) throw unavailable();
    const page = await context.newPage();
    const tab = [...this.#tabs.values()].find(candidate => candidate.page === page);
    if (!tab) throw noPage();
    tab.owner = owner;
    tab.streamId = streamId;
    return tab;
  }

  #tab(id) {
    const tab = this.#tabs.get(id);
    if (!tab || tab.page.isClosed()) throw noPage();
    return tab;
  }

  #inStream(id, fn) {
    const result = (this.#work.get(id) ?? Promise.resolve()).then(() => {
      if (!this.#accepting) throw new Error("The Hub browser is stopping");
      return fn();
    });
    const tail = result.catch(() => {});
    this.#work.set(id, tail);
    void tail.then(() => { if (this.#work.get(id) === tail) this.#work.delete(id); });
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
      await Promise.all([...this.#tabs.values()].map(async tab => {
        await tab.opener;
        if (tab.owner === id && !tab.page.isClosed()) await tab.page.close();
      }));
      const stream = this.#streams.get(id);
      await stream?.client?.close();
      this.#streams.delete(id);
      return { ...this.#status(), disconnected: true };
    });
    if (action === "tools") return this.#inStream(id, async () => {
      if (!this.#context) return this.#status();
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
      stream = { id, output, listed: [], selected: null, client: null, clientPage: null };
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
      const tab = await this.#open(stream.id);
      stream.selected = tab.id;
      if (address) await tab.page.goto(address, { waitUntil: "domcontentloaded" });
    }
    if (action === "select" || action === "close") {
      const id = index === undefined && action === "close" ? stream.selected : stream.listed[index];
      const tab = this.#tab(id);
      if (action === "select") stream.selected = tab.id;
      else {
        await tab.opener;
        if (tab.owner !== stream.id) throw new Error("A Stream may close only tabs it opened");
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
        if (!this.#context) throw unavailable();
        const stream = await this.#stream(context.streamId);
        if (name === "browser_tabs") return await this.#manageTabs(stream, args);
        if (!pageTools.has(name)) throw new Error("Unknown Hub browser tool");
        if (name === "browser_navigate") navigationUrl(args.url);
        const tab = stream.selected ? this.#tab(stream.selected) : await this.#open(stream.id);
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

  async panel({ action, tabId, frameId, url, streamId, x, y, deltaX, deltaY, key, text }) {
    if (!this.#accepting && action !== "view") throw new Error("The Hub browser is stopping");
    if (action === "start") this.#start();
    else if (action === "new") {
      const address = url === undefined ? null : navigationUrl(url);
      const projectionStream = typeof streamId === "string" && streamId ? streamId : null;
      const tab = await this.#open(null, projectionStream);
      if (address) await tab.page.goto(address, { waitUntil: "domcontentloaded" });
      return { selected: tab.id };
    } else if (action === "view") {
      const tabs = [...this.#tabs.values()];
      const tab = tabId === undefined ? null : this.#tabs.get(tabId);
      const [frame] = await Promise.all([
        tab ? this.#capture(tab) : null,
        ...tabs.map(item => item.opener),
      ]);
      return { ...this.#status(),
        tabs: tabs.filter(item => this.#tabs.has(item.id)).map(({ id, page, streamId }) => ({ id, url: page.url(), streamId })),
        ...(frame && frame.id !== frameId && { frame }) };
    } else {
      const { page } = this.#tab(tabId);
      if (action === "close") await page.close();
      else if (action === "navigate") await page.goto(navigationUrl(url), { waitUntil: "domcontentloaded" });
      else if (action === "back") await page.goBack({ waitUntil: "domcontentloaded" });
      else if (action === "reload") await page.reload({ waitUntil: "domcontentloaded" });
      else if (action === "click" || action === "scroll") {
        const size = page.viewportSize();
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= size.width || y >= size.height) {
          throw new Error("Invalid browser viewport coordinates");
        }
        if (action === "click") await page.mouse.click(x, y);
        else {
          if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) throw new Error("Invalid browser scroll");
          await page.mouse.move(x, y);
          await page.mouse.wheel(deltaX, deltaY);
        }
      } else if (action === "key" && typeof key === "string" && key.length <= 60) await page.keyboard.press(key);
      else if (action === "text" && typeof text === "string" && text.length <= 20_000) await page.keyboard.insertText(text);
      else throw new Error("Unknown Hub browser panel action");
    }
    return this.#status();
  }

  #capture(tab) {
    if (tab.capture) return tab.capture;
    if (tab.frame && Date.now() - tab.frame.at < 125) return tab.frame;
    tab.capture = (async () => {
      const jpeg = await tab.page.screenshot({ type: "jpeg", quality: 65, timeout: 2_500 });
      const { width, height } = tab.page.viewportSize();
      tab.frame = { id: createHash("sha256").update(jpeg).digest("base64url"), at: Date.now(),
        width, height, jpeg: jpeg.toString("base64") };
      return tab.frame;
    })().catch(error => {
      if (!tab.page.isClosed()) throw error;
      return null;
    }).finally(() => { tab.capture = null; });
    return tab.capture;
  }
}
