import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DesktopAttachmentService } from "../../src/interfaces/desktop/desktop-attachment-service.mjs";
import { MiniAppPublisher } from "../../src/interfaces/web/mini-app-publisher.mjs";
import { LocalTaskSyncStore } from "../../src/infrastructure/persistence/task-sync-store.mjs";
import { TaskViewController } from "../../src/interfaces/telegram/task-view-controller.mjs";
import { readCodexRolloutActivity } from "../../src/providers/codex/codex-rollout-activity.mjs";
import { createCodexAssistantAttachmentImporter } from "../../src/providers/codex/codex-assistant-attachments.mjs";
import { clientPerformanceTraceSpans } from "../../src/application/client-performance-trace.mjs";
import { CommandTraceService } from "../../src/application/command-trace-service.mjs";
import { CommandTraceWorkerStore } from "../../src/infrastructure/persistence/command-trace-worker-store.mjs";

const WEB_APP_ROOT = new URL("../../assets/web-app/", import.meta.url);
const TEST_THEME_CATALOG = JSON.stringify([{
  id: "orbit",
  name: "Orbit",
  color: "#080b11",
  aliases: [],
  assets: {},
  backgrounds: [{ id: "none", name: "Нет", assetUrl: "", preload: false }],
}]);
const TEST_SNAPSHOT = {
  apiVersion: 3,
  version: "attachment-viewer-test",
  server: { status: "online" },
  tasks: [],
  workspaces: [],
  archivedWorkspaces: [],
  boardTasks: [],
  boardLayout: { columnOrder: [] },
  deferredInputs: [],
  messageReceipts: [],
  pendingApprovals: [],
  settings: {
    provider: "codex",
    models: [],
    modelOptionsByProvider: {},
    reasoningOptions: [],
    reasoningOptionsByProvider: {},
    modeOptions: [],
    quickMessages: { global: [], workspaces: {}, streams: {} },
  },
};
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function expectViewerTrace(found) {
  for (let attempt = 0; attempt < 60 && !found(); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(found(), "Viewer telemetry did not reach the server");
}

function contentType(pathname) {
  if (/\.css$/u.test(pathname)) return "text/css; charset=utf-8";
  if (/\.(?:js|mjs)$/u.test(pathname)) return "text/javascript; charset=utf-8";
  if (/\.png$/u.test(pathname)) return "image/png";
  return "application/octet-stream";
}

async function openProductionAssets(page, {
  includeHubClient = false,
  waitForClient = true,
  control = null,
  resource = null,
  traceBatch = null,
} = {}) {
  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.hostname !== "agent-hub.test") {
      await route.abort();
      return;
    }
    if (requestUrl.pathname === "/") {
      const source = await readFile(new URL("index.html", WEB_APP_ROOT), "utf8");
      let body = source
        .replace(/\s*<script src="https:\/\/telegram\.org\/[^>]+><\/script>/u, "")
        .replace(/\s*<script src="\/browser-device-auth\.js" defer><\/script>/u, "");
      if (!includeHubClient) {
        body = body.replace(/\s*<script src="\/hub-client\.js" defer><\/script>/u, "");
      }
      body = body.replace(
        "</head>",
        `<script type="application/json" data-theme-catalog>${TEST_THEME_CATALOG}</script></head>`,
      );
      await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body });
      return;
    }
    if (requestUrl.pathname === "/api/control" && route.request().method() === "POST") {
      const request = route.request().postDataJSON();
      const result = await control?.(request) ?? TEST_SNAPSHOT;
      await route.fulfill({
        status: 200,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify(result?.ok === true ? result : { ok: true, result }),
      });
      return;
    }
    if (["/api/control/ack", "/api/command-trace/client-ack"].includes(requestUrl.pathname)) {
      await route.fulfill({ status: 200, contentType: "application/json", body: "{\"ok\":true}" });
      return;
    }
    if (traceBatch && requestUrl.pathname === "/api/command-trace/client-events") {
      const status = traceBatch(route.request().postDataJSON().events);
      await route.fulfill({ status, contentType: "application/json", body: "{}" });
      return;
    }
    if (await resource?.(requestUrl, route)) return;
    if (requestUrl.pathname === "/work-log.css") {
      await route.fulfill({
        status: 200,
        contentType: "text/css; charset=utf-8",
        body: await readFile(new URL("../../work-log.css", import.meta.url)),
      });
      return;
    }
    const relative = decodeURIComponent(requestUrl.pathname).replace(/^\/+/, "");
    try {
      await route.fulfill({
        status: 200,
        contentType: contentType(relative),
        body: await readFile(new URL(relative, WEB_APP_ROOT)),
      });
    } catch {
      await route.fulfill({ status: 404, body: "Not found" });
    }
  });
  await page.goto("https://agent-hub.test/", { waitUntil: "load" });
  await page.waitForFunction(() => typeof window.AgentHub === "object");
  if (includeHubClient && waitForClient) {
    await page.waitForFunction(() => document.querySelector("[data-connection-label]")?.textContent !== "");
  }
}

test("shipped user image DOM survives native source refresh, SQLite reopen and cold page recreation", async () => {
  const { chromium } = await import("playwright");
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-native-input-dom-"));
  const attachmentRoot = path.join(root, "attachments");
  const id = "04dff530-14f8-4a48-b1df-16e8308af291--aW1hZ2UucG5n.png";
  const source = path.join(attachmentRoot, id);
  const threadId = "11111111-1111-7111-8111-111111111111";
  const turnId = "22222222-2222-7222-8222-222222222222";
  const clientId = "original-synthetic-image-command";
  const task = { provider: "codex", threadId, projectRoot: root, taskTitle: "Synthetic", chatId: 1 };
  const options = { filePath: path.join(root, "task-sync.json") };
  let store;
  let browser;
  const service = new DesktopAttachmentService({ runtimeCommandRoot: root, projectRoot: root });
  try {
    await mkdir(attachmentRoot);
    const inputImage = await readFile(new URL("../../assets/wallpapers/telegram-gothic-void-desktop-v2.png", import.meta.url));
    await writeFile(source, inputImage);
    const file = path.join(root, "rollout.jsonl");
    await writeFile(file, [
      { type: "session_meta", payload: { id: threadId, originator: "codex_vscode" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
      { type: "event_msg", payload: { type: "item_completed", turn_id: turnId, thread_id: threadId,
        item: { type: "UserMessage", client_id: clientId, content: [{ type: "local_image", path: source }] } } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: turnId, last_agent_message: "Synthetic final" } },
    ].map((row, ordinal) => JSON.stringify({ ...row, ordinal })).join("\n") + "\n");
    store = new LocalTaskSyncStore(options);
    await store.load();
    const view = new TaskViewController({ taskSyncStore: store, findCodexRolloutPath: async () => file,
      readCodexRolloutActivity,
      attachmentImporter: createCodexAssistantAttachmentImporter({ attachmentRoot, temporaryRoot: root, generatedImageRoot: path.join(root, "generated") }),
      ensureCodex: () => assert.fail("recovery must not send a provider request"),
    });
    await view.readHistory(task, { completedOnly: true });
    await store.close();
    store = new LocalTaskSyncStore(options);
    await store.load();
    const users = store.history(task).flatMap((turn) => turn.messages.filter((message) => message.role === "user")
      .map((message) => ({ ...message, id: `${turn.id}:${message.clientUserMessageId}`, turnId: turn.id })));
    assert.equal(users.length, 1);
    assert.equal(users[0].clientUserMessageId, clientId);
    assert.deepEqual(users[0].attachments.map((attachment) => attachment.id), [id]);
    browser = await chromium.launch(process.platform === "win32" ? { channel: "msedge", headless: true } : { headless: true });
    const errors = [];
    let resourceUnavailable = false;
    let opens = 0;
    let previews = 0;
    for (let cold = 0; cold < 2; cold += 1) {
      const page = await browser.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      await openProductionAssets(page, { includeHubClient: true,
        control: async ({ action, params }) => {
          if (action !== "open-attachment") return TEST_SNAPSHOT;
          if (params.preview === true) previews += 1;
          else opens += 1;
          assert.equal(params.id, id);
          return service.open(params, { source: "desktop-control" });
        },
        resource: async (url, route) => {
          if (!url.pathname.startsWith("/api/message-attachment/")) return false;
          assert.equal(decodeURIComponent(url.pathname.split("/").at(-1)), id);
          await route.fulfill(resourceUnavailable
            ? { status: 404, body: "Not found" }
            : { status: 200, contentType: "image/png", body: await readFile(await service.pathById(id)) });
          return true;
        },
      });
      await page.evaluate(({ users, taskId }) => {
        window.AgentHub.setWorkspaces([{ id: "workspace-native", name: "Synthetic" }]);
        window.AgentHub.setTasks([{ id: taskId, workspaceId: "workspace-native", streamId: "stream-native", streamName: "Images", title: "Images", provider: "codex", selected: true, status: "ready" }]);
        window.AgentHub.setMessages(taskId, users);
      }, { users, taskId: "task-native-input" });
      const image = page.locator(`.msg-user[data-turn-id="${turnId}"] .attachment-image`);
      assert.equal(await image.count(), 1);
      resourceUnavailable = cold === 1;
      await image.click();
      if (cold === 1) {
        await page.waitForFunction(() => document.querySelector("[data-attachment-viewer-loading]")?.classList.contains("is-error"));
        await page.locator("[data-attachment-viewer-close]").click();
        resourceUnavailable = false;
        await image.click();
      }
      await page.waitForFunction(() => document.querySelector("[data-attachment-viewer-image]")?.naturalWidth > 0);
      assert.equal(await page.locator("[data-attachment-viewer-image]").getAttribute("src"), `/api/message-attachment/${id}`);
      if (cold === 1 && process.env.AGENT_HUB_INPUT_ATTACHMENT_SCREENSHOT) {
        await page.screenshot({ path: process.env.AGENT_HUB_INPUT_ATTACHMENT_SCREENSHOT });
      }
      await page.locator("[data-attachment-viewer-close]").click();
      if (cold === 1 && process.env.AGENT_HUB_INPUT_ATTACHMENT_SCREENSHOT) {
        await page.screenshot({ path: process.env.AGENT_HUB_INPUT_ATTACHMENT_SCREENSHOT.replace(/\.png$/u, "-history.png") });
      }
      await page.close();
    }
    assert.equal(opens, 3);
    assert.equal(previews, 2);
    assert.deepEqual(errors, []);
    assert.deepEqual(await readFile(source), inputImage);
  } finally {
    await browser?.close();
    await store?.close();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("the actual ImageGen thumbnail paint reaches SQLite under its exact root command", async (t) => {
  const { chromium } = await import("playwright");
  const browser = process.platform === "win32"
    ? await chromium.launch({ channel: "msedge", headless: true })
    : await chromium.launch({ headless: true });
  const directory = await mkdtemp(path.join(os.tmpdir(), "hub-actual-thumbnail-"));
  const databaseFile = path.join(directory, "trace.sqlite");
  const store = new CommandTraceWorkerStore({ databaseFile });
  const trace = new CommandTraceService({ store });
  const image = Promise.withResolvers();
  t.after(async () => {
    image.resolve();
    await browser.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await store.initialize();
  const page = await browser.newPage();
  let loaded = false;
  await page.exposeFunction("recordFixtureTrace", async (body) => {
    const spans = clientPerformanceTraceSpans(body);
    await trace.recordMany(spans);
    if (spans.some((span) => span.metadata.action === "imagegen-thumbnail-paint"
      && span.outcome === "succeeded")) loaded = true;
  });
  await openProductionAssets(page, {
    resource: async (url, route) => {
      if (url.pathname !== "/generated.png") return false;
      await image.promise;
      await route.fulfill({ contentType: "image/png", body: ONE_PIXEL_PNG });
      return true;
    },
  });
  const render = (revision, report = true) => page.evaluate(({ terminalRevision, report }) => {
    const taskId = "task-image-output";
    const identity = { provider: "codex", threadId: "thread-image", turnId: "turn-image" };
    if (report) window.AgentHubCommandTrace.bindReporter(window.recordFixtureTrace);
    window.AgentHub.setWorkspaces([{ id: "workspace-1", name: "Workspace" }]);
    window.AgentHub.setTasks([{ id: taskId, workspaceId: "workspace-1", streamId: "stream-1",
      title: "Images", provider: "codex", status: "ready", selected: true }]);
    window.AgentHub.setMessages(taskId, [
      { ...identity, threadId: "foreign-thread", id: "foreign", role: "user", turnUserSlot: "root",
        clientUserMessageId: "foreign-command", text: "Foreign" },
      { ...identity, id: "root", role: "user", turnUserSlot: "root", clientUserMessageId: "image-command", text: "Request" },
      { ...identity, id: "final", itemId: "final", role: "agent", text: "Final text", projectionState: "completed",
        terminalRevision, attachments: terminalRevision > 1 ? [{
          id: "codex-generated-image.png", type: "image/png", thumbnailUrl: "/generated.png",
        }] : [] },
    ]);
  }, { terminalRevision: revision, report });
  const painted = (spans) => spans.filter((span) =>
    span.metadata.action === "imagegen-thumbnail-paint" && span.outcome === "succeeded");
  await render(1);
  await page.getByText("Final text", { exact: true }).waitFor();
  await render(2);
  assert.equal((await store.readCommandTimeline("image-command")).filter((span) =>
    span.metadata.action === "imagegen-thumbnail-paint").length, 0);
  const sourceReadyAt = Date.now();
  await trace.record({ commandId: "image-command", stage: "codex-image-file-ready", outcome: "succeeded",
    transport: "server-runtime", observedAtMs: sourceReadyAt,
    metadata: { provider: "codex", threadId: "thread-image", turnId: "turn-image" } });
  image.resolve();
  await expectViewerTrace(() => loaded);
  assert.equal(await page.locator('.msg-agent[data-turn-id="turn-image"]').count(), 1);
  assert.ok(await page.locator(".msg-agent .attachment-image img").evaluate((img) => img.naturalWidth > 0));
  await render(3);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.reload();
  await render(3, false);
  await page.waitForFunction(() => document.querySelector(".msg-agent .attachment-image img")?.naturalWidth > 0);
  assert.equal(await page.locator('.msg-agent[data-turn-id="turn-image"]').count(), 1);
  assert.equal(await page.locator(".msg-agent .attachment-image img").count(), 1);
  await store.close();
  const reopened = new CommandTraceWorkerStore({ databaseFile });
  try {
    const spans = await reopened.readCommandTimeline("image-command");
    const frames = painted(spans);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].metadata.terminalRevision, 2);
    assert.equal(frames[0].metadata.turnId, "turn-image");
    assert.equal(frames[0].metadata.threadId, "thread-image");
    assert.ok(frames[0].observedAtMs >= sourceReadyAt);
    const foreign = await reopened.readCommandTimeline("foreign-command");
    assert.equal(painted(foreign).length, 0);
  } finally { await reopened.close(); }
});

test("shipped Desktop DOM renders every durable ImageGen output and a missing placeholder", async () => {
  const { chromium } = await import("playwright");
  const browser = process.platform === "win32"
    ? await chromium.launch({ channel: "msedge", headless: true })
    : await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await openProductionAssets(page);
    const result = await page.evaluate(() => {
      const taskId = "task-image-output";
      window.AgentHub.setWorkspaces([{ id: "workspace-1", name: "Workspace" }]);
      window.AgentHub.setTasks([{
        id: taskId,
        workspaceId: "workspace-1",
        workspaceName: "Workspace",
        streamId: "stream-1",
        streamName: "Images",
        title: "Images",
        provider: "codex",
        agentLabel: "Codex",
        modelLabel: "Sol",
        status: "ready",
        statusLabel: "Готов",
        selected: true,
      }]);
      window.AgentHub.setMessages(taskId, [{
        id: "turn-image",
        itemId: "turn-image:agent:final",
        turnId: "turn-image",
        role: "agent",
        text: "Шесть вариантов",
        attachments: [
          { id: "codex-generated-one.png", name: "Изображение", type: "image/png" },
          { id: "codex-generated-two.png", name: "Изображение", type: "image/png" },
          {
            id: "codex-generated-three.png",
            name: "Изображение",
            type: "image/png",
            missing: true,
          },
          { id: "codex-generated-four.png", name: "Изображение", type: "image/png" },
          { id: "codex-generated-five.png", name: "Изображение", type: "image/png" },
          { id: "codex-generated-six.png", name: "Изображение", type: "image/png" },
        ],
      }]);
      window.AgentHub.setLive(taskId, {
        provider: "codex",
        threadId: "thread-image-live",
        turnId: "turn-image-live",
        role: "agent",
        author: "Codex",
        text: "",
        stage: "",
        attachments: [
          { id: "codex-generated-live-one.png", name: "Live one", type: "image/png" },
          { id: "codex-generated-live-two.png", name: "Live two", type: "image/png" },
        ],
      });
      const message = document.querySelector('.msg-agent[data-turn-id="turn-image"]');
      const attachments = [...message.querySelectorAll(".attachment-image")];
      const live = document.querySelector("[data-chat-live]");
      return {
        messageCount: document.querySelectorAll('.msg-agent[data-turn-id="turn-image"]').length,
        attachmentCount: attachments.length,
        missingCount: attachments.filter((node) => node.classList.contains("attachment-missing")).length,
        missingDisabled: attachments.find((node) => node.classList.contains("attachment-missing"))?.disabled,
        missingLabel: message.querySelector(".attachment-missing-label")?.textContent,
        liveHidden: live.hidden,
        liveAttachmentCount: live.querySelectorAll(".attachment-image").length,
      };
    });

    assert.deepEqual(result, {
      messageCount: 1,
      attachmentCount: 6,
      missingCount: 1,
      missingDisabled: true,
      missingLabel: "Файл недоступен",
      liveHidden: false,
      liveAttachmentCount: 2,
    });
  } finally {
    await browser.close();
  }
});

test("the VS Code chat can open an original when thumbnail generation fails and retry the thumbnail", async (t) => {
  const { chromium } = await import("playwright");
  const browser = process.platform === "win32"
    ? await chromium.launch({ channel: "msedge", headless: true })
    : await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => {
    window.__agentHubDirectTransport = { ready: () => true, available: async () => true };
    window.__agentHubVscode = {
      postMessage(message) {
        if (message.action !== "resolve-attachment") return;
        window.dispatchEvent(new MessageEvent("message", { data: {
          type: "agenthub:control-result", id: message.id, ok: true,
          result: { id: message.params.id, url: `/api/message-attachment/${message.params.id}` },
        } }));
      },
    };
  });
  let generatorFailed = true;
  const reads = [];
  await openProductionAssets(page, {
    includeHubClient: true,
    control: ({ action, params }) => action === "open-attachment"
      ? { id: params.id, url: `/api/message-attachment/${params.id}?preview=1` } : TEST_SNAPSHOT,
    resource: async (url, route) => {
      if (!url.pathname.startsWith("/api/message-attachment/")) return false;
      const preview = url.searchParams.has("preview");
      reads.push({ name: url.pathname.split("/").at(-1), preview });
      if (url.pathname.endsWith("/absent.png")) await route.fulfill({ status: 404, body: "{}" });
      else if (preview && generatorFailed) await route.fulfill({ status: 503, body: "{}" });
      else await route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG });
      return true;
    },
  });
  await page.evaluate(() => {
    const taskId = "thumbnail-retry";
    const message = {
      id: "turn-preview", itemId: "turn-preview:agent:final", role: "agent", text: "Два вложения",
      attachments: [
        { id: "present.png", name: "Кадр 1.png", type: "image/png" },
        { id: "absent.png", name: "Кадр 2.png", type: "image/png" },
      ],
    };
    window.AgentHub.setWorkspaces([{ id: "workspace-1", name: "Workspace" }]);
    window.AgentHub.setTasks([{
      id: taskId, workspaceId: "workspace-1", streamId: "stream-1", title: "Images",
      provider: "codex", status: "ready", selected: true,
    }]);
    window.renderThumbnailFixture = (show) => window.AgentHub.setMessages(taskId, show ? [message] : []);
    window.renderThumbnailFixture(true);
  });
  const present = page.getByRole("button", { name: "Открыть Кадр 1.png", exact: true });
  await present.scrollIntoViewIfNeeded();
  await present.getByText("Открыть", { exact: true }).waitFor();
  assert.equal(await present.isEnabled(), true);
  await page.getByRole("button", { name: "Кадр 2.png недоступен", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Кадр 2.png недоступен" }).isDisabled(), true);
  await present.click();
  await page.waitForFunction(() => document.querySelector("[data-attachment-viewer-image]")?.naturalWidth > 0);
  assert.ok(reads.some(read => read.name === "present.png" && !read.preview));
  await page.keyboard.press("Escape");
  generatorFailed = false;
  await page.evaluate(() => window.renderThumbnailFixture(false));
  await present.waitFor({ state: "detached" });
  await page.evaluate(() => window.renderThumbnailFixture(true));
  await present.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelector('button[aria-label="Открыть Кадр 1.png"] img')?.naturalWidth > 0);
  assert.equal(reads.filter(read => read.name === "present.png" && read.preview).length, 2);
});

test("shipped remote viewer opens a production-sized image from its durable resource URL", async () => {
  const { chromium } = await import("playwright");
  const browser = process.platform === "win32"
    ? await chromium.launch({ channel: "msedge", headless: true })
    : await chromium.launch({ headless: true });
  const fullBody = await readFile(new URL(
    "../../assets/wallpapers/telegram-gothic-void-desktop-v2.png",
    import.meta.url,
  ));
  assert.ok(fullBody.length > 2_784_684);
  const requests = [];
  const traceEvents = [];
  let openTraceId;
  let openAttachmentCalls = 0;
  let rejectedFailureId;
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => { window.__agentHubAttachmentViewerLoadTimeoutMs = 2_000; });
    await openProductionAssets(page, {
      includeHubClient: true,
      control: async ({ action, params }) => {
        if (action !== "open-attachment") return TEST_SNAPSHOT;
        openAttachmentCalls += 1;
        openTraceId = params.clientTraceId;
        assert.equal(params.id, "codex-generated-dragon.png");
        return {
          id: params.id,
          name: "Изображение",
          type: "image/png",
          url: "/api/message-attachment/codex-generated-dragon.png",
        };
      },
      traceBatch(events) {
        const failure = events.find(event => event.metadata?.action === "attachment-viewer-load"
          && event.outcome === "failed");
        if (!rejectedFailureId && failure) {
          assert.ok(failure.traceEventId, "Failed load must have a retained event ID");
          rejectedFailureId = failure.traceEventId;
          return 503;
        }
        traceEvents.push(...events);
        return 200;
      },
      resource: async (url, route) => {
        if (url.pathname.endsWith("codex-generated-dragon.png") && url.searchParams.get("preview") === "1") {
          await route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG });
          return true;
        }
        if (url.pathname.endsWith("codex-generated-dragon.png")) {
          requests.push(url.pathname);
          await new Promise((resolve) => setTimeout(resolve, 120));
          await route.fulfill({ status: 200, contentType: "image/png", body: fullBody });
          return true;
        }
        return false;
      },
    });
    await page.evaluate(() => {
      const taskId = "task-full-image";
      window.AgentHub.setWorkspaces([{ id: "workspace-1", name: "Workspace" }]);
      window.AgentHub.setTasks([{
        id: taskId,
        workspaceId: "workspace-1",
        workspaceName: "Workspace",
        streamId: "stream-1",
        streamName: "Images",
        title: "Images",
        provider: "codex",
        agentLabel: "Codex",
        modelLabel: "Sol",
        status: "ready",
        selected: true,
      }]);
      window.AgentHub.setMessages(taskId, [{
        id: "turn-dragon",
        itemId: "turn-dragon:agent:final",
        turnId: "turn-dragon",
        role: "agent",
        text: "Вот дракон.",
        attachments: [{
          id: "codex-generated-dragon.png",
          name: "Изображение",
          type: "image/png",
          thumbnailUrl: "/api/message-attachment/codex-generated-dragon.png?preview=1",
        }],
      }]);
    });

    await page.locator('.msg-agent[data-turn-id="turn-dragon"] .attachment-image').click();
    assert.equal(await page.locator("[data-attachment-viewer-loading]").isVisible(), true);
    await page.waitForFunction(() => {
      const image = document.querySelector("[data-attachment-viewer-image]");
      const loading = document.querySelector("[data-attachment-viewer-loading]");
      return image?.naturalWidth > 0 || loading?.classList.contains("is-error");
    });

    const result = await page.evaluate(() => {
      const viewer = document.querySelector("[data-attachment-viewer]");
      const image = document.querySelector("[data-attachment-viewer-image]");
      const loading = document.querySelector("[data-attachment-viewer-loading]");
      return {
        open: viewer.open,
        imageSrc: image.getAttribute("src"),
        imageHidden: image.hidden,
        naturalWidth: image.naturalWidth,
        loadingHidden: loading.hidden,
        loadingText: loading.textContent,
      };
    });
    assert.equal(result.open, true);
    assert.equal(result.imageSrc, "/api/message-attachment/codex-generated-dragon.png");
    assert.equal(result.imageHidden, false);
    assert.ok(result.naturalWidth > 0);
    assert.equal(result.loadingHidden, true);
    assert.equal(result.loadingText, "Загрузка…");
    assert.equal(openAttachmentCalls, 1);
    assert.deepEqual(requests, ["/api/message-attachment/codex-generated-dragon.png"]);

    await expectViewerTrace(() => traceEvents.some(event => event.commandId === openTraceId
      && event.metadata?.action === "attachment-viewer-paint" && event.outcome === "succeeded"));
    const clickEvents = traceEvents.filter(event => event.stage === "ui-interaction"
      && event.metadata?.trigger === "click");
    assert.deepEqual(clickEvents.map(event => event.commandId), [openTraceId]);
    const viewerEvents = traceEvents.filter(event => event.commandId === openTraceId
      && event.outcome === "succeeded");
    for (const action of ["open-attachment", "attachment-viewer-load", "attachment-viewer-paint"]) {
      assert.equal(viewerEvents.filter(event => event.metadata?.action === action).length, 1);
    }
    assert.ok(viewerEvents.find(event => event.metadata?.action === "attachment-viewer-source")
      .monotonicDurationMs >= 100);

    await page.evaluate(() => window.AgentHub.openAttachmentViewer({ dataUrl: "/missing.png" }));
    await expectViewerTrace(() => traceEvents.some(event => event.metadata?.action === "attachment-viewer-load"
      && event.outcome === "failed"));
    const failure = traceEvents.find(event => event.metadata?.action === "attachment-viewer-load"
      && event.outcome === "failed");
    assert.equal(failure.traceEventId, rejectedFailureId);
    assert.equal(failure.metadata.failureKind, "error");
    assert.notEqual(failure.commandId, openTraceId);
    assert.equal(traceEvents.some(event => event.commandId === failure.commandId
      && event.stage === "ui-interaction" && event.metadata?.trigger === "click"), false);
    assert.doesNotMatch(JSON.stringify(failure), /missing\.png|data:image/u);
  } finally {
    await browser.close();
  }
});

test("shipped Telegram viewer opens a user-upload through the production publisher and authenticated Blob URL", async () => {
  const { chromium } = await import("playwright");
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-telegram-viewer-"));
  const attachments = path.join(root, "attachments");
  const secretFile = path.join(root, "sync.secret");
  const attachmentId = "04dff530-14f8-4a48-b1df-16e8308af291--aW1hZ2UucG5n.png";
  const source = path.join(attachments, attachmentId);
  const fullBody = await readFile(new URL(
    "../../assets/wallpapers/telegram-gothic-void-desktop-v2.png",
    import.meta.url,
  ));
  assert.ok(fullBody.length > 2_784_684);
  await mkdir(attachments, { recursive: true });
  await writeFile(source, fullBody);
  await writeFile(secretFile, "w".repeat(64));
  let pushes = 0;
  let publishedBody = null;
  let publishedAccess = null;
  let viewRequests = 0;
  let authorization = "";
  const missingViewId = "018f6c86-3f34-7a31-8f27-16f5b96cce42";
  const publisher = new MiniAppPublisher({
    dataDirectory: root,
    publicUrl: "https://agent-hub.test",
    syncSecretFile: secretFile,
    attachmentDirectory: attachments,
    fetchImpl: async (_url, options) => {
      pushes += 1;
      publishedBody = Buffer.from(options.body);
      return Response.json({ ok: true, expiresAt: Date.now() + 60_000 }, { status: 201 });
    },
  });
  const service = new DesktopAttachmentService({
    runtimeCommandRoot: root,
    projectRoot: root,
    workerEnabled: true,
    trustedUserId: () => "42",
    publisher: () => publisher,
  });
  const browser = process.platform === "win32"
    ? await chromium.launch({ channel: "msedge", headless: true })
    : await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const browserErrors = [];
    const traceEvents = [];
    let openedTraceId;
    let nextTraceId;
    page.on("pageerror", (error) => browserErrors.push(error.message));
    await page.addInitScript(() => {
      window.__agentHubAttachmentViewerLoadTimeoutMs = 2_000;
      window.__agentHubAttachmentFetchTimeoutMs = 2_000;
      window.Telegram = {
        WebApp: {
          initData: "query_id=test&auth_date=1&hash=test",
          platform: "android",
          ready() {},
          expand() {},
        },
      };
      const create = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      window.__viewerObjectUrls = { created: 0, revoked: 0 };
      URL.createObjectURL = (blob) => {
        window.__viewerObjectUrls.created += 1;
        return create(blob);
      };
      URL.revokeObjectURL = (url) => {
        window.__viewerObjectUrls.revoked += 1;
        return revoke(url);
      };
    });
    try {
      await openProductionAssets(page, {
        includeHubClient: true,
        waitForClient: false,
        control: async ({ action, params }) => {
          if (action !== "open-attachment") return TEST_SNAPSHOT;
          if (params.id === "missing-telegram.png") {
            nextTraceId = params.clientTraceId;
            return {
              id: missingViewId,
              name: "Недоступное изображение",
              type: "image/png",
              expiresAt: Date.now() + 60_000,
            };
          }
          assert.equal(params.id, attachmentId);
          openedTraceId ??= params.clientTraceId;
          publishedAccess = await service.open(params, { source: "telegram-mini-app" });
          assert.equal(publishedAccess.url, undefined);
          assert.equal(publishedAccess.name, "image.png");
          return publishedAccess;
        },
        traceBatch(events) {
          traceEvents.push(...events);
          return 200;
        },
        resource: async (url, route) => {
          if (url.pathname !== "/api/attachment/view") return false;
          viewRequests += 1;
          authorization = route.request().headers().authorization ?? "";
          if (url.searchParams.get("id") === missingViewId) {
            await route.fulfill({ status: 404, body: "Not found" });
            return true;
          }
          assert.equal(url.searchParams.get("id"), publishedAccess.id);
          await route.fulfill({
            status: 200,
            headers: {
              "Cache-Control": "private, no-store",
              "Content-Type": "image/png",
              "Content-Length": String(publishedBody.length),
              "X-Content-Type-Options": "nosniff",
            },
            body: publishedBody,
          });
          return true;
        },
      });
    } catch (error) {
      assert.fail(`${error.message}; browser errors: ${browserErrors.join(" | ")}`);
    }
    await page.evaluate(() => {
      const taskId = "task-telegram-image";
      window.AgentHub.setWorkspaces([{ id: "workspace-1", name: "Workspace" }]);
      window.AgentHub.setTasks([{
        id: taskId,
        workspaceId: "workspace-1",
        workspaceName: "Workspace",
        streamId: "stream-1",
        streamName: "Images",
        title: "Images",
        provider: "codex",
        agentLabel: "Codex",
        modelLabel: "Sol",
        status: "ready",
        selected: true,
      }]);
      window.AgentHub.setMessages(taskId, [{
        id: "turn-telegram-image",
        itemId: "turn-telegram-image:user:prompt",
        turnId: "turn-telegram-image",
        role: "user",
        text: "User screenshot",
        attachments: [{
          id: "04dff530-14f8-4a48-b1df-16e8308af291--aW1hZ2UucG5n.png",
          name: "image.png",
          type: "image/png",
          thumbnailUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        }, {
          id: "missing-telegram.png",
          name: "Недоступное изображение",
          type: "image/png",
          thumbnailUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        }],
      }]);
    });

    await page.locator("[data-mobile-stream-switch]").click();
    await page.locator('[data-mobile-stream-id="stream-1"]').first().click();
    await page.locator('.msg-user[data-turn-id="turn-telegram-image"] .attachment-image')
      .first()
      .click();
    await page.waitForFunction(() => {
      const image = document.querySelector("[data-attachment-viewer-image]");
      return image?.naturalWidth > 0 && !image.hidden;
    });
    const loaded = await page.evaluate(() => ({
      src: document.querySelector("[data-attachment-viewer-image]")?.getAttribute("src"),
      width: document.querySelector("[data-attachment-viewer-image]")?.naturalWidth,
      height: document.querySelector("[data-attachment-viewer-image]")?.naturalHeight,
      loadingHidden: document.querySelector("[data-attachment-viewer-loading]")?.hidden,
      objectUrls: { ...window.__viewerObjectUrls },
    }));
    assert.match(loaded.src, /^blob:https:\/\/agent-hub\.test\//u);
    assert.ok(loaded.width > 0 && loaded.height > 0);
    assert.equal(loaded.loadingHidden, true);
    assert.deepEqual(loaded.objectUrls, { created: 1, revoked: 0 });
    assert.equal(pushes, 1);
    assert.deepEqual(publishedBody, fullBody);
    assert.equal(viewRequests, 1);
    assert.equal(authorization, "tma query_id=test&auth_date=1&hash=test");
    await expectViewerTrace(() => traceEvents.some(event => event.commandId === openedTraceId
      && event.metadata?.action === "attachment-viewer-paint" && event.outcome === "succeeded"));
    const clickIds = traceEvents.filter(event => event.stage === "ui-interaction"
      && event.metadata?.trigger === "click").map(event => event.commandId);
    assert.equal(clickIds.length, 3, "Switcher, Stream selection, and attachment clicks are captured");
    assert.equal(new Set(clickIds).size, 3);
    assert.equal(clickIds.at(-1), openedTraceId);
    const tracedActions = traceEvents.filter(event => event.commandId === openedTraceId
      && event.outcome === "succeeded").map(event => event.metadata?.action);
    for (const action of ["attachment-viewer-headers", "attachment-viewer-body", "attachment-viewer-source"]) {
      assert.equal(tracedActions.filter(value => value === action).length, 1);
    }
    assert.doesNotMatch(JSON.stringify(traceEvents), /query_id=test|hash=test|blob:https/u);

    await page.locator("[data-attachment-viewer-next]").click();
    await page.waitForFunction(() => window.__viewerObjectUrls.revoked === 1);
    await page.waitForFunction(() => {
      const loading = document.querySelector("[data-attachment-viewer-loading]");
      return loading?.classList.contains("is-error") && /HTTP 404/u.test(loading.textContent);
    });
    assert.equal(viewRequests, 2);
    assert.equal(pushes, 1);
    await expectViewerTrace(() => traceEvents.some(event => event.commandId === nextTraceId
      && event.metadata?.action === "attachment-viewer-load" && event.outcome === "failed"));
    const nextClick = traceEvents.filter(event => event.stage === "ui-interaction"
      && event.metadata?.trigger === "click" && !clickIds.includes(event.commandId));
    assert.deepEqual(nextClick.map(event => event.commandId), [nextTraceId]);

    await page.locator("[data-attachment-viewer-previous]").click();
    await page.waitForFunction(() => {
      const image = document.querySelector("[data-attachment-viewer-image]");
      return image?.naturalWidth > 0 && !image.hidden
        && window.__viewerObjectUrls.created === 2;
    });
    assert.equal(viewRequests, 3);
    assert.equal(pushes, 2);
    assert.deepEqual(await page.evaluate(() => window.__viewerObjectUrls), {
      created: 2,
      revoked: 1,
    });

    await page.locator("[data-attachment-viewer-close]").click();
    await page.waitForFunction(() => window.__viewerObjectUrls.revoked === 2);
    assert.deepEqual(await page.evaluate(() => window.__viewerObjectUrls), {
      created: 2,
      revoked: 2,
    });
  } finally {
    await browser.close();
    await publisher.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a delayed Telegram open cannot displace the current viewer generation", async () => {
  const { chromium } = await import("playwright");
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-telegram-viewer-race-"));
  const attachments = path.join(root, "attachments");
  const secretFile = path.join(root, "sync.secret");
  const fullBody = await readFile(new URL(
    "../../assets/wallpapers/telegram-gothic-void-desktop-v2.png",
    import.meta.url,
  ));
  await mkdir(attachments, { recursive: true });
  await writeFile(path.join(attachments, "image-a.png"), fullBody);
  await writeFile(path.join(attachments, "image-b.png"), fullBody);
  await writeFile(secretFile, "r".repeat(64));

  let releaseA;
  const delayedA = new Promise((resolve) => { releaseA = resolve; });
  let markAStarted;
  const aStarted = new Promise((resolve) => { markAStarted = resolve; });
  let markAResolved;
  const aResolved = new Promise((resolve) => { markAResolved = resolve; });
  let releaseB;
  const delayedB = new Promise((resolve) => { releaseB = resolve; });
  let markBFetchStarted;
  const bFetchStarted = new Promise((resolve) => { markBFetchStarted = resolve; });
  const bodies = new Map();
  const accesses = new Map();
  const viewIds = [];
  const publisher = new MiniAppPublisher({
    dataDirectory: root,
    publicUrl: "https://agent-hub.test",
    syncSecretFile: secretFile,
    attachmentDirectory: attachments,
    fetchImpl: async (_url, options) => {
      const id = String(options.headers["X-Agent-Hub-Attachment-Id"]);
      bodies.set(id, Buffer.from(options.body));
      return Response.json({ ok: true, expiresAt: Date.now() + 60_000 }, { status: 201 });
    },
  });
  const service = new DesktopAttachmentService({
    runtimeCommandRoot: root,
    projectRoot: root,
    workerEnabled: true,
    trustedUserId: () => "42",
    publisher: () => publisher,
  });
  const browser = process.platform === "win32"
    ? await chromium.launch({ channel: "msedge", headless: true })
    : await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.addInitScript(() => {
      window.__agentHubAttachmentViewerLoadTimeoutMs = 2_000;
      window.Telegram = {
        WebApp: {
          initData: "query_id=race&auth_date=1&hash=test",
          platform: "android",
          ready() {},
          expand() {},
        },
      };
      const create = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      window.__viewerObjectUrls = { created: 0, revoked: 0 };
      URL.createObjectURL = (blob) => {
        window.__viewerObjectUrls.created += 1;
        return create(blob);
      };
      URL.revokeObjectURL = (url) => {
        window.__viewerObjectUrls.revoked += 1;
        return revoke(url);
      };
    });
    await openProductionAssets(page, {
      includeHubClient: true,
      waitForClient: false,
      control: async ({ action, params }) => {
        if (action !== "open-attachment") return TEST_SNAPSHOT;
        if (params.id === "image-a.png") {
          markAStarted();
          await delayedA;
        }
        const access = await service.open(params, { source: "telegram-mini-app" });
        accesses.set(params.id, access);
        if (params.id === "image-a.png") markAResolved();
        return access;
      },
      resource: async (url, route) => {
        if (url.pathname !== "/api/attachment/view") return false;
        const id = String(url.searchParams.get("id"));
        viewIds.push(id);
        if (id === accesses.get("image-b.png")?.id) {
          markBFetchStarted();
          await delayedB;
        }
        await route.fulfill({
          status: 200,
          headers: {
            "Cache-Control": "private, no-store",
            "Content-Type": "image/png",
            "Content-Length": String(bodies.get(id)?.length ?? 0),
            "X-Content-Type-Options": "nosniff",
          },
          body: bodies.get(id),
        });
        return true;
      },
    });
    await page.evaluate(() => {
      const taskId = "task-telegram-race";
      window.AgentHub.setWorkspaces([{ id: "workspace-1", name: "Workspace" }]);
      window.AgentHub.setTasks([{
        id: taskId,
        workspaceId: "workspace-1",
        workspaceName: "Workspace",
        streamId: "stream-1",
        streamName: "Images",
        title: "Images",
        provider: "codex",
        agentLabel: "Codex",
        modelLabel: "Sol",
        status: "ready",
        selected: true,
      }]);
      window.AgentHub.setMessages(taskId, [{
        id: "turn-telegram-race",
        itemId: "turn-telegram-race:agent:final",
        turnId: "turn-telegram-race",
        role: "agent",
        text: "Telegram race",
        attachments: ["image-a.png", "image-b.png"].map((id) => ({
          id,
          name: id,
          type: "image/png",
          thumbnailUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        })),
      }]);
    });
    await page.locator("[data-mobile-stream-switch]").click();
    await page.locator('[data-mobile-stream-id="stream-1"]').first().click();
    const images = page.locator('.msg-agent[data-turn-id="turn-telegram-race"] .attachment-image');
    const aControlResponse = page.waitForResponse((response) => {
      if (new URL(response.url()).pathname !== "/api/control") return false;
      const request = response.request();
      if (request.method() !== "POST") return false;
      try {
        const body = request.postDataJSON();
        return body?.action === "open-attachment" && body?.params?.id === "image-a.png";
      } catch {
        return false;
      }
    });
    await images.nth(0).click();
    await aStarted;
    await page.locator("[data-attachment-viewer-close]").click();
    await images.nth(1).click();
    await bFetchStarted;

    releaseA();
    await aResolved;
    await aControlResponse;
    releaseB();
    await page.waitForFunction(() => {
      const image = document.querySelector("[data-attachment-viewer-image]");
      return image?.naturalWidth > 0 && !image.hidden;
    });
    assert.deepEqual(viewIds, [accesses.get("image-b.png").id]);
    assert.deepEqual(await page.evaluate(() => window.__viewerObjectUrls), {
      created: 1,
      revoked: 0,
    });
    assert.equal(
      await page.locator("[data-attachment-viewer-name]").textContent(),
      "image-b.png",
    );

    await page.locator("[data-attachment-viewer-close]").click();
    await page.waitForFunction(() => window.__viewerObjectUrls.revoked === 1);
    assert.deepEqual(await page.evaluate(() => window.__viewerObjectUrls), {
      created: 1,
      revoked: 1,
    });
  } finally {
    releaseA?.();
    releaseB?.();
    await browser.close();
    await publisher.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Telegram fetch and image settlement share the viewer absolute deadline", async () => {
  const { chromium } = await import("playwright");
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-telegram-viewer-deadline-"));
  const attachments = path.join(root, "attachments");
  const secretFile = path.join(root, "sync.secret");
  await mkdir(attachments, { recursive: true });
  await writeFile(path.join(attachments, "image-deadline.png"), ONE_PIXEL_PNG);
  await writeFile(secretFile, "d".repeat(64));
  let viewRequests = 0;
  let authorization = "";
  const bodies = new Map();
  const publisher = new MiniAppPublisher({
    dataDirectory: root,
    publicUrl: "https://agent-hub.test",
    syncSecretFile: secretFile,
    attachmentDirectory: attachments,
    fetchImpl: async (_url, options) => {
      bodies.set(String(options.headers["X-Agent-Hub-Attachment-Id"]), Buffer.from(options.body));
      return Response.json({ ok: true, expiresAt: Date.now() + 60_000 }, { status: 201 });
    },
  });
  const service = new DesktopAttachmentService({
    runtimeCommandRoot: root,
    projectRoot: root,
    workerEnabled: true,
    trustedUserId: () => "42",
    publisher: () => publisher,
  });
  const browser = process.platform === "win32"
    ? await chromium.launch({ channel: "msedge", headless: true })
    : await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.addInitScript(() => {
      window.__agentHubAttachmentViewerLoadTimeoutMs = 300;
      window.Telegram = {
        WebApp: {
          initData: "query_id=deadline&auth_date=1&hash=test",
          platform: "android",
          ready() {},
          expand() {},
        },
      };
      const create = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      window.__viewerObjectUrls = { created: 0, revoked: 0 };
      URL.createObjectURL = (blob) => {
        window.__viewerObjectUrls.created += 1;
        return create(blob);
      };
      URL.revokeObjectURL = (url) => {
        window.__viewerObjectUrls.revoked += 1;
        return revoke(url);
      };
    });
    await openProductionAssets(page, {
      includeHubClient: true,
      waitForClient: false,
      control: async ({ action, params }) => {
        if (action !== "open-attachment") return TEST_SNAPSHOT;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return service.open(params, { source: "telegram-mini-app" });
      },
      resource: async (url, route) => {
        if (url.pathname !== "/api/attachment/view") return false;
        viewRequests += 1;
        authorization = route.request().headers().authorization ?? "";
        const id = String(url.searchParams.get("id"));
        await new Promise((resolve) => setTimeout(resolve, 350));
        try {
          await route.fulfill({
            status: 200,
            headers: {
              "Cache-Control": "private, no-store",
              "Content-Type": "image/png",
              "Content-Length": String(bodies.get(id)?.length ?? 0),
              "X-Content-Type-Options": "nosniff",
            },
            body: bodies.get(id),
          });
        } catch {
          // The one absolute viewer deadline is expected to abort this stale request.
        }
        return true;
      },
    });
    await page.evaluate(() => {
      const taskId = "task-telegram-deadline";
      window.AgentHub.setWorkspaces([{ id: "workspace-1", name: "Workspace" }]);
      window.AgentHub.setTasks([{
        id: taskId,
        workspaceId: "workspace-1",
        workspaceName: "Workspace",
        streamId: "stream-1",
        streamName: "Images",
        title: "Images",
        provider: "codex",
        agentLabel: "Codex",
        modelLabel: "Sol",
        status: "ready",
        selected: true,
      }]);
      window.AgentHub.setMessages(taskId, [{
        id: "turn-telegram-deadline",
        itemId: "turn-telegram-deadline:agent:final",
        turnId: "turn-telegram-deadline",
        role: "agent",
        text: "Telegram deadline",
        attachments: [{
          id: "image-deadline.png",
          name: "Deadline image",
          type: "image/png",
          thumbnailUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        }],
      }]);
    });
    await page.locator("[data-mobile-stream-switch]").click();
    await page.locator('[data-mobile-stream-id="stream-1"]').first().click();
    await page.locator('.msg-agent[data-turn-id="turn-telegram-deadline"] .attachment-image').click();
    const openedAuthority = await page.evaluate(() => window.AgentHub.attachmentViewerLoadAuthority());
    assert.equal(openedAuthority.current, true);
    await page.waitForFunction(() => document.querySelector("[data-attachment-viewer-loading]")
      ?.textContent === "Изображение не загрузилось вовремя");
    const settled = await page.evaluate(() => ({
      now: performance.now(),
      authority: window.AgentHub.attachmentViewerLoadAuthority(),
    }));
    assert.equal(settled.authority.deadlineAt, openedAuthority.deadlineAt);
    assert.ok(
      settled.now <= openedAuthority.deadlineAt + 200,
      `Telegram viewer settled ${settled.now - openedAuthority.deadlineAt}ms after its absolute deadline`,
    );
    await page.waitForTimeout(350);
    assert.equal(
      await page.locator("[data-attachment-viewer-loading]").textContent(),
      "Изображение не загрузилось вовремя",
    );
    assert.deepEqual(await page.evaluate(() => window.__viewerObjectUrls), {
      created: 0,
      revoked: 0,
    });
    assert.equal(viewRequests, 1);
    assert.equal(authorization, "tma query_id=deadline&auth_date=1&hash=test");
  } finally {
    await browser.close();
    await publisher.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("image viewer leaves loading visibly on failure and timeout without accepting stale loads", async () => {
  const { chromium } = await import("playwright");
  const browser = process.platform === "win32"
    ? await chromium.launch({ channel: "msedge", headless: true })
    : await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => { window.__agentHubAttachmentViewerLoadTimeoutMs = 160; });
    await openProductionAssets(page, {
      includeHubClient: true,
      control: async ({ action, params }) => action === "open-attachment"
        ? {
            id: params.id,
            name: "Недоступное изображение",
            type: "image/png",
            url: "/missing.png",
          }
        : TEST_SNAPSHOT,
      resource: async (url, route) => {
        if (url.pathname !== "/deadline.png") return false;
        await new Promise((resolve) => setTimeout(resolve, 140));
        await route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL_PNG });
        return true;
      },
    });
    await page.evaluate(() => {
      const taskId = "task-missing-image";
      window.AgentHub.setWorkspaces([{ id: "workspace-1", name: "Workspace" }]);
      window.AgentHub.setTasks([{
        id: taskId,
        workspaceId: "workspace-1",
        workspaceName: "Workspace",
        streamId: "stream-1",
        streamName: "Images",
        title: "Images",
        provider: "codex",
        agentLabel: "Codex",
        status: "ready",
        selected: true,
      }]);
      window.AgentHub.setMessages(taskId, [{
        id: "turn-missing",
        itemId: "turn-missing:agent:final",
        turnId: "turn-missing",
        role: "agent",
        text: "Изображение недоступно",
        attachments: [{
          id: "codex-generated-missing.png",
          name: "Недоступное изображение",
          type: "image/png",
          thumbnailUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        }],
      }]);
    });
    await page.locator('.msg-agent[data-turn-id="turn-missing"] .attachment-image').click();
    await page.waitForFunction(() => document.querySelector("[data-attachment-viewer-loading]")
      ?.textContent === "Не удалось загрузить изображение");
    assert.equal(await page.locator("[data-attachment-viewer]").getAttribute("open"), "");

    const firstGeneration = await page.evaluate(() => window.AgentHub.openAttachmentViewer({
      dataUrl: "/missing.png",
      name: "Повреждённое изображение",
    }));
    await page.waitForFunction(() => document.querySelector("[data-attachment-viewer-loading]")
      ?.textContent === "Не удалось загрузить изображение");

    const secondGeneration = await page.evaluate(() => window.AgentHub.openAttachmentViewer({
      name: "Медленное изображение",
    }));
    assert.ok(secondGeneration > firstGeneration);
    await page.waitForFunction(() => document.querySelector("[data-attachment-viewer-loading]")
      ?.textContent === "Изображение не загрузилось вовремя");
    const result = await page.evaluate((staleGeneration) => {
      window.AgentHub.showAttachmentViewer({
        dataUrl: "/late.png",
        name: "Устаревшее изображение",
        index: 0,
        generation: staleGeneration,
      });
      const image = document.querySelector("[data-attachment-viewer-image]");
      const loading = document.querySelector("[data-attachment-viewer-loading]");
      return {
        imageSrc: image.getAttribute("src"),
        imageHidden: image.hidden,
        loadingText: loading.textContent,
        error: loading.classList.contains("is-error"),
      };
    }, firstGeneration);
    assert.deepEqual(result, {
      imageSrc: null,
      imageHidden: true,
      loadingText: "Изображение не загрузилось вовремя",
      error: true,
    });

    const absoluteDeadline = await page.evaluate(() => {
      const startedAt = performance.now();
      const generation = window.AgentHub.openAttachmentViewer({ name: "Единый дедлайн" });
      return {
        startedAt,
        generation,
        deadlineAt: window.AgentHub.attachmentViewerLoadAuthority({ generation, index: 0 }).deadlineAt,
      };
    });
    await page.waitForTimeout(90);
    const deadlineAfterSource = await page.evaluate(({ generation }) => {
      window.AgentHub.showAttachmentViewer({
        dataUrl: "/deadline.png",
        name: "Единый дедлайн",
        generation,
        index: 0,
      });
      return window.AgentHub.attachmentViewerLoadAuthority({ generation, index: 0 }).deadlineAt;
    }, absoluteDeadline);
    assert.equal(deadlineAfterSource, absoluteDeadline.deadlineAt);
    await page.waitForFunction(() => document.querySelector("[data-attachment-viewer-loading]")
      ?.textContent === "Изображение не загрузилось вовремя");
    const elapsed = await page.evaluate((startedAt) => performance.now() - startedAt, absoluteDeadline.startedAt);
    assert.ok(elapsed >= 140, `deadline fired too early after ${elapsed}ms`);
    assert.ok(elapsed < 230, `source assignment renewed the 160ms deadline to ${elapsed}ms`);
    await page.waitForTimeout(100);
    assert.equal(
      await page.locator("[data-attachment-viewer-loading]").textContent(),
      "Изображение не загрузилось вовремя",
    );
  } finally {
    await browser.close();
  }
});
