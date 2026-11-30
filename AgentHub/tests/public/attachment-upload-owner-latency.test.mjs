import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { createHash, randomUUID, webcrypto } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AttachmentUploadService } from "../../src/infrastructure/filesystem/attachment-upload-service.mjs";
import { CommandTraceSpanStore } from "../../src/infrastructure/persistence/command-trace-span-store.mjs";
import { MiniAppServer } from "../../src/interfaces/web/mini-app-server.mjs";
import { createLocalWebviewSession } from "../../src/interfaces/web/local-webview-session.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
function png() {
  const bytes = Buffer.alloc(2_542_625, 73);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  return bytes;
}

test("completion keeps exact hashes with bounded protocol-sized reads instead of tiny queued operations", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-upload-owner-")), reads = [];
  const service = new AttachmentUploadService({ attachmentDirectory: root,
    readStream: async function* (file, options) {
      for await (const bytes of createReadStream(file, options)) { reads.push(bytes.length); yield bytes; }
    } });
  try {
    const bytes = png(), id = randomUUID(), chunk = service.capabilities().chunkBytes;
    await service.begin("fixture", { uploadId: id, name: "synthetic.png", type: "image/png", size: bytes.length });
    for (let i = 0; i * chunk < bytes.length; i++) {
      const part = bytes.subarray(i * chunk, (i + 1) * chunk);
      await service.putChunk("fixture", id, i, part, sha(part));
    }
    const timings = {}, ready = await service.complete("fixture", id, timings);
    assert.deepEqual(await readFile(ready.path), bytes);
    assert.equal(ready.sha256, sha(bytes));
    assert.equal(reads.length, Math.ceil(bytes.length / chunk), "no dozens of tiny read/write waits");
    assert.ok(reads.every(size => size <= chunk), "one protocol part bounds the assembly buffer");
    assert.ok(Number.isFinite(timings.storageRead) && Number.isFinite(timings.storageSync));
    assert.equal((await service.complete("fixture", id)).path, ready.path);
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});

test("public client ACK progress and failed owner observations survive the existing trace store reopen", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-upload-http-owner-"));
  const databaseFile = path.join(root, "traces.sqlite"), store = new CommandTraceSpanStore({ databaseFile });
  const writes = [], secret = "p".repeat(43), messageId = randomUUID();
  const server = new MiniAppServer({ port: 0, attachmentDirectory: path.join(root, "attachments"), localAccessSecret: secret,
    recordCommandTrace: span => { const write = store.append(span); writes.push(write); return write; },
    journalDatabase: { metadata: async () => ({ version: "isolated", revision: 0 }), subscribe: () => () => {} } });
  try {
    const address = await server.start(), token = createLocalWebviewSession(secret).token;
    const context = vm.createContext({ Blob, URL, crypto: webcrypto, Uint8Array, console }); context.window = context;
    for (const file of ["composer-files.js", "upload.js"]) vm.runInContext(
      await readFile(new URL(`../../assets/web-app/attachments/${file}`, import.meta.url), "utf8"), context);
    const timings = [];
    const uploader = context.AgentHubAttachmentUpload.create({ request: async (uri, init) => {
      const response = await fetch(new URL(uri, address.url), { ...init,
        headers: { ...init.headers, Authorization: `webview ${token}` } });
      timings.push(response.headers.get("server-timing"));
      if (init.method === "GET" && uri === "/api/attachment-upload") {
        const policy = await response.json();
        delete policy.singleRequestMaxBytes;
        return Response.json(policy);
      }
      return response;
    } });
    const bytes = png(), progress = [];
    const file = await context.AgentHubComposerFiles.prepare(new Blob([bytes]),
      { name: "private-synthetic.png", type: "image/png", size: bytes.length });
    const readyPath = await uploader.upload(file, { traceRequestId: messageId,
      progress: n => progress.push(Math.floor(n / bytes.length * 100)) });
    assert.deepEqual(progress, [41, 82, 100]);
    assert.deepEqual(await readFile(readyPath), bytes);
    const bad = await fetch(new URL(`/api/attachment-upload?id=${randomUUID()}&complete=1`, address.url), {
      method: "POST", headers: { Authorization: `webview ${token}`,
        "X-Agent-Hub-Upload-Request-Id": randomUUID(), "X-Agent-Hub-Upload-Id": file.uploadId,
        "X-Agent-Hub-Message-Request-Id": messageId } });
    assert.equal(bad.status, 404); await bad.json();
    assert.ok(timings.some(value => value?.includes("storageSync;dur=")));
    await server.close(); await Promise.all(writes); await store.close();
    const db = new DatabaseSync(databaseFile, { readOnly: true });
    try {
      const spans = db.prepare("SELECT outcome,metadata_json FROM command_trace_spans WHERE command_id=?").all(file.uploadId);
      const terminal = spans.map(span => ({ ...span, metadata: JSON.parse(span.metadata_json) })).filter(span => span.outcome !== "started");
      const completed = terminal.find(span => span.metadata.action === "origin-complete" && span.outcome === "succeeded");
      const failed = terminal.find(span => span.metadata.action === "origin-complete" && span.outcome === "failed");
      assert.ok(completed && failed);
      assert.equal(completed.metadata.messageRequestId, messageId);
      for (const name of ["serverOwnerQueueMs", "serverStorageReadMs", "serverStorageWriteMs", "serverStorageSyncMs", "serverStorageCleanupMs", "serverOwnerLoopMaxMs"]) {
        assert.ok(Number.isFinite(completed.metadata[name]), name);
      }
      assert.ok(Number.isFinite(failed.metadata.serverStorageReadMs));
      assert.doesNotMatch(JSON.stringify(spans), /private-synthetic|webview/u);
    } finally { db.close(); }
  } finally {
    await server.close(); await Promise.allSettled(writes); await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("bounded HTTP upload publishes once and resumes a lost receipt without retransmitting bytes", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-upload-single-"));
  const secret = "p".repeat(43);
  const server = new MiniAppServer({ port: 0, attachmentDirectory: path.join(root, "attachments"),
    localAccessSecret: secret, journalDatabase: {
      metadata: async () => ({ version: "isolated", revision: 0 }), subscribe: () => () => {},
    } });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const address = await server.start();
  const token = createLocalWebviewSession(secret).token;
  const context = vm.createContext({ Blob, URL, crypto: webcrypto, Uint8Array, console });
  context.window = context;
  for (const file of ["composer-files.js", "upload.js"]) vm.runInContext(
    await readFile(new URL(`../../assets/web-app/attachments/${file}`, import.meta.url), "utf8"), context);
  const calls = [];
  let accepted;
  let loseReceipt = false;
  const uploader = context.AgentHubAttachmentUpload.create({ request: async (uri, init) => {
    const target = new URL(uri, address.url);
    calls.push([init.method, target.searchParams.get("id"), target.searchParams.get("single")]);
    const response = await fetch(target, { ...init, headers: { ...init.headers, Authorization: `webview ${token}` } });
    if (target.searchParams.has("single") && loseReceipt) {
      loseReceipt = false;
      assert.equal(response.ok, true);
      accepted = await response.json();
      return new Response("partial JSON", { status: 200 });
    }
    return response;
  } });
  const policy = await uploader.capabilities();
  assert.equal(policy.supportsSingleRequest, true);
  assert.equal(policy.singleRequestMaxBytes, 4 * policy.chunkBytes);
  assert.deepEqual(calls.splice(0), [["GET", null, null]]);
  for (const bytes of [png().subarray(0, 256 * 1024), Buffer.concat([png(), Buffer.alloc(4 * 1024 * 1024 - png().length)])]) {
    const file = await context.AgentHubComposerFiles.prepare(new Blob([bytes]),
      { name: "test.png", type: "image/png", size: bytes.length });
    loseReceipt = true;
    await assert.rejects(uploader.upload(file), { attachmentUploadReceiptUnconfirmed: true });
    assert.equal(accepted.uploadId, file.uploadId);
    assert.equal(accepted.sha256, sha(bytes));
    const parts = [];
    for (let i = 0; i * policy.chunkBytes < bytes.length; i++) {
      const part = bytes.subarray(i * policy.chunkBytes, (i + 1) * policy.chunkBytes);
      parts.push({ index: i, size: part.length, sha256: sha(part) });
    }
    assert.deepEqual(accepted.received, parts);
    assert.equal(await uploader.upload(file), accepted.path);
    assert.deepEqual(calls.splice(0), [["POST", file.uploadId, "1"], ["GET", file.uploadId, null]]);

    const changed = Buffer.from(bytes);
    changed[12] ^= 1;
    const refused = await fetch(new URL(`/api/attachment-upload?id=${file.uploadId}&single=1&attemptedAt=${file.uploadAttemptedAt}`, address.url), {
      method: "POST", headers: {
        Authorization: `webview ${token}`, "Content-Type": "image/png",
        "X-Agent-Hub-File-Name": "test.png", "X-Agent-Hub-Chunk-Sha256": sha(changed),
      }, body: changed,
    });
    assert.equal(refused.status, 409);
    assert.deepEqual(await readFile(accepted.path), bytes);
  }
  const larger = Buffer.alloc(policy.singleRequestMaxBytes + 1);
  const file = await context.AgentHubComposerFiles.prepare(new Blob([larger]),
    { name: "larger.bin", type: "application/octet-stream", size: larger.length });
  const ready = await uploader.upload(file);
  assert.deepEqual(calls.splice(0).map(([method, , single]) => [method, single]),
    [["POST", null], ...Array.from({ length: 5 }, () => ["PUT", null]), ["POST", null]]);
  assert.deepEqual(await readFile(ready), larger);

  const bytes = png(), name = "partially-staged.png", type = "image/png";
  const partial = await context.AgentHubComposerFiles.prepare(new Blob([bytes]), { name, type, size: bytes.length });
  await context.AgentHubComposerFiles.markUploadStarted(partial);
  const request = (uri, init) => fetch(new URL(uri, address.url), { ...init,
    headers: { ...init.headers, Authorization: `webview ${token}` } });
  const base = "/api/attachment-upload", uri = `${base}?id=${partial.uploadId}`;
  const begin = await request(base, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uploadId: partial.uploadId, name, type, size: bytes.length, attemptedAtMs: partial.uploadAttemptedAt }) });
  assert.equal(begin.status, 200);
  await begin.json();
  const first = bytes.subarray(0, policy.chunkBytes);
  const put = await request(`${uri}&index=0`, { method: "PUT",
    headers: { "X-Agent-Hub-Chunk-Sha256": sha(first) }, body: first });
  assert.equal(put.status, 200);
  await put.json();
  const sentIndices = [];
  const resumed = context.AgentHubAttachmentUpload.create({ request: (uri, init) => {
    const url = new URL(uri, address.url);
    if (init.method === "PUT") sentIndices.push(url.searchParams.get("index"));
    assert.equal(url.searchParams.has("single"), false);
    return request(uri, init);
  } });
  assert.deepEqual(await readFile(await resumed.upload(partial)), bytes);
  assert.deepEqual(sentIndices, ["1", "2"]);
});

test("one-part binds the digest of an empty multipart attempt before a failed staging write", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-upload-single-existing-"));
  let service = new AttachmentUploadService({ attachmentDirectory: root });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const user = "fixture";
  const bytes = png().subarray(0, 256 * 1024);
  const changed = Buffer.from(bytes);
  changed[12] ^= 1;
  const uploadId = randomUUID();
  const metadata = { uploadId, name: "test.png", type: "image/png", size: bytes.length };
  const stagingPath = path.join(root, ".uploads", sha(user), uploadId);

  await service.begin(user, metadata);
  await writeFile(stagingPath, "");
  await assert.rejects(service.uploadSingle(user, metadata, bytes, sha(bytes)), { code: "EEXIST" });
  await service.close();
  await rm(stagingPath);
  service = new AttachmentUploadService({ attachmentDirectory: root });

  await assert.rejects(service.uploadSingle(user, metadata, changed, sha(changed)), { statusCode: 409 });
  const ready = await service.uploadSingle(user, metadata, bytes, sha(bytes));
  const readback = await service.status(user, uploadId);
  assert.equal(readback.status, "ready");
  assert.equal(readback.uploadId, uploadId);
  assert.equal(readback.path, ready.path);
  assert.equal(readback.sha256, sha(bytes));
  assert.deepEqual(await readFile(readback.path), bytes);
});

test("interrupted whole-body receive preserves its digest and resumes through exact staged parts", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-upload-whole-existing-"));
  let service = new AttachmentUploadService({ attachmentDirectory: root });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const user = "fixture", uploadId = randomUUID(), bytes = png();
  const chunkBytes = service.capabilities().chunkBytes;
  const metadata = { uploadId, name: "test.png", type: "image/png", size: bytes.length };
  const stagingPath = path.join(root, ".uploads", sha(user), uploadId);

  await service.begin(user, metadata);
  await writeFile(stagingPath, "");
  await assert.rejects(service.uploadSingle(user, metadata, bytes, sha(bytes)), { code: "EEXIST" });
  await service.close();
  await rm(stagingPath);
  service = new AttachmentUploadService({ attachmentDirectory: root });

  const changed = Buffer.from(bytes);
  changed[chunkBytes] ^= 1;
  await assert.rejects(service.uploadSingle(user, metadata, changed, sha(changed)), { statusCode: 409 });
  const wrongPart = changed.subarray(chunkBytes, 2 * chunkBytes);
  await assert.rejects(service.putChunk(user, uploadId, 1, wrongPart, sha(wrongPart)), { statusCode: 409 });
  assert.deepEqual((await service.status(user, uploadId)).received, []);
  for (let index = 0; index * chunkBytes < bytes.length; index++) {
    const part = bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes);
    await service.putChunk(user, uploadId, index, part, sha(part));
  }
  const ready = await service.complete(user, uploadId);
  assert.equal(ready.sha256, sha(bytes));
  assert.deepEqual(await readFile(ready.path), bytes);
  assert.equal((await service.uploadSingle(user, metadata, bytes, sha(bytes))).path, ready.path);
});

test("a definite single-request 413 renegotiates on explicit retry under the original attempt", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "hub-upload-single-cap-"));
  const secret = "p".repeat(43), token = createLocalWebviewSession(secret).token;
  const server = new MiniAppServer({ port: 0, attachmentDirectory: root, localAccessSecret: secret,
    journalDatabase: { metadata: async () => ({ version: "isolated", revision: 0 }), subscribe: () => () => {} } });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const address = await server.start();
  const context = vm.createContext({ Blob, URL, crypto: webcrypto, Uint8Array, console });
  context.window = context;
  for (const file of ["composer-files.js", "upload.js"]) vm.runInContext(
    await readFile(new URL(`../../assets/web-app/attachments/${file}`, import.meta.url), "utf8"), context);
  let olderCap = false, admitted;
  const calls = [];
  const uploader = context.AgentHubAttachmentUpload.create({ request: async (uri, init) => {
    const url = new URL(uri, address.url);
    const action = init.method === "GET" ? url.search ? "status" : "capabilities"
      : init.method === "PUT" ? "chunk" : url.searchParams.has("single") ? "single" : url.search ? "complete" : "begin";
    calls.push(action);
    if (olderCap && action === "single") return Response.json({}, { status: 413 });
    if (action === "begin") admitted = JSON.parse(init.body);
    const response = await fetch(url, { ...init, headers: { ...init.headers, Authorization: `webview ${token}` } });
    if (!olderCap || action !== "capabilities") return response;
    const policy = await response.json();
    delete policy.singleRequestMaxBytes;
    return Response.json(policy);
  } });
  const { chunkBytes } = await uploader.capabilities();
  const bytes = png().subarray(0, chunkBytes + 123);
  const file = await context.AgentHubComposerFiles.prepare(new Blob([bytes]),
    { name: "same.png", type: "image/png", size: bytes.length });
  olderCap = true;
  await assert.rejects(uploader.upload(file), { attachmentUploadStatus: 413 });
  const attemptedAt = file.uploadAttemptedAt;
  assert.deepEqual(calls.splice(0), ["capabilities", "single"]);
  assert.deepEqual(await readFile(await uploader.upload(file)), bytes);
  assert.deepEqual(calls, ["capabilities", "status", "begin", "chunk", "chunk", "complete"]);
  assert.equal(admitted.uploadId, file.uploadId);
  assert.equal(admitted.attemptedAtMs, attemptedAt);
  assert.equal(file.uploadAttemptedAt, attemptedAt);
});
