import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as drain, setTimeout as delay } from "node:timers/promises";

import {
  browserEnvironment, CodexPlaywrightSessions, windowsDefaultChannel,
} from "../../../src/providers/codex/codex-playwright-sessions.mjs";

const a = { provider: "codex", streamId: "stream-a", threadId: "old-thread", streamName: "A" };
const b = { provider: "codex", streamId: "stream-b", threadId: "thread-b", streamName: "B" };
const list = { name: "browser_tabs", arguments: { action: "list" } };
const ok = text => ({ content: [{ type: "text", text }] });
const fail = text => ({ ...ok(text), isError: true });

async function fixture(t, { open = ["chrome"], configured = null, openStore = async () => true,
  probe = () => ok("tabs"), action = () => ok("page"), readChromeProfile, approval = {}, onProofTab = () => {} } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-playwright-"));
  const clients = [];
  const sessions = new CodexPlaywrightSessions({
    dataDir,
    listOpenChannels: () => open,
    readDefaultChannel: () => configured,
    openStore,
    readChromeProfile,
    readExtensionProfile: async () => null,
    ...approval,
    startClient: async (args, _signal, options) => {
      const pages = [];
      let selected;
      const browserContext = {
        pages: () => [...pages],
        newPage: async () => {
          let url = "about:blank";
          const page = {
            context: () => browserContext, url: () => url,
            evaluate: async (_fn, hash) => {
              url = "about:blank" + hash;
              onProofTab(page);
            },
            isClosed: () => !pages.includes(page),
            close: async () => {
              pages.splice(pages.indexOf(page), 1);
              if (selected === page) selected = pages[0];
            },
          };
          pages.push(page);
          selected ??= page;
          return page;
        },
      };
      await browserContext.newPage();
      const client = {
        args, cwd: options?.cwd, environment: options?.environment, requests: [], closed: 0,
        async listTools() {
          return { tools: [{ name: "browser_tabs" }, { name: "browser_navigate" }, { name: "browser_run_code_unsafe" }] };
        },
        async callTool(request, _schema, options) {
          this.requests.push(request);
          if (request.name === "browser_run_code_unsafe") {
            const callback = Function("return (" + request.arguments.code + ")")();
            return ok("### Result\n" + JSON.stringify(await callback(selected ?? await browserContext.newPage())));
          }
          if (request.name === "browser_tabs" && request.arguments.action === "select") {
            selected = pages[request.arguments.index];
            return ok("selected");
          }
          return this.requests.length === 1 ? probe(this, options.signal) : action(this, request, options.signal);
        },
        async close() { this.closed += 1; },
      };
      clients.push(client);
      return client;
    },
  });
  t.after(async () => {
    await sessions.stop();
    await rm(dataDir, { recursive: true });
  });
  const state = async (caller, expected) => {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const current = await sessions.manage(caller, { action: "status" });
      if (current.state === expected) return current;
      if (current.state === "failed") throw new Error(current.error);
      await delay(5);
    }
    throw new Error("Browser did not reach " + expected);
  };
  return { sessions, clients, state, dataDir };
}

test("guided Chrome approval asks for a copy and keeps the token out of every tool result", async t => {
  const token = "A".repeat(43);
  const launches = [];
  let reads = 0;
  let clipboard = null;
  let stored = null;
  const { sessions, clients, state } = await fixture(t, {
    open: ["chrome", "msedge"],
    readChromeProfile: async () => stored,
    approval: {
      platform: "win32",
      openTokenPage: async (browser, url, _signal, directory) => {
        launches.push({ browser, url, directory });
        return false;
      },
      readClipboardToken: async () => {
        reads++;
        return clipboard;
      },
      writeChromeProfile: async settings => { stored = settings; },
      clearChromeProfile: async () => { stored = null; },
    },
  });
  const save = { action: "save_copied_token", confirmed: true };
  const revoke = { action: "revoke_token", confirmed: true };
  await assert.rejects(sessions.manage(a, save), /open the Playwright token page/i);
  await assert.rejects(sessions.manage(a, { action: "open_token_page", profile_directory: "../Profile 4" }),
    /profile directory must be a directory name/i);
  const setup = await sessions.manage(a, { action: "open_token_page", profile_directory: "Profile 4" });
  assert.equal(setup.state, "awaiting_token_copy");
  assert.equal(setup.launchRequested, false);
  assert.equal(setup.url, "chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm/manage.html");
  assert.deepEqual(launches, [{ browser: "chrome", url: setup.url, directory: "Profile 4" }]);
  await assert.rejects(sessions.manage(a, { action: save.action }), /confirm/i);
  await assert.rejects(sessions.manage(b, save), /open the Playwright token page/i);
  assert.equal(reads, 0);
  await assert.rejects(sessions.manage(a, save), /Copy to clipboard/u);
  assert.equal(stored, null);
  clipboard = token;
  const saved = await sessions.manage(a, save);
  assert.deepEqual(saved, { state: "token_saved", browser: "chrome", profileDirectory: "Profile 4" });
  await assert.rejects(sessions.manage(a, save), /open the Playwright token page/i);
  assert.equal(reads, 2);

  await sessions.manage(a, { action: "connect", browser: "chrome" });
  await sessions.manage(b, { action: "connect", browser: "msedge" });
  assert.equal((await state(a, "ready")).approval, "profile-token");
  assert.equal((await state(b, "ready")).route, "extension");
  const chrome = clients.find(client => client.args.includes("--browser=chrome"));
  const edge = clients.find(client => client.args.includes("--browser=msedge"));
  assert.equal(clients.filter(client => client.args.includes("--browser=chrome")).length, 1);
  assert.ok(chrome.args.includes("--profile-dir-name=Profile 4"));
  assert.equal(chrome.environment.PLAYWRIGHT_MCP_EXTENSION_TOKEN, token);
  assert.equal(edge.environment, undefined);
  await assert.rejects(sessions.manage(a, { action: revoke.action }), /confirm/i);
  assert.equal((await sessions.manage(a, revoke)).state, "token_revoked");
  assert.equal(stored, null);
  assert.equal(chrome.closed, 1);
  assert.equal(edge.closed, 0);
  await sessions.manage(a, { action: "connect", browser: "chrome" });
  assert.equal((await state(a, "ready")).approval, undefined);
});

test("a later Copy from another Chrome profile cannot replace the saved approval", async t => {
  const token2 = "C".repeat(43);
  const token3 = "D".repeat(43);
  const original = { directory: "Profile 2", token: token2 };
  let stored = original;
  const writes = [];
  let clipboard = token2;
  const readStarted = Promise.withResolvers();
  const completeFirstRead = Promise.withResolvers();
  let firstRead = true;
  const { sessions, clients, state } = await fixture(t, {
    readChromeProfile: async () => stored,
    probe: client => {
      const directory = client.args.includes("--profile-dir-name=Profile 2") ? "Profile 2" : "Profile 3";
      const candidate = client.environment.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
      return candidate === (directory === "Profile 2" ? token2 : token3)
        ? ok("agent tab")
        : fail("Invalid token " + candidate);
    },
    approval: {
      platform: "win32",
      openTokenPage: async () => true,
      readClipboardToken: async () => {
        if (firstRead) {
          firstRead = false;
          readStarted.resolve();
          await completeFirstRead.promise;
        }
        return clipboard;
      },
      writeChromeProfile: async settings => {
        stored = settings;
        writes.push(settings);
      },
    },
  });
  const save = { action: "save_copied_token", confirmed: true };
  await sessions.manage(a, { action: "open_token_page", profile_directory: "Profile 2" });
  await sessions.manage(b, { action: "open_token_page", profile_directory: "Profile 3" });

  const attempted = sessions.manage(a, save);
  await readStarted.promise;
  clipboard = token3;
  completeFirstRead.resolve();
  await assert.rejects(attempted, error => /did not verify the copied token in the selected profile/u.test(error.message)
    && !error.message.includes(token3));
  assert.equal(stored, original);
  assert.deepEqual(writes, []);
  assert.equal(clients[0].closed, 1);
  assert.deepEqual(await sessions.manage(a, { action: "status" }), { state: "disconnected" });

  clipboard = token2;
  assert.equal((await sessions.manage(a, save)).state, "token_saved");
  assert.equal((await state(a, "ready")).approval, "profile-token");
  clipboard = token3;
  assert.equal((await sessions.manage(b, save)).state, "token_saved");
  assert.equal((await state(b, "ready")).approval, "profile-token");
  assert.deepEqual(writes, [original, { directory: "Profile 3", token: token3 }]);
  assert.equal(clients.length, 3);
  assert.equal(clients[1].closed, 0);
});

test("stopping Hub aborts an unverified clipboard approval without a vault write", async t => {
  const entered = Promise.withResolvers();
  let writes = 0;
  const { sessions, clients } = await fixture(t, {
    probe: (_client, signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      entered.resolve();
    }),
    approval: {
      platform: "win32",
      openTokenPage: async () => true,
      readClipboardToken: async () => "E".repeat(43),
      writeChromeProfile: async () => { writes++; },
    },
  });
  await sessions.manage(a, { action: "open_token_page" });
  const rejected = assert.rejects(sessions.manage(a, { action: "save_copied_token", confirmed: true }),
    { name: "AbortError" });
  await entered.promise;
  await sessions.stop();
  await rejected;
  assert.equal(clients[0].closed, 1);
  assert.equal(writes, 0);
});

test("saved Chrome approval survives restart and an unconfirmed group uses Allow", {
  skip: process.platform !== "win32",
}, async t => {
  const token = "B".repeat(43);
  const approval = { openTokenPage: async () => true, readClipboardToken: async () => token };
  const { sessions, clients, dataDir } = await fixture(t, { approval });
  assert.equal((await sessions.manage(a, { action: "open_token_page" })).profileDirectory, "Default");
  assert.equal((await sessions.manage(a, { action: "save_copied_token", confirmed: true })).state, "token_saved");
  const vault = path.join(dataDir, "playwright-credentials", "chrome.dpapi");
  assert.equal((await readFile(vault, "ascii")).includes(token), false);
  clients[0].onclose();
  await sessions.stop();

  const second = await fixture(t, { approval: { ...approval, dataDir } });
  await second.sessions.manage(a, { action: "connect", browser: "chrome" });
  assert.equal((await second.state(a, "ready")).approval, undefined);
  assert.equal(second.clients[0].environment, undefined);
  assert.ok(second.clients[0].args.includes("--profile-dir-name=Default"));
  assert.equal((await readFile(vault, "ascii")).includes(token), false);
  await second.sessions.manage(a, { action: "revoke_token", confirmed: true });
  await assert.rejects(readFile(vault), { code: "ENOENT" });
});

test("confirmed last-tab closure restores saved approval on reconnect", async t => {
  const token = "R".repeat(43);
  const { sessions, clients, state } = await fixture(t, {
    readChromeProfile: async () => ({ directory: "Profile 6", token }),
  });
  const connect = { action: "connect", browser: "chrome" };
  await sessions.manage(a, connect);
  assert.equal((await state(a, "ready")).approval, "profile-token");
  await sessions.call(a, list);
  const closed = await sessions.call(a, { name: "browser_tabs", arguments: { action: "close", index: 0 } });
  assert.equal(closed.content[0].text, "No open tabs.");
  assert.equal(clients[0].closed, 1);

  await sessions.manage(a, connect);
  assert.equal((await state(a, "ready")).approval, "profile-token");
  assert.equal(clients[1].environment.PLAYWRIGHT_MCP_EXTENSION_TOKEN, token);
  await sessions.manage(a, { action: "disconnect" });
  assert.equal(clients[1].closed, 1);

  await sessions.manage(b, connect);
  assert.equal((await state(b, "ready")).approval, "profile-token");
  assert.equal(clients[2].environment.PLAYWRIGHT_MCP_EXTENSION_TOKEN, token);
});

test("Chrome token setup follows the Stream's store profile unless explicitly overridden", async t => {
  const launches = [];
  const { sessions, state, clients } = await fixture(t, {
    probe: () => fail('Playwright Extension not found in "fixture"'),
    openStore: async (_browser, _url, _signal, directory) => { launches.push(["store", directory]); return true; },
    approval: {
      platform: "win32",
      readExtensionProfile: async () => "Profile 4",
      openTokenPage: async (_browser, _url, _signal, directory) => { launches.push(["token-page", directory]); return true; },
    },
  });
  await sessions.manage(a, { action: "connect", browser: "chrome" });
  await state(a, "extension_required");
  assert.ok(clients[0].args.includes("--profile-dir-name=Profile 4"));
  const setup = { action: "open_token_page" };
  assert.equal((await sessions.manage(a, setup)).profileDirectory, "Profile 4");
  assert.equal((await sessions.manage(b, setup)).profileDirectory, "Default");
  assert.equal((await sessions.manage(a, { ...setup, profile_directory: "Profile 7" })).profileDirectory, "Profile 7");
  assert.deepEqual(launches, [
    ["store", "Profile 4"], ["token-page", "Profile 4"], ["token-page", "Default"], ["token-page", "Profile 7"],
  ]);
});

test("concurrent Streams share a profile client and can only close their own tabs", async t => {
  const { sessions, clients, state } = await fixture(t);
  const [first, second] = await Promise.all([a, b].map(caller => sessions.manage(caller, { action: "connect" })));
  assert.equal(first.state, "connecting");
  assert.equal(second.state, "connecting");
  const [readyA, readyB] = await Promise.all([a, b].map(caller => state(caller, "ready")));
  assert.equal(readyA.group, readyB.group);
  assert.equal(readyA.route, "extension");
  assert.equal(readyB.route, "extension");
  assert.equal(clients.length, 1);
  assert.ok(clients.every(client => client.args.includes("--extension")));
  for (const client of clients) {
    assert.ok(path.isAbsolute(client.cwd));
    assert.ok(client.args.includes("--output-dir=" + client.cwd));
  }
  const rotated = { ...a, threadId: "new-thread", streamName: "Renamed A" };
  assert.equal((await sessions.manage(rotated, { action: "connect" })).group, readyA.group);
  const tools = await sessions.manage(rotated, { action: "tools" });
  assert.deepEqual(tools.tools.map(tool => tool.name), ["browser_tabs", "browser_navigate"]);
  const [client] = clients;
  assert.ok(client.args.includes("--session-name=" + readyA.group));
  const tab = (caller, action, index) => sessions.call(caller, { name: "browser_tabs", arguments: { action, index } });
  await tab(a, "new");
  await tab(b, "new");
  assert.match((await tab(b, "close", 1)).content[0].text, /only close/i);
  assert.match((await tab(b, "close", 0)).content[0].text, /only close/i);
  assert.match((await sessions.call(b, list)).content[0].text, /- 2: \(current\)/u);
  await assert.rejects(sessions.call(rotated, { name: "browser_run_code_unsafe" }), /Unsupported/);
  await assert.rejects(sessions.call({ ...a, provider: "claude" }, list), /Codex Stream/);
  await sessions.manage(rotated, { action: "disconnect" });
  assert.equal(client.closed, 0);
  assert.equal((await state(b, "ready")).group, readyB.group);
  assert.match((await sessions.call(b, list)).content[0].text, /- 1: \(current\)/u);
  await tab(b, "close", 1);
  assert.doesNotMatch((await sessions.call(b, list)).content[0].text, /- 1:/u);
});

test("pending and declined native Chrome approval leave both Streams' group available", async t => {
  const entered = Promise.withResolvers();
  const decision = Promise.withResolvers();
  const { sessions, clients, state } = await fixture(t, {
    approval: {
      platform: "win32",
      readExtensionProfile: async () => "Profile 4",
      connectChrome: async () => {
        entered.resolve();
        return decision.promise;
      },
    },
  });
  const connect = { action: "connect_profile" };
  await assert.rejects(sessions.manage(a, connect), /connect the Agent Hub group/i);
  await Promise.all([a, b].map(caller => sessions.manage(caller, { action: "connect", browser: "chrome" })));
  const [first, second] = await Promise.all([a, b].map(caller => state(caller, "ready")));
  assert.equal(first.group, second.group);
  assert.equal((await sessions.manage(a, connect)).profileAccess.state, "connecting");
  await entered.promise;
  assert.equal((await sessions.call(a, { ...list, scope: "profile" })).isError, true);
  assert.match((await sessions.call(a, list)).content[0].text, /Open tabs/u);
  assert.match((await sessions.call(b, list)).content[0].text, /Open tabs/u);
  decision.reject(new Error("Chrome declined"));
  const statusRequest = { action: "status" };
  for (let attempt = 0; attempt < 30 && (await sessions.manage(a, statusRequest)).profileAccess.state === "connecting"; attempt++) {
    await delay(5);
  }
  const current = await sessions.manage(a, statusRequest);
  assert.equal(current.profileAccess.state, "failed");
  assert.equal(current.profileAccess.profileDirectory, "Profile 4");
  assert.equal(current.state, "ready");
  assert.equal(clients.length, 1);
  await sessions.manage(a, { action: "disconnect_profile" });
  assert.equal((await sessions.manage(a, statusRequest)).group, first.group);
});

for (const outcome of ["approval", "refusal", "cancel", "last tab"]) {
  test(`a peer can use the Extension group while the CDP proof awaits ${outcome}`, { timeout: 3_000 }, async t => {
    const entered = Promise.withResolvers();
    const response = Promise.withResolvers();
    let markerTab;
    const closed = new Set();
    const connection = {
      connected: true,
      async send(method) {
        const info = { targetId: "proof", type: "page", browserContextId: "same-profile", url: markerTab.url() };
        if (method === "Target.getTargets") {
          entered.resolve();
          await response.promise;
          return { targetInfos: [info] };
        }
        assert.equal(method, "Target.getTargetInfo");
        return { targetInfo: info };
      },
      onClose(fn) { closed.add(fn); },
      close() {
        if (!this.connected) return;
        this.connected = false;
        response.reject(new Error("Chrome closed the connection."));
        for (const fn of closed) fn();
        closed.clear();
      },
    };
    const { sessions, clients, state } = await fixture(t, {
      onProofTab: page => { markerTab = page; },
      readChromeProfile: async () => ({ directory: "Profile 4", token: "T".repeat(43) }),
      approval: {
        platform: "win32",
        readExtensionProfile: async () => "Profile 4",
        connectChrome: async () => connection,
      },
    });
    const connect = { action: "connect", browser: "chrome" };
    for (const caller of [a, b]) {
      await sessions.manage(caller, connect);
      await state(caller, "ready");
    }
    await sessions.manage(a, { action: "connect_profile" });
    await entered.promise;
    let listed;
    const listing = sessions.call(b, list).then(result => { listed = result.content[0].text; });
    let whilePending;
    try {
      await drain();
      whilePending = listed;
      if (whilePending && outcome === "last tab") {
        await sessions.call(a, list);
        const closed = await sessions.call(a, { name: "browser_tabs", arguments: { action: "close", index: 0 } });
        assert.match(closed.content[0].text, /^No open tabs\.$/u);
      }
    } finally {
      if (outcome === "cancel") await sessions.manage(a, { action: "disconnect_profile" });
      else if (outcome === "refusal") response.reject(new Error("Chrome declined"));
      else response.resolve();
      await listing;
    }
    assert.match(whilePending ?? "", /Open tabs/u);
    assert.doesNotMatch(whilePending, /AgentHub-Chrome-/u);
    const statusRequest = { action: "status" };
    let current = await sessions.manage(a, statusRequest);
    for (let attempt = 0; attempt < 20 && current.profileAccess?.state === "connecting"; attempt++) {
      await drain();
      current = await sessions.manage(a, statusRequest);
    }
    assert.equal(markerTab.isClosed(), true);
    if (outcome === "last tab") {
      assert.equal(current.state, "failed");
      await sessions.manage(b, connect);
      assert.equal((await state(b, "ready")).approval, "profile-token");
      assert.equal(clients[0].closed, 1);
      return;
    }
    assert.equal(current.profileAccess?.state, { approval: "ready", refusal: "failed" }[outcome]);
    assert.equal(clients.length, 1);
    const freshList = await sessions.call(b, list);
    assert.doesNotMatch(freshList.content[0].text, /AgentHub-Chrome-/u);
  });
}

test("Windows reads HTTPS UserChoice first and uses HTTP when HTTPS has no choice", async () => {
  const reads = [];
  assert.equal(await windowsDefaultChannel(scheme => { reads.push(scheme); return "ChromeHTML"; }), "chrome");
  assert.deepEqual(reads, ["https"]);
  assert.equal(await windowsDefaultChannel(scheme => scheme === "http" ? "MSEdgeHTM" : null), "msedge");
  assert.equal(await windowsDefaultChannel(scheme => scheme === "https" ? "FirefoxURL" : "ChromeHTML"), null);
});

test("Windows fills missing browser roots from known folders without inheriting unrelated settings", async () => {
  const folders = ["D:\\Program Files", "D:\\Program Files (x86)"];
  const environment = { LOCALAPPDATA: "D:\\Local", NODE_OPTIONS: "--require fixture", CODEX_HOME: "D:\\Codex" };
  let probes = 0;
  const options = { platform: "win32", readWindowsProgramFiles: () => { probes++; return folders; } };
  assert.deepEqual(await browserEnvironment(environment, options), {
    LOCALAPPDATA: environment.LOCALAPPDATA, PROGRAMFILES: folders[0], "PROGRAMFILES(X86)": folders[1],
  });
  assert.deepEqual(await browserEnvironment({ ...environment, PROGRAMFILES: "E:\\Native" }, options), {
    LOCALAPPDATA: environment.LOCALAPPDATA, PROGRAMFILES: "E:\\Native", "PROGRAMFILES(X86)": folders[1],
  });
  assert.equal(probes, 2);
  assert.deepEqual(await browserEnvironment({ PROGRAMFILES: folders[0], "PROGRAMFILES(X86)": folders[1] }, options), {
    PROGRAMFILES: folders[0], "PROGRAMFILES(X86)": folders[1],
  });
  assert.deepEqual(await browserEnvironment(environment, { ...options, platform: "linux" }),
    { LOCALAPPDATA: environment.LOCALAPPDATA });
  assert.equal(probes, 2);
});

test("closed default Chrome uses its separate profile before an open Edge", async t => {
  const { sessions, clients, state } = await fixture(t, { configured: "chrome", open: ["msedge"] });
  await sessions.manage(a, { action: "connect" });
  assert.deepEqual(await state(a, "ready"), { state: "ready", route: "separate", browser: "chrome", group: null });
  assert.equal(clients.length, 1);
  assert.ok(clients[0].args.includes("--isolated"));
});

test("unavailable default Chrome advances to an open Edge with extension", async t => {
  const { sessions, clients, state } = await fixture(t, { configured: "chrome", open: ["msedge"],
    probe: client => client.args.includes("--browser=chrome")
      ? fail("Chromium distribution 'chrome' is not found at the standard location") : ok("tabs"),
  });
  await sessions.manage(a, { action: "connect" });
  assert.equal((await state(a, "ready")).browser, "msedge");
  assert.equal(clients.length, 2);
  assert.ok(clients[1].args.includes("--extension"));
});

test("unsupported default visits an open supported browser and otherwise falls back to isolated Edge", async t => {
  for (const open of [["chrome"], []]) {
    const { sessions, clients, state } = await fixture(t, { configured: "firefox", open });
    await sessions.manage(a, { action: "connect" });
    const ready = await state(a, "ready");
    assert.equal(ready.browser, open.length ? "chrome" : "msedge");
    assert.equal(ready.route, open.length ? "extension" : "separate");
    assert.equal(clients.length, 1);
  }
});

test("explicit closed Chrome uses isolated Chrome even when Edge is open and is default", async t => {
  const { sessions, clients, state } = await fixture(t, { configured: "msedge", open: ["msedge"] });
  await sessions.manage(a, { action: "connect", browser: "chrome" });
  assert.deepEqual(await state(a, "ready"), { state: "ready", route: "separate", browser: "chrome", group: null });
  assert.equal(clients.length, 1);
});

const missingExtension = () => fail("Playwright Extension not found in the selected profile");
const extensionStore = "https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm";

test("missing extension opens the preferred browser's store and retries that browser with consent", async t => {
  const opened = [];
  const open = ["chrome", "msedge"];
  const approval = Promise.withResolvers();
  let configured = "msedge";
  let installed = false;
  const { sessions, clients, state } = await fixture(t, { open, configured,
    openStore: (browser, url) => { opened.push([browser, url]); return true; },
    probe: () => installed ? approval.promise : missingExtension(),
  });
  sessions.readDefaultChannel = () => configured;
  await sessions.manage(a, { action: "connect" });
  const required = await state(a, "extension_required");
  assert.equal(required.browser, "msedge");
  assert.equal(required.installation.url, extensionStore);
  assert.equal(required.installation.launchRequested, true);
  assert.match(required.installation.message, /tell the agent when it's ready/);
  assert.match((await sessions.call(a, list)).content[0].text, /chromewebstore/);
  assert.equal(clients[0].closed, 1);
  assert.deepEqual(opened, [["msedge", extensionStore]]);

  installed = true;
  configured = "chrome";
  open.splice(1);
  await sessions.manage(a, { action: "connect" });
  assert.equal((await sessions.manage(a, { action: "status" })).state, "connecting");
  approval.resolve(ok("Allow confirmed"));
  const ready = await state(a, "ready");
  assert.equal(ready.browser, "msedge");
  assert.equal(ready.route, "extension");
  assert.equal(ready.installation, undefined);
  assert.equal(clients.length, 2);
  assert.ok(clients.every(client => client.args.includes("--extension")));
});

test("concurrent onboarding shares a pending store launch and later onboarding starts a fresh one", async t => {
  const opened = [];
  const firstLaunch = Promise.withResolvers();
  const launchStarted = Promise.withResolvers();
  const { sessions, state } = await fixture(t, {
    openStore: (browser, url) => {
      opened.push([browser, url]);
      if (opened.length !== 1) return opened.length === 2;
      launchStarted.resolve();
      return firstLaunch.promise;
    },
    probe: () => missingExtension(),
  });
  try {
    await sessions.manage(a, { action: "connect" });
    await Promise.race([launchStarted.promise, state(a, "extension_required")]);
    await sessions.manage(b, { action: "connect" });
    await delay(20);
    assert.equal((await sessions.manage(b, { action: "status" })).state, "connecting");
    assert.deepEqual(opened, [["chrome", extensionStore]]);
  } finally {
    firstLaunch.resolve(true);
  }
  for (const caller of [a, b]) {
    assert.equal((await state(caller, "extension_required")).installation.launchRequested, true);
  }

  const c = { ...a, streamId: "stream-c" };
  await sessions.manage(c, { action: "connect" });
  assert.equal((await state(c, "extension_required")).installation.launchRequested, true);
  assert.equal(opened.length, 2);

  await sessions.stop();
  await sessions.resume();
  const d = { ...a, streamId: "stream-d" };
  await sessions.manage(d, { action: "connect" });
  const required = await state(d, "extension_required");
  assert.equal(required.installation.launchRequested, false);
  assert.equal(required.installation.url, extensionStore);
  assert.deepEqual(opened, Array.from({ length: 3 }, () => ["chrome", extensionStore]));
});

test("store launch failure returns the link and explicit separate works during onboarding", async t => {
  const { sessions, clients, state } = await fixture(t, { configured: "chrome",
    openStore: async () => { throw Error("shell unavailable"); },
    probe: client => client.args.includes("--extension") ? missingExtension() : ok("isolated tabs"),
  });
  await sessions.manage(a, { action: "connect", browser: "chrome" });
  const required = await state(a, "extension_required");
  assert.equal(required.browser, "chrome");
  assert.equal(required.installation.launchRequested, false);
  assert.equal(required.installation.url, extensionStore);
  assert.equal(clients.length, 1);
  await sessions.manage(a, { action: "connect", browser: "separate" });
  assert.deepEqual(await state(a, "ready"), { state: "ready", route: "separate", browser: "chrome", group: null });
  assert.equal(clients.length, 2);
  assert.ok(clients[1].args.includes("--isolated"));
});

for (const browser of ["chrome", "msedge"]) {
  test(`pinned ${browser} executable-not-found falls back without requesting approval again`, async t => {
    const { sessions, clients, state } = await fixture(t, {
      open: [browser],
      probe: client => client.args.includes("--extension")
        ? fail(`"${browser}" executable not found. Make sure it is installed at a standard location.`)
        : client.args.includes(`--browser=${browser}`)
          ? fail(`Chromium distribution '${browser}' is not found at the standard location`)
          : ok("Other installed browser"),
    });
    await sessions.manage(a, { action: "connect", browser });
    const fallback = browser === "chrome" ? "msedge" : "chrome";
    assert.deepEqual(await state(a, "ready"), { state: "ready", route: "separate", browser: fallback, group: null });
    assert.equal(clients.length, 3);
    assert.equal(clients[0].closed, 1);
    assert.equal(clients[1].closed, 1);
    assert.ok(clients[0].args.includes(`--browser=${browser}`));
    assert.ok(clients[0].args.includes("--extension"));
    assert.ok(clients[1].args.includes(`--browser=${browser}`));
    assert.ok(clients[1].args.includes("--isolated"));
    assert.ok(clients[2].args.includes("--isolated"));
    assert.notEqual(clients[0].cwd, clients[2].cwd);
  });
}

test("unavailable standalone Edge advances to installed standalone Chrome", async t => {
  const { sessions, clients, state } = await fixture(t, {
    probe: client => client.args.includes("--browser=msedge")
      ? fail("Chromium distribution 'msedge' is not found at the standard location")
      : ok("Separate Chrome"),
  });
  await sessions.manage(a, { action: "connect", browser: "separate" });
  assert.deepEqual(await state(a, "ready"), { state: "ready", route: "separate", browser: "chrome", group: null });
  assert.equal(clients.length, 2);
  assert.equal(clients[0].closed, 1);
  assert.ok(clients.every(client => client.args.includes("--isolated")));
});

test("a pending consent cannot navigate or silently open a second browser", async t => {
  const { promise, resolve } = Promise.withResolvers();
  const { sessions, clients, state } = await fixture(t, { probe: () => promise });
  await sessions.manage(a, { action: "connect" });
  assert.equal((await sessions.call(a, { name: "browser_navigate", arguments: { url: "https://example.test" } })).isError, true);
  await assert.rejects(sessions.manage(a, { action: "connect", browser: "separate" }), /Disconnect/);
  resolve(fail("User denied connection"));
  assert.equal((await state(a, "failed")).route, "extension");
  assert.equal(clients.length, 1);
  assert.equal(clients[0].closed, 1);
  assert.deepEqual(clients[0].requests, [list]);
});

test("shutdown aborts pending approval and allows clean admission after restart", async t => {
  const { promise: started, resolve: markStarted } = Promise.withResolvers();
  const { sessions, clients } = await fixture(t, {
    probe: (_client, signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      markStarted();
    }),
  });
  await sessions.manage(a, { action: "connect" });
  await started;
  await sessions.stop();
  assert.equal(clients[0].closed, 1);
  await assert.rejects(sessions.manage(b, { action: "connect" }), /stopping/);
  await sessions.resume();
  assert.deepEqual(await sessions.manage(a, { action: "status" }), { state: "disconnected" });
});

test("Chrome opt-in binds its local profile and token to extension launches only", async t => {
  const token = "A".repeat(43);
  const { sessions, clients, state } = await fixture(t, {
    open: ["chrome", "msedge"], readChromeProfile: async () => ({ directory: "Profile 2", token }),
    action: () => ({ ...ok("https://test.example/?token=" + token), structuredContent: { value: token } }),
  });
  await sessions.manage(a, { action: "connect", browser: "chrome" });
  assert.equal((await state(a, "ready")).approval, "profile-token");
  assert.ok(clients[0].args.includes("--profile-dir-name=Profile 2"));
  assert.ok(clients[0].args.includes("--redact-url-params=token"));
  assert.ok(!clients[0].args.some(arg => arg.includes(token)));
  assert.deepEqual(clients[0].environment, { PLAYWRIGHT_MCP_EXTENSION_TOKEN: token });
  const result = await sessions.call(a, { name: "browser_navigate", arguments: { url: "about:blank" } });
  assert.equal(result.structuredContent.value, "[redacted]");
  assert.ok(!JSON.stringify(result).includes(token));
  await sessions.manage(a, { action: "disconnect" });
  await sessions.manage(a, { action: "connect", browser: "separate" });
  assert.equal((await state(a, "ready")).route, "separate");
  await sessions.manage(b, { action: "connect", browser: "msedge" });
  assert.equal((await state(b, "ready")).approval, undefined);
  for (const client of clients.slice(1)) {
    assert.equal(client.environment, undefined);
    assert.ok(!client.args.some(arg => arg.startsWith("--profile-dir-name=")));
  }
});

test("a rejected configured Chrome token does not prompt in another profile", async t => {
  const token = "A".repeat(43);
  const { sessions, clients, state } = await fixture(t, {
    readChromeProfile: async () => ({ directory: "Default", token }),
    probe: () => fail("Invalid token " + token),
  });
  await sessions.manage(a, { action: "connect", browser: "chrome" });
  const result = await state(a, "failed");
  assert.match(result.error, /configured Chrome profile/);
  assert.ok(!JSON.stringify(result).includes(token));
  assert.equal(clients.length, 1);
  assert.equal(clients[0].closed, 1);
});

test("Chrome onboarding opens the official store in the configured profile", async t => {
  const token = "A".repeat(43);
  const launches = [];
  let missing = true;
  const { sessions, clients, state } = await fixture(t, {
    readChromeProfile: async () => ({ directory: "Profile 2", token }),
    openStore: (browser, url, _signal, profileDirectory) => { launches.push({ browser, url, profileDirectory }); return true; },
    probe: () => missing ? fail('Playwright Extension not found in "fixture"') : ok("tabs"),
  });
  await sessions.manage(a, { action: "connect", browser: "chrome" });
  const required = await state(a, "extension_required");
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0], { browser: "chrome", url: required.installation.url, profileDirectory: "Profile 2" });
  assert.match(required.installation.url, /^https:\/\/chromewebstore\.google\.com\//u);
  assert.equal(required.installation.launchRequested, true);
  assert.match(required.installation.message, /configured Chrome profile/);
  assert.equal(clients[0].closed, 1);
  missing = false;
  await sessions.manage(a, { action: "connect", browser: "chrome" });
  assert.equal((await state(a, "ready")).approval, "profile-token");
  assert.equal(launches.length, 1);
});
