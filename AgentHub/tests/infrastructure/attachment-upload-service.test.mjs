import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fsPromises, { mkdtemp, readFile, rm, stat, writeFile, readdir } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AttachmentUploadService, acquireAttachmentUploadService } from "../../src/infrastructure/filesystem/attachment-upload-service.mjs";
import { attachmentUploadLimits } from "../../src/domain/attachment-upload-policy.mjs";
import { DesktopAttachmentService } from "../../src/interfaces/desktop/desktop-attachment-service.mjs";

const sha = (body) => createHash("sha256").update(body).digest("hex");

test("single upload prepares its private index under held byte sync and reopens after failure", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-"));
  const bytes = Buffer.from("original"), different = Buffer.from("changed!");
  const metadata = { uploadId: randomUUID(), name: "test.txt", attemptedAtMs: Date.now() };
  const indexPrepared = Promise.withResolvers(), bytesSyncStarted = Promise.withResolvers();
  const releaseBytes = Promise.withResolvers();
  const ownerDirectory = path.join(root, ".uploads", sha("alice"));
  const realOpen = fsPromises.open;
  let indexWrites = 0;
  const mock = t.mock.method(fsPromises, "open", async (file, ...args) => {
    const handle = await realOpen(file, ...args);
    const sync = handle.sync.bind(handle);
    if (typeof file === "string" && path.dirname(file) === path.join(ownerDirectory, metadata.uploadId)
      && path.basename(file).startsWith("single-")) {
      handle.sync = async () => {
        bytesSyncStarted.resolve();
        await releaseBytes.promise;
        throw Object.assign(new Error("Staging sync failed"), { code: "EIO" });
      };
    } else if (file === path.join(ownerDirectory, "index.tmp") && ++indexWrites === 2) {
      handle.sync = async () => { await sync(); indexPrepared.resolve(); };
    }
    return handle;
  });
  syncBuiltinESMExports();
  let service = new AttachmentUploadService({ attachmentDirectory: root });
  const initial = service.uploadSingle("alice", metadata, bytes, sha(bytes));
  const failure = assert.rejects(initial, { code: "EIO" });
  let timeout;
  try {
    await Promise.race([
      Promise.all([bytesSyncStarted.promise, indexPrepared.promise]),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Ready index did not sync while byte sync was held")), 2500);
      }),
    ]);
    const [persisted] = JSON.parse(await readFile(path.join(ownerDirectory, "index.json"), "utf8"));
    assert.equal(persisted.status, "uploading");
    assert.equal(persisted.singleSha256, sha(bytes));
    assert.deepEqual(await readdir(root), [".uploads"]);
    releaseBytes.resolve();
    await failure;
    await service.close();
    mock.mock.restore();
    syncBuiltinESMExports();

    service = new AttachmentUploadService({ attachmentDirectory: root });
    assert.equal((await service.status("alice", metadata.uploadId)).status, "uploading");
    await assert.rejects(service.uploadSingle("alice", metadata, different, sha(different)), { statusCode: 409 });
    const ready = await service.uploadSingle("alice", metadata, bytes, sha(bytes));
    assert.equal(ready.status, "ready");
    assert.deepEqual(await readFile(ready.path), bytes);
    assert.deepEqual(await service.status("alice", metadata.uploadId), ready);
  } finally {
    clearTimeout(timeout);
    releaseBytes.resolve();
    await Promise.allSettled([failure]);
    mock.mock.restore();
    syncBuiltinESMExports();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a blocked finalization does not block another authenticated owner's upload", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-"));
  const gateEntered = Promise.withResolvers(), gateRelease = Promise.withResolvers();
  let gateNextRead = true;
  const service = new AttachmentUploadService({ attachmentDirectory: root,
    readStream: async function* (file, options) {
      if (gateNextRead) { gateNextRead = false; gateEntered.resolve(); await gateRelease.promise; }
      yield* createReadStream(file, options);
    } });
  let firstCompletion;
  let timeout;
  try {
    const bytes = Buffer.from("abcd");
    const first = { uploadId: randomUUID(), name: "a.txt", size: bytes.length };
    await service.begin("alice", first);
    await service.putChunk("alice", first.uploadId, 0, bytes, sha(bytes));
    firstCompletion = service.complete("alice", first.uploadId);
    await gateEntered.promise;
    const second = { ...first, uploadId: randomUUID() };
    const independentUpload = (async () => {
      await service.begin("bob", second);
      await service.putChunk("bob", second.uploadId, 0, bytes, sha(bytes));
      return service.complete("bob", second.uploadId);
    })();
    const completed = await Promise.race([independentUpload,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Other owner blocked by finalization")), 1000); })]);
    assert.equal(completed.status, "ready");
    assert.equal(await readFile(completed.path, "utf8"), "abcd");
  } finally {
    clearTimeout(timeout); gateRelease.resolve(); await firstCompletion;
    await service.close(); await rm(root, { recursive: true, force: true });
  }
});

test("image signature is checked before a completed upload becomes visible", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-"));
  const service = new AttachmentUploadService({ attachmentDirectory: root });
  try {
    const bytes = Buffer.from("not a PNG image");
    const metadata = { uploadId: randomUUID(), name: "bad.png", type: "image/png", size: bytes.length };
    await service.begin("alice", metadata);
    await service.putChunk("alice", metadata.uploadId, 0, bytes, sha(bytes));
    await assert.rejects(service.complete("alice", metadata.uploadId), { statusCode: 400 });
    assert.equal((await service.status("alice", metadata.uploadId)).status, "uploading");
    assert.deepEqual((await readdir(root)).filter((name) => !name.startsWith(".")), []);
    const valid = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
    const accepted = { ...metadata, uploadId: randomUUID(), name: "signature.png", size: valid.length };
    await service.begin("alice", accepted);
    await service.putChunk("alice", accepted.uploadId, 0, valid, sha(valid));
    assert.equal((await service.complete("alice", accepted.uploadId)).status, "ready");
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});

test("status recovers a durable ready upload while another upload of the same owner is held", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-"));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const hashGate = Promise.withResolvers(), hashEntered = Promise.withResolvers();
  let heldPart, readyPath, hashing = 0;
  const service = new AttachmentUploadService({ attachmentDirectory: root,
    async *readStream(file, options) {
      if (file === heldPart) {
        entered.resolve();
        await release.promise;
      }
      if (file === readyPath) {
        hashing += 1;
        hashEntered.resolve();
        await hashGate.promise;
      }
      yield* createReadStream(file, options);
    },
  });
  const bytes = Buffer.from("abcd");
  const ready = { uploadId: randomUUID(), name: "a.txt", size: bytes.length };
  const uploading = { ...ready, uploadId: randomUUID(), name: "b.txt" };
  let completion, timeout;
  try {
    const committed = await service.uploadSingle("alice", { ...ready, attemptedAtMs: Date.now() }, bytes, sha(bytes));
    readyPath = committed.path;
    await service.begin("alice", uploading);
    await service.putChunk("alice", uploading.uploadId, 0, bytes, sha(bytes));
    const [ownerDirectory] = await readdir(path.join(root, ".uploads"));
    heldPart = path.join(root, ".uploads", ownerDirectory, uploading.uploadId, "0.part");
    completion = service.complete("alice", uploading.uploadId);
    await entered.promise;

    const statuses = Array.from({ length: 12 }, () => service.status("alice", ready.uploadId));
    await Promise.race([
      hashEntered.promise,
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Ready status waited for another upload")), 1000); }),
    ]);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(hashing, 1);
    hashGate.resolve();
    for (const recovered of await Promise.all(statuses)) {
      assert.equal(recovered.status, "ready");
      assert.equal(recovered.path, committed.path);
      assert.equal(recovered.sha256, sha(bytes));
    }
    await writeFile(committed.path, Buffer.from("same"));
    await assert.rejects(service.status("alice", ready.uploadId), { statusCode: 409 });

    await writeFile(committed.path, bytes);
    const cancellation = service.cancel("alice", ready.uploadId);
    const afterCancellation = service.status("alice", ready.uploadId);
    release.resolve();
    assert.equal((await cancellation).status, "cancelled");
    assert.equal((await afterCancellation).status, "cancelled");
  } finally {
    clearTimeout(timeout);
    hashGate.resolve();
    release.resolve();
    await completion;
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an admitted pending status drains through the upload owner during shutdown", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-"));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const service = new AttachmentUploadService({ attachmentDirectory: root,
    async *readStream(file, options) {
      entered.resolve();
      await release.promise;
      yield* createReadStream(file, options);
    },
  });
  const bytes = Buffer.from("abcd");
  const busy = { uploadId: randomUUID(), name: "a.txt", size: bytes.length };
  const pending = { ...busy, uploadId: randomUUID() };
  let completion, closing;
  try {
    await service.begin("alice", busy);
    await service.begin("alice", pending);
    await service.putChunk("alice", busy.uploadId, 0, bytes, sha(bytes));
    completion = service.complete("alice", busy.uploadId);
    await entered.promise;
    const admitted = service.status("alice", pending.uploadId);
    closing = service.close();
    await assert.rejects(service.status("alice", pending.uploadId), { statusCode: 503 });
    release.resolve();
    assert.equal((await admitted).status, "uploading");
  } finally {
    release.resolve();
    await completion;
    await (closing ?? service.close());
    await rm(root, { recursive: true, force: true });
  }
});

test("ready receipts fail closed after their file disappears or changes without resubmitting", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-"));
  const service = new AttachmentUploadService({ attachmentDirectory: root });
  try {
    for (const mutation of ["missing", "same-size-change"]) {
      const bytes = Buffer.from("original");
      const metadata = { uploadId: randomUUID(), name: "ready.txt", type: "text/plain", size: bytes.length };
      await service.begin("alice", metadata);
      await service.putChunk("alice", metadata.uploadId, 0, bytes, sha(bytes));
      const completed = await service.complete("alice", metadata.uploadId);
      if (mutation === "missing") await rm(completed.path);
      else await writeFile(completed.path, Buffer.from("modified"));
      await assert.rejects(service.status("alice", metadata.uploadId), { statusCode: 409 });
      await assert.rejects(service.begin("alice", metadata), { statusCode: 409 });
      await assert.rejects(service.complete("alice", metadata.uploadId), { statusCode: 409 });
      await assert.rejects(service.putChunk("alice", metadata.uploadId, 0, bytes, sha(bytes)), { statusCode: 409 });
      if (mutation === "missing") await assert.rejects(stat(completed.path), { code: "ENOENT" });
      else assert.equal(await readFile(completed.path, "utf8"), "modified");
    }
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});

test("local and public listeners share reservations and release the owner only after both close", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-"));
  const limits = { ...attachmentUploadLimits(), maxBytes: 8, maxTotalBytes: 8 };
  const local = await acquireAttachmentUploadService({ attachmentDirectory: root, limits });
  const remote = await acquireAttachmentUploadService({ attachmentDirectory: root, limits });
  try {
    const metadata = { uploadId: randomUUID(), name: "a.txt", size: 8 };
    const results = await Promise.allSettled([
      local.service.begin("alice", metadata),
      remote.service.begin("alice", { ...metadata, uploadId: randomUUID() }),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.find((result) => result.status === "rejected").reason.statusCode, 429);
    await local.release();
    assert.equal((await remote.service.status("alice", metadata.uploadId)).size, 8);
  } finally { await local.release(); await remote.release(); await rm(root, { recursive: true, force: true }); }
});

test("21 MiB upload survives restart and lost ACK, validates paths, and preserves published ownership on cancel", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-"));
  const attachmentDirectory = path.join(root, "attachments");
  let service = new AttachmentUploadService({ attachmentDirectory });
  try {
    const bytes = Buffer.alloc(21 * 1024 * 1024 + 13, 73);
    const metadata = { uploadId: randomUUID(), name: "large.zip", type: "application/zip", size: bytes.length };
    await service.begin("alice", metadata);
    const chunkBytes = service.capabilities().chunkBytes;
    const first = bytes.subarray(0, chunkBytes);
    await service.putChunk("alice", metadata.uploadId, 0, first, sha(first));
    await service.close();
    service = new AttachmentUploadService({ attachmentDirectory });
    assert.equal((await service.status("alice", metadata.uploadId)).received.length, 1);
    assert.equal((await service.putChunk("alice", metadata.uploadId, 0, first, sha(first))).received.length, 1);
    await assert.rejects(service.complete("alice", metadata.uploadId), { statusCode: 409 });
    await assert.rejects(service.status("bob", metadata.uploadId), { statusCode: 404 });
    for (let index = 1; index < Math.ceil(bytes.length / chunkBytes); index++) {
      const part = bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes);
      await service.putChunk("alice", metadata.uploadId, index, part, sha(part));
    }
    const completed = await service.complete("alice", metadata.uploadId);
    assert.equal(completed.sha256, sha(bytes));
    assert.equal(sha(await readFile(completed.path)), completed.sha256);
    await service.close();
    service = new AttachmentUploadService({ attachmentDirectory });
    assert.equal((await service.complete("alice", metadata.uploadId)).path, completed.path);
    const validator = new DesktopAttachmentService({ runtimeCommandRoot: root, projectRoot: root });
    assert.deepEqual(await validator.paths([completed.path]), [completed.path]);
    await service.cancel("alice", metadata.uploadId);
    assert.equal((await stat(completed.path)).size, bytes.length);
    await assert.rejects(service.complete("alice", metadata.uploadId), { statusCode: 409 });
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});

test("upload reservations, immutable metadata, chunk conflicts and expiry are enforced", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-"));
  let now = 100;
  const service = new AttachmentUploadService({ attachmentDirectory: root, now: () => now,
    limits: { ...attachmentUploadLimits(), chunkBytes: 4, maxBytes: 8, maxTotalBytes: 8, ttlMs: 20 } });
  try {
    const metadata = { uploadId: randomUUID(), name: "a.txt", type: "text/plain", size: 8 };
    await service.begin("alice", metadata);
    await assert.rejects(service.begin("alice", { ...metadata, name: "b.txt" }), { statusCode: 409 });
    await assert.rejects(service.begin("alice", { ...metadata, uploadId: randomUUID(), size: 1 }), { statusCode: 429 });
    const part = Buffer.from("abcd");
    await assert.rejects(service.putChunk("alice", metadata.uploadId, 0, part, "0".repeat(64)), { statusCode: 400 });
    await service.putChunk("alice", metadata.uploadId, 0, part, sha(part));
    const other = Buffer.from("wxyz");
    await assert.rejects(service.putChunk("alice", metadata.uploadId, 0, other, sha(other)), { statusCode: 409 });
    now = 121;
    await assert.rejects(service.status("alice", metadata.uploadId), { statusCode: 410 });
    await assert.rejects(service.begin("alice", metadata), { statusCode: 410 }, "expired identity cannot re-begin");
    const next = await service.begin("alice", { ...metadata, uploadId: randomUUID() });
    assert.equal(next.received.length, 0);
    assert.equal(attachmentUploadLimits({ AGENT_HUB_ATTACHMENT_MAX_BYTES: 1e12 }).maxBytes, 256 * 1024 * 1024);
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});

test("a delayed first begin uses the original attempt deadline and immutable metadata", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-"));
  let now = 1_000;
  const service = new AttachmentUploadService({ attachmentDirectory: root, now: () => now,
    limits: { ...attachmentUploadLimits(), ttlMs: 200 } });
  try {
    const metadata = { uploadId: randomUUID(), name: "image.png", type: "image/png", size: 8, attemptedAtMs: 900 };
    const admitted = await service.begin("alice", metadata);
    assert.equal(admitted.expiresAt, 1_100, "retry must not obtain a fresh 200 ms lease");
    now = 1_050;
    assert.equal((await service.begin("alice", metadata)).expiresAt, 1_100);
    await assert.rejects(service.begin("alice", { ...metadata, attemptedAtMs: 901 }), { statusCode: 409 });
    await assert.rejects(service.begin("alice", { ...metadata, name: "other.png" }), { statusCode: 409 });
    now = 1_101;
    await assert.rejects(service.status("alice", metadata.uploadId), { statusCode: 410 });
    await assert.rejects(service.begin("alice", metadata), { statusCode: 410 });
    await assert.rejects(service.begin("alice", { ...metadata, uploadId: randomUUID() }), { statusCode: 410 });
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});


test("ready and expired staging deletion cannot block uploads or ready receipts for the same owner", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-cleanup-"));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const removed = [];
  let now = 1_000;
  const service = new AttachmentUploadService({
    attachmentDirectory: root,
    limits: { ...attachmentUploadLimits(), ttlMs: 200 },
    now: () => now,
    removeStaging: async (directory, options) => {
      entered.resolve();
      await release.promise;
      await rm(directory, options);
      removed.push(directory);
    },
  });
  const bytes = Buffer.from("durable");
  const metadata = { uploadId: randomUUID(), name: "expired.txt", size: bytes.length };
  let timer;
  try {
    await service.begin("alice", metadata);
    await service.putChunk("alice", metadata.uploadId, 0, bytes, sha(bytes));
    now += 201;
    const timings = {};
    const first = service.uploadSingle("alice", { ...metadata, uploadId: randomUUID() }, bytes, sha(bytes), timings);
    const ready = await Promise.race([
      Promise.all([entered.promise, first]).then(([, result]) => result),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Ready upload waited for staging removal")), 1000);
      }),
    ]);
    const next = await service.uploadSingle("alice", { ...metadata, uploadId: randomUUID() }, bytes, sha(bytes));
    await assert.rejects(service.status("alice", metadata.uploadId), { statusCode: 410 });
    assert.equal((await service.status("alice", ready.uploadId)).status, "ready");
    assert.equal((await service.status("alice", next.uploadId)).status, "ready");
    assert.deepEqual(await readFile(ready.path), bytes);
    assert.deepEqual(removed, []);
    assert.ok(timings.storageExpiryDetach >= 0);
    assert.ok(timings.storageReadyDetach >= 0);
    release.resolve();
    await service.close();
    assert.equal(removed.length, 3);
    for (const directory of removed) await assert.rejects(stat(directory), { code: "ENOENT" });
  } finally {
    clearTimeout(timer);
    release.resolve();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});


test("the cleanup owner resumes detached staging after restart without removing active parts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-reclaim-"));
  const retained = [];
  let service = new AttachmentUploadService({
    attachmentDirectory: root,
    removeStaging: async (directory) => {
      retained.push(directory);
      throw new Error("Interrupted after staging detach");
    },
  });
  const bytes = Buffer.from("keep both receipts");
  const metadata = { uploadId: randomUUID(), name: "ready.txt", size: bytes.length };
  let timer;
  try {
    const ready = await service.uploadSingle("alice", metadata, bytes, sha(bytes));
    const active = { ...metadata, uploadId: randomUUID(), name: "active.txt" };
    await service.begin("alice", active);
    await service.putChunk("alice", active.uploadId, 0, bytes, sha(bytes));
    await service.close();
    assert.equal(retained.length, 1);
    assert.ok((await stat(retained[0])).isDirectory());

    const reclaimed = Promise.withResolvers();
    service = new AttachmentUploadService({
      attachmentDirectory: root,
      cleanupIntervalMs: 10,
      removeStaging: async (directory, options) => {
        await rm(directory, options);
        reclaimed.resolve(directory);
      },
    });
    const removed = await Promise.race([
      reclaimed.promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Detached staging was not recovered")), 1000);
      }),
    ]);
    assert.equal(removed, retained[0]);
    assert.deepEqual(await readFile(ready.path), bytes);
    assert.equal((await service.status("alice", active.uploadId)).received.length, 1);
    assert.equal((await service.status("alice", metadata.uploadId)).status, "ready");
  } finally {
    clearTimeout(timer);
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});


test("expired detached bytes retain quota across removal failure and restart", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-quota-"));
  const bytes = Buffer.from("12345678");
  const metadata = { uploadId: randomUUID(), name: "expired.txt", size: bytes.length };
  const next = { ...metadata, uploadId: randomUUID(), name: "next.txt" };
  let now = 1_000;
  const options = { attachmentDirectory: root, now: () => now,
    limits: { ...attachmentUploadLimits(), maxUploads: 2, maxTotalBytes: 8, ttlMs: 200 } };
  const failed = Promise.withResolvers();
  let retired;
  const removeBlocked = async (directory) => {
    retired = directory;
    failed.resolve();
    throw Object.assign(new Error("Fixture remove failed"), { code: "EBUSY" });
  };
  let service = new AttachmentUploadService({ ...options, removeStaging: removeBlocked });
  try {
    await service.begin("alice", metadata);
    await service.putChunk("alice", metadata.uploadId, 0, bytes, sha(bytes));
    now += 201;
    await assert.rejects(service.begin("alice", next), { statusCode: 429 });
    await failed.promise;
    await service.close();
    assert.ok((await stat(retired)).isDirectory());

    service = new AttachmentUploadService({ ...options, removeStaging: removeBlocked });
    await assert.rejects(service.begin("alice", next), { statusCode: 429 });
    await service.close();
    const reclaimed = Promise.withResolvers();
    service = new AttachmentUploadService({ ...options, cleanupIntervalMs: 10,
      removeStaging: async (directory, flags) => {
        await rm(directory, flags);
        reclaimed.resolve(directory);
      },
    });
    let timer;
    try {
      assert.equal(await Promise.race([
        reclaimed.promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Quota cleanup did not resume")), 1000);
        }),
      ]), retired);
    } finally { clearTimeout(timer); }
    assert.equal((await service.begin("alice", next)).status, "uploading");
    await assert.rejects(service.status("alice", metadata.uploadId), { statusCode: 410 });
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});


test("cancelling ready upload retains quota when its original staging directory is locked", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-upload-cancel-quota-"));
  const bytes = Buffer.from("12345678");
  const metadata = { uploadId: randomUUID(), name: "ready.txt", size: bytes.length };
  const next = { ...metadata, uploadId: randomUUID(), name: "next.txt" };
  const blocked = async () => { throw Object.assign(new Error("Fixture staging locked"), { code: "EBUSY" }); };
  const options = { attachmentDirectory: root,
    limits: { ...attachmentUploadLimits(), maxUploads: 2, maxTotalBytes: 8 } };
  let service = new AttachmentUploadService({ ...options, renameStaging: blocked, removeStaging: blocked });
  try {
    await service.begin("alice", metadata);
    await service.putChunk("alice", metadata.uploadId, 0, bytes, sha(bytes));
    const ready = await service.complete("alice", metadata.uploadId);
    assert.equal(ready.status, "ready");
    assert.deepEqual(await readFile(ready.path), bytes);
    await assert.rejects(service.cancel("alice", metadata.uploadId), { code: "EBUSY" });
    await assert.rejects(service.begin("alice", next), { statusCode: 429 });
    await service.close();

    service = new AttachmentUploadService({ ...options, renameStaging: blocked, removeStaging: blocked });
    await assert.rejects(service.begin("alice", next), { statusCode: 429 });
    await service.close();

    const reclaimed = Promise.withResolvers();
    service = new AttachmentUploadService({ ...options, cleanupIntervalMs: 10,
      removeStaging: async (directory, flags) => {
        await rm(directory, flags);
        reclaimed.resolve();
      },
    });
    let timer;
    try {
      await Promise.race([
        reclaimed.promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Cancelled staging cleanup did not resume")), 1000);
        }),
      ]);
    } finally { clearTimeout(timer); }
    assert.equal((await service.begin("alice", next)).status, "uploading");
    assert.equal((await service.status("alice", metadata.uploadId)).status, "cancelled");
    assert.deepEqual(await readFile(ready.path), bytes);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
