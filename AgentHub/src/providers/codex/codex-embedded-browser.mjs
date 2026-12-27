import { createHash, randomUUID } from "node:crypto";
import { mkdir, lstat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AGENT_PROVIDER_IDS } from "../../domain/workspace-stream-identity.mjs";
import { launchEmbeddedChromium, waitForEmbeddedChromiumExit } from "../../infrastructure/process/embedded-chromium.mjs";

const tabTool = {
  name: "browser_tabs",
  description: "List, create, select or close tabs in Hub. List before using an index. You may close only tabs you opened.",
  inputSchema: { type: "object", properties: {
    action: { enum: ["list", "new", "select", "close"] },
    index: { type: "integer", minimum: 0 }, url: { type: "string" },
  }, required: ["action"], additionalProperties: false },
};
const appTabTool = {
  ...tabTool,
  description: "List or select the Agent Hub window. The window is closed from Windows.",
  inputSchema: { ...tabTool.inputSchema, properties: {
    action: { enum: ["list", "select"] }, index: tabTool.inputSchema.properties.index,
  } },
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
const githubOrigin = "https://github.com";
const githubProfileUrl = githubOrigin + "/settings/profile";

async function readGitHubLogin(context) {
  const response = await context.request.get(githubProfileUrl, {
    maxRedirects: 0, timeout: 5000, headers: { "Cache-Control": "no-cache" },
  });
  try {
    const location = response.headers().location;
    if ([301, 302, 303, 307, 308].includes(response.status()) && location) {
      const target = new URL(location, githubProfileUrl);
      if (target.origin === githubOrigin && target.pathname === "/login") return { status: "signed-out" };
    }
    if (response.ok() && response.headers()["content-type"]?.startsWith("text/html")) {
      const head = (await response.text()).split(/<\/head\s*>/iu, 1)[0];
      const login = /<meta\s+name="user-login"\s+content="([a-z0-9-]{1,39})"\s*\/?>/iu.exec(head)?.[1];
      const actors = [...head.matchAll(/<meta\s+(?:name="octolytics-actor-id"\s+content="([1-9]\d*)"|content="([1-9]\d*)"\s+name="octolytics-actor-id")\s*\/?>/giu)];
      const accountId = Number(actors[0]?.[1] ?? actors[0]?.[2]);
      if (login && actors.length === 1 && Number.isSafeInteger(accountId)) {
        return { status: "signed-in", login, accountId };
      }
    }
    return { status: "unavailable" };
  } finally { await response.dispose(); }
}

function assertCaller(context) {
  if (!AGENT_PROVIDER_IDS.includes(context?.provider) || !context.workspaceId || !context.streamId) {
    throw new Error("An authenticated Agent Hub Stream is required");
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
  #profileOwner;
  #mode;
  #startingMode;
  #starting;
  #closing;
  #idleTimer;
  #idleGraceMs;
  #abort;
  #error;
  #accepting = true;
  #appPage;
  #reopening;
  #githubPrompt;

  constructor({ dataDir, launch = (directory, signal, options) => launchEmbeddedChromium(directory, signal, undefined, options),
    idleGraceMs = 15_000, app = null, localEntry = null }) {
    this.directory = path.resolve(dataDir, app ? "chromium-app" : "embedded-browser");
    this.app = app;
    this.localEntry = localEntry;
    this.launch = launch;
    this.#idleGraceMs = idleGraceMs;
  }

  resume() { this.#accepting = true; }

  async openApp({ firstOpen = false } = {}) {
    if (!this.app) throw new Error("The Agent Hub window is unavailable");
    if (!this.#accepting) throw new Error("The Hub browser is stopping");
    const page = this.#appPage;
    if (page && !page.isClosed() && !this.#closing) {
      if (firstOpen) return this.#status();
      this.#reopening ??= (async () => {
        await this.app.restoreSession(this.#context, page);
        await page.bringToFront();
      })().finally(() => { this.#reopening = null; });
      await this.#reopening;
    } else {
      this.#start(null, "headed");
      await this.#starting;
    }
    return this.#status();
  }

  async stop() {
    this.#accepting = false;
    this.#cancelIdle();
    this.#abort?.abort();
    await this.#starting;
    // Closing the context also releases pending page operations and the process.
    await (this.#closing ?? (this.#profileOwner && this.#retire(this.#profileOwner)));
    await Promise.allSettled([...this.#work.values(), this.#reopening]);
    await this.#closeClients();
    this.#tabs.clear();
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
    if (this.app || !this.#accepting || !this.#context || this.#starting || this.#closing
        || this.#work.size || this.#tabs.size || this.#idleTimer) return;
    const context = this.#context;
    // A caller can discover readiness and open its first tab after connect.
    // Once there are no pages or admitted commands, this is a one-shot grace.
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (!this.#accepting || this.#context !== context || this.#work.size || this.#tabs.size) return;
      void this.#retire(context);
    }, this.#idleGraceMs);
    this.#idleTimer.unref();
  }

  #retire(context, alreadyClosed = false) {
    this.#closing = Promise.resolve().then(async () => {
      if (!alreadyClosed) await context.close();
      await waitForEmbeddedChromiumExit(context);
      if (this.#profileOwner === context) this.#profileOwner = null;
      await this.#closeClients();
    }).catch(() => {
      this.#error = "Could not release the Hub browser profile. Close the Chromium window and retry.";
    }).finally(() => { this.#closing = null; });
    return this.#closing;
  }

  #modeBusy(requestedMode) {
    return { ...this.#status(), requestedMode, busy: true,
      error: "The active Chromium mode can change after its working tabs and commands finish." };
  }

  #start(id, mode, owner = null) {
    if (!this.#accepting) throw new Error("The Hub browser is stopping");
    const requested = mode ?? this.#startingMode ?? (this.#closing ? "headless" : this.#mode ?? "headless");
    if (this.#starting) return requested === this.#startingMode ? this.#status() : this.#modeBusy(requested);
    if (this.#context && !this.#closing) {
      if (this.#mode === requested) {
        this.#cancelIdle();
        this.#scheduleIdle();
        return this.#status();
      }
      if (this.#tabs.size || this.#work.size) return this.#modeBusy(requested);
    }

    this.#cancelIdle();
    const retirement = this.#closing ?? (this.#profileOwner && this.#retire(this.#profileOwner));
    const previousWork = [...this.#work.values()];
    this.#error = null;
    const controller = new AbortController();
    const startupSignal = owner?.signal ? AbortSignal.any([controller.signal, owner.signal]) : controller.signal;
    this.#abort = controller;
    this.#startingMode = requested;
    this.#starting = (async () => {
      await retirement;
      startupSignal.throwIfAborted();
      if (this.#profileOwner) return;
      await Promise.allSettled(previousWork);
      if (retirement) await this.#closeClients();
      startupSignal.throwIfAborted();
      const visibleOwner = requested === "headed" && !this.app ? owner ?? await this.#stream(id) : null;
      startupSignal.throwIfAborted();
      const context = await this.launch(this.directory, startupSignal, { mode: requested, ...(this.app && { app: true }) });
      this.#profileOwner = context;
      try {
        startupSignal.throwIfAborted();
        context.setDefaultTimeout(10_000);
        // Keep a blank tab in the visible window. Closing its last startup tab
        // would close the window before the agent can use it.
        const firstPage = this.app ? context.pages()[0] : visibleOwner
          ? context.pages().find(page => page.url() === "about:blank" && !page.isClosed()) ?? await context.newPage()
          : null;
        if (this.app) {
          if (!firstPage || context.pages().length !== 1) throw new Error("Chromium did not create one app window");
          await this.app.prepare(context, firstPage, startupSignal);
        }
        await Promise.all(context.pages().filter(page => page !== firstPage).map(page => page.close()));
        startupSignal.throwIfAborted();
        if (firstPage?.isClosed()) {
          await this.#retire(context);
          return;
        }

        this.#context = context;
        this.#mode = requested;
        if (!this.app) context.on("page", page => this.#register(context, page));
        context.once("close", () => {
          if (this.#context !== context) return;
          this.#context = null;
          this.#mode = null;
          this.#appPage = null;
          this.#cancelIdle();
          this.#tabs.clear();
          if (!this.#closing) {
            if (requested === "headless" && this.#accepting) {
              this.#error = "Chromium disconnected. Reconnect to restart the Hub browser.";
            }
            void this.#retire(context, true);
          }
        });
        if (this.app) {
          this.#appPage = firstPage;
          firstPage.once("close", () => {
            if (this.#context === context && !this.#closing) void this.#retire(context);
          });
        } else if (firstPage) {
          this.#register(context, firstPage);
          const tab = this.#pageTabs.get(firstPage);
          this.#assignTab(tab, visibleOwner);
          if (owner) owner.tab = tab;
          else visibleOwner.selected = tab.id;
        }
      } catch (error) {
        await this.#retire(context);
        throw error;
      }
    })().catch(error => {
      if (!startupSignal.aborted && !this.#error) {
        this.#error = error.code === "BROWSER_DESKTOP_UNAVAILABLE" ? error.message
          : this.app ? "Could not open the Agent Hub window."
            : "Could not start Chromium. Check the browser download and retry.";
      }
    }).finally(() => {
      this.#abort = null;
      this.#starting = null;
      this.#startingMode = null;
      this.#scheduleIdle();
    });
    return this.#status();
  }

  #status() {
    const state = this.#starting ? "starting" : this.#closing ? "idle"
      : this.#context ? "ready" : this.#error ? "failed" : "idle";
    return { route: this.app ? "hub" : "embedded", state, mode: this.#startingMode ?? this.#mode ?? null,
      ...(this.#error && { error: this.#error }) };
  }

  async inspectGitHubSession() {
    if (this.app || !this.#accepting) return { status: "unavailable" };
    this.#start(null);
    try {
      return await this.#inStream(readGitHubLogin, async () => {
        await this.#starting;
        if (!this.#context || this.#closing) return { status: "unavailable" };
        return readGitHubLogin(this.#context);
      });
    } catch { return { status: "unavailable" }; }
  }

  async openGitHubSignIn(address, { signal } = {}) {
    signal?.throwIfAborted();
    if (this.app) throw unavailable();
    if (this.#githubPrompt) throw new Error("GitHub уже открыт в Chromium. Заверши вход или закрой вкладку.");
    const owner = { private: true, signal };
    this.#githubPrompt = owner;
    let closing;
    const close = () => {
      signal?.removeEventListener("abort", close);
      owner.retiring = true;
      closing ??= Promise.allSettled([...this.#tabs.values()]
        .filter(tab => tab.owner === owner).map(tab => tab.page.close())).then(() => {
        if (this.#githubPrompt === owner) this.#githubPrompt = null;
      });
      return closing;
    };
    try {
      if (this.#start(null, "headed", owner).busy) {
        throw new Error("Chromium занят вкладками агентов. Повтори вход после завершения их работы.");
      }
      await this.#inStream(owner, async () => {
        await this.#starting;
        if (!this.#context || this.#closing) {
          throw new Error("Не удалось открыть Chromium на компьютере с Hub.");
        }
        const { page } = owner.tab ?? await this.#open(owner);
        owner.tab = this.#pageTabs.get(page);
        page.once("close", () => { void close(); });
        signal?.throwIfAborted();
        signal?.addEventListener("abort", close, { once: true });
        const url = new URL(typeof address === "function" ? await address() : address);
        signal?.throwIfAborted();
        if (url.origin !== githubOrigin || url.username || url.password
            || !["/", "/login", "/login/oauth/authorize"].includes(url.pathname)) {
          throw new Error("Сервис вернул неверный адрес входа GitHub");
        }
        try {
          await page.goto(url.href, { waitUntil: "commit", timeout: 10_000 });
          await page.bringToFront();
        } catch { throw new Error("Chromium не смог открыть страницу входа GitHub."); }
      });
      return { close, isOpen: () => !owner.tab.page.isClosed() };
    } catch (error) {
      await close();
      throw error;
    }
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

  async manage(context, { action, mode }) {
    assertCaller(context);
    const id = context.streamId;
    if (action === "status") return this.#status();
    if (action === "connect") {
      if (this.app) {
        if (mode !== undefined) throw new Error("The Agent Hub window has a fixed visible mode");
        return this.#status();
      }
      if (mode !== undefined && mode !== "headless" && mode !== "headed") throw new Error("Unknown Chromium mode");
      return this.#start(id, mode);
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
      const selected = this.#appPage ?? this.#tabs.get(stream.selected)?.page ?? null;
      const { tools } = await (await this.#client(stream, selected)).listTools();
      return { ...this.#status(), tools: [this.app ? appTabTool : tabTool, ...tools.filter(tool => pageTools.has(tool.name))] };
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
      if (address && this.localEntry?.matches(address)) {
        try { await this.localEntry.open(tab.page, address); }
        catch (error) {
          await tab.page.close().catch(() => {});
          throw error;
        }
        stream.selected = tab.id;
      } else {
        stream.selected = tab.id;
        if (address) await tab.page.goto(address, { waitUntil: "domcontentloaded" });
      }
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
    stream.listed = [...this.#tabs.values()].filter(tab => !tab.owner.private).map(tab => tab.id);
    const lines = stream.listed.map((id, i) => `- ${i}: ${id === stream.selected ? "(current) " : ""}${this.#tab(id).page.url()}`);
    return { content: [{ type: "text", text: lines.length ? "### Open tabs\n" + lines.join("\n") : "No open tabs." }] };
  }

  async call(context, { name, arguments: args = {} }) {
    assertCaller(context);
    return this.#inStream(context.streamId, async () => {
      try {
        if (!this.#context || this.#closing) throw unavailable();
        const stream = await this.#stream(context.streamId);
        const appPage = this.#appPage;
        if (this.app && (!appPage || appPage.isClosed())) throw noPage();
        if (name === "browser_tabs") {
          if (!appPage) return await this.#manageTabs(stream, args);
          if (args.action === "list") stream.listed = [appPage];
          else if (args.action !== "select") throw new Error("The Agent Hub window is opened and closed from Windows");
          else if (stream.listed[args.index] !== appPage) throw noPage();
          return { content: [{ type: "text", text: `### Open tabs\n- 0: (current) ${appPage.url()}` }] };
        }
        if (!pageTools.has(name)) throw new Error("Unknown Hub browser tool");
        const address = name === "browser_navigate" ? navigationUrl(args.url) : null;
        let page = appPage;
        if (!page) {
          const tab = stream.selected ? this.#tab(stream.selected) : await this.#open(stream);
          stream.selected = tab.id;
          page = tab.page;
        }
        const client = await this.#client(stream, page);
        if (!appPage && address && this.localEntry?.matches(address)) {
          await this.localEntry.open(page, address);
          return await client.callTool({ name: "browser_snapshot", arguments: {} }, undefined, { timeout: 30_000 });
        }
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
