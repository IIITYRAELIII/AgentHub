import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pdfFixture } from "../../fixtures/document-fixtures.mjs";
import { createOpenCodeProvider } from "../../../src/providers/opencode/opencode-provider.mjs";

const run = (id, threadId) => ({
  id, threadId, clientUserMessageId: id, projectRoot: "fixture", provider: "opencode", status: "running",
});
const nextEventLoopTurn = () => new Promise(resolve => setImmediate(resolve));
const emptyFeed = () => new Response(new ReadableStream({ start(controller) { controller.close(); } }));
const sessionInfo = route => ({ id: route.split("/")[2], directory: "fixture" });
const isSessionRead = route => /^\/session\/ses_[\w-]+$/u.test(route);

function assistant(sessionID, parentID, text, error) {
  return {
    info: {
      id: `assistant-${parentID}`, role: "assistant", sessionID, parentID,
      time: { completed: 1 }, finish: "stop", ...(error ? { error: { name: error } } : {}),
    },
    parts: [{ type: "text", text }],
  };
}

function providerFor(server, overrides = {}) {
  return createOpenCodeProvider({
    server: { assertDirectory: async directory => directory, ...server },
    creationTarget: () => ({}),
    saveState: async () => {},
    reindexRun: () => {},
    complete: async () => {},
    ...overrides,
  });
}

test("native PDF preflight refuses a damaged object graph and sends a valid scan byte for byte", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-pdf-preflight-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const broken = path.join(root, "broken.pdf");
  const scan = path.join(root, "scan.pdf");
  const bytes = pdfFixture({ scanned: true });
  await writeFile(broken, "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 999 0 R >>\nendobj\n%%EOF\n");
  await writeFile(scan, bytes);
  const posts = [];
  const connection = { lifetime: new AbortController().signal, async request(route, { method, body } = {}) {
    if (isSessionRead(route)) return sessionInfo(route);
    if (route.endsWith("?limit=1")) return [];
    if (route === "/global/event") return emptyFeed();
    assert.equal(method, "POST");
    posts.push(body);
    return Response.json(assistant(route.split("/")[2], body.messageID, "read"));
  } };
  let acceptsPdf = false;
  const provider = providerFor({ connect: () => connection, ownsConnection: value => value === connection }, {
    resolveModel: async () => ({ providerID: "openai", modelID: "fixture", label: "Fixture", acceptsPdf }),
  });
  for (const native of [false, true]) {
    acceptsPdf = native;
    await assert.rejects(provider.launchTurn(run("broken", "ses_broken"), [{ type: "localFile", path: broken }]),
      { code: "ERR_OPENCODE_DOCUMENT_READ", deliveryOutcome: "not-sent" });
    assert.equal(posts.length, 0);
  }
  await provider.launchTurn(run("native", "ses_scan"), [{ type: "localFile", path: scan }]);
  assert.deepEqual(posts[0].parts, [{
    type: "file", mime: "application/pdf", filename: "scan.pdf", url: "data:application/pdf;base64," + bytes.toString("base64"),
  }]);
  acceptsPdf = false;
  await assert.rejects(provider.launchTurn(run("fallback", "ses_fallback"), [{ type: "localFile", path: scan }]),
    { code: "ERR_OPENCODE_PDF_NO_TEXT", deliveryOutcome: "not-sent" });
  assert.equal(posts.length, 1);
});

test("recovery repeats a concurrent preflight on the new server before reserving the POST", { timeout: 5_000 }, async t => {
  const firstThread = "ses_followup";
  const secondThread = "ses_other";
  const firstRead = Promise.withResolvers();
  const secondRead = Promise.withResolvers();
  const releaseFirstRead = Promise.withResolvers();
  const startedRecovery = Promise.withResolvers();
  const releaseRecovery = Promise.withResolvers();
  const pendingOldPost = Promise.withResolvers();
  const seedComplete = Promise.withResolvers();
  void pendingOldPost.promise.catch(() => {});
  const oldLifetime = new AbortController();
  const readTimeouts = [];
  const posts = [];
  const newReads = [];
  let seeded = false;
  let reconnecting;

  t.mock.method(AbortSignal, "timeout", () => {
    const controller = new AbortController();
    readTimeouts.push(controller);
    return controller.signal;
  });

  const oldConnection = { lifetime: oldLifetime.signal, async request(route, { body, signal } = {}) {
    if (!body && isSessionRead(route)) return sessionInfo(route);
    if (route === "/global/event") return emptyFeed();
    if (route === `/session/${firstThread}/message?limit=1`) {
      if (!seeded) return [];
      firstRead.resolve();
      return releaseFirstRead.promise;
    }
    if (route === `/session/${secondThread}/message?limit=1`) {
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        secondRead.resolve();
      });
    }
    if (route === `/session/${firstThread}/message`) {
      posts.push(["old", firstThread]);
      if (seeded) return pendingOldPost.promise;
      seeded = true;
      return Response.json(assistant(firstThread, body.messageID, "", "MessageAbortedError"));
    }
    throw new Error(`Unexpected old route ${route}`);
  } };
  const replacement = { lifetime: new AbortController().signal, async request(route, { body } = {}) {
    if (!body && isSessionRead(route)) return sessionInfo(route);
    if (route === "/global/event") return emptyFeed();
    const [, , thread] = route.split("/");
    if (route.endsWith("?limit=1")) {
      newReads.push(thread);
      return [];
    }
    posts.push(["new", thread]);
    return Response.json(assistant(thread, body.messageID, thread));
  } };
  let current = oldConnection;
  const provider = providerFor({
    connect: () => reconnecting ?? current,
    ownsConnection: connection => !reconnecting && current === connection,
    reconnect(previous) {
      assert.equal(previous, oldConnection);
      reconnecting = releaseRecovery.promise.then(() => {
        oldLifetime.abort();
        pendingOldPost.reject(new Error("Old process stopped"));
        current = replacement;
        return replacement;
      }).finally(() => { reconnecting = null; });
      startedRecovery.resolve();
      return reconnecting;
    },
  }, {
    complete: async (item, terminal) => { if (item.id === "seed") seedComplete.resolve(terminal); },
  });
  await provider.launchTurn(run("seed", firstThread), "seed");
  assert.equal((await seedComplete.promise).status, "aborted");
  await nextEventLoopTurn();
  const first = provider.launchTurn(run("first", firstThread), "one");
  void first.catch(() => {});
  await firstRead.promise;
  const second = provider.launchTurn(run("second", secondThread), "two");
  const results = Promise.allSettled([first, second]);
  await secondRead.promise;

  releaseFirstRead.resolve([]);
  readTimeouts.at(-1).abort(new Error("Idle read timed out"));
  await startedRecovery.promise;
  await nextEventLoopTurn();
  const postsWhileStopping = posts.slice(1);
  releaseRecovery.resolve();

  assert.deepEqual((await results).map(item => item.status), ["fulfilled", "fulfilled"]);
  assert.deepEqual(postsWhileStopping, []);
  assert.deepEqual(newReads.sort(), [firstThread, secondThread].sort());
  assert.deepEqual(posts.map(item => item.join(":")).sort(), [
    `old:${firstThread}`, `new:${firstThread}`, `new:${secondThread}`,
  ].sort());
});

test("a failed catalog read from a replaced generation repeats only preflight", async () => {
  const thread = "ses_updated_catalog";
  const readingOldModel = Promise.withResolvers();
  const oldModel = Promise.withResolvers();
  const posts = [];
  const connection = id => ({
    id, lifetime: new AbortController().signal,
    async request(route, { body } = {}) {
      if (!body && isSessionRead(route)) return sessionInfo(route);
      if (route === "/global/event") return emptyFeed();
      if (route.endsWith("?limit=1")) return [];
      posts.push({ id, model: body.model });
      return Response.json(assistant(thread, body.messageID, "updated catalog"));
    },
  });
  const previous = connection("previous"), replacement = connection("replacement");
  let current = previous;
  const provider = providerFor({
    connect: () => current,
    ownsConnection: candidate => current === candidate,
  }, { resolveModel(candidate) {
    if (candidate === previous) {
      readingOldModel.resolve();
      return oldModel.promise;
    }
    return { providerID: "anthropic", modelID: "claude-new", label: "New Claude" };
  } });
  const launch = provider.launchTurn(run("catalog", thread), "one");
  await readingOldModel.promise;
  current = replacement;
  oldModel.reject(new Error("Old catalog server went away"));
  await launch;
  assert.deepEqual(posts, [{ id: "replacement", model: { providerID: "anthropic", modelID: "claude-new" } }]);
});

test("a session bound to another directory cannot receive a provider POST", async () => {
  const thread = "ses_other_directory";
  const connection = { lifetime: new AbortController().signal, async request(route, options) {
    assert.equal(route, `/session/${thread}`);
    assert.equal(options.directory, "fixture");
    return { id: thread, directory: "other-fixture" };
  } };
  const provider = providerFor({ connect: () => connection, ownsConnection: candidate => candidate === connection });
  await assert.rejects(provider.launchTurn(run("directory", thread), "one"), /папка сессии OpenCode не совпадает/u);
});

test("shutdown during the reserved turn's save prevents dispatch", async () => {
  const saveStarted = Promise.withResolvers();
  const releaseSave = Promise.withResolvers();
  const thread = "ses_stopping";
  let stopping = false;
  let posts = 0;
  const connection = { lifetime: new AbortController().signal, async request(route, { method, body } = {}) {
    if (!body && isSessionRead(route)) return sessionInfo(route);
    if (route.endsWith("?limit=1")) return [];
    if (route === "/global/event") return emptyFeed();
    if (method === "POST") {
      posts += 1;
      return Response.json(assistant(thread, body.messageID, "unexpected send"));
    }
    throw new Error(`Unexpected route ${route}`);
  } };
  const provider = providerFor({
    connect: () => connection,
    ownsConnection: candidate => candidate === connection && !stopping,
  }, { saveState: () => { saveStarted.resolve(); return releaseSave.promise; } });
  const launch = provider.launchTurn(run("stopping", thread), "one");
  const refused = assert.rejects(launch, /connection is stopping/iu);
  await saveStarted.promise;
  stopping = true;
  releaseSave.resolve();
  await refused;
  assert.equal(posts, 0);
});

for (const mode of ["foreign only", "exact and foreign", "exact only", "absent", "malformed page"]) {
  test(`a lost terminal reply with ${mode} reconciles only the exact assistant message`, async () => {
    const thread = "ses_expected";
    const done = [];
    let turn;
    let posts = 0;
    const connection = { lifetime: new AbortController().signal, async request(route, { method, body } = {}) {
      if (!body && isSessionRead(route)) return sessionInfo(route);
      if (route.endsWith("?limit=1")) return [];
      if (route === "/global/event") return emptyFeed();
      if (method === "POST") {
        posts += 1;
        turn = body.messageID;
        throw new Error("Lost terminal reply");
      }
      if (route.endsWith("?limit=32")) {
        const exact = assistant(thread, turn, "exact");
        const foreign = [
          assistant("ses_wrong", turn, "wrong session"),
          { ...exact, info: { ...exact.info, role: "user" } },
          assistant(thread, "different-turn", "wrong turn"),
        ];
        return ({
          "foreign only": foreign,
          "exact and foreign": [exact, ...foreign],
          "exact only": [exact],
          absent: [],
          "malformed page": {},
        })[mode];
      }
      if (route === "/session/status") return {};
      throw new Error(`Unexpected route ${route}`);
    } };
    const provider = providerFor({
      connect: () => connection,
      ownsConnection: candidate => candidate === connection,
    }, { complete: async (_run, terminal) => done.push(terminal) });
    const item = run(mode, thread);
    const launch = provider.launchTurn(item, "one");
    const hasExact = mode.startsWith("exact");
    if (hasExact) await launch;
    else await assert.rejects(launch, { deliveryOutcome: "unknown" });
    await nextEventLoopTurn();
    const activity = await provider.readTaskActivity(item);
    assert.equal(activity.state, hasExact ? "inactive" : "active");
    assert.deepEqual(done.map(item => item.answer), hasExact ? ["exact"] : []);
    if (!hasExact) {
      await assert.rejects(provider.launchTurn(run("next", thread), "next"), /already has a managed turn/iu);
    }
    assert.equal(posts, 1);
  });
}
