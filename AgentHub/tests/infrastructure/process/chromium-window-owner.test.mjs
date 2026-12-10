import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { localBrowserEntryProof } from "../../../src/infrastructure/network/loopback-web-access.mjs";
import { callDesktopControl } from "../../../src/infrastructure/process/desktop-control.mjs";
import { chromiumWindowClient, runChromiumWindow } from "../../../src/infrastructure/process/chromium-window-owner.mjs";

test("the window recovers MCP on the same Ready listener after one failed refresh", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-window-refresh-"));
  const secret = "a".repeat(43);
  const server = createServer((request, response) => {
    response.writeHead(200, {
      "X-Agent-Hub-Entry-Proof": localBrowserEntryProof(secret, request.headers["x-agent-hub-entry-challenge"]),
      "X-Agent-Hub-Entry-Instance": "same-instance",
    });
    response.end();
  }).listen(0, "127.0.0.1");
  const page = new EventEmitter();
  const context = new EventEmitter();
  let address = "about:blank";
  let sessionStarts = 0;
  Object.assign(page, {
    isClosed: () => false,
    url: () => address,
    async goto(url) { address = url; return { ok: () => true }; },
  });
  Object.assign(context, {
    pages: () => [page],
    setDefaultTimeout() {},
    async close() {},
    request: {
      async post() { sessionStarts++; return { ok: () => true, async dispose() {} }; },
      async head() { throw new Error("refresh request interrupted"); },
    },
  });
  let worker;
  try {
    await once(server, "listening");
    const port = server.address().port;
    await writeFile(path.join(root, "config.json"), JSON.stringify({ miniApp: { enabled: true, host: "127.0.0.1", port } }));
    await writeFile(path.join(root, "local-web.secret"), secret);
    const ready = Promise.withResolvers();
    worker = runChromiumWindow(root, { ready: ready.resolve, launch: async () => context, async brand() {} });
    await Promise.race([ready.promise, worker]);
    const client = chromiumWindowClient(root);
    const caller = { provider: "codex", workspaceId: "workspace", streamId: "stream" };
    const status = () => client.manage(caller, { action: "status" });
    assert.equal((await status()).state, "ready");
    address += "#/saved-route";
    const savedRoute = address;
    await assert.rejects(callDesktopControl("refresh-window", {}, { runtimeRoot: path.join(root, "chromium-window") }),
      /refresh request interrupted/u);
    const deadline = performance.now() + 3000;
    while ((await status()).state !== "ready" && performance.now() < deadline) await delay(50);
    assert.equal((await status()).state, "ready");
    const tabs = await client.call(caller, { name: "browser_tabs", arguments: { action: "list" } });
    assert.equal(tabs.content[0].text, "### Open tabs\n- 0: (current) " + savedRoute);
    assert.equal(sessionStarts, 2);
  } finally {
    page.emit("close");
    await worker?.catch(() => {});
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
