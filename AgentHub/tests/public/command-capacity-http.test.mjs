
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RuntimeStateStore } from "../../src/infrastructure/persistence/runtime-state-store.mjs";
import { MiniAppServer } from "../../src/interfaces/web/mini-app-server.mjs";
import { messageCommandFixture } from "../fixtures/message-command-ledger.mjs";
import { launchBrowser, snapshot, submit } from "./composer-production.fixture.mjs";

test("a full command ledger rejects an HTTP send as Agent Hub and restores the draft", {
  timeout: 30_000,
}, async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hub-capacity-http-"));
  const commands = new RuntimeStateStore({ dataDir, messageCommandOptions: { maxActiveCommands: 1 } });
  const held = messageCommandFixture({ clientUserMessageId: "held-slot" });
  await commands.saveDeferredIntake({ ...held, destination: "queued" });
  const sends = [];
  let dispatches = 0;
  let browser;
  const initial = snapshot();
  const history = ({ threadId, streamId }) => ({
    provider: "codex", threadId, streamId, items: [], start: 0, end: 0, total: 0,
    messageTotal: 0, nextBefore: null, version: "empty-history",
  });
  const cookie = "c".repeat(43);
  const server = new MiniAppServer({
    port: 0, telegramRuntime: false,
    journalDatabase: { subscribe: () => () => {}, version: "capacity", html: () => "" },
    health: { snapshot: () => ({ live: true, ready: true, degraded: false, status: "ready", capabilities: [] }) },
    deviceStore: { resolveSession: async supplied => supplied === cookie ? { id: "owner", deviceId: "desktop" } : null },
    controlHandler: async ({ action, params }) => {
      if (action === "snapshot") return initial;
      if (action === "open-task") return { snapshot: initial, history: history(params) };
      if (action === "task-history") return history(params);
      if (action === "runtime-health") return { live: true, ready: true };
      if (action !== "send-message") return {};
      sends.push(params.clientUserMessageId);
      const input = messageCommandFixture({ clientUserMessageId: params.clientUserMessageId,
        fingerprint: "candidate-fingerprint", item: { threadId: params.threadId } });
      await commands.saveDeferredIntake({ ...input, destination: "queued" });
      dispatches++;
      return { accepted: true };
    },
  });
  t.after(async () => {
    await browser?.close();
    await server.close();
    await commands.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { url } = await server.start();
  browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addCookies([{ name: "agent_hub_device", value: cookie, url, httpOnly: true, sameSite: "Strict" }]);
  const page = await context.newPage();
  await page.goto(url + "#/chat/stream/stream-a", { waitUntil: "load" });
  await page.locator("[data-composer-input]").waitFor();
  const response = page.waitForResponse(candidate => new URL(candidate.url()).pathname === "/api/control"
    && candidate.request().method() === "POST" && candidate.request().postDataJSON().action === "send-message");
  const draft = "Keep this draft when the command ledger is full.";
  await submit(page, { text: draft });
  const refused = await response;
  assert.equal(refused.status(), 400);
  assert.equal((await refused.json()).errorCode, "MESSAGE_COMMAND_CAPACITY_EXHAUSTED");
  await page.getByText("Очередь сообщений Agent Hub заполнена. Сообщение не принято.", { exact: true })
    .waitFor({ timeout: 5_000 });
  await page.waitForFunction(text => document.querySelector("[data-composer-input]")?.value === text, draft);
  assert.equal(sends.length, 1);
  assert.equal(dispatches, 0);
  assert.equal(commands.messageCommand(sends[0]), null);
  const labels = await page.evaluate(() => {
    const receipt = { provider: "codex", errorCode: "MESSAGE_COMMAND_CAPACITY_EXHAUSTED" };
    const project = window.AgentHubMessageLifecycle.messageReceiptProjection;
    return [
      project({ ...receipt, providerAccepted: false }, { deliveryState: "failed" }).delivery,
      project({ ...receipt, providerAccepted: true }, { deliveryState: "failed" }).delivery,
    ];
  });
  assert.match(labels[0], /Agent Hub/u);
  assert.match(labels[1], /Ошибка Codex/u);
});
