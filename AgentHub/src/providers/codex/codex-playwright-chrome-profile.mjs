import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { browserOutputArguments, profileProofUrlPrefix, tabListResult } from "./codex-playwright-shared-tabs.mjs";

const require = createRequire(import.meta.url);
const controlPage = "chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/";
const childTypes = new Set(["iframe", "worker", "service_worker", "shared_worker"]);

function isPage(info) {
  return info?.type === "page" && !info.subtype && typeof info.url === "string" && !info.url.startsWith(controlPage);
}

function tabDenied() {
  return new Error("The requested tab is unavailable in the approved Chrome profile.");
}

function errorResult(text) {
  return { isError: true, content: [{ type: "text", text }] };
}

export async function proveChromeProfile(connection, marker) {
  const { targetInfos } = await connection.send("Target.getTargets");
  const matching = targetInfos.filter(info => isPage(info) && info.url === marker);
  if (matching.length !== 1 || !matching[0].browserContextId) {
    throw new Error("Chrome could not identify the profile of the Agent Hub group.");
  }
  const { targetInfo } = await connection.send("Target.getTargetInfo", { targetId: matching[0].targetId });
  if (!isPage(targetInfo) || targetInfo.targetId !== matching[0].targetId || targetInfo.url !== marker
      || targetInfo.browserContextId !== matching[0].browserContextId) {
    throw new Error("The Chrome profile verification tab changed.");
  }
  return targetInfo.browserContextId;
}

// Playwright sees a single Page and its descendants. Browser-wide auto-attach,
// new tabs, other target IDs and unowned protocol sessions never reach Chrome.
export class ChromePageTransport {
  #pageSession;
  #attaching = false;
  #sessions = new Map();
  #closed = false;

  constructor(connection, target, checkTarget) {
    this.connection = connection;
    this.target = target;
    this.checkTarget = checkTarget;
    this.removeEvents = connection.onEvent(event => this.#event(event));
    this.removeClose = connection.onClose(() => this.close());
  }

  send({ id, method, params, sessionId }) {
    void this.#dispatch(method, params ?? {}, sessionId).then(
      result => this.onmessage?.({ id, sessionId, result }),
      () => this.onmessage?.({ id, sessionId, error: { code: -32000, message: "Chrome did not allow this tab operation." } }),
    );
  }

  async #dispatch(method, params, sessionId) {
    if (this.#closed) throw tabDenied();
    if (!sessionId) {
      if (method === "Browser.getVersion" || (method === "Target.getTargetInfo" && !params.targetId)) {
        return this.connection.send(method);
      }
      if (method === "Target.setAutoAttach" && params.autoAttach && params.flatten && !this.#attaching) {
        this.#attaching = true;
        const targetInfo = await this.checkTarget(this.target.targetId);
        const { sessionId: nativeId } = await this.connection.send("Target.attachToTarget", {
          targetId: targetInfo.targetId, flatten: true,
        });
        if (this.#closed) {
          await this.connection.send("Target.detachFromTarget", { sessionId: nativeId });
          throw tabDenied();
        }
        this.#pageSession = nativeId;
        this.#sessions.set(nativeId, null);
        this.onmessage?.({
          method: "Target.attachedToTarget", params: { sessionId: nativeId, targetInfo, waitingForDebugger: false },
        });
        return {};
      }
      throw tabDenied();
    }
    if (!this.#sessions.has(sessionId)) throw tabDenied();
    // CDP can issue browser-wide commands from a page session as well.
    const targetControl = method === "Target.setAutoAttach" && params.flatten
      || method === "Target.getTargetInfo" && !params.targetId
      || method === "Target.detachFromTarget" && this.#sessions.get(params.sessionId) === sessionId;
    const pageCommand = /^(Accessibility|CSS|DOM|Emulation|Input|Log|Network|Page|Runtime)\./u.test(method)
      && !["Page.close", "Page.crash", "Page.setDownloadBehavior"].includes(method)
      && !(method === "Page.navigate" && params.url?.startsWith(controlPage));
    if (!targetControl && !pageCommand) throw tabDenied();
    return this.connection.send(method, params, sessionId);
  }

  #event(event) {
    const { method, params, sessionId } = event;
    if (!this.#sessions.has(sessionId)) {
      if (method === "Target.detachedFromTarget" && params.sessionId === this.#pageSession) this.close();
      return;
    }
    if (method === "Target.attachedToTarget") {
      const { targetInfo, sessionId: childId } = params;
      if (!childTypes.has(targetInfo.type) || targetInfo.url?.startsWith(controlPage)
          || (targetInfo.browserContextId && targetInfo.browserContextId !== this.target.browserContextId)) {
        void this.connection.send("Target.detachFromTarget", { sessionId: childId }, sessionId).catch(() => {});
        return;
      }
      this.#sessions.set(childId, sessionId);
    }
    if (method === "Target.detachedFromTarget") {
      this.#sessions.delete(params.sessionId);
      for (const [child, parent] of this.#sessions) {
        if (parent && !this.#sessions.has(parent)) this.#sessions.delete(child);
      }
    }
    this.onmessage?.(event);
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.removeEvents();
    this.removeClose();
    this.#sessions.clear();
    if (this.#pageSession && this.connection.connected) {
      void this.connection.send("Target.detachFromTarget", { sessionId: this.#pageSession }).catch(() => {});
    }
    this.onclose?.();
  }
}

async function openPageClient(transport, output, signal) {
  signal.throwIfAborted();
  const { chromium } = createRequire(require.resolve("@playwright/mcp/package.json"))("playwright-core");
  const [{ createConnection }, { Client }, { InMemoryTransport }] = await Promise.all([
    import("@playwright/mcp"),
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/inMemory.js"),
  ]);
  signal.throwIfAborted();
  await mkdir(output, { recursive: true });
  const browser = await chromium.connectOverCDP(transport, { noDefaults: true, timeout: 10_000 });
  const client = new Client({ name: "Agent Hub", version: "1.0.0" }, { capabilities: { roots: {} } });
  const close = async () => {
    try { await client.close(); }
    finally { await browser.close(); }
  };
  try {
    signal.throwIfAborted();
    const context = browser.contexts()[0];
    if (context?.pages().length !== 1) throw tabDenied();
    const server = await createConnection({ outputDir: output, timeouts: { navigation: 30_000 } }, async () => context);
    client.setRequestHandler((await import("@modelcontextprotocol/sdk/types.js")).ListRootsRequestSchema,
      async () => ({ roots: [{ uri: pathToFileURL(output).href }] }));
    const [clientPort, serverPort] = InMemoryTransport.createLinkedPair();
    await server.connect(serverPort);
    await client.connect(clientPort, { timeout: 8_000, signal });
    signal.throwIfAborted();
    return { client, close, connected: () => browser.isConnected() };
  } catch (error) {
    await close();
    throw error;
  }
}

export class ChromeProfileTabs {
  #listed = [];
  #selected;
  #pageClient;

  constructor(connection, profileId, output, signal, startPageClient = openPageClient) {
    this.connection = connection;
    this.profileId = profileId;
    this.output = output;
    this.signal = signal;
    this.startPageClient = startPageClient;
  }

  #allows(info) {
    return isPage(info) && info.browserContextId === this.profileId && !info.url.startsWith(profileProofUrlPrefix);
  }

  async #checked(targetId) {
    const { targetInfo } = await this.connection.send("Target.getTargetInfo", { targetId });
    if (!this.#allows(targetInfo) || targetInfo.targetId !== targetId) throw tabDenied();
    return targetInfo;
  }

  async invoke(name, args) {
    this.signal.throwIfAborted();
    if (name === "browser_tabs") {
      if (args.action === "select") {
        if (!Number.isSafeInteger(args.index) || this.#listed[args.index] === undefined) {
          return errorResult("List the profile tabs before selecting an index.");
        }
        const selected = await this.#checked(this.#listed[args.index]);
        this.signal.throwIfAborted();
        await this.connection.send("Target.activateTarget", { targetId: selected.targetId });
        if (this.#selected !== selected.targetId) await this.#releasePage();
        this.#selected = selected.targetId;
      } else if (args.action !== "list") {
        return errorResult("Use the Agent Hub group scope to open or close working tabs.");
      }
      const { targetInfos } = await this.connection.send("Target.getTargets");
      const tabs = targetInfos.filter(info => this.#allows(info)).map(({ targetId, url }) => ({ id: targetId, url }));
      this.#listed = tabs.map(tab => tab.id);
      return tabListResult(tabs, this.#selected);
    }
    if (!this.#selected) return errorResult("List the profile tabs and select one before acting.");
    const target = await this.#checked(this.#selected);
    if (!this.#pageClient?.connected()) {
      await this.#releasePage();
      const transport = new ChromePageTransport(this.connection, target, id => this.#checked(id));
      try {
        const page = await this.startPageClient(transport, this.output, this.signal);
        if (this.signal.aborted || !this.connection.connected) {
          await page.close();
          throw tabDenied();
        }
        this.#pageClient = page;
      } catch (error) {
        transport.close();
        throw error;
      }
    }
    const options = await browserOutputArguments(this.output, name, args);
    const result = await this.#pageClient.client.callTool({ name, arguments: options }, undefined, {
      timeout: 45_000, signal: this.signal,
    });
    await this.#checked(target.targetId);
    return result;
  }

  async #releasePage() {
    const page = this.#pageClient;
    this.#pageClient = null;
    await page?.close();
  }

  close() {
    this.connection.close();
    return this.#releasePage();
  }
}
