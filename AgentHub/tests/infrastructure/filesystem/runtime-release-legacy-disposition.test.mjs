import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RuntimeReleaseRetention } from "../../../src/infrastructure/filesystem/runtime-release-retention.mjs";
import { MaintenanceOperationStore } from "../../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { captureRuntimeReleaseBinding, readRuntimePointer, writeRuntimePointer } from "../../../src/infrastructure/filesystem/runtime-installation-custody.mjs";
import { retireSealedRuntimeRelease } from "../../../src/infrastructure/filesystem/sealed-runtime-release.mjs";
import { withInterprocessLocks } from "../../../src/infrastructure/process/interprocess-lock.mjs";
import { contourOperationLockTarget } from "../../../src/infrastructure/filesystem/test-contour-runtime-custody.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
async function fixture(t, { files = 1 } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "contour-legacy-retirement-"));
  const runtimeRoot = path.join(root, "contour"), sourceRoot = path.join(root, "source");
  await mkdir(sourceRoot); await mkdir(runtimeRoot);
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.equal((await lstat(root)).isSymbolicLink(), false);
    await rm(root, { recursive: true });
  });
  for (let n = 1; n <= 3; n++) {
    const releaseId = `release-${n}`, body = path.join(runtimeRoot, "releases", releaseId);
    await mkdir(body, { recursive: true });
    const assets = [];
    for (let i = 0; i < (n === 1 ? files : 1); i++) {
      const bytes = Buffer.from(`fixture-${n}-${i}`), relative = `${i}.txt`;
      await writeFile(path.join(body, relative), bytes);
      assets.push({ path: relative, bytes: bytes.length, sha256: sha(bytes) });
    }
    await writeFile(path.join(body, "runtime-manifest.json"), JSON.stringify({ releaseId, sourceRoot, files: assets }));
  }
  const marker = { kind: "agent-hub-test-contour", id: "fixture-contour" };
  const source = { releaseId: "release-3", contourId: marker.id, operationId: "refresh-original", headCommit: "exact-source", sourceRoot,
    port: 8877, model: "fake-codex", kind: "dev", branch: "dev" };
  const operation = { version: 1, revision: 3, history: [], current: {
    operationId: source.operationId, status: "ready", phase: "ready", revision: 3,
    releaseId: source.releaseId, previousReleaseId: "release-2", source: { headCommit: source.headCommit, sourceRoot, kind: "dev", branch: "dev" },
    target: { root: runtimeRoot, contourId: marker.id, port: source.port, model: source.model },
  } };
  for (const [name, value] of Object.entries({ ".agent-hub-test-contour.json": marker,
    "test-contour-source.json": source, "test-contour-operation.json": operation })) {
    await writeFile(path.join(runtimeRoot, name), JSON.stringify(value));
  }
  await writeRuntimePointer(runtimeRoot, { current: "release-3", previous: "release-2" });
  await mkdir(path.join(root, "maintenance"));
  const store = new MaintenanceOperationStore({ dataDir: path.join(root, "maintenance") });
  const owner = new RuntimeReleaseRetention({ runtimeRoot, store, testContour: true });
  const context = { ready: true, releaseId: "release-3" };
  const preview = () => owner.previewLegacyRetirement({ operationId: "legacy-disposition", releaseIds: ["release-1"], context });
  return { root, runtimeRoot, store, owner, context, preview, body: path.join(runtimeRoot, "releases/release-1") };
}

test("explicit legacy custody is a new canonical original; discovery and preview never adopt it", async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.owner.list({ limit: 10, context: f.context })).items, []);
  const pointer = await readFile(path.join(f.runtimeRoot, "current.json"));
  const preview = await f.preview();
  assert.deepEqual(await readFile(path.join(f.runtimeRoot, "current.json")), pointer);
  assert.equal(f.store.get("legacy-disposition"), null);
  const result = await f.owner.admitLegacyRetirement({ ...preview, context: f.context });
  assert.equal(result.status, "succeeded");
  assert.equal(result.phase, "runtime-custody-recorded");
  const current = await readRuntimePointer(f.runtimeRoot);
  assert.equal(current.current, "release-3"); assert.equal(current.previous, "release-2");
  assert.equal(current.runtimeRetention.retired[0].dispositionOperationId, "legacy-disposition");
  assert.equal(current.runtimeRetention.retired[0].operationId, undefined, "disposition is not a fabricated native-delete original");
  assert.ok(await readFile(path.join(f.body, "0.txt")));
  assert.equal((await f.owner.list({ limit: 10, context: f.context })).items.length, 1);
  const before = f.store.get(result.operationId).revision;
  assert.equal((await f.owner.admitLegacyRetirement({ ...preview, context: f.context })).revision, before);
});

test("current/previous, stale pointer, foreign metadata and substituted root refuse before admission", async t => {
  const f = await fixture(t);
  await assert.rejects(f.owner.previewLegacyRetirement({ operationId: "bad", releaseIds: ["release-2"], context: f.context }), /pinned/u);
  const preview = await f.preview();
  await writeRuntimePointer(f.runtimeRoot, { current: "release-3", previous: "release-2", changed: true });
  await assert.rejects(f.owner.admitLegacyRetirement({ ...preview, context: f.context }), /changed/u);
  assert.equal(f.store.get("legacy-disposition"), null);
  await writeRuntimePointer(f.runtimeRoot, { current: "release-3", previous: "release-2" });
  await rename(f.body, f.body + "-keep"); await mkdir(f.body);
  await writeFile(path.join(f.body, "runtime-manifest.json"), await readFile(path.join(f.body + "-keep", "runtime-manifest.json")));
  await assert.rejects(f.owner.admitLegacyRetirement({ ...preview, context: f.context }), /changed/u);
  assert.equal(f.store.get("legacy-disposition"), null);
});

test("lost custody terminal write stays UNKNOWN; exact same original readback settles without pointer replay", async t => {
  const f = await fixture(t), preview = await f.preview();
  const transition = f.store.transition.bind(f.store);
  let fail = true;
  f.store.transition = (...args) => {
    if (fail && args[1].status === "succeeded") { fail = false; throw new Error("lost terminal write"); }
    return transition(...args);
  };
  await assert.rejects(f.owner.admitLegacyRetirement({ ...preview, context: f.context }), /lost terminal write/u);
  assert.equal(f.store.get("legacy-disposition").status, "reconciling");
  const candidate = (await f.owner.list({ limit: 10, context: f.context })).items[0];
  assert.equal((await f.owner.preview({ candidate, context: f.context })).status, "retained");
  const pointer = await readFile(path.join(f.runtimeRoot, "current.json"));
  const restored = new RuntimeReleaseRetention({ runtimeRoot: f.runtimeRoot, store: f.store, testContour: true });
  const result = await restored.reconcileLegacyRetirement({ operationId: preview.plan.operationId, planHash: preview.planHash });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(await readFile(path.join(f.runtimeRoot, "current.json")), pointer);
  assert.equal((await restored.preview({ candidate, context: f.context })).status, "eligible");
});

test("a lost pre-pointer intake reply remains on its original; absence of a write never authorizes replay", async t => {
  const f = await fixture(t), preview = await f.preview();
  const create = f.store.create.bind(f.store);
  f.store.create = input => { create(input); throw new Error("lost intake reply"); };
  const pointer = await readFile(path.join(f.runtimeRoot, "current.json"));
  await assert.rejects(f.owner.admitLegacyRetirement({ ...preview, context: f.context }), /lost intake reply/u);
  const original = f.store.get("legacy-disposition");
  assert.equal(original.status, "running");
  const readback = await f.owner.reconcileLegacyRetirement({ operationId: original.operationId, planHash: preview.planHash });
  assert.equal(readback.revision, original.revision);
  await assert.rejects(f.owner.admitLegacyRetirement({ ...preview, context: f.context }), /UNKNOWN/u);
  assert.deepEqual(await readFile(path.join(f.runtimeRoot, "current.json")), pointer);
  assert.deepEqual((await f.owner.list({ limit: 10, context: f.context })).items, []);
});

test("unknown control custody, failed candidate and a prepared-source borrower stay pinned", async t => {
  const f = await fixture(t);
  const file = path.join(f.runtimeRoot, "test-contour-operation.json");
  const document = JSON.parse(await readFile(file, "utf8"));
  document.history.push({ operationId: "failed-preparation", status: "failed", releaseId: "release-1" });
  await writeFile(file, JSON.stringify(document));
  await assert.rejects(f.preview(), /pinned/u);
  document.history = []; document.current.status = "running";
  await writeFile(file, JSON.stringify(document));
  await assert.rejects(f.preview(), /custody-unproven/u);
  document.current.status = "ready";
  await writeFile(file, JSON.stringify(document));
  const sourceFile = path.join(f.runtimeRoot, "test-contour-source.json");
  const sourceBytes = await readFile(sourceFile), source = JSON.parse(sourceBytes);
  await writeFile(sourceFile, JSON.stringify({ ...source, model: "foreign-model" }));
  await assert.rejects(f.preview(), /custody-unproven/u);
  await writeFile(sourceFile, sourceBytes);
  const prepared = path.join(f.runtimeRoot, "releases", "prepared");
  await mkdir(prepared);
  await writeFile(path.join(prepared, "runtime-manifest.json"), JSON.stringify({ releaseId: "prepared", sourceRoot: f.body, files: [] }));
  await assert.rejects(f.preview(), /source-pinned/u);
  assert.equal(f.store.get("legacy-disposition"), null);
});

const addressed = f => ({ dispositionOperationId: "legacy-disposition", releaseId: "release-1",
  operationId: "package-delete-original", context: f.context });

test("legacy disposition reaches the real native owner as 64/1 partial batches on ONE delete original", async t => {
  if (process.platform !== "win32") return t.skip("Windows native retirement");
  const f = await fixture(t, { files: 65 }), preview = await f.preview();
  await f.owner.admitLegacyRetirement({ ...preview, context: f.context });
  const native = [];
  f.owner.retire = async (...args) => { const result = await retireSealedRuntimeRelease(...args); native.push(result); return result; };
  await f.owner.retireLegacyPackage(addressed(f));
  const first = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0];
  assert.equal(first.dispositionOperationId, "legacy-disposition");
  assert.notEqual(first.operationId, first.dispositionOperationId);
  assert.equal(f.store.get(first.operationId).status, "reconciling");
  await f.owner.retireLegacyPackage({ ...addressed(f), reconcile: true });
  assert.deepEqual(native.map(item => [item.status, item.files]), [["partial", 64], ["complete", 1]]);
  assert.equal(f.store.get(first.operationId).status, "succeeded");
  assert.equal(f.store.get("legacy-disposition").phase, "runtime-custody-recorded");
  await assert.rejects(lstat(f.body), { code: "ENOENT" });
  const pointer = await readRuntimePointer(f.runtimeRoot);
  assert.deepEqual(pointer.runtimeRetention.retired, []);
  for (const binding of [pointer.runtimeRetention.current, pointer.runtimeRetention.previous]) {
    assert.deepEqual(await captureRuntimeReleaseBinding(path.join(f.runtimeRoot, "releases", binding.releaseId), binding.releaseId), binding);
  }
});

test("foreign package bytes refuse native cleanup and preserve the same canonical UNKNOWN", async t => {
  if (process.platform !== "win32") return t.skip("Windows native retirement");
  const f = await fixture(t), preview = await f.preview();
  await f.owner.admitLegacyRetirement({ ...preview, context: f.context });
  await writeFile(path.join(f.body, "private.db"), "useful unique bytes");
  await assert.rejects(f.owner.retireLegacyPackage(addressed(f)), /sealed-runtime-outcome-unknown/u);
  const record = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0];
  assert.equal(f.store.get(record.operationId).status, "reconciling");
  assert.equal(f.store.get(record.operationId).outcome, "unknown");
  await assert.rejects(f.owner.retireLegacyPackage(addressed(f)), /UNKNOWN/u);
  assert.equal(await readFile(path.join(f.body, "private.db"), "utf8"), "useful unique bytes");
  assert.ok(await readFile(path.join(f.body, "0.txt")));
});

test("lost native completion is reconciled through the SAME admitted child without a second delete", async t => {
  if (process.platform !== "win32") return t.skip("Windows native retirement");
  const f = await fixture(t), preview = await f.preview();
  await f.owner.admitLegacyRetirement({ ...preview, context: f.context });
  let calls = 0;
  f.owner.retire = async (...args) => { calls++; await retireSealedRuntimeRelease(...args); throw new Error("lost native reply"); };
  await assert.rejects(f.owner.retireLegacyPackage(addressed(f)), /lost native reply/u);
  const originalId = (await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0].operationId;
  assert.equal(f.store.get(originalId).status, "reconciling");
  await assert.rejects(lstat(f.body), { code: "ENOENT" });
  const readback = await f.owner.retireLegacyPackage({ ...addressed(f), reconcile: true });
  assert.equal(calls, 1);
  assert.equal(readback.observation.status, "already-removed");
  assert.equal(readback.observation.logicalBytes, undefined, "absence readback is not reclaimed-byte evidence");
  assert.equal(f.store.get(originalId).status, "succeeded");
});

test("a foreign artifact original is never adopted, even under a succeeded disposition", async t => {
  const f = await fixture(t), preview = await f.preview();
  await f.owner.admitLegacyRetirement({ ...preview, context: f.context });
  f.store.create({ operationId: "package-delete-original", kind: "storage-retention", streamId: "agent-hub-runtime",
    threadId: "foreign-scope", status: "succeeded", phase: "removed", metadata: {} });
  await assert.rejects(f.owner.retireLegacyPackage(addressed(f)), /original-changed/u);
  assert.ok(await readFile(path.join(f.body, "0.txt")));
});

test("lost SQL terminal after pointer completion reconciles absence with no native replay", async t => {
  if (process.platform !== "win32") return t.skip("Windows native retirement");
  const f = await fixture(t), preview = await f.preview();
  await f.owner.admitLegacyRetirement({ ...preview, context: f.context });
  const transition = f.store.transition.bind(f.store);
  let fail = true, calls = 0;
  f.store.transition = (...args) => {
    if (fail && args[0] === "package-delete-original" && args[1].status === "succeeded") {
      fail = false; throw new Error("lost package terminal");
    }
    return transition(...args);
  };
  f.owner.retire = async (...args) => { calls++; return retireSealedRuntimeRelease(...args); };
  await assert.rejects(f.owner.retireLegacyPackage(addressed(f)), /lost package terminal/u);
  assert.equal(f.store.get("package-delete-original").status, "reconciling");
  assert.deepEqual((await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired, []);
  const readback = await f.owner.retireLegacyPackage({ ...addressed(f), reconcile: true });
  assert.equal(readback.operation.status, "succeeded");
  assert.equal(readback.observation.status, "already-removed");
  assert.equal(calls, 1);
});

test("lost artifact intake before pointer admission still requires a complete first native body", async t => {
  if (process.platform !== "win32") return t.skip("Windows native retirement");
  const f = await fixture(t, { files: 2 }), preview = await f.preview();
  await f.owner.admitLegacyRetirement({ ...preview, context: f.context });
  const create = f.store.create.bind(f.store);
  f.store.create = input => { const result = create(input); throw new Error("lost artifact intake"); };
  await assert.rejects(f.owner.retireLegacyPackage(addressed(f)), /lost artifact intake/u);
  f.store.create = create;
  assert.equal((await readRuntimePointer(f.runtimeRoot)).runtimeRetention.retired[0].operationId, undefined);
  await rm(path.join(f.body, "1.txt"));
  await assert.rejects(f.owner.retireLegacyPackage({ ...addressed(f), reconcile: true }), /runtime-missing-unadmitted-data/u);
  assert.ok(await readFile(path.join(f.body, "0.txt")), "no file was deleted after incomplete first-body validation");
  assert.equal(f.store.get("package-delete-original").status, "reconciling");
});

test("additional legacy intake preserves whole existing current/previous and unrelated retention custody", async t => {
  const f = await fixture(t);
  const pointer = await readRuntimePointer(f.runtimeRoot);
  const current = await captureRuntimeReleaseBinding(path.join(f.runtimeRoot, "releases/release-3"), "release-3");
  const previous = await captureRuntimeReleaseBinding(path.join(f.runtimeRoot, "releases/release-2"), "release-2");
  pointer.runtimeRetention = { version: 1, current: { ...current, observedBy: "kept-original-current" },
    previous: { ...previous, observedBy: "kept-original-rollback" }, retired: [], retainedOwnerEvidence: { original: "keep-whole" } };
  await writeRuntimePointer(f.runtimeRoot, pointer);
  const preview = await f.preview();
  await f.owner.admitLegacyRetirement({ ...preview, context: f.context });
  const after = await readRuntimePointer(f.runtimeRoot);
  assert.deepEqual(after.runtimeRetention.current, pointer.runtimeRetention.current);
  assert.deepEqual(after.runtimeRetention.previous, pointer.runtimeRetention.previous);
  assert.deepEqual(after.runtimeRetention.retainedOwnerEvidence, pointer.runtimeRetention.retainedOwnerEvidence);
});

test("finite foreground series holds real contour custody and joins an active native call before releasing it", async t => {
  if (process.platform !== "win32") return t.skip("Windows native retirement");
  const f = await fixture(t), preview = await f.preview(), events = [];
  let enter, release, child;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.owner.retire = async (...args) => {
    enter(); await gate;
    const result = await retireSealedRuntimeRelease(...args);
    events.push("native-close"); return result;
  };
  const series = f.owner.withLegacyRetirementSeries(async () => {
    await f.owner.admitLegacyRetirement({ ...preview, context: f.context });
    child = f.owner.retireLegacyPackage(addressed(f));
    await entered;
    events.push("callback-return");
    return "callback-did-not-await-native";
  });
  await entered;
  const contender = withInterprocessLocks([contourOperationLockTarget(f.runtimeRoot)], async () => { events.push("other-owner-entered"); });
  release();
  assert.equal(await series, "callback-did-not-await-native");
  await child; await contender;
  assert.deepEqual(events, ["callback-return", "native-close", "other-owner-entered"]);
  assert.equal(f.store.get("package-delete-original").status, "succeeded");
});

test("foreground series preserves the exact effect error and stops further owner admission", async t => {
  const f = await fixture(t), preview = await f.preview(), failure = new Error("exact native failure");
  let calls = 0;
  f.owner.retire = async () => { calls++; throw failure; };
  await assert.rejects(f.owner.withLegacyRetirementSeries(async () => {
    await f.owner.admitLegacyRetirement({ ...preview, context: f.context });
    await assert.rejects(f.owner.retireLegacyPackage(addressed(f)), error => error === failure);
    await assert.rejects(f.owner.retireLegacyPackage({ ...addressed(f), operationId: "next-should-not-intake" }), error => error === failure);
  }), error => error === failure);
  assert.equal(calls, 1);
  assert.equal(f.store.get("package-delete-original").status, "reconciling");
  assert.equal(f.store.get("next-should-not-intake"), null);
});
