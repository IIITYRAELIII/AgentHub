import { launchTestChromium } from "../../src/infrastructure/process/test-chromium.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { webcrypto } from "node:crypto";
import { createServer, request } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdtemp, mkdir, readFile, realpath, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { docxFixture, pdfFixture } from "../fixtures/document-fixtures.mjs";
import { MiniAppServer } from "../../src/interfaces/web/mini-app-server.mjs";
import { createRuntimeHealth } from "../../src/application/runtime-health.mjs";
import { createLocalWebviewSession } from "../../src/interfaces/web/local-webview-session.mjs";
import { createAttachmentStorageName } from "../../src/domain/attachment-files.mjs";
import { deviceSessionMessage, TrustedDeviceStore } from "../../src/infrastructure/persistence/trusted-device-store.mjs";
import { revealWindowsFile } from "../../src/infrastructure/process/windows-file-clipboard.mjs";
import { AgentHubBridge, webviewHttpMessages } from "../../VSCodeExtension/agent-hub-bridge.js";
import { launchBrowser, openFixture, snapshot } from "./composer-production.fixture.mjs";

const journal = () => ({ subscribe: () => () => {}, version: "local-files", html: () => "" });

function readyHealth() {
  const health = createRuntimeHealth();
  health.begin();
  health.complete();
  return health;
}

test("local file APIs retain authentication and file errors without configured roots", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-local-file-api-"));
  const target = path.join(root, "Отчёт вне проекта.txt");
  const bytes = Buffer.from("local file outside Workspace\n");
  await writeFile(target, bytes);
  const effects = [];
  const secret = "f".repeat(43);
  const server = new MiniAppServer({ port: 0, journalDatabase: journal(), health: readyHealth(), localAccessSecret: secret,
    deviceStore: { resolveSession: async () => ({ id: "fixture", deviceId: "fixture-device" }) },
    copyWorkspaceFile: async file => effects.push(["copy", file]),
    revealWorkspaceFile: async file => effects.push(["reveal", file]) });
  try {
    const { url } = await server.start();
    const direct = file => `${url}api/workspace-file?path=${encodeURIComponent(file)}`;
    assert.equal((await fetch(direct(target))).status, 401);
    const session = await fetch(`${url}api/local-session`, { method: "POST",
      headers: { Authorization: `local ${secret}`, "Content-Type": "application/json" }, body: "{}" });
    assert.equal(session.status, 200);
    const headers = { Cookie: session.headers.get("set-cookie").split(";", 1)[0] };
    const file = await fetch(direct(`${target}:12:3`), { headers });
    assert.equal(file.status, 200);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
    assert.equal((await fetch(direct(target), { method: "HEAD", headers })).headers.get("content-length"), String(bytes.length));
    const { token } = createLocalWebviewSession(secret);
    const webviewHeaders = { Authorization: `webview ${token}` };
    const image = path.join(root, "Vector.SVG");
    await writeFile(image, '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="6"/>');
    assert.equal((await fetch(direct(image), { headers: webviewHeaders })).status, 403);
    for (const extension of ["JS", "mjs"]) {
      const source = path.join(root, `app.${extension}`);
      const code = "globalThis.previewFixtureRan = true;\n";
      await writeFile(source, code);
      const preview = `${direct(`${source}:5975-5980`)}&preview=document`;
      const response = await fetch(preview, { headers: webviewHeaders });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-disposition"), /^attachment;/u);
      assert.match(response.headers.get("content-security-policy"), /^sandbox;/u);
      assert.equal(response.headers.get("content-type"), "application/octet-stream");
      assert.equal(await response.text(), code);
      assert.equal((await fetch(preview)).status, 401);
      assert.equal((await fetch(direct(source), { headers: webviewHeaders })).status, 403);
    }
    assert.equal((await fetch(`${direct(image)}&preview=image`)).status, 401);
    const deviceImage = await fetch(`${direct(image)}&preview=image`, {
      headers: { Authorization: "device fixture" },
    });
    assert.equal(deviceImage.status, 200);
    assert.match(deviceImage.headers.get("content-type"), /^image\/svg\+xml\b/u);
    assert.equal(deviceImage.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal((await fetch(direct(image), { headers: { Authorization: "device fixture" } })).status, 403);
    const webviewImage = await fetch(`${direct(image)}&preview=image`, { headers: webviewHeaders });
    assert.equal(webviewImage.status, 200);
    assert.match(webviewImage.headers.get("content-type"), /^image\/svg\+xml\b/u);
    assert.match(webviewImage.headers.get("content-security-policy"), /^sandbox;/u);
    assert.match(await webviewImage.text(), /<svg /u);
    assert.equal((await fetch(`${direct(target)}&preview=image`, { headers: webviewHeaders })).status, 415);
    for (const name of ["photo.TIFF", "photo.HEIC"]) {
      const unsupported = path.join(root, name);
      await writeFile(unsupported, bytes);
      assert.equal((await fetch(`${direct(unsupported)}&preview=image`, { headers: webviewHeaders })).status, 415);
      assert.deepEqual(Buffer.from(await (await fetch(direct(unsupported), { headers })).arrayBuffer()), bytes);
    }
    for (const action of ["copy", "reveal"]) {
      const response = await fetch(`${url}api/workspace-file/${action}`, { method: "POST",
        headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ path: target }) });
      assert.equal(response.status, 200);
    }
    assert.deepEqual(effects, [["copy", await realpath(target)], ["reveal", await realpath(target)]]);
    for (const invalid of [path.join(root, "missing.txt"), root, "bad\0path", ""]) {
      const response = await fetch(direct(invalid), { headers });
      assert.equal(response.status, 404);
      assert.ok((await response.json()).error);
    }
    // Trusted-device identity still grants the existing ticket/reveal mode,
    // not direct local-browser access. Missing/invalid credentials stay refused.
    assert.equal((await fetch(`${url}api/workspace-file/transfer-ticket`, { method: "POST",
      headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ path: target }) })).status, 403);
    assert.equal(effects.length, 2);
  } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
});

test("local Web reveal opens folders and selects files independently of transfer size", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-reveal-path-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "Папка с пробелами");
  const empty = path.join(folder, "empty.txt");
  const large = path.join(folder, "large.bin");
  const missing = path.join(folder, "missing.txt");
  await mkdir(folder);
  await writeFile(empty, "");
  await writeFile(large, "");
  await truncate(large, 512 * 1024 * 1024 + 1);
  const invocations = [];
  const secret = "e".repeat(43);
  const server = new MiniAppServer({
    port: 0, journalDatabase: journal(), health: readyHealth(), localAccessSecret: secret,
    copyWorkspaceFile: async () => assert.fail("non-transferable paths must not reach clipboard"),
    revealWorkspaceFile: target => revealWindowsFile(target, {
      platform: "win32",
      spawnImpl: (program, args) => {
        invocations.push([program, args]);
        const child = new EventEmitter();
        child.unref = () => {};
        queueMicrotask(() => child.emit("spawn"));
        return child;
      },
    }),
  });
  const { url } = await server.start();
  t.after(() => server.close());
  const session = await fetch(`${url}api/local-session`, { method: "POST",
    headers: { Authorization: `local ${secret}`, "Content-Type": "application/json" }, body: "{}" });
  assert.equal(session.status, 200);
  const auth = { Cookie: session.headers.get("set-cookie").split(";", 1)[0] };
  const submit = (action, target, headers = auth) => fetch(`${url}api/workspace-file/${action}`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ path: target }),
  });

  assert.equal((await submit("reveal", folder, {})).status, 401);
  for (const target of [folder, empty, `${large}:12:3`]) {
    const response = await submit("reveal", target);
    assert.equal(response.status, 200, await response.text());
  }
  const rejected = await submit("reveal", missing);
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), {
    ok: false, code: "workspace-file-reveal-failed", error: "Путь не найден",
  });
  assert.deepEqual(invocations, [
    ["explorer.exe", [await realpath(folder)]],
    ["explorer.exe", [`/select,${await realpath(empty)}`]],
    ["explorer.exe", [`/select,${await realpath(large)}`]],
  ]);
  for (const target of [folder, empty, large]) {
    assert.equal((await fetch(`${url}api/workspace-file?path=${encodeURIComponent(target)}`,
      { method: "HEAD", headers: auth })).status, 404);
    assert.equal((await submit("copy", target)).status, 400);
  }
});

test("real Edge opens chat images and keeps file commands on explicit actions", { timeout: 40_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-local-file-ui-"));
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  const targets = [path.join(workspace, "inside.txt"), path.join(root, "Камень вне проекта.png")];
  const bodies = [Buffer.from("inside Workspace\n"), Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5WQAAAAASUVORK5CYII=", "base64")];
  await Promise.all(targets.map((file, index) => writeFile(file, bodies[index])));
  const gif = Buffer.from("R0lGODlhCAAGAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAACAAGAAAIDgABCBxIsKDBgwgTDgwIACH5BAEKAAEALAAAAAAIAAYAgQAA/wAAAAAAAAAAAAgOAAEIHEiwoMGDCBMODAgAOw==", "base64");
  const vector = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="6"><rect width="8" height="6" fill="red"/><script>parent.document.documentElement.dataset.svgScript = "executed"</script></svg>';
  const gifFile = path.join(root, "animated.GIF");
  await Promise.all([writeFile(path.join(workspace, "Vector.SVG"), vector), writeFile(gifFile, gif)]);
  const remoteRequests = [];
  const remote = createServer((request, response) => {
    const pathname = new URL(request.url, "http://fixture").pathname;
    if (pathname === "/ANIMATION.GIF") {
      remoteRequests.push([pathname, request.headers["sec-fetch-dest"] ?? null, request.headers.referer ?? null]);
      response.writeHead(200, { "Content-Type": "image/gif" }).end(gif);
    } else {
      if (pathname === "/unexpected-document-request") remoteRequests.push([pathname]);
      response.writeHead(200, { "Content-Type": "text/html" }).end("<html><title>Ordinary page</title></html>");
    }
  });
  await new Promise(resolve => remote.listen(0, "127.0.0.1", resolve));
  const remoteOrigin = `http://127.0.0.1:${remote.address().port}`;
  const markdown = "# Markdown title\n\n- A list item\n\n| Key | Value |\n| --- | --- |\n| Alpha | Beta |\n\n[Guide](https://example.org/)\n\n```js\nconst value = 42;\n```";
  const html = `<!doctype html><html><head><title>Hidden title</title></head><body>
    <h1>HTML title</h1><p onclick="window.documentPreviewExecuted = true">Readable HTML</p>
    <img src="${remoteOrigin}/unexpected-document-request">
    <script>window.documentPreviewExecuted = true</script><iframe src="${remoteOrigin}/unexpected-document-request"></iframe>
    </body></html>`;
  const sourceLines = Array.from({ length: 6500 }, (_, index) => `const value${index + 1} = ${index + 1};`);
  sourceLines[5974] = `\tglobalThis.previewFixtureRan = true; // ${"x".repeat(320)}Z`;
  sourceLines[5976] = "";
  const source = sourceLines.join("\r\n");
  const script = path.join(workspace, "Исходник #1.js");
  await writeFile(script, source);
  const bsl = 'Процедура Проверка()\n    Сообщить("Привет");\nКонецПроцедуры\n';
  const wideBsl = `    Сообщить("${"x".repeat(125)}");`;
  const readme = "Текст без расширения\nВторая строка\nТретья строка\n";
  const oneLineBsl = 'Сообщить("Привет");';
  const windows1251 = Buffer.from("d1eeeee1f9e8f2fc2822cff0e8e2e5f222293b", "hex");
  const unknownText = '<script>window.previewFixtureRan = true</script>\nСтрока для просмотра';
  const binary = Buffer.from([0x49, 0x49, 0x2a, 0, 0x08, 0, 0, 0, 0xff]);
  const documents = [["markup.md", markdown], ["page.html", html], ["paper.pdf", pdfFixture()],
    ["module.mjs", "export const module = 1;\n"], ["Module.bsl", bsl], ["Wide.bsl", wideBsl], ["notes.customfixture", unknownText],
    ["source/README", Buffer.from(`\ufeff${readme}`, "utf16le")], ["README", readme], ["OneLine.bsl", windows1251]];
  await mkdir(path.join(workspace, "source"));
  await Promise.all(documents.map(([name, body]) => writeFile(path.join(workspace, name), body)));
  const docxId = createAttachmentStorageName("report.docx", "document-preview-fixture");
  const textId = createAttachmentStorageName("Attachment.bsl", "text-attachment-fixture");
  const binaryId = createAttachmentStorageName("photo.TIFF", "binary-attachment-fixture");
  await Promise.all([
    writeFile(path.join(root, docxId), docxFixture()),
    writeFile(path.join(root, textId), bsl),
    writeFile(path.join(root, binaryId), binary),
    writeFile(path.join(workspace, "photo.TIFF"), binary),
  ]);
  const revealed = [], copied = [], calls = [], errors = [];
  const previewTraces = [];
  const initial = snapshot();
  initial.tasks[0].projectRoot = workspace;
  initial.tasks[0].sessionCwd = workspace;
  const hubTurn = "#/chat/codex/thread-a/turn/thread-a/file-links-turn";
  const history = { provider: "codex", threadId: "thread-a", streamId: "stream-a",
    items: [{ id: "file-links-turn", completed: true, status: "completed", terminalRevision: 1,
      answer: [
        ...targets.map((file, index) => `[file-${index}](<${file.replaceAll("\\", "/")}>)`),
        `[local-folder](<${workspace.replaceAll("\\", "/")}>)`,
        "[relative-vector](Vector.SVG)",
        '![Сравнение вариантов](<' + targets[1].replaceAll("\\", "/") + '> "hub-result")',
        "![Вектор](Vector.SVG)",
        "![Недоступно](missing.png)",
        "\\![Экранировано](Vector.SVG)",
        "\x60![Пример](Vector.SVG)\x60",
        "![Текст](Module.bsl)",
        "![Удалённый](" + remoteOrigin + "/ANIMATION.GIF)",
        "[ordinary-tiff-file](photo.TIFF)",
        ...documents.map(([name]) => `[${name}](${name})`),
        "[bsl-range](Module.bsl:2-3)",
        "[readme-range](README:2-3)",
        "[plain-source](<Исходник #1.js>)",
        `[single-source](vscode://file/${encodeURI(script.replaceAll("\\", "/")).replaceAll("#", "%23")}:5975)`,
        "[range-source](<Исходник #1.js:5975-5980>)",
        "[column-source](<Исходник #1.js:5975:10>)",
        "[range-ending-blank](<Исходник #1.js:5976-5977>)",
        "[after-blank](<Исходник #1.js:5978>)",
        "[markdown-source](markup.md:1-3)",
        "[html-source](page.html:3-4)",
        `[uri-gif](${pathToFileURL(gifFile).href}?download=1#image)`,
        `[remote-photo](${remoteOrigin}/ANIMATION.GIF?download=1#image)`,
        `[remote-html](${remoteOrigin}/looks-like.png)`,
        `[normal-page](${remoteOrigin}/ordinary?file=photo.png)`,
        `[hub-turn](${hubTurn})`,
      ].join("\n\n") }],
    start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "file-links" };
  const linkedId = createAttachmentStorageName("linked.gif", "relative-image-fixture").replace(/\.gif$/u, "");
  const linkedUrl = `/api/message-attachment/${linkedId}`;
  await writeFile(path.join(root, linkedId), gif);
  history.items[0].messages = [{
    role: "agent", phase: "final_answer", itemId: "file-links-answer",
    text: `${history.items[0].answer}\n\n[canonical-mime](${linkedUrl})\n\n[mismatched-mime](${linkedUrl}?other=1)`,
    attachments: [
      { id: linkedId, name: "linked.gif", url: linkedUrl, type: "image/gif", isImage: true },
      { id: docxId, name: "report.docx",
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
      { id: textId, name: "Attachment.bsl", type: "application/octet-stream" },
      { id: binaryId, name: "photo.TIFF", type: "application/octet-stream" },
    ],
  }];
  const secret = "b".repeat(43);
  const server = new MiniAppServer({ port: 0, journalDatabase: journal(), health: readyHealth(), localAccessSecret: secret,
    attachmentDirectory: root,
    recordCommandTrace: event => {
      if (event.metadata.route === "attachment-preview" && event.stage === "http-read") previewTraces.push(event);
    },
    // A deliberately narrower legacy input cannot restrict local file links.
    workspaceFileRoots: [workspace],
    revealWorkspaceFile: async file => revealed.push(file), copyWorkspaceFile: async file => copied.push(file),
    controlHandler: async ({ action }) => {
      calls.push(action);
      if (action === "open-turn") return { history, snapshot: initial, focusedTurn: {
        provider: "codex", taskThreadId: "thread-a", turnThreadId: "thread-a", turnId: "file-links-turn",
      } };
      if (action === "task-history") return history;
      if (action === "open-task") return { history, snapshot: initial };
      if (action === "runtime-health") return { ok: true, ready: true };
      return initial;
    } });
  let browser;
  try {
    const { url } = await server.start();
    browser = await launchBrowser();
    const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1680, height: 900 } });
    const session = await context.request.post(`${url}api/local-session`, {
      headers: { Authorization: `local ${secret}` }, data: {} });
    assert.equal(session.status(), 200);
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    // Only the optional external Telegram SDK is isolated; all Hub HTML,
    // client assets, auth, file routes and bytes come from the actual server.
    await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
    await page.goto(url, { waitUntil: "load" });
    await page.waitForFunction(() => Boolean(window.AgentHub?.setMessages));
    await page.waitForFunction(() => Boolean(document.querySelector('[data-stream-task-id="stream-a"]')));
    await page.evaluate(() => window.AgentHub.selectTask("stream-a"));
    await page.waitForFunction(() => document.querySelector("[data-chat-pane]")?.dataset.streamChatTaskId === "stream-a");
    // Render the links from the authoritative HTTP history response. A later
    // normal history refresh must retain them, not erase a manual DOM injection.
    await page.getByRole("link", { name: "file-0", exact: true }).waitFor();

    const viewer = page.locator("[data-attachment-viewer]");
    const image = viewer.locator("img");
    async function openImage(label, width) {
      await page.getByRole("link", { name: label, exact: true }).click();
      await viewer.waitFor({ timeout: 2000 });
      await image.waitFor();
      assert.equal(await image.evaluate(node => node.naturalWidth), width);
      assert.equal(await page.locator('[data-resource-action="save"]').isVisible(), false);
      await page.keyboard.press("Escape");
      await viewer.waitFor({ state: "hidden" });
    }
    for (const [label, width] of [["Сравнение вариантов", 1], ["Вектор", 8]]) {
      const link = page.getByRole("link", { name: label, exact: true });
      await link.scrollIntoViewIfNeeded({ timeout: 3000 });
      await link.locator("img").waitFor({ timeout: 3000 });
      assert.equal(await link.locator("img").evaluate(node => node.naturalWidth), width);
      assert.equal(await link.evaluate(node => node.parentElement.textContent.includes("!")), false);
      await openImage(label, width);
    }
    const unavailable = page.getByRole("link", { name: "Недоступно", exact: true });
    await unavailable.waitFor();
    assert.equal(await unavailable.textContent(), "Недоступно");
    assert.equal(await page.locator('.msg-body img[alt="Пример"], .msg-body img[alt="Экранировано"], .msg-body img[alt="Текст"]').count(), 0);
    assert.deepEqual(remoteRequests, []);
    await openImage("file-1", 1);
    await openImage("relative-vector", 8);
    await openImage("uri-gif", 8);
    await openImage("canonical-mime", 8);
    assert.equal(await page.getByRole("link", { name: "mismatched-mime", exact: true }).count(), 0);
    assert.equal(await page.getByText(`[mismatched-mime](${linkedUrl}?other=1)`, { exact: true }).isVisible(), true);
    await openImage("remote-photo", 8);
    assert.deepEqual(remoteRequests, [["/ANIMATION.GIF", "image", null]]);
    await page.getByRole("link", { name: "remote-html", exact: true }).click();
    await viewer.locator("[data-attachment-viewer-loading].is-error").waitFor();
    assert.equal(await image.isVisible(), false);
    await viewer.locator("[data-attachment-viewer-close]").click();
    await viewer.waitFor({ state: "hidden" });
    const viewerOpenings = await viewer.evaluateHandle(node => {
      let openings = 0;
      const count = records => {
        openings += records.filter(record => record.oldValue === null).length;
      };
      const observer = new MutationObserver(count);
      observer.observe(node, { attributeFilter: ["open"], attributeOldValue: true });
      return () => {
        count(observer.takeRecords());
        return openings;
      };
    });
    const popupReady = page.waitForEvent("popup");
    await page.getByRole("link", { name: "normal-page", exact: true }).click();
    const popup = await popupReady;
    await popup.waitForLoadState();
    assert.equal(new URL(popup.url()).pathname, "/ordinary");
    assert.equal(await viewerOpenings.evaluate(read => read()), 0);
    await popup.close();
    assert.equal(await page.evaluate(() => typeof window.AgentHubDocumentPreview?.kind), "function");
    const unsupported = page.getByRole("link", { name: "ordinary-tiff-file", exact: true });
    await unsupported.scrollIntoViewIfNeeded();
    const unsupportedResponse = page.waitForResponse(response => {
      const target = new URL(response.url());
      return target.pathname === "/api/workspace-file" && target.searchParams.get("preview") === "document";
    });
    await unsupported.click();
    const rejectedPreview = await unsupportedResponse;
    assert.equal(rejectedPreview.status(), 415);
    const traceId = rejectedPreview.request().headers()["x-agent-hub-trace-id"];
    assert.ok(traceId);
    assert.equal(rejectedPreview.headers()["x-agent-hub-trace-id"], traceId);
    assert.ok(previewTraces.some(event => event.commandId === traceId && event.metadata.statusCode === 415));
    await page.locator('[data-resource-action="save"]').waitFor({ timeout: 5000 }).catch(error => {
      throw new Error(errors.join("\n") || error.message, { cause: error });
    });
    assert.equal(await viewerOpenings.evaluate(read => read()), 0, "HTTP 415 opened the viewer before the file menu");
    await page.keyboard.press("Escape");
    await page.locator('[data-resource-action="save"]').waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.svgScript), undefined);
    async function holdDocumentResponse(link, fileName, status, supersede) {
      // Keep the real HTTP result behind a gate so it can arrive at the UI after cancellation.
      const held = await page.evaluateHandle(file => {
        const fetch = window.fetch;
        const received = Promise.withResolvers();
        const gate = Promise.withResolvers();
        window.fetch = async (input, options) => {
          const response = await fetch(input, options);
          const url = typeof input === "string" && new URL(input, location.href);
          if (url && url.pathname === "/api/workspace-file" && url.searchParams.get("preview") === "document"
            && url.searchParams.get("path")?.replaceAll("\\", "/").endsWith("/" + file)) {
            received.resolve({ signal: options.signal, status: response.status });
            await gate.promise;
          }
          return response;
        };
        return { received: received.promise, release: () => { window.fetch = fetch; gate.resolve(); } };
      }, fileName);
      try {
        await link.click();
        assert.equal(await held.evaluate(async current => (await current.received).status), status);
        assert.equal(await viewer.isVisible(), false);
        await supersede();
        return await held.evaluate(async current => (await current.received).signal.aborted);
      } finally {
        await held.evaluate(async current => {
          current.release();
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        });
        await held.dispose();
      }
    }
    const menu = page.locator('[data-resource-action="save"]');
    assert.equal(await holdDocumentResponse(unsupported, "photo.TIFF", 415,
      () => page.keyboard.press("Escape")), true);
    assert.equal(await viewerOpenings.evaluate(read => read()), 0);
    assert.equal(await menu.isVisible(), false);
    assert.equal(await holdDocumentResponse(unsupported, "photo.TIFF", 415, async () => {
      await page.getByRole("link", { name: "file-1", exact: true }).click();
      await image.waitFor();
    }), true);
    assert.equal(await viewerOpenings.evaluate(read => read()), 1);
    assert.equal(await image.evaluate(node => node.naturalWidth), 1);
    assert.equal(await menu.isVisible(), false);
    await page.keyboard.press("Escape");
    await viewer.waitFor({ state: "hidden" });
    const preview = viewer.locator("[data-attachment-viewer-document]");
    const documentLink = name => page.getByRole("link", { name, exact: true });
    for (const [firstLink, file, status] of [
      [unsupported, "photo.TIFF", 415],
      [documentLink("notes.customfixture"), "notes.customfixture", 200],
    ]) {
      const openingsBeforeMenu = await viewerOpenings.evaluate(read => read());
      const aborted = await holdDocumentResponse(firstLink, file, status, async () => {
        const secondLink = documentLink("file-0");
        await secondLink.scrollIntoViewIfNeeded();
        await secondLink.click({ button: "right" });
        await menu.waitFor({ timeout: 5000 });
      });
      assert.equal(await viewerOpenings.evaluate(read => read()), openingsBeforeMenu,
        `Late HTTP ${status} opened the viewer over the file menu`);
      assert.equal(await menu.isVisible(), true);
      const downloadReady = page.waitForEvent("download");
      await menu.click();
      const download = await downloadReady;
      assert.equal(download.suggestedFilename(), path.basename(targets[0]),
        `Late HTTP ${status} changed which file the menu downloads`);
      assert.deepEqual(await readFile(await download.path()), bodies[0]);
      assert.equal(aborted, true);
    }
    const closeDocument = async () => {
      await viewer.locator("[data-attachment-viewer-close]").click();
      await viewer.waitFor({ state: "hidden" });
    };
    const previewWidth = () => preview.evaluate(node => node.getBoundingClientRect().width);
    for (const [label, expected] of [
      ["Module.bsl", bsl], ["source/README", readme], ["notes.customfixture", unknownText], ["OneLine.bsl", oneLineBsl],
    ]) {
      await documentLink(label).click();
      assert.equal(await preview.locator("pre").textContent({ timeout: 5000 }), expected);
      assert.equal(await preview.locator("script").count(), 0);
      if (label === "Module.bsl" && process.env.AGENT_HUB_QA_SCREENSHOT_DIR) {
        await page.screenshot({ path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, "Module-bsl.png") });
      }
      await closeDocument();
    }
    await page.getByRole("button", { name: "Открыть Attachment.bsl" }).click();
    assert.equal(await preview.locator("pre").textContent({ timeout: 5000 }), bsl);
    await closeDocument();
    const openingsBeforeDownload = await viewerOpenings.evaluate(read => read());
    const binaryDownload = page.waitForEvent("download");
    await page.getByRole("button", { name: "Открыть photo.TIFF" }).click();
    assert.deepEqual(await readFile(await (await binaryDownload).path()), binary);
    assert.equal(await viewerOpenings.evaluate(read => read()), openingsBeforeDownload);
    await documentLink("markup.md").click();
    await preview.getByRole("heading", { name: "Markdown title" }).waitFor();
    const formattedWidth = await previewWidth();
    assert.equal(formattedWidth, await page.evaluate(() => 62 * parseFloat(getComputedStyle(document.documentElement).fontSize)));
    assert.equal(await preview.getByRole("listitem").textContent(), "A list item");
    assert.equal(await preview.getByRole("cell", { name: "Beta" }).isVisible(), true);
    assert.equal(await preview.getByRole("link", { name: "Guide" }).getAttribute("href"), "https://example.org/");
    assert.equal(await preview.locator("pre code").textContent(), "const value = 42;");
    await closeDocument();
    await documentLink("Wide.bsl").click();
    assert.equal(await preview.locator("pre").textContent(), wideBsl);
    const fittedWidth = await previewWidth();
    assert.ok(fittedWidth > formattedWidth);
    assert.equal(await preview.evaluate(node => node.scrollWidth === node.clientWidth), true);
    await closeDocument();
    const highlight = preview.locator("pre > mark");
    async function openSource(label, expected, shouldScroll = false) {
      await documentLink(label).click();
      await highlight.waitFor();
      assert.equal(await highlight.textContent(), expected);
      const geometry = await highlight.evaluate(node => {
        const container = node.closest("[data-attachment-viewer-document]");
        const source = node.parentElement;
        const hit = node.getClientRects()[0];
        const view = container.getBoundingClientRect();
        const band = getComputedStyle(source, "::before");
        const lineHeight = parseFloat(getComputedStyle(source).lineHeight);
        const bandTop = source.getBoundingClientRect().top + source.clientTop + parseFloat(band.top);
        return { top: hit.top, bottom: hit.bottom, viewTop: view.top, viewBottom: view.bottom,
          background: band.backgroundColor, bandHeight: parseFloat(band.blockSize), bandTop, lineHeight };
      });
      assert.ok(geometry.top >= geometry.viewTop && geometry.top < geometry.viewBottom
        && geometry.background !== "rgba(0, 0, 0, 0)" && geometry.bandHeight > 0
        && geometry.top >= geometry.bandTop && geometry.bottom <= geometry.bandTop + geometry.lineHeight,
      JSON.stringify(geometry));
      if (shouldScroll) assert.ok(await preview.evaluate(node => node.scrollTop > 1000));
    }
    async function longLineGeometry(addressed) {
      return preview.locator("pre").evaluate((source, addressed) => {
        const container = source.parentElement;
        const view = container.getBoundingClientRect();
        const stage = container.parentElement;
        const stageStyle = getComputedStyle(stage);
        const availableWidth = stage.clientWidth - parseFloat(stageStyle.paddingLeft) - parseFloat(stageStyle.paddingRight);
        const initialLeft = container.scrollLeft;
        const initialTop = container.scrollTop;
        // Locate the same final glyph in the unaddressed text and in the marked range.
        const text = addressed ? source.querySelector("mark").firstChild : source.firstChild;
        const end = text.data.indexOf("Z");
        const glyph = document.createRange();
        glyph.setStart(text, end);
        glyph.setEnd(text, end + 1);
        const before = glyph.getBoundingClientRect();
        const left = view.left + container.clientLeft;
        const top = view.top + container.clientTop;
        const right = left + container.clientWidth;
        const bottom = top + container.clientHeight;
        if (!addressed) container.scrollTop += before.top - top - container.clientHeight / 3;
        const beforeHorizontal = glyph.getBoundingClientRect();
        const verticalPosition = container.scrollTop;
        container.scrollLeft = container.scrollWidth;
        const after = glyph.getBoundingClientRect();
        const hit = document.elementFromPoint((after.left + after.right) / 2, (after.top + after.bottom) / 2);
        return {
          width: view.width, availableWidth, left: view.left, right: view.right, viewportWidth: innerWidth,
          initialLeft, initialTop, verticalPosition, scrollTop: container.scrollTop, scrollLeft: container.scrollLeft,
          glyphStartedOutside: beforeHorizontal.left > right,
          glyphVisibleAtEnd: after.left >= left && after.right <= right
            && after.top >= top && after.bottom <= bottom && source.contains(hit),
        };
      }, addressed);
    }
    function assertLongLineGeometry(geometry, addressed) {
      assert.ok(Math.abs(geometry.width - geometry.availableWidth) < 1
        && geometry.left > 0 && geometry.right < geometry.viewportWidth, JSON.stringify(geometry));
      assert.ok(geometry.initialLeft === 0 && geometry.scrollLeft > 0
        && geometry.glyphStartedOutside && geometry.glyphVisibleAtEnd, JSON.stringify(geometry));
      assert.ok((addressed ? geometry.initialTop > 1000 : geometry.initialTop === 0)
        && geometry.scrollTop > 1000 && geometry.scrollTop === geometry.verticalPosition, JSON.stringify(geometry));
    }
    async function checkLongPreviews() {
      await documentLink("plain-source").click();
      assert.equal(await preview.locator("pre").textContent({ timeout: 5000 }), source);
      assert.equal(await highlight.count(), 0);
      const plain = await longLineGeometry(false);
      await closeDocument();
      await openSource("range-source", sourceLines.slice(5974, 5980).join("\n"), true);
      const ranged = await longLineGeometry(true);
      assert.equal(await viewer.getByRole("button", { name: "Открыть файл", exact: true }).isVisible(), true);
      assert.equal(await viewer.getByRole("button", { name: "Скачать", exact: true }).isVisible(), true);
      await closeDocument();
      assertLongLineGeometry(plain, false);
      assertLongLineGeometry(ranged, true);
      return plain.width;
    }
    assert.ok(await checkLongPreviews() > fittedWidth);
    await openSource("single-source", sourceLines[5974], true);
    assert.equal(await page.evaluate(() => window.previewFixtureRan), undefined);
    await closeDocument();
    await openSource("bsl-range", bsl.split("\n").slice(1, 3).join("\n"));
    await closeDocument();
    await openSource("readme-range", readme.split("\n").slice(1, 3).join("\n"));
    await closeDocument();
    await openSource("range-source", sourceLines.slice(5974, 5980).join("\n"), true);
    await preview.hover();
    await page.mouse.wheel(10_000, 0);
    await page.waitForFunction(() => {
      const panel = document.querySelector("[data-attachment-viewer-document]");
      return panel.scrollLeft > 0 && panel.scrollLeft >= panel.scrollWidth - panel.clientWidth - 1;
    });
    // Capture the handoff to the browser without launching an external editor.
    await page.evaluate(() => {
      const open = window.open;
      window.open = url => {
        window.fixtureOpenedEditor = url;
        window.open = open;
      };
    });
    await viewer.getByRole("button", { name: "Открыть файл", exact: true }).click();
    const editorUrl = await page.evaluate(() => window.fixtureOpenedEditor);
    assert.match(decodeURI(editorUrl), /^vscode:\/\/file\/.*Исходник %231\.js:5975$/u);
    const rangeDownload = page.waitForEvent("download");
    await viewer.getByRole("button", { name: "Скачать", exact: true }).click();
    const rangeFile = await rangeDownload;
    assert.equal(rangeFile.suggestedFilename(), path.basename(script));
    assert.deepEqual(await readFile(await rangeFile.path()), Buffer.from(source));
    await closeDocument();
    await openSource("column-source", sourceLines[5974], true);
    await closeDocument();
    async function selectedSource() {
      return preview.locator("pre").evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const text = selection.toString();
        selection.removeAllRanges();
        return text;
      });
    }
    await openSource("range-ending-blank", sourceLines.slice(5975, 5977).join("\n"), true);
    const lineHeights = await highlight.evaluate(node => {
      const source = node.parentElement;
      return { range: parseFloat(getComputedStyle(source, "::before").blockSize),
        one: parseFloat(getComputedStyle(source).lineHeight) };
    });
    assert.ok(Math.abs(lineHeights.range - lineHeights.one * 2) < 0.1, JSON.stringify(lineHeights));
    assert.ok(await selectedSource() === sourceLines.join("\n"), "selection retains the trailing blank highlighted line");
    await closeDocument();
    await openSource("after-blank", sourceLines[5977], true);
    assert.ok(await selectedSource() === sourceLines.join("\n"), "selection retains the blank line before the highlight");
    await closeDocument();
    await openSource("markdown-source", markdown.split("\n").slice(0, 3).join("\n"));
    assert.equal(await preview.locator("h1").count(), 0);
    await closeDocument();
    await openSource("html-source", html.split("\n").slice(2, 4).join("\n"));
    assert.equal(await preview.locator("img,script,iframe,[onclick]").count(), 0);
    await closeDocument();
    await documentLink("module.mjs").click();
    await preview.getByText("export const module = 1;", { exact: true }).waitFor();
    assert.equal(await highlight.count(), 0);
    assert.equal(await preview.evaluate(node => node.scrollTop), 0);
    await closeDocument();
    await documentLink("page.html").click();
    await preview.getByRole("heading", { name: "HTML title" }).waitFor();
    await preview.getByText("Readable HTML").click();
    assert.equal(await page.evaluate(() => window.documentPreviewExecuted), undefined);
    assert.equal(await preview.locator("script,img,iframe,[onclick]").count(), 0);
    await closeDocument();
    const storedDocumentResponse = page.waitForResponse(response => response.url().endsWith(`/api/message-attachment/${docxId}`));
    await page.getByRole("button", { name: "Открыть report.docx" }).click();
    await preview.getByRole("heading", { name: "Документ Word" }).waitFor();
    const storedDocument = await storedDocumentResponse;
    assert.ok(storedDocument.request().headers()["x-agent-hub-trace-id"]);
    assert.equal(calls.includes("open-attachment"), false);
    assert.equal(await preview.locator("strong").textContent(), "Жирный текст");
    await closeDocument();
    await documentLink("paper.pdf").click();
    await preview.locator("iframe").waitFor();
    await viewer.locator("[data-attachment-viewer-loading]").waitFor({ state: "hidden" });
    assert.match(await preview.locator("iframe").getAttribute("src"), /^blob:/u);
    assert.equal(await preview.locator("iframe").evaluate(node => node.getBoundingClientRect().height > 0), true);
    await closeDocument();
    assert.deepEqual(remoteRequests, [["/ANIMATION.GIF", "image", null]]);
    await page.getByRole("link", { name: "file-0", exact: true }).click();
    await viewer.getByText("inside Workspace", { exact: true }).waitFor();
    assert.equal(await viewer.getByRole("button", { name: "Открыть файл", exact: true }).isVisible(), true);
    const previewDownload = page.waitForEvent("download");
    await viewer.getByRole("button", { name: "Скачать", exact: true }).click();
    assert.deepEqual(await readFile(await (await previewDownload).path()), bodies[0]);
    await page.keyboard.press("Escape");
    await viewer.waitFor({ state: "hidden" });
    assert.equal(await page.getByRole("link", { name: "file-0", exact: true }).evaluate(node => document.activeElement === node), true);
    for (let index = 0; index < targets.length; index += 1) {
      const link = page.getByRole("link", { name: `file-${index}`, exact: true });
      await link.click({ button: "right" });
      const downloading = page.waitForEvent("download");
      await page.locator('[data-resource-action="save"]').click();
      const download = await downloading;
      assert.equal(download.suggestedFilename(), path.basename(targets[index]));
      assert.deepEqual(await readFile(await download.path()), bodies[index]);
      await link.click({ button: "right" });
      const revealing = page.waitForResponse(response => response.url().endsWith("/api/workspace-file/reveal"));
      await page.locator('[data-resource-action="reveal"]').click();
      assert.equal((await revealing).status(), 200);
      // Await the actual HTTP response rather than a cosmetic UI timer.
      await link.click({ button: "right" });
      const copying = page.waitForResponse(response => response.url().endsWith("/api/workspace-file/copy"));
      await page.locator('[data-resource-action="copy-object"]').click();
      assert.equal((await copying).status(), 200);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("[data-theme-select]").evaluate(select => {
      select.value = "zero";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    assert.equal(await page.locator("html").getAttribute("data-theme"), "zero");
    await checkLongPreviews();
    await documentLink("markup.md").click();
    await preview.getByRole("heading", { name: "Markdown title" }).waitFor();
    assert.equal(await viewer.getByRole("button", { name: "Скачать", exact: true }).isVisible(), true);
    await closeDocument();
    await openImage("file-1", 1);
    await page.getByRole("button", { name: "Действия с файлом file-1" }).click();
    assert.equal(await page.locator('[data-resource-action="save"]').isVisible(), true);
    assert.equal(await viewer.isVisible(), false);
    await page.getByRole("link", { name: "local-folder", exact: true }).click({ button: "right" });
    const openingFolder = page.waitForResponse(response => response.url().endsWith("/api/workspace-file/reveal"));
    await page.locator('[data-resource-action="reveal"]').click();
    assert.equal((await openingFolder).status(), 200);
    const canonicalFiles = await Promise.all(targets.map(file => realpath(file)));
    assert.deepEqual(revealed, [...canonicalFiles, await realpath(workspace)]);
    assert.deepEqual(copied, canonicalFiles);
    const openingsBeforeNavigation = await viewerOpenings.evaluate(read => read());
    assert.equal(await holdDocumentResponse(documentLink("notes.customfixture"), "notes.customfixture", 200, async () => {
      await documentLink("hub-turn").click();
      await page.waitForURL(url => url.hash === hubTurn);
    }), true);
    assert.ok(calls.includes("open-turn"));
    assert.equal(await viewerOpenings.evaluate(read => read()), openingsBeforeNavigation);
    assert.ok(calls.includes("snapshot"));
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server.close();
    await new Promise(resolve => remote.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("text preview changes wrap immediately and restores the shared choice in a fresh client", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-preview-wrap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = `  Обработка заявки: ${"подготовка источника ".repeat(9)}\r\n\t${"x".repeat(110)}\r\nГотово.`;
  const sourceLines = [
    ...Array.from({ length: 55 }, (_, index) => `Создана запись журнала ${index + 1}`),
    "предыдущая строка ".repeat(14),
    `\t  ${"адресная строка журнала ".repeat(12)}`,
    "",
    "Контрольная строка после диапазона",
    ...Array.from({ length: 40 }, (_, index) => `Следующее событие ${index + 1}`),
  ];
  const source = sourceLines.join("\r\n");
  await Promise.all([
    writeFile(path.join(root, "REVIEW.log"), log),
    writeFile(path.join(root, "CHECKS.log"), "✓ Local files: 9 passed\n✓ Settings: 22 passed\n✓ Contracts: 13 passed"),
    writeFile(path.join(root, "medium.log"), `Reader check: ${"long line ".repeat(11)}${" ".repeat(12)}\nDone`),
    writeFile(path.join(root, "source.log"), source),
    writeFile(path.join(root, "notes.md"), "# Обычный Markdown"),
  ]);
  const initial = snapshot();
  Object.assign(initial.tasks[0], { projectRoot: root, sessionCwd: root });
  const history = { provider: "codex", threadId: "thread-a", streamId: "stream-a",
    items: [{ id: "file-wrap-turn", completed: true, status: "completed", terminalRevision: 1,
      answer: "[Лог](REVIEW.log) · [CHECKS.log](CHECKS.log) · [Средняя строка](medium.log) · [Диапазон](source.log:57-58) · [Пустая строка](source.log:58) · [Диапазон с пустой первой строкой](source.log:58-59) · [Markdown](notes.md)" }],
    start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "file-wrap" };
  const firstWrite = Promise.withResolvers();
  const releaseWrite = Promise.withResolvers();
  const writes = [];
  const secret = "w".repeat(43);
  const server = new MiniAppServer({ port: 0, journalDatabase: journal(), health: readyHealth(), localAccessSecret: secret,
    controlHandler: async ({ action, params }) => {
      if (action === "update-setting") {
        assert.deepEqual({ name: params.name, stream: params.streamId }, { name: "textPreviewWordWrap", stream: undefined });
        writes.push(params.value);
        if (writes.length === 1) {
          firstWrite.resolve();
          await releaseWrite.promise;
        }
        initial.settings.textPreviewWordWrap = params.value;
        return { ...initial, setting: { name: params.name, value: String(params.value), changed: true } };
      }
      if (action === "task-history") return history;
      if (action === "open-task") return { history, snapshot: initial };
      if (action === "runtime-health") return { ok: true, ready: true };
      return initial;
    } });
  let browser;
  try {
    const { url } = await server.start();
    browser = await launchBrowser();
    const errors = [];
    async function openChat(width) {
      const context = await browser.newContext({ viewport: { width, height: 760 } });
      await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(url).origin });
      assert.equal((await context.request.post(`${url}api/local-session`, {
        headers: { Authorization: `local ${secret}` }, data: {},
      })).status(), 200);
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      page.on("pageerror", error => errors.push(error.message));
      await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
      await page.goto(`${url}#/chat/codex/thread-a`);
      return { page, context };
    }
    let client = await openChat(1680);
    const dialog = () => client.page.locator("[data-attachment-viewer]");
    const panel = () => dialog().locator("[data-attachment-viewer-document]");
    const wrap = () => dialog().getByRole("button", { name: "Переносить по словам" });
    const open = async name => {
      await client.page.getByRole("link", { name, exact: true }).click();
      await panel().waitFor();
    };
    const close = () => dialog().getByRole("button", { name: "Вернуться в чат" }).click();
    const horizontalOverflow = () => panel().evaluate(node => node.scrollWidth > node.clientWidth);
    const bounds = () => panel().evaluate(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    });
    async function toggleWrap() {
      const saved = client.page.waitForResponse(response =>
        response.url().endsWith("/api/control") && response.request().postDataJSON()?.action === "update-setting");
      await wrap().click();
      assert.equal((await saved).ok(), true);
    }
    const readingLineTop = focus => panel().evaluate((view, focusLine) => {
      const source = view.querySelector("pre");
      const marker = "Следующее событие 5\n";
      const text = [...source.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.data.includes(marker));
      const offset = text.data.indexOf(marker);
      const glyph = document.createRange();
      glyph.setStart(text, offset);
      glyph.setEnd(text, offset + 1);
      const viewTop = view.getBoundingClientRect().top;
      if (focusLine) view.scrollTop += glyph.getBoundingClientRect().top - viewTop - 5;
      return glyph.getBoundingClientRect().top - viewTop;
    }, focus);
    async function checkCopy(expected) {
      await panel().locator("pre").evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      });
      await client.page.keyboard.press("Control+c");
      const copied = await client.page.evaluate(() => navigator.clipboard.readText());
      assert.equal(copied.replace(/\r\n/gu, "\n"), expected.replace(/\r\n/gu, "\n"));
      await client.page.evaluate(() => getSelection().removeAllRanges());
    }
    async function checkRange(wrapped, blank = false) {
      const mark = panel().locator("pre > mark");
      assert.equal(await mark.textContent(), blank ? "" : sourceLines.slice(56, 58).join("\n"));
      const layout = await mark.evaluate(node => {
        const source = node.parentElement;
        const view = source.parentElement.getBoundingClientRect();
        const band = getComputedStyle(source, "::before");
        const top = source.getBoundingClientRect().top + source.clientTop + parseFloat(band.top);
        const height = parseFloat(band.blockSize);
        const bounds = node.getBoundingClientRect();
        const lastCharacter = node.textContent.trimEnd().length;
        const lastGlyph = document.createRange();
        if (lastCharacter) {
          lastGlyph.setStart(node.firstChild, lastCharacter - 1);
          lastGlyph.setEnd(node.firstChild, lastCharacter);
        }
        return { top, height, markTop: bounds.top, markBottom: bounds.bottom, viewTop: view.top, viewBottom: view.bottom,
          lastGlyphBottom: lastGlyph.getBoundingClientRect().bottom };
      });
      assert.ok(layout.top >= layout.viewTop && layout.top < layout.viewBottom, JSON.stringify(layout));
      assert.ok(layout.markTop >= layout.top && layout.markBottom <= layout.top + layout.height, JSON.stringify(layout));
      if (!blank) assert.equal(layout.height > 40, wrapped, JSON.stringify(layout));
      else assert.equal(layout.height, 20);
      if (!blank) assert.ok(layout.top + layout.height - layout.lastGlyphBottom >= 20,
        `the final blank row stays highlighted: ${JSON.stringify(layout)}`);
      await checkCopy(source);
    }

    await open("Лог");
    assert.equal(await wrap().textContent(), "≡↵");
    assert.equal(await horizontalOverflow(), true);
    await checkCopy(log);
    await wrap().click();
    await firstWrite.promise;
    assert.equal(await wrap().textContent(), "≡");
    assert.equal(await horizontalOverflow(), false);
    await checkCopy(log);
    releaseWrite.resolve();
    await close();
    await open("Диапазон");
    await checkRange(true);
    if (process.env.AGENT_HUB_WRAP_SCREENSHOT) {
      await client.page.screenshot({ path: process.env.AGENT_HUB_WRAP_SCREENSHOT });
    }
    await client.page.evaluate(() => {
      const open = window.open;
      window.open = url => {
        window.fixtureWrapEditorUrl = url;
        window.open = open;
      };
    });
    await dialog().getByRole("button", { name: "Открыть файл", exact: true }).click();
    assert.match(decodeURI(await client.page.evaluate(() => window.fixtureWrapEditorUrl)), /^vscode:\/\/file\/.*source\.log:57$/u);
    const download = client.page.waitForEvent("download");
    await dialog().getByRole("button", { name: "Скачать", exact: true }).click();
    assert.deepEqual(await readFile(await (await download).path()), Buffer.from(source));
    await close();
    await open("Пустая строка");
    await checkRange(true, true);
    await close();
    await open("Диапазон с пустой первой строкой");
    const leadingBlank = panel().locator("pre > mark");
    assert.equal(await leadingBlank.textContent(), sourceLines.slice(57, 59).join("\n"));
    const layout = await leadingBlank.evaluate(node => {
      const source = node.parentElement;
      const view = source.parentElement;
      const band = getComputedStyle(source, "::before");
      const top = source.getBoundingClientRect().top + source.clientTop + parseFloat(band.top);
      const height = parseFloat(band.blockSize);
      const [blankRow, textRow] = node.getClientRects();
      const lineHeight = parseFloat(getComputedStyle(source).lineHeight);
      return { top, height, lineHeight, blankTop: blankRow.top, textBottom: textRow.bottom,
        anchor: view.getBoundingClientRect().top + view.clientHeight / 3 };
    });
    assert.equal(layout.height, 2 * layout.lineHeight, JSON.stringify(layout));
    assert.ok(layout.top <= layout.blankTop && layout.textBottom <= layout.top + layout.height, JSON.stringify(layout));
    assert.ok(Math.abs(layout.top - layout.anchor) < 2, JSON.stringify(layout));
    await checkCopy(source);
    if (process.env.AGENT_HUB_WRAP_LEADING_BLANK_SCREENSHOT) {
      await client.page.screenshot({ path: process.env.AGENT_HUB_WRAP_LEADING_BLANK_SCREENSHOT });
    }
    await close();
    await open("CHECKS.log");
    const shortWrapped = await bounds();
    await toggleWrap();
    const shortUnwrapped = await bounds();
    await toggleWrap();
    const shortWrappedAgain = await bounds();
    if (process.env.AGENT_HUB_WRAP_COMPACT_SCREENSHOT) {
      await client.page.screenshot({ path: process.env.AGENT_HUB_WRAP_COMPACT_SCREENSHOT });
    }
    await close();
    await open("Средняя строка");
    const mediumWrapped = await bounds();
    await client.page.setViewportSize({ width: 1180, height: 760 });
    const mediumResized = await bounds();
    await client.page.setViewportSize({ width: 1680, height: 760 });
    const mediumRestored = await bounds();
    await toggleWrap();
    const mediumUnwrapped = await bounds();
    await close();
    await open("Диапазон");
    const longUnwrapped = await bounds();
    const readingBefore = await readingLineTop(true);
    await toggleWrap();
    const longWrapped = await bounds();
    const readingWrapped = await readingLineTop(false);
    await toggleWrap();
    const longUnwrappedAgain = await bounds();
    const readingUnwrapped = await readingLineTop(false);
    await toggleWrap();
    const geometry = { shortWrapped, shortUnwrapped, shortWrappedAgain, mediumWrapped, mediumResized, mediumRestored, mediumUnwrapped,
      longUnwrapped, longWrapped, longUnwrappedAgain, readingBefore, readingWrapped, readingUnwrapped };
    t.diagnostic(JSON.stringify(geometry));
    assert.ok(shortWrapped.width < 1680 * 0.8, "short wrapped logs stay compact");
    assert.deepEqual(shortUnwrapped, shortWrapped, "the panel does not move when wrapping a short log");
    assert.deepEqual(shortWrappedAgain, shortWrapped);
    assert.ok(mediumWrapped.width > shortWrapped.width && longWrapped.width > mediumWrapped.width,
      "the panel grows only as needed, up to the available width");
    assert.ok(longWrapped.x >= 0 && longWrapped.x + longWrapped.width <= 1680);
    assert.ok(mediumResized.width < mediumWrapped.width && mediumResized.x >= 0
      && mediumResized.x + mediumResized.width <= 1180);
    assert.deepEqual(mediumWrapped, mediumRestored);
    assert.deepEqual(mediumWrapped, mediumUnwrapped);
    assert.deepEqual(longWrapped, longUnwrapped);
    assert.deepEqual(longUnwrappedAgain, longUnwrapped);
    assert.ok(Math.abs(readingBefore - 5) < 2 && Math.abs(readingWrapped - readingBefore) < 2
      && Math.abs(readingUnwrapped - readingBefore) < 2, "the same original line stays at the same place");
    await client.context.close();

    client = await openChat(460);
    await open("Диапазон");
    assert.equal(await wrap().getAttribute("aria-pressed"), "true");
    assert.equal(await horizontalOverflow(), false);
    await checkRange(true);
    await toggleWrap();
    assert.equal(await wrap().textContent(), "≡↵");
    assert.equal(await horizontalOverflow(), true);
    await checkRange(false);
    await close();
    await open("Markdown");
    await panel().getByRole("heading", { name: "Обычный Markdown" }).waitFor();
    assert.equal(await wrap().count(), 0);
    assert.deepEqual(writes, [true, false, true, false, true, false, true, false]);
    assert.deepEqual(errors, []);
  } finally {
    releaseWrite.resolve();
    await browser?.close();
    await server.close();
  }
});

test("a saved text wrap choice survives snapshots requested before its acknowledgement", { timeout: 35_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-preview-wrap-ack-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "CHECKS.log"), `${"long preview entry ".repeat(15)}\nDone`);
  let current = snapshot();
  Object.assign(current.tasks[0], { projectRoot: root, sessionCwd: root });
  const history = { provider: "codex", threadId: "thread-a", streamId: "stream-a",
    items: [{ id: "wrap-ack", completed: true, status: "completed", terminalRevision: 1, answer: "[CHECKS.log](CHECKS.log)" }],
    start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "wrap-ack" };
  const withVersion = (version, value) => ({ ...current, version, settings: { ...current.settings, textPreviewWordWrap: value } });
  const gates = new Map();
  const releases = [];
  function hold(action) {
    assert.equal(gates.has(action), false);
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    gates.set(action, { started, response });
    releases.push(response.resolve);
    return { entered: started.promise, release: response.resolve };
  }
  const writes = [];
  const secret = "j".repeat(43);
  const server = new MiniAppServer({ port: 0, journalDatabase: journal(), health: readyHealth(), localAccessSecret: secret,
    controlHandler: async ({ action, params }) => {
      const gate = gates.get(action);
      if (gate) gates.delete(action);
      gate?.started.resolve(params);
      if (action === "snapshot") return gate ? await gate.response.promise : current;
      if (action === "update-setting") {
        assert.equal(params.name, "textPreviewWordWrap");
        writes.push(params.value);
        const refusal = await gate?.response.promise;
        if (refusal) throw new Error(refusal);
        current = withVersion(`saved-wrap-${writes.length}`, params.value);
        return { ...current, setting: { name: params.name, value: String(params.value), changed: true } };
      }
      if (action === "task-history") return history;
      if (action === "open-task") return { history, snapshot: current };
      if (action === "runtime-health") return { ok: true, ready: true };
      return current;
    } });
  let browser;
  try {
    const { url } = await server.start();
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 820, height: 760 } });
    assert.equal((await context.request.post(`${url}api/local-session`, {
      headers: { Authorization: `local ${secret}` }, data: {},
    })).status(), 200);
    const button = page => page.getByRole("button", { name: "Переносить по словам" });
    const panel = page => page.locator("[data-attachment-viewer-document]");
    async function openPreview(page) {
      await page.getByRole("link", { name: "CHECKS.log", exact: true }).click();
      await panel(page).waitFor();
    }
    async function openChat() {
      const page = await context.newPage();
      await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
      await page.clock.install();
      await page.goto(`${url}#/chat/codex/thread-a`);
      await openPreview(page);
      return page;
    }
    const page = await openChat();
    const painted = async () => {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      return {
        pressed: await button(page).getAttribute("aria-pressed") === "true",
        wraps: await panel(page).evaluate(view => view.scrollWidth <= view.clientWidth),
      };
    };
    const snapshotReply = () => page.waitForResponse(response => new URL(response.url()).pathname === "/api/snapshot");
    const awaitWrite = () => page.waitForResponse(response =>
      response.url().endsWith("/api/control") && response.request().postDataJSON()?.action === "update-setting");
    const off = { pressed: false, wraps: false };
    const on = { pressed: true, wraps: true };
    assert.deepEqual(await painted(), off);

    const firstWrite = hold("update-setting");
    await button(page).click();
    assert.equal((await firstWrite.entered).value, true);
    const clicked = await painted();
    const firstPoll = hold("snapshot");
    await page.clock.fastForward(5_500);
    await firstPoll.entered;
    const firstReply = snapshotReply();
    firstPoll.release(withVersion("old-poll-applied", false));
    await firstReply;
    const between = await painted();
    const oldPoll = hold("snapshot");
    await page.clock.fastForward(5_500);
    assert.equal((await oldPoll.entered).knownVersion, "old-poll-applied");
    const writeReply = awaitWrite();
    firstWrite.release();
    assert.equal((await writeReply).ok(), true);
    const acknowledged = await painted();
    const catchUp = hold("snapshot");
    const staleReply = snapshotReply();
    oldPoll.release(withVersion("old-poll-delayed", false));
    assert.equal((await (await staleReply).json()).settings.textPreviewWordWrap, false);
    const readbackVersion = (await catchUp.entered).knownVersion;
    const afterStale = await painted();
    const currentReply = snapshotReply();
    catchUp.release(current);
    await currentReply;
    const afterCurrent = await painted();
    t.diagnostic(JSON.stringify({ clicked, between, acknowledged, afterStale, afterCurrent, readbackVersion }));
    assert.deepEqual([clicked, between, acknowledged, afterStale, afterCurrent], [on, on, on, on, on]);
    assert.equal(readbackVersion, "", "an exact write acknowledgement invalidates the old snapshot version");

    const rapidWrite = hold("update-setting");
    await button(page).click();
    assert.equal((await rapidWrite.entered).value, false);
    assert.deepEqual(await painted(), off);
    await button(page).click();
    assert.deepEqual(await painted(), on);
    const rapidAck = page.waitForResponse(response => response.url().endsWith("/api/control")
      && response.request().postDataJSON()?.action === "update-setting"
      && response.request().postDataJSON().params.value === true);
    const latestWrite = hold("update-setting");
    rapidWrite.release();
    assert.equal((await latestWrite.entered).value, true);
    assert.deepEqual(await painted(), on);
    latestWrite.release();
    assert.equal((await rapidAck).ok(), true);
    assert.deepEqual(await painted(), on);
    assert.deepEqual(writes, [true, false, true]);
    await page.getByRole("button", { name: "Вернуться в чат" }).click();
    await openPreview(page);
    assert.deepEqual(await painted(), on);

    const secondWindow = await openChat();
    assert.equal(await button(secondWindow).getAttribute("aria-pressed"), "true");
    const externalWrite = secondWindow.waitForResponse(response => response.url().endsWith("/api/control")
      && response.request().postDataJSON()?.action === "update-setting");
    await button(secondWindow).click();
    assert.equal((await externalWrite).ok(), true);
    await secondWindow.close();
    const externalPoll = snapshotReply();
    await page.clock.fastForward(5_500);
    await externalPoll;
    assert.deepEqual(await painted(), off);

    const denied = hold("update-setting");
    await button(page).click();
    await denied.entered;
    assert.deepEqual(await painted(), on);
    denied.release("Не удалось сохранить режим в тесте");
    await page.locator("[data-toast]").getByText("Не удалось сохранить режим в тесте").waitFor();
    assert.deepEqual(await painted(), off);
  } finally {
    for (const release of releases) release();
    await browser?.close();
    await server.close();
  }
});

test("real Edge opens images and documents in live and retained commentary", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-commentary-image-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5WQAAAAASUVORK5CYII=", "base64");
  await writeFile(path.join(root, "new.png"), png);
  await writeFile(path.join(root, "notes.md"), "# Fixture notes");
  const externalPng = "https://image-review.invalid/remote.png";
  const commentary = (id, label) => ({
    id, phase: "commentary",
    reasoning: `![Вставка](new.png) · [${label}](new.png) · [Notes](notes.md) · [Source](./Module.bsl) · [External PNG](${externalPng})`,
    activities: [],
  });
  const source = 'Сообщить("Привет");\n';
  await writeFile(path.join(root, "Module.bsl"), source);
  const initial = snapshot();
  Object.assign(initial.tasks[0], {
    projectRoot: root, sessionCwd: root, running: true,
    run: {
      turnId: "live-turn", clientUserMessageId: "live-input", prompt: "Show the new image",
      startedAt: "2026-09-04T08:00:01.000Z", operationKind: "user-turn", projectionState: "active",
      providerStart: { state: "observed", turnId: "live-turn" }, stage: "working",
      activityGroups: [commentary("live-commentary", "Live PNG")],
    },
  });
  const history = {
    provider: "codex", threadId: "thread-a", streamId: "stream-a",
    items: [{
      id: "retained-turn", completed: true, status: "completed", terminalRevision: 1,
      answer: "Retained answer", activityGroups: [commentary("retained-commentary", "Retained PNG")],
    }],
    start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "commentary-images",
  };
  const secret = "c".repeat(43);
  const server = new MiniAppServer({
    port: 0, journalDatabase: journal(), health: readyHealth(), localAccessSecret: secret,
    controlHandler: async ({ action }) => {
      if (action === "task-history") return history;
      if (action === "open-task") return { history, snapshot: initial };
      if (action === "runtime-health") return { ok: true, ready: true };
      return initial;
    },
  });
  let browser;
  try {
    const { url } = await server.start();
    browser = await launchBrowser();
    const context = await browser.newContext();
    await context.route(externalPng, route => route.fulfill({ contentType: "image/png", body: png }));
    const session = await context.request.post(`${url}api/local-session`, {
      headers: { Authorization: `local ${secret}` }, data: {},
    });
    assert.equal(session.status(), 200);
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
    await page.goto(url);
    await page.locator('[data-stream-task-id="stream-a"]').first().waitFor();
    await page.evaluate(() => window.AgentHub.selectTask("stream-a"));
    const chat = page.locator("[data-chat-pane]");
    const viewer = page.locator("[data-attachment-viewer]");
    const image = viewer.locator("img");
    const menu = page.locator('[data-resource-action="save"]');
    const retained = chat.locator("[data-chat-log] details.turn-trace");
    await retained.locator("summary").click();
    for (const [scope, label] of [[retained, "Retained PNG"], [chat.locator("[data-chat-live]"), "Live PNG"]]) {
      const link = scope.getByRole("link", { name: label, exact: true });
      const inline = scope.getByRole("link", { name: "Вставка", exact: true });
      await inline.locator("img").waitFor({ timeout: 3000 });
      await inline.click();
      await image.waitFor({ timeout: 3000 });
      assert.equal(await image.evaluate(node => node.naturalWidth), 1);
      await page.keyboard.press("Escape");
      await viewer.waitFor({ state: "hidden" });
      await link.click();
      await viewer.waitFor({ state: "visible", timeout: 3000 }).catch(async error => {
        throw new Error(`${label}: image viewer stayed closed (file menu visible: ${await menu.isVisible()})`, { cause: error });
      });
      await image.waitFor();
      assert.equal(await image.evaluate(node => node.naturalWidth), 1);
      assert.equal(await menu.isVisible(), false);
      if (process.env.AGENT_HUB_QA_SCREENSHOT_DIR) {
        await page.screenshot({ path: path.join(process.env.AGENT_HUB_QA_SCREENSHOT_DIR, `${label.replace(" ", "-")}.png`) });
      }
      await page.keyboard.press("Escape");
      await viewer.waitFor({ state: "hidden" });
      await link.click({ button: "right" });
      await menu.waitFor();
      assert.equal(await viewer.isVisible(), false);
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
      await scope.getByRole("link", { name: "Notes", exact: true }).click();
      await viewer.getByRole("heading", { name: "Fixture notes" }).waitFor();
      await page.keyboard.press("Escape");
      await viewer.waitFor({ state: "hidden" });
      await scope.getByRole("link", { name: "Source", exact: true }).click();
      assert.equal(await viewer.locator("pre").textContent(), source);
      await page.keyboard.press("Escape");
      await viewer.waitFor({ state: "hidden" });
      const [popup] = await Promise.all([
        page.waitForEvent("popup", { timeout: 3000 }),
        scope.getByRole("link", { name: "External PNG", exact: true }).click(),
      ]);
      await popup.waitForURL(externalPng);
      assert.equal(await viewer.isVisible(), false);
      await popup.close();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await server.close();
  }
});

test("VS Code follows a positioned file link through the authenticated preview route", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-vscode-source-"));
  const file = path.join(root, "Module.bsl");
  const picture = path.join(root, "comparison.png");
  await writeFile(picture, Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5WQAAAAASUVORK5CYII=", "base64"));
  const lines = Array.from({ length: 300 }, (_, index) => `Сообщить("Привет ${index + 1}");`);
  const text = lines.join("\n");
  const windows1251 = Buffer.from(text, "latin1");
  for (let offset = 0; offset < text.length; offset += 1) {
    const code = text.charCodeAt(offset);
    if (code >= 0x410 && code <= 0x44f) windows1251[offset] = code - 0x350;
  }
  await writeFile(file, windows1251);
  const secret = "v".repeat(43);
  const server = new MiniAppServer({ port: 0, journalDatabase: journal(), health: readyHealth(), localAccessSecret: secret });
  let browser;
  try {
    const { url } = await server.start();
    const { token, expiresAt } = createLocalWebviewSession(secret);
    const fixtureOrigin = "https://fixture.vscode-cdn.net";
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.context().grantPermissions(["local-network-access"], { origin: fixtureOrigin });
    page.setDefaultTimeout(5000);
    const history = {
      provider: "codex", threadId: "thread-a", streamId: "stream-a",
      items: [{ id: "source-turn", completed: true, status: "completed", terminalRevision: 1,
        messages: [{ role: "agent", phase: "final_answer", itemId: "source-answer",
          text: `[source-range](vscode://file/${encodeURI(file.replaceAll("\\", "/"))}:270-272)\n\n`
            + `<details>\n<summary>Preview</summary>\n\n![Сравнение вариантов](/${picture.replaceAll("\\", "/")} "hub-result")\n\n</details>` }] }],
      start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "source",
    };
    const diagnostics = await openFixture(page, { fixtureHistory: history, fixtureOrigin });
    await page.route(request => request.pathname === "/api/workspace-file", route => route.continue());
    await page.evaluate((session) => {
      window.fixtureFetch = window.fetch;
      const bridge = window.__agentHubVscode;
      const prior = bridge.postMessage.bind(bridge);
      bridge.postMessage = (message) => {
        if (message.type === "agenthub:session") window.dispatchEvent(new MessageEvent("message", {
          data: { type: "agenthub:session-result", id: message.id, ok: true, result: session },
        }));
        else prior(message);
      };
      window.acquireVsCodeApi = () => bridge;
    }, { baseUrl: url, token, expiresAt });
    await page.addScriptTag({ path: fileURLToPath(new URL("../../VSCodeExtension/vscode-bootstrap.js", import.meta.url)) });
    assert.equal(await page.evaluate(() => window.__agentHubDirectTransport.available()), true);
    await page.evaluate(() => {
      const previewFetch = window.fetch;
      window.fetch = (input, init) => String(input).startsWith("/api/workspace-file?")
        ? previewFetch(input, init) : window.fixtureFetch(input, init);
    });
    const link = page.getByRole("link", { name: "source-range", exact: true });
    await link.waitFor();
    await page.locator(".msg-body summary").filter({ hasText: "Preview" }).click();
    const inline = page.getByRole("img", { name: "Сравнение вариантов", exact: true });
    await inline.waitFor();
    assert.equal(await inline.evaluate(node => node.naturalWidth), 1);
    const [response] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === "/api/workspace-file"),
      link.click(),
    ]).catch(async error => {
      const viewer = await page.locator("[data-attachment-viewer]").innerText();
      throw new Error([...diagnostics, viewer].join("\n"), { cause: error });
    });
    assert.equal(response.status(), 200);
    assert.equal(new URL(response.url()).searchParams.get("path"), file.replaceAll("\\", "/"));
    assert.equal(response.headers()["access-control-allow-origin"], fixtureOrigin);
    const highlight = page.locator("[data-attachment-viewer-document] pre > mark");
    await highlight.waitFor();
    assert.equal(await highlight.textContent(), lines.slice(269, 272).join("\n"));
    assert.ok(await highlight.evaluate(node => {
      const container = node.closest("[data-attachment-viewer-document]");
      const top = node.getBoundingClientRect().top;
      const view = container.getBoundingClientRect();
      return container.scrollTop > 0 && top >= view.top && top < view.bottom;
    }));
    assert.deepEqual(diagnostics, []);
  } finally { await browser?.close(); await server.close(); await rm(root, { recursive: true, force: true }); }
});

test("VS Code previews ID-only DOCX and text attachments with web components disabled", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-vscode-preview-"));
  const nativeBridge = new AgentHubBridge({ runtimeRoot: root });
  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const id = "exact-report.docx";
    const textId = "exact-source.bsl";
    const source = 'Сообщить("Привет");\n';
    await mkdir(nativeBridge.attachmentDirectory());
    await Promise.all([
      writeFile(path.join(nativeBridge.attachmentDirectory(), id), docxFixture()),
      writeFile(path.join(nativeBridge.attachmentDirectory(), textId),
        Buffer.from("d1eeeee1f9e8f2fc2822cff0e8e2e5f222293b0a", "hex")),
    ]);
    const reads = [];
    await page.exposeFunction("__readVscodePreview", async (message) => {
      reads.push(new URL(message.path, "https://fixture.test").searchParams.get("id"));
      return webviewHttpMessages(message.id, await nativeBridge.http(message), 128);
    });
    const diagnostics = await openFixture(page, {
      fixtureHistory: {
        provider: "codex", threadId: "thread-a", streamId: "stream-a",
        items: [{ id: "document-turn", completed: true, status: "completed", terminalRevision: 1,
          messages: [{ role: "agent", phase: "final_answer", itemId: "document-answer", text: "Report",
            attachments: [{ id, name: "report.docx" },
              { id: textId, name: "source.bsl", type: "text/plain" }] }] }],
        start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "document",
      },
    });
    await page.evaluate(() => {
      const bridge = window.__agentHubVscode;
      const prior = bridge.postMessage.bind(bridge);
      const receive = (data) => window.dispatchEvent(new MessageEvent("message", { data }));
      window.documentBridgeCalls = [];
      bridge.postMessage = (message) => {
        if (message.type === "agenthub:session") {
          const result = window.documentDirectSession;
          receive({ type: "agenthub:session-result", id: message.id, ok: Boolean(result), result });
        } else if (message.type === "agenthub:http" && message.path.startsWith("/api/attachment-preview?")) {
          void window.__readVscodePreview(message).then(parts => parts.forEach(receive));
        } else if (message.action === "resolve-attachment" || message.action === "open-attachment") {
          window.documentBridgeCalls.push([message.action, message.params.id]);
          receive({ type: "agenthub:control-result", id: message.id, ok: true,
            result: message.action === "resolve-attachment"
              ? { id: message.params.id, url: "https://file+.vscode-resource.vscode-cdn.net/fixture/attachments/exact-report.docx" }
              : { completed: true } });
        } else prior(message);
      };
      window.acquireVsCodeApi = () => bridge;
      const csp = document.createElement("meta");
      csp.httpEquiv = "Content-Security-Policy";
      csp.content = "connect-src 'self' http://127.0.0.1:* http://localhost:*";
      document.head.append(csp);
    });
    await page.addScriptTag({ path: fileURLToPath(new URL("../../VSCodeExtension/vscode-bootstrap.js", import.meta.url)) });
    assert.equal(await page.evaluate(() => window.__agentHubDirectTransport.available()), false);
    const attachment = page.getByRole("button", { name: "Открыть report.docx" });
    await attachment.waitFor();
    assert.deepEqual(reads, []);
    await attachment.click();
    const viewer = page.locator("[data-attachment-viewer]");
    await viewer.getByRole("heading", { name: "Документ Word" }).waitFor().catch(async error => {
      throw new Error(await viewer.textContent(), { cause: error });
    });
    assert.equal(await viewer.locator("strong").textContent(), "Жирный текст");
    assert.deepEqual(await page.evaluate(() => window.documentBridgeCalls), []);
    assert.deepEqual(reads, [id]);
    await viewer.getByRole("button", { name: "Открыть файл", exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.documentBridgeCalls), [["open-attachment", id]]);
    await viewer.locator("[data-attachment-viewer-close]").click();
    await page.getByRole("button", { name: "Открыть source.bsl" }).click();
    assert.equal(await viewer.locator("pre").textContent(), source);
    assert.deepEqual(reads, [id, textId]);
    await viewer.locator("[data-attachment-viewer-close]").click();
    assert.equal(await page.evaluate(() => {
      window.documentDirectSession = {
        baseUrl: "http://127.0.0.1:8787", token: "fixture", expiresAt: Date.now() + 60_000,
      };
      return window.__agentHubDirectTransport.available();
    }), true);
    await attachment.click();
    await viewer.getByRole("heading", { name: "Документ Word" }).waitFor();
    assert.deepEqual(reads, [id, textId, id]);
    assert.deepEqual(await page.evaluate(() => window.documentBridgeCalls), [["open-attachment", id]]);
    assert.deepEqual(diagnostics, []);
  } finally {
    await browser?.close();
    nativeBridge.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a trusted browser previews historical workspace files from the Hub domain with its HttpOnly cookie", { timeout: 45_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-domain-image-ui-"));
  const host = "hub-preview.test";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5WQAAAAASUVORK5CYII=", "base64");
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="6"><rect width="8" height="6" fill="red"/><script>document.documentElement.dataset.executed = "true"</script></svg>';
  const imagePath = path.join(root, "phased-output-live.png");
  const vectorPath = path.join(root, "Vector.SVG");
  const textPath = path.join(root, "Module.bsl");
  const source = 'Сообщить("Привет с сервера");\n';
  const deviceStore = new TrustedDeviceStore({ filePath: path.join(root, "devices.json") });
  const initial = snapshot();
  const history = { provider: "codex", threadId: "thread-a", streamId: "stream-a",
    items: [{ id: "image-link-turn", completed: true, status: "completed", terminalRevision: 1,
      answer: `![В чате](<${imagePath.replaceAll("\\", "/")}> "hub-result")\n\n[Past PNG](<${imagePath.replaceAll("\\", "/")}>)\n\n[Past SVG](<${vectorPath.replaceAll("\\", "/")}>)\n\n[Past BSL](<${textPath.replaceAll("\\", "/")}>)` }],
    start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "domain-image-link" };
  const server = new MiniAppServer({ port: 0, journalDatabase: journal(), health: readyHealth(), deviceStore, localAccessSecret: "m".repeat(43),
    controlHandler: async ({ action }) => {
      if (action === "task-history") return history;
      if (action === "open-task") return { history, snapshot: initial };
      if (action === "runtime-health") return { ok: true, ready: true };
      return initial;
    } });
  let browser, proxy;
  const imageRequests = [];
  try {
    const config = path.join(root, "openssl.cnf");
    const key = path.join(root, "key.pem"), cert = path.join(root, "cert.pem");
    await Promise.all([writeFile(imagePath, png), writeFile(vectorPath, svg), writeFile(textPath, source),
      writeFile(config, "[req]\ndistinguished_name=dn\n[dn]\n"), deviceStore.load()]);
    await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-config", config,
      "-keyout", key, "-out", cert, "-days", "1", "-subj", `/CN=${host}`,
      "-addext", `subjectAltName=DNS:${host}`], { windowsHide: true });
    const { url } = await server.start();
    proxy = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, (incoming, outgoing) => {
      const target = new URL(incoming.url, url);
      if (target.searchParams.get("preview") === "image") {
        imageRequests.push({ authorization: incoming.headers.authorization ?? null, dest: incoming.headers["sec-fetch-dest"] });
      }
      const upstream = request(target, { method: incoming.method, headers: {
        ...incoming.headers, "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https",
      } }, result => {
        outgoing.writeHead(result.statusCode, result.headers);
        result.pipe(outgoing);
      });
      outgoing.on("close", () => upstream.destroy());
      upstream.on("error", () => outgoing.destroy());
      incoming.pipe(upstream);
    });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const origin = `https://${host}:${proxy.address().port}`;
    const { chromium } = await import(process.env.AGENT_HUB_TEST_PLAYWRIGHT_MODULE
      ? pathToFileURL(process.env.AGENT_HUB_TEST_PLAYWRIGHT_MODULE).href : "playwright-core");
    browser = await launchTestChromium(chromium, { headless: true,
      args: [`--host-resolver-rules=MAP ${host} 127.0.0.1`, "--no-proxy-server"] });
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
    const pairing = await deviceStore.createPairing("42");
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin);
    await page.locator("[data-browser-auth-name]").fill("Fixture browser");
    const signedIn = page.waitForResponse(response => new URL(response.url()).pathname === "/api/device/session");
    await page.locator("[data-browser-auth-code]").fill(pairing.code);
    assert.equal((await signedIn).status(), 200);
    const cookie = (await context.cookies(origin)).find(entry => entry.name === "agent_hub_device");
    assert.ok(cookie?.httpOnly && cookie.secure && cookie.sameSite === "Strict");
    await page.waitForFunction(() => Boolean(document.querySelector('[data-stream-task-id="stream-a"]')));
    await page.evaluate(() => window.AgentHub.selectTask("stream-a"));
    assert.equal(new URL(page.url()).origin, origin);
    assert.equal(await page.evaluate(() => document.cookie.includes("agent_hub_device")), false);

    const viewer = page.locator("[data-attachment-viewer]");
    const image = viewer.locator("img");
    // The test fails at the old viewer error immediately, even when the
    // client stops the action before it sends an image request.
    const clickImage = (caption) => page.getByRole("link", { name: caption, exact: true }).click();
    const openImage = async (caption, width) => {
      await clickImage(caption);
      await page.waitForFunction(() => {
        const viewer = document.querySelector("[data-attachment-viewer]");
        return viewer?.querySelector("img")?.naturalWidth > 0
          || viewer?.querySelector("[data-attachment-viewer-loading].is-error");
      }, null, { timeout: 5000 });
      assert.equal(await image.evaluate(node => node.naturalWidth), width, await viewer.textContent());
    };
    const inline = page.getByRole("img", { name: "В чате", exact: true });
    await inline.waitFor({ timeout: 5000 });
    assert.equal(await inline.evaluate(node => node.naturalWidth), 1);
    assert.equal(new URL(await inline.getAttribute("src"), origin).origin, origin);
    assert.ok(imageRequests.some(entry => entry.dest === "empty" && entry.authorization === null));
    await openImage("Past PNG", 1);
    const previewUrl = await image.evaluate(node => node.src);
    assert.equal(new URL(previewUrl).origin, origin);
    assert.equal(await page.locator('[data-resource-action="save"]').isVisible(), false);
    if (process.env.AGENT_HUB_DOMAIN_PREVIEW_SCREENSHOT) {
      await page.screenshot({ path: process.env.AGENT_HUB_DOMAIN_PREVIEW_SCREENSHOT });
    }
    await page.keyboard.press("Escape");
    await openImage("Past SVG", 8);
    const vectorUrl = await image.evaluate(node => node.src);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.executed), undefined);
    await page.keyboard.press("Escape");
    const documentRequest = page.waitForResponse(response => new URL(response.url()).searchParams.get("preview") === "document");
    await page.getByRole("link", { name: "Past BSL", exact: true }).click();
    const documentResponse = await documentRequest;
    assert.equal(documentResponse.status(), 200);
    assert.equal(documentResponse.request().headers().authorization, undefined);
    assert.equal(await viewer.locator("pre").textContent(), source);
    await page.keyboard.press("Escape");
    const svgHeaders = await page.evaluate(async url => {
      const response = await fetch(url, { method: "HEAD" });
      return [response.status, response.headers.get("content-security-policy"), response.headers.get("content-disposition")];
    }, vectorUrl);
    assert.equal(svgHeaders[0], 200);
    assert.match(svgHeaders[1], /^sandbox; default-src 'none'/u);
    assert.match(svgHeaders[2], /^attachment;/u);
    const navigationDownload = page.waitForEvent("download");
    await assert.rejects(page.goto(vectorUrl), /download|ERR_ABORTED/iu);
    assert.equal(await readFile(await (await navigationDownload).path(), "utf8"), svg);
    assert.equal(new URL(page.url()).origin, origin);
    const denied = async (status) => {
      const requested = page.waitForResponse(response => response.url() === previewUrl);
      await clickImage("Past PNG");
      assert.equal((await requested).status(), status);
      await viewer.locator("[data-attachment-viewer-loading].is-error").waitFor();
      assert.equal(await image.isVisible(), false);
      await page.keyboard.press("Escape");
    };
    const { devices: [device] } = await deviceStore.list("42");
    await deviceStore.revoke("42", device.id);
    await denied(403);
    await context.clearCookies({ name: "agent_hub_device" });
    await denied(401);
    assert.deepEqual(imageRequests.filter(entry => entry.dest === "image").map(entry => entry.authorization), [null, null, null, null]);
    assert.deepEqual(errors, []);
    t.diagnostic("Edge rendered historical PNG and SVG over HTTPS with the real device-session cookie; revoked/missing cookie gave 403/401.");
  } finally {
    await browser?.close();
    await server.close();
    if (proxy?.listening) await new Promise(resolve => proxy.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("Android file-link save uses the HttpOnly device session and delivers the exact PNG to the existing save port", { timeout: 40_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-android-file-ui-"));
  const target = path.join(root, "Камень вне проекта.png");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5WQAAAAASUVORK5CYII=", "base64");
  let now = Date.now();
  const deviceStore = new TrustedDeviceStore({ filePath: path.join(root, "devices.json"), now: () => now });
  const initial = snapshot();
  const history = { provider: "codex", threadId: "thread-a", streamId: "stream-a",
    items: [{ id: "file-link-turn", completed: true, status: "completed", terminalRevision: 1,
      answer: `[PNG](<${target.replaceAll("\\", "/")}>)` }],
    start: 0, end: 1, total: 1, messageTotal: 1, nextBefore: null, version: "android-file-link" };
  const server = new MiniAppServer({ port: 0, journalDatabase: journal(), health: readyHealth(), deviceStore, localAccessSecret: "m".repeat(43),
    controlHandler: async ({ action }) => {
      if (action === "task-history") return history;
      if (action === "open-task") return { history, snapshot: initial };
      if (action === "runtime-health") return { ok: true, ready: true };
      return initial;
    } });
  let browser;
  try {
    await writeFile(target, png);
    await deviceStore.load();
    const { url } = await server.start();
    const origin = new URL(url).origin;
    const keys = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const pairing = await deviceStore.createPairing("42");
    const { device } = await deviceStore.pair({ code: pairing.code, name: "Fixture phone", platform: "Android",
      publicKey: Buffer.from(await webcrypto.subtle.exportKey("spki", keys.publicKey)).toString("base64url") });
    const challenge = await deviceStore.createChallenge({ deviceId: device.id, origin });
    const message = deviceSessionMessage({ ...challenge, origin, deviceId: device.id });
    const signature = Buffer.from(await webcrypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, keys.privateKey, Buffer.from(message),
    )).toString("base64url");
    const session = await deviceStore.createSession({ deviceId: device.id, challengeId: challenge.challengeId, signature });
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    // Model Android's existing injection points; all HTML, API requests,
    // session resolution, ticket consumption and file bytes are real.
    await context.addCookies([{ name: "agent_hub_device", value: session.token, url, httpOnly: true, secure: true, sameSite: "Strict" }]);
    const saved = [], responses = [];
    await context.exposeBinding("recordAndroidSave", (_source, name, data) => {
      const comma = data.indexOf(",");
      saved.push({ name, media: data.slice(0, comma), bytes: Buffer.from(data.slice(comma + 1), "base64") });
    });
    await context.addInitScript(deviceId => {
      window.AgentHubAndroid = {
        getDeviceId: () => deviceId,
        saveDataUrl: (name, data) => {
          void window.recordAndroidSave(name, data).then(() => { window.androidSaveCompleted = true; });
        },
      };
    }, device.id);
    const page = await context.newPage();
    page.on("response", response => {
      const pathname = new URL(response.url()).pathname;
      if (pathname.startsWith("/api/workspace-file")) {
        responses.push({ pathname, method: response.request().method(), status: response.status() });
      }
    });
    await page.route("https://telegram.org/**", route => route.fulfill({ body: "" }));
    await page.goto(url, { waitUntil: "load" });
    await page.waitForFunction(() => Boolean(document.querySelector('[data-stream-task-id="stream-a"]')));
    await page.evaluate(() => window.AgentHub.selectTask("stream-a"));
    const link = page.getByRole("link", { name: "PNG", exact: true });
    assert.deepEqual(await page.evaluate(() => ({
      scriptSeesCookie: document.cookie.includes("agent_hub_device"),
      browserPaired: Boolean(window.AgentHubBrowserDevice?.isPaired()),
    })), { scriptSeesCookie: false, browserPaired: false });

    const save = async () => {
      await link.click({ button: "right" });
      await page.locator('[data-resource-action="save"]').click();
    };
    await save();
    // Published RED fails here with the actual wrong "сначала сопряги"
    // message and zero HTTP requests. On success wait for the native port.
    await page.waitForFunction(() => document.querySelector("[data-toast]")?.textContent.includes("сначала сопряги")
      || window.androidSaveCompleted === true, null, { timeout: 5000 });
    const toast = page.locator("[data-toast]");
    assert.doesNotMatch(await toast.textContent(), /сначала сопряги/u);
    assert.deepEqual(saved, [{ name: path.basename(target), media: "data:image/png;base64", bytes: png }], await toast.textContent());
    assert.deepEqual(responses.map(({ method, status }) => [method, status]), [["POST", 200], ["GET", 200]]);
    const replay = await context.request.get(new URL(responses[1].pathname, url).href);
    assert.equal(replay.status(), 404);

    now = session.expiresAt + 1;
    for (const status of [403, 401]) {
      if (status === 401) await context.clearCookies({ name: "agent_hub_device" });
      const denied = page.waitForResponse(response => response.url().endsWith("/api/workspace-file/transfer-ticket"));
      await save();
      assert.equal((await denied).status(), status);
      assert.equal(saved.length, 1);
    }
    assert.deepEqual(responses.map(({ method, status }) => [method, status]), [
      ["POST", 200], ["GET", 200], ["POST", 403], ["POST", 401],
    ]);
  } finally { await browser?.close(); await server.close(); await rm(root, { recursive: true, force: true }); }
});
