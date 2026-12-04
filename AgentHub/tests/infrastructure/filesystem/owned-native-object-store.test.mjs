import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate as releaseWriter, setTimeout as wait } from "node:timers/promises";
import { taskGitIdentityHash } from "../../../src/domain/task-git-reference.mjs";
import { OwnedNativeObjectStore, nativeObjectStorageDescriptor, ownedPackIndexContains } from "../../../src/infrastructure/filesystem/owned-native-object-store.mjs";
import { mergeSelectedResults } from "../../../src/infrastructure/filesystem/native-release-merge.mjs";
import { MaintenanceOperationStore } from "../../../src/infrastructure/persistence/maintenance-operation-store.mjs";
import { inventoryNativeCapture } from "../../../src/infrastructure/filesystem/native-capture-inventory.mjs";
import { measureNativeCaptureAllocation } from "../../../src/infrastructure/filesystem/sealed-native-capture.mjs";

function gitAt(cwd, args, { input = null, stdoutFd = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, windowsHide: true, stdio: ["pipe", stdoutFd ?? "pipe", "pipe"] });
    const stdout = [], stderr = [];
    child.stdout?.on("data", b => stdout.push(b)); child.stderr.on("data", b => stderr.push(b));
    child.on("error", reject); child.on("close", c => c === 0 ? resolve(Buffer.concat(stdout).toString("utf8").trim())
      : reject(new Error(Buffer.concat(stderr).toString("utf8")))); child.stdin.end(input);
  });
}
async function fixture(t, extra = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "hub-objects-")));
  t.after(async () => {
    assert.equal(await realpath(root), root);
    assert.ok(path.basename(root).startsWith("hub-objects-"));
    assert.equal((await lstat(root)).isSymbolicLink(), false);
    await rm(root, { recursive: true, force: true });
  });
  const source = path.join(root, "source"), dataDir = path.join(root, "data");
  await mkdir(source); await mkdir(dataDir);
  await gitAt(source, ["init", "-b", "main"]);
  await writeFile(path.join(source, "history.bin"), randomBytes(1024 * 1024));
  await gitAt(source, ["add", "."]);
  await gitAt(source, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "base"]);
  const base = await gitAt(source, ["rev-parse", "HEAD"]);
  await writeFile(path.join(source, "change.txt"), "selected result\n"); await gitAt(source, ["add", "."]);
  await gitAt(source, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "task"]);
  const result = await gitAt(source, ["rev-parse", "HEAD"]);
  const store = new MaintenanceOperationStore({ dataDir });
  return { root, source, dataDir, base, result, store,
    objects: new OwnedNativeObjectStore({ dataDir, gitAt, store, withLease: fn => fn(), ...extra }) };
}
async function compose(f, suffix) {
  const root = path.join(f.root, suffix); await mkdir(root, { recursive: true });
  const identity = { policy: "native-dev-merge-v1", taskId: suffix, resultCommit: f.result,
    before: f.base, mainCommit: f.base, objectStorage: nativeObjectStorageDescriptor() };
  return mergeSelectedResults({ root, sourceRoot: f.source, baseCommit: f.base,
    tasks: [{ taskId: suffix, baseCommit: f.base, resultCommit: f.result }], identity, gitAt,
    provisionNativeObjects: input => f.objects.provision(input),
    readJson: file => readFile(file, "utf8").then(JSON.parse, e => { if (e.code === "ENOENT") return null; throw e; }),
    writeJson: (file, value) => writeFile(file, JSON.stringify(value)) });
}
async function objectFiles(root) {
  const files = [];
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!/^(?:[a-f0-9]{2}|pack)$/u.test(dir.name)) continue;
    for (const name of await readdir(path.join(root, dir.name))) {
      const p = path.join(root, dir.name, name), s = await lstat(p, { bigint: true });
      files.push({ path: p, name: dir.name + "/" + name, dev: String(s.dev), ino: String(s.ino), bytes: Number(s.size), nlink: Number(s.nlink) });
    }
  }
  return files;
}

test("v2 pack membership agrees with Git for ordinary and extended indexes", async t => {
  const f = await fixture(t);
  await gitAt(f.source, ["gc", "--quiet"]);
  const packs = path.join(f.source, ".git/objects/pack");
  const file = (await readdir(packs)).find(name => name.endsWith(".idx"));
  assert.ok(file);
  const checksum = file.slice(5, -4);
  const original = await readFile(path.join(packs, file));
  const pack = path.join(packs, file.slice(0, -4) + ".pack");
  const extendedPath = path.join(f.root, "extended.idx");
  await gitAt(f.source, ["index-pack", "--index-version=2,1", "-o", extendedPath, pack]);
  const extended = await readFile(extendedPath);
  assert.ok(extended.length > original.length);
  for (const bytes of [original, extended]) {
    const ids = (await gitAt(f.source, ["show-index"], { input: bytes }))
      .split(/\r?\n/u).map(line => line.split(" ")[1]);
    assert.ok(ids.length > 1);
    for (const id of ids) assert.equal(ownedPackIndexContains(bytes, checksum, new Set([id])), true);
    assert.equal(ownedPackIndexContains(bytes, checksum, new Set(["0".repeat(40)])), false);
  }
  const damaged = Buffer.from(original);
  damaged.writeUInt32BE(0xffffffff, 8);
  createHash("sha1").update(damaged.subarray(0, -20)).digest().copy(damaged, damaged.length - 20);
  assert.throws(() => ownedPackIndexContains(damaged, checksum, new Set([f.result])), /malformed/u);
  assert.throws(() => ownedPackIndexContains(original, "0".repeat(40), new Set([f.result])), /malformed/u);
  const legacyPath = path.join(f.root, "legacy.idx");
  await gitAt(f.source, ["index-pack", "--index-version=1", "-o", legacyPath, pack]);
  const legacy = await readFile(legacyPath);
  assert.equal(ownedPackIndexContains(legacy, checksum, new Set([f.result])), null);
  assert.match(await gitAt(f.source, ["show-index"], { input: legacy }), new RegExp(f.result, "u"));
});

test("a fresh consumer stops before linking when ownership changes", async t => {
  const ownerLost = new Error("fixture owner changed after consumer configuration");
  let ready = false;
  let consumer;
  const f = await fixture(t, {
    assertCurrent: async () => { if (ready) throw ownerLost; },
    async gitAt(cwd, args, options) {
      const result = await gitAt(cwd, args, options);
      if (cwd === consumer && args.includes("config") && args.includes("gc.auto")) ready = true;
      return result;
    },
  });
  consumer = path.join(f.root, "one", "repository");
  await assert.rejects(compose(f, "one"), error => error === ownerLost);
  assert.equal(ready, true);
  assert.deepEqual(await readdir(path.join(consumer, ".git", "objects", "pack")), []);
});

for (const replacement of ["pack file", "pack directory"]) {
  test("consumer refuses a replaced " + replacement + " before durable success", async t => {
    let repository, replacedPath, originalPath, replacementIdentity;
    const f = await fixture(t, { async gitAt(cwd, args, options) {
      const output = await gitAt(cwd, args, options);
      if (cwd === repository && args.includes("fsck") && !replacedPath) {
        const packDir = path.join(repository, ".git", "objects", "pack");
        const names = await readdir(packDir);
        replacedPath = replacement === "pack directory"
          ? packDir : path.join(packDir, names.find(name => name.endsWith(".pack")));
        originalPath = path.join(f.root, "retained-original");
        await rename(replacedPath, originalPath);
        if (replacement === "pack directory") {
          await mkdir(replacedPath);
          for (const name of names) await link(path.join(originalPath, name), path.join(replacedPath, name));
        } else {
          await writeFile(replacedPath, await readFile(originalPath));
        }
        replacementIdentity = (await lstat(replacedPath, { bigint: true })).ino;
        assert.notEqual(replacementIdentity, (await lstat(originalPath, { bigint: true })).ino);
      }
      return output;
    } });
    repository = path.join(f.root, "consumer");
    const identityHash = "e".repeat(64);
    const input = { repository, sourceRoot: f.source, inputs: [f.result], identityHash };
    await assert.rejects(f.objects.provision(input), /object links changed before completion/u);
    const receipt = f.store.getReadonly("native-object-consumer:" + identityHash);
    assert.notEqual(receipt.status, "succeeded");
    await assert.rejects(f.objects.provision(input), /requires its original recovery/u);
    assert.equal((await lstat(replacedPath, { bigint: true })).ino, replacementIdentity);
    if (replacement === "pack file") assert.deepEqual(await readFile(replacedPath), await readFile(originalPath));
  });
}

for (const change of ["external object store", "owner loss"]) {
  test("consumer refuses " + change + " after waiting for SQLite", async t => {
    const unblock = Promise.withResolvers();
    const ownerLost = new Error("fixture owner changed in the SQLite queue");
    let repository, alternates, queuedChange, lost = false;
    const f = await fixture(t, {
      assertCurrent: async () => { if (lost) throw ownerLost; },
      async gitAt(cwd, args, options) {
        const output = await gitAt(cwd, args, options);
        if (cwd === repository && args.includes("fsck") && !queuedChange) {
          const runMutation = f.store.runRestartMutation.bind(f.store);
          queuedChange = runMutation(async () => {
            await unblock.promise;
            if (change === "owner loss") lost = true;
            else await writeFile(alternates, alternateContents);
          });
          f.store.runRestartMutation = (...args) => {
            f.store.runRestartMutation = runMutation;
            const result = runMutation(...args);
            unblock.resolve();
            return result;
          };
        }
        return output;
      },
    });
    const alternateContents = path.join(f.source, ".git", "objects") + "\n";
    repository = path.join(f.root, "consumer");
    alternates = path.join(repository, ".git", "objects", "info", "alternates");
    const identityHash = "d".repeat(64);
    const input = { repository, sourceRoot: f.source, inputs: [f.result], identityHash };
    try {
      await assert.rejects(f.objects.provision(input), change === "owner loss"
        ? error => error === ownerLost : /Native consumer cannot borrow objects/u);
    } finally {
      unblock.resolve();
      await queuedChange;
    }
    assert.notEqual(f.store.getReadonly("native-object-consumer:" + identityHash).status, "succeeded");
    if (change === "external object store") assert.equal(await readFile(alternates, "utf8"), alternateContents);
    else assert.equal(lost, true);
  });
}

test("two native consumers share one physical pack and retain independent metadata and history", async t => {
  let showIndexCalls = 0;
  const f = await fixture(t, { gitAt(cwd, args, options) {
    if (args.includes("show-index")) showIndexCalls += 1;
    return gitAt(cwd, args, options);
  } });
  const primaryHead = await gitAt(f.source, ["rev-parse", "HEAD"]), refs = await gitAt(f.source, ["show-ref"]);
  const first = await compose(f, "one"), second = await compose(f, "two");
  assert.equal(showIndexCalls, 0);
  assert.equal(first.tree, await gitAt(f.source, ["rev-parse", f.result + "^{tree}"]));
  assert.equal(second.tree, first.tree);
  const firstRepo = path.join(f.root, "one/repository"), secondRepo = path.join(f.root, "two/repository");
  const a = (await objectFiles(path.join(firstRepo, ".git/objects"))).filter(x => x.name.startsWith("pack/"));
  const b = (await objectFiles(path.join(secondRepo, ".git/objects"))).filter(x => x.name.startsWith("pack/"));
  assert.equal(await gitAt(firstRepo, ["show", "-s", "--format=%P", first.head]), f.base + " " + f.result);
  assert.equal(await gitAt(secondRepo, ["show", "-s", "--format=%P", second.head]), f.base + " " + f.result);
  for (const files of [a, b]) {
    assert.equal(files.filter(file => file.name.endsWith(".pack")).length, 1);
    assert.equal(files.filter(file => file.name.endsWith(".idx")).length, 1);
  }
  const pool = (await objectFiles(path.join(f.objects.repository, "objects"))).filter(x => x.name.startsWith("pack/"));
  const key = file => file.dev + ":" + file.ino;
  const distinctBytes = files => [...new Map(files.map(file => [key(file), file.bytes])).values()]
    .reduce((sum, bytes) => sum + bytes, 0);
  assert.equal(distinctBytes([...pool, ...a, ...b]), distinctBytes(pool), "consumers allocate no duplicate pack or index payload");
  assert.ok(a.every(x => x.nlink === 3) && b.every(x => x.nlink === 3));
  assert.ok((await lstat(path.join(firstRepo, ".git/index"))).ino !== (await lstat(path.join(secondRepo, ".git/index"))).ino);
  await gitAt(firstRepo, ["update-ref", "refs/heads/private-one", f.base]);
  await assert.rejects(gitAt(secondRepo, ["rev-parse", "--verify", "refs/heads/private-one"]));
  await assert.rejects(readFile(path.join(firstRepo, ".git/objects/info/alternates")), { code: "ENOENT" });
  const expected = createHash("sha256").update(await readFile(path.join(secondRepo, "history.bin"))).digest("hex");
  await rm(f.objects.root, { recursive: true, force: true });
  await gitAt(firstRepo, ["gc", "--prune=now"]);
  await rm(path.join(f.root, "one"), { recursive: true, force: true });
  await gitAt(secondRepo, ["fsck", "--full"]);
  assert.equal(createHash("sha256").update(await readFile(path.join(secondRepo, "history.bin"))).digest("hex"), expected);
  assert.equal(await gitAt(f.source, ["rev-parse", "HEAD"]), primaryHead);
  assert.equal(await gitAt(f.source, ["show-ref"]), refs);
});

test("lost completed consumer reply recovers same SQLite original without another import or link effect", async t => {
  let injected = false;
  const f = await fixture(t, { afterCheckpoint: async phase => { if (phase === "linked" && !injected) { injected = true; throw Error("lost linked reply"); } } });
  await assert.rejects(compose(f, "one"), /lost linked reply/u);
  const repo = path.join(f.root, "one/repository"), before = await objectFiles(path.join(repo, ".git/objects"));
  const originalJournal = JSON.parse(await readFile(path.join(f.root, "one/merge.json"), "utf8"));
  const result = await mergeSelectedResults({ root: path.join(f.root, "one"), sourceRoot: f.source, baseCommit: f.base,
    tasks: [{ taskId: "one", baseCommit: f.base, resultCommit: f.result }], identity: originalJournal.identity, gitAt,
    provisionNativeObjects: input => f.objects.provision(input), readJson: file => readFile(file, "utf8").then(JSON.parse),
    writeJson: (file, value) => writeFile(file, JSON.stringify(value)) });
  assert.equal(result.tree, await gitAt(f.source, ["rev-parse", f.result + "^{tree}"]));
  const after = new Map((await objectFiles(path.join(repo, ".git/objects"))).map(x => [x.path, x]));
  for (const file of before) assert.deepEqual(after.get(file.path), file);
  const final = JSON.parse(await readFile(path.join(f.root, "one/merge.json"), "utf8"));
  const row = f.store.getReadonly(final.objectStorage.operationId);
  assert.equal(row.status, "succeeded"); assert.equal(row.revision, process.platform === "win32" ? 3 : 2);
});

for (const scenario of ["fresh checkout", "torn plan staging", "lost reply after plan publication",
  "unproved legacy checkout", "replaced checkout", "repacked pool",
  "foreign index", "late pack replacement", "lost cancellation write"]) {
  test("linked native consumer SQLite cancellation: " + scenario, { skip: process.platform !== "win32" }, async t => {
    let repository, blocker, lockAttempts = 0;
    const f = await fixture(t, { async gitAt(cwd, args, options) {
      const output = await gitAt(cwd, args, options);
      if (cwd === repository && args.includes("fsck") && lockAttempts === 0) {
        blocker = new DatabaseSync(path.join(f.dataDir, "runtime.sqlite"));
        blocker.exec("BEGIN IMMEDIATE");
        lockAttempts += 1;
      }
      return output;
    } });
    repository = path.join(f.root, "one", "repository");
    const journalFile = path.join(path.dirname(repository), "merge.json");
    try {
      await assert.rejects(compose(f, "one"), /database is locked/u);
    } finally {
      blocker?.exec("ROLLBACK");
      blocker?.close();
    }
    const journal = JSON.parse(await readFile(journalFile, "utf8"));
    const operationId = "native-object-consumer:" + taskGitIdentityHash(journal.identity);
    const original = f.store.getReadonly(operationId);
    const importId = original.metadata.objectStorage.importOperationId;
    assert.equal(journal.provisioningObjects, true);
    assert.equal(original.status, "running");
    assert.equal(original.phase, "consumer-checkout-owned");
    assert.equal(original.revision, 2);
    assert.ok(original.metadata.checkoutCustody[".git"]);
    assert.equal(original.metadata.physicalGit, undefined);
    assert.equal(f.store.getReadonly(importId).status, "succeeded");
    const head = await gitAt(f.source, ["rev-parse", "HEAD"]);
    const refs = await gitAt(f.source, ["show-ref"]);
    const before = await objectFiles(path.join(repository, ".git", "objects"));
    const originalGit = await lstat(path.join(repository, ".git"), { bigint: true });
    assert.ok(before.length > 0);
    t.diagnostic(JSON.stringify({ consumer: original.status, revision: original.revision,
      import: "succeeded", objectStorage: journal.objectStorage ?? null, linkedFiles: before.length }));

    if (scenario === "unproved legacy checkout") {
      const legacy = { ...original, status: "requested", phase: "requested", revision: 1,
        metadata: { objectStorage: original.metadata.objectStorage } };
      const fixtureDatabase = new DatabaseSync(path.join(f.dataDir, "runtime.sqlite"));
      try {
        fixtureDatabase.prepare("UPDATE maintenance_operations SET status = ?, revision = ?, operation_json = ? WHERE operation_id = ?")
          .run("requested", 1, JSON.stringify(legacy), operationId);
      } finally { fixtureDatabase.close(); }
      await assert.rejects(compose(f, "one"), /missing original checkout custody/u);
      assert.deepEqual(await objectFiles(path.join(repository, ".git", "objects")), before);
      assert.equal((await lstat(path.join(repository, ".git"), { bigint: true })).ino, originalGit.ino);
      assert.equal(f.store.getReadonly(operationId).revision, 1);
      return;
    }
    if (scenario === "torn plan staging") {
      const inventory = await inventoryNativeCapture(repository, { allowSharedObjects: true });
      const sha256 = createHash("sha256").update(JSON.stringify(inventory)).digest("hex");
      const directory = path.join(path.dirname(repository), "consumer-cancel-" + sha256 + ".plan");
      const staging = directory + ".stage-00000000-0000-4000-8000-000000000001";
      await mkdir(staging);
      await writeFile(path.join(staging, "plan.json"), "");
    }
    if (scenario === "lost reply after plan publication") {
      const transition = f.store.transition.bind(f.store);
      f.store.transition = (id, patch, options) => {
        if (patch.phase === "consumer-cancelling-before-checkpoint") {
          f.store.transition = transition;
          throw Error("fixture interrupted after publishing the cancellation plan");
        }
        return transition(id, patch, options);
      };
      await assert.rejects(compose(f, "one"), /fixture interrupted after publishing/u);
      assert.deepEqual(f.store.getReadonly(operationId), original);
      assert.deepEqual(await objectFiles(path.join(repository, ".git", "objects")), before);
      const names = (await readdir(path.dirname(repository))).filter(name => name.startsWith("consumer-cancel-"));
      assert.equal(names.length, 1);
      assert.match(names[0], /^consumer-cancel-[a-f0-9]{64}\.plan$/u);
      const plan = path.join(path.dirname(repository), names[0], "plan.json");
      assert.equal((await lstat(plan, { bigint: true })).nlink, 1n);
      const sha256 = createHash("sha256").update(await readFile(plan)).digest("hex");
      assert.equal(names[0], "consumer-cancel-" + sha256 + ".plan");
      const alias = path.join(f.root, "unexpected-plan-alias");
      await link(plan, alias);
      await assert.rejects(compose(f, "one"), /cancellation plan must have one link/u);
      assert.deepEqual(f.store.getReadonly(operationId), original);
      await rm(alias);
    }
    if (scenario === "replaced checkout") {
      const saved = path.join(f.root, "retained-original");
      await rename(repository, saved);
      for (const dir of [".git/refs/heads", ".git/refs/tags", ".git/objects/info", ".git/objects/pack"]) {
        await mkdir(path.join(repository, dir), { recursive: true });
      }
      for (const entry of before) {
        const relative = path.join(".git", "objects", entry.name);
        await link(path.join(saved, relative), path.join(repository, relative));
      }
      for (const file of ["HEAD", "config"]) {
        await writeFile(path.join(repository, ".git", file), await readFile(path.join(saved, ".git", file)));
      }
      await assert.rejects(compose(f, "one"), /original checkout directory was replaced/u);
      assert.deepEqual(f.store.getReadonly(operationId), original);
      assert.ok((await lstat(repository)).isDirectory());
      assert.ok((await lstat(saved)).isDirectory());
      return;
    }
    if (scenario === "repacked pool") {
      // Keep an independent historical consumer after the original pool names go away.
      const peer = path.join(f.root, "peer");
      await f.objects.provision({ repository: peer, sourceRoot: f.source,
        inputs: [f.base, f.result], identityHash: "e".repeat(64) });
      const extra = await gitAt(f.objects.repository, ["hash-object", "-w", "--stdin"], { input: "extra retained blob" });
      await gitAt(f.objects.repository, ["update-ref", "refs/agent-hub/extra-fixture", extra]);
      await gitAt(f.objects.repository, ["gc", "--prune=now"]);
      const afterGc = await objectFiles(path.join(f.objects.repository, "objects"));
      assert.ok(before.every(file => !afterGc.some(alias => alias.ino === file.ino)));
      assert.equal(await gitAt(peer, ["show", f.result + ":change.txt"]), "selected result");
    }
    if (scenario === "foreign index") {
      const index = path.join(repository, ".git", "index");
      await writeFile(index, "foreign index");
      await assert.rejects(compose(f, "one"), /checkout layout changed/u);
      assert.equal(await readFile(index, "utf8"), "foreign index");
      assert.equal(f.store.getReadonly(operationId).revision, 2);
      return;
    }
    if (scenario === "late pack replacement") {
      const pack = path.join(repository, ".git", "objects", "pack");
      const displaced = path.join(f.root, "retained-pack");
      f.objects.afterCheckpoint = async phase => {
        if (phase === "consumer-cancelling-before-checkpoint") {
          await rename(pack, displaced);
          await mkdir(pack);
          for (const name of await readdir(displaced)) await link(path.join(displaced, name), path.join(pack, name));
        }
      };
      await assert.rejects(compose(f, "one"), /native|identity|changed/u);
      assert.equal(f.store.getReadonly(operationId).phase, "consumer-cancelling-before-checkpoint");
      assert.notEqual((await lstat(pack, { bigint: true })).ino, (await lstat(displaced, { bigint: true })).ino);
      assert.deepEqual(await readdir(pack), await readdir(displaced));
      return;
    }

    if (scenario === "lost cancellation write") {
      const transition = f.store.transition.bind(f.store);
      f.store.transition = (id, patch, options) => {
        if (patch.phase === "consumer-cancelled-before-checkpoint") {
          f.store.transition = transition;
          throw Error("fixture cancellation write interrupted");
        }
        return transition(id, patch, options);
      };
      await assert.rejects(compose(f, "one"), /fixture cancellation write interrupted/u);
      await assert.rejects(lstat(repository), { code: "ENOENT" });
      assert.equal(f.store.getReadonly(operationId).phase, "consumer-cancelling-before-checkpoint");
    }

    const result = await compose(f, "one");
    const recovered = JSON.parse(await readFile(journalFile, "utf8"));
    assert.equal(result.tree, await gitAt(f.source, ["rev-parse", f.result + "^{tree}"]));
    assert.notEqual(recovered.objectStorage.operationId, operationId);
    assert.equal(recovered.objectStorage.importOperationId, importId);
    const cancelled = f.store.getReadonly(operationId), retry = f.store.getReadonly(recovered.objectStorage.operationId);
    assert.equal(cancelled.status, "failed");
    assert.equal(cancelled.outcome, "cancelled-before-linked");
    assert.equal(retry.status, "succeeded");
    assert.equal(retry.metadata.previousCancelledConsumer, operationId);
    assert.notEqual((await lstat(path.join(repository, ".git"), { bigint: true })).ino, originalGit.ino);
    const preserved = new Map((await objectFiles(path.join(repository, ".git", "objects"))).map(file => [file.name, file]));
    if (scenario !== "repacked pool") {
      for (const file of before) assert.deepEqual(preserved.get(file.name), file);
    }
    assert.equal(await gitAt(f.objects.repository, ["show", f.result + ":change.txt"]), "selected result");
    assert.equal((await compose(f, "one")).head, result.head);
    assert.deepEqual(f.store.getReadonly(operationId), cancelled);
    assert.equal(await gitAt(f.source, ["rev-parse", "HEAD"]), head);
    assert.equal(await gitAt(f.source, ["show-ref"]), refs);
  });
}

test("native consumer uses the recorded checkout for the first object link", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  const repository = path.join(f.root, "one", "repository");
  const displaced = path.join(f.root, "retained-original");
  let bound;
  f.objects.afterCheckpoint = async (phase, row) => {
    if (phase !== "consumer-checkout-owned") return;
    bound = row;
    await rename(repository, displaced);
    for (const dir of [".git/refs/heads", ".git/refs/tags", ".git/objects/info", ".git/objects/pack"]) {
      await mkdir(path.join(repository, dir), { recursive: true });
    }
    for (const file of ["HEAD", "config"]) {
      await writeFile(path.join(repository, ".git", file), await readFile(path.join(displaced, ".git", file)));
    }
  };
  await assert.rejects(compose(f, "one"), /changed before completion|checkout directory was replaced/u);
  assert.ok(bound);
  assert.deepEqual(f.store.getReadonly(bound.operationId), bound);
  assert.deepEqual(await objectFiles(path.join(repository, ".git", "objects")), []);
  assert.deepEqual(await objectFiles(path.join(displaced, ".git", "objects")), []);
  assert.notEqual((await lstat(repository, { bigint: true })).ino, (await lstat(displaced, { bigint: true })).ino);
});

test("native consumer linked checkpoint rechecks recorded Git directories", { skip: process.platform !== "win32" }, async t => {
  let repository, displaced, bound;
  const f = await fixture(t, { async gitAt(cwd, args, options) {
    const output = await gitAt(cwd, args, options);
    if (cwd === repository && args.includes("--connectivity-only")) {
      const tags = path.join(repository, ".git", "refs", "tags");
      await rename(tags, displaced);
      await mkdir(tags);
    }
    return output;
  }, async afterCheckpoint(phase, row) {
    if (phase === "consumer-checkout-owned") bound = row;
  } });
  repository = path.join(f.root, "one", "repository");
  displaced = path.join(f.root, "retained-tags");
  await assert.rejects(compose(f, "one"), /changed before completion/u);
  assert.ok(bound);
  assert.deepEqual(f.store.getReadonly(bound.operationId), bound);
  assert.equal(String((await lstat(displaced, { bigint: true })).ino), bound.metadata.checkoutCustody[".git/refs/tags"].ino);
  assert.ok((await objectFiles(path.join(repository, ".git", "objects"))).length > 0);
});

test("an interrupted original checkout can be cancelled before any object links", {
  skip: process.platform !== "win32",
}, async t => {
  let stopped = false;
  const f = await fixture(t, { afterCheckpoint: async phase => {
    if (phase === "consumer-checkout-owned" && !stopped) {
      stopped = true;
      throw Error("fixture checkout allocated");
    }
  } });
  await assert.rejects(compose(f, "one"), /fixture checkout allocated/u);
  const root = path.join(f.root, "one");
  const journal = JSON.parse(await readFile(path.join(root, "merge.json"), "utf8"));
  const id = "native-object-consumer:" + taskGitIdentityHash(journal.identity);
  assert.deepEqual(await objectFiles(path.join(root, "repository", ".git", "objects")), []);
  const result = await compose(f, "one");
  assert.equal(result.tree, await gitAt(f.source, ["rev-parse", f.result + "^{tree}"]));
  assert.equal(f.store.getReadonly(id).outcome, "cancelled-before-linked");
});

test("a brief SQLite contention retries even when the first link proof was slow", async t => {
  const f = await fixture(t);
  const queue = f.store.runRestartMutation.bind(f.store);
  const transition = f.store.transition.bind(f.store);
  let armed = false, attempts = 0, release;
  f.store.runRestartMutation = (operation, options) => queue(async () => {
    if (armed && attempts === 0) await wait(75);
    return operation();
  }, { ...options, timeoutMs: 40 });
  f.store.transition = (id, patch, options) => {
    if (patch.phase === "linked") {
      attempts += 1;
      if (attempts === 1) {
        const writer = new DatabaseSync(path.join(f.dataDir, "runtime.sqlite"));
        writer.exec("BEGIN IMMEDIATE");
        release = releaseWriter().then(() => { writer.exec("ROLLBACK"); writer.close(); });
      }
    }
    return transition(id, patch, options);
  };
  const realGitAt = f.objects.gitAt;
  f.objects.gitAt = async (cwd, args, options) => {
    const result = await realGitAt(cwd, args, options);
    if (path.basename(cwd) === "repository" && args.includes("fsck")) armed = true;
    return result;
  };
  try {
    await compose(f, "one");
  } finally {
    await release;
  }
  assert.equal(attempts, 2);
});

test("a later distinct selection imports only missing objects and preserves the first live consumer", async t => {
  const f = await fixture(t), first = await compose(f, "one");
  const packsBefore = await objectFiles(path.join(f.objects.repository, "objects"));
  await writeFile(path.join(f.source, "later.txt"), "later selected source\n");
  await gitAt(f.source, ["add", "."]);
  await gitAt(f.source, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "later"]);
  f.result = await gitAt(f.source, ["rev-parse", "HEAD"]);
  const second = await compose(f, "two");
  assert.equal(second.tree, await gitAt(f.source, ["rev-parse", f.result + "^{tree}"]));
  const prior = new Set(packsBefore.map(f => f.dev + ":" + f.ino));
  const added = (await objectFiles(path.join(f.objects.repository, "objects"))).filter(f => !prior.has(f.dev + ":" + f.ino));
  assert.ok(added.reduce((n, f) => n + f.bytes, 0) < 64 * 1024, JSON.stringify(added));
  await gitAt(path.join(f.root, "one/repository"), ["fsck", "--full"]);
  assert.equal(await gitAt(path.join(f.root, "one/repository"), ["rev-parse", "HEAD"]), first.head);
  await gitAt(f.objects.repository, ["gc", "--prune=now"]);
  const third = await compose(f, "three");
  assert.equal(third.tree, second.tree);
  await gitAt(path.join(f.root, "one/repository"), ["fsck", "--full"]);
  await gitAt(path.join(f.root, "two/repository"), ["fsck", "--full"]);
});

test("new release consumers link existing packs and import only newly selected objects", async t => {
  const packSizes = [];
  const f = await fixture(t, {
    async gitAt(cwd, args, options) {
      if (args.includes("pack-objects")) {
        packSizes.push(options.input.trim().split("\n").length);
      }
      return gitAt(cwd, args, options);
    },
  });
  const inputs = [f.base, f.result];
  const donor = path.join(f.root, "donor");
  const identityHash = "a".repeat(64);
  await f.objects.provision({ sourceRoot: f.source, repository: donor, inputs, identityHash });
  const cold = path.join(f.root, "cold");
  await f.objects.provision({ sourceRoot: f.source, repository: cold, inputs, identityHash: "d".repeat(64) });
  assert.equal(packSizes.length, 1, "the completed exact intake already holds the full cold pack");
  const exact = path.join(f.root, "exact");
  await f.objects.provision({ sourceRoot: donor, repository: exact, inputs, identityHash: "b".repeat(64) });
  assert.equal(packSizes.length, 1, "an exact prefix requires no pack encoding");
  await writeFile(path.join(f.source, "later.txt"), "later selection\n");
  await gitAt(f.source, ["add", "."]);
  await gitAt(f.source, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "later"]);
  const later = await gitAt(f.source, ["rev-parse", "HEAD"]);
  await gitAt(donor, ["-c", "fetch.unpackLimit=1", "fetch", f.source, later]);
  const incremental = path.join(f.root, "incremental");
  const selected = [...inputs, later];
  await f.objects.provision({ sourceRoot: donor, repository: incremental, inputs: selected,
    identityHash: "c".repeat(64) });
  assert.deepEqual(packSizes.slice(1), [3], "only the new commit, tree and blob enter the delta pack");
  const packs = root => objectFiles(path.join(root, ".git", "objects"));
  const [donorFiles, incrementalFiles] = await Promise.all([packs(donor), packs(incremental)]);
  const shared = donorFiles.filter(file => /\.(?:idx|pack)$/u.test(file.name));
  assert.ok(shared.length >= 2);
  const reused = shared.filter(file => incrementalFiles.some(alias => alias.name === file.name));
  assert.equal(reused.length, 2, "the original pack and index are shared");
  for (const file of reused) {
    const alias = incrementalFiles.find(item => item.name === file.name);
    assert.equal(alias.bytes, file.bytes);
    assert.equal(alias.ino, file.ino);
    assert.equal(alias.dev, file.dev);
  }
  await gitAt(incremental, ["fsck", "--full", ...selected]);
});

test("an interrupted import keeps and completes its SAME original after canonical UNKNOWN recovery", async t => {
  let injected = false, originalId;
  const f = await fixture(t, { afterCheckpoint: async (phase, row) => {
    if (phase === "import-intent" && !injected) { injected = true; originalId = row.operationId; throw Error("lost intake reply"); }
  } });
  await assert.rejects(compose(f, "one"), /lost intake reply/u);
  assert.equal(f.store.recoverInterrupted({ operationIds: [originalId] })[0].status, "reconciling");
  const result = await compose(f, "one");
  assert.equal(result.tree, await gitAt(f.source, ["rev-parse", f.result + "^{tree}"]));
  const journal = JSON.parse(await readFile(path.join(f.root, "one/merge.json"), "utf8"));
  assert.equal(journal.objectStorage.importOperationId, originalId);
  assert.equal(f.store.getReadonly(originalId).status, "succeeded");
});

test("foreign existing consumer, pool replacement and ambient graft refuse without replacing data", async t => {
  const f = await fixture(t);
  const first = await compose(f, "one"); assert.equal(first.tree, await gitAt(f.source, ["rev-parse", f.result + "^{tree}"]));
  const target = path.join(f.root, "foreign"); await mkdir(target); await writeFile(path.join(target, "useful"), "preserve");
  await assert.rejects(f.objects.provision({ sourceRoot: f.source, repository: target, inputs: [f.base, f.result], identityHash: "a".repeat(64) }), /original recovery/u);
  assert.equal(await readFile(path.join(target, "useful"), "utf8"), "preserve");
  const old = process.env.GIT_GRAFT_FILE; process.env.GIT_GRAFT_FILE = path.join(f.root, "external-graft");
  try { await assert.rejects(compose(f, "graft"), /Ambient Git/u); }
  finally { if (old === undefined) delete process.env.GIT_GRAFT_FILE; else process.env.GIT_GRAFT_FILE = old; }
  await rm(f.objects.repository, { recursive: true, force: true }); await mkdir(f.objects.repository);
  await assert.rejects(compose(f, "replaced"), /store replaced/u);
});

async function archiveSource(f) {
  return { sourceRoot: f.source, binding: { fixture: "archive intake lifetime" },
    inventory: await inventoryNativeCapture(f.source), assertCurrent: async () => {} };
}
const intakeAliases = async objects => (await readdir(objects.root)).filter(n => /^import-[a-f0-9]{64}\.(?:pack|idx)$/u.test(n)).sort();

test("archive retires intake aliases before leased GC without losing originals or live consumer links", async t => {
  const f = await fixture(t), input = await archiveSource(f);
  const archived = await f.objects.archive(input);
  assert.deepEqual(await intakeAliases(f.objects), []);
  const consumer = path.join(f.root, "live-consumer");
  await f.objects.provision({ sourceRoot: f.source, repository: consumer, inputs: [f.base, f.result], identityHash: "b".repeat(64) });
  const beforeLinks = await objectFiles(path.join(consumer, ".git/objects"));
  const before = process.platform === "win32" ? await measureNativeCaptureAllocation([f.objects.root]) : null;
  await f.objects.withArchiveLease(archived.archive, async () => gitAt(f.objects.repository, ["gc", "--prune=now"]));
  const verified = await f.objects.readArchive(archived.archive);
  assert.deepEqual(verified.manifest, archived.manifest);
  for (const object of archived.manifest.objects) await gitAt(f.objects.repository, ["cat-file", "-e", object.oid]);
  for (const file of archived.manifest.files) assert.equal(await gitAt(f.objects.repository, ["cat-file", "-t", file.blob]), "blob");
  const afterLinks = await objectFiles(path.join(consumer, ".git/objects"));
  assert.deepEqual(afterLinks.map(({nlink, ...x}) => x), beforeLinks.map(({nlink, ...x}) => x));
  await gitAt(consumer, ["fsck", "--full", "--no-dangling", f.result]);
  if (before) {
    const after = await measureNativeCaptureAllocation([f.objects.root]);
    assert.ok(after.uniqueAllocatedBytes <= before.uniqueAllocatedBytes + 128 * 1024, JSON.stringify({ before, after }));
    t.diagnostic("Archive intake FileStandardInfo allocation " + JSON.stringify({ before, after }));
  }
});

test("lost durable archive reply retires aliases on SAME successful original reentry", async t => {
  let once = true, original;
  const f = await fixture(t, { afterCheckpoint: async (phase, row) => {
    if (phase === "archived" && once) { once = false; original = row; throw Error("lost archived reply"); }
  } });
  const input = await archiveSource(f);
  await assert.rejects(f.objects.archive(input), /lost archived reply/u);
  assert.equal(f.store.getReadonly(original.operationId).status, "succeeded");
  assert.equal((await intakeAliases(f.objects)).length, 2);
  const archived = await f.objects.archive(input);
  assert.equal(archived.archive.operationId, original.operationId);
  assert.equal(f.store.getReadonly(original.operationId).revision, original.revision);
  assert.deepEqual(await intakeAliases(f.objects), []);
  await f.objects.withArchiveLease(archived.archive, async () => gitAt(f.objects.repository, ["gc", "--prune=now"]));
  await f.objects.readArchive(archived.archive);
});

test("lost durable import reply retires aliases on SAME successful import reentry", async t => {
  let once = true, original;
  const f = await fixture(t, { afterCheckpoint: async (phase, row) => {
    if (phase === "imported" && once) { once = false; original = row; throw Error("lost imported reply"); }
  } });
  await assert.rejects(compose(f, "one"), /lost imported reply/u);
  assert.equal((await intakeAliases(f.objects)).length, 2);
  await compose(f, "one");
  assert.equal(f.store.getReadonly(original.operationId).revision, original.revision);
  assert.deepEqual(await intakeAliases(f.objects), []);
});

test("foreign intake alias refuses before unlinking either original alias", async t => {
  let once = true;
  const f = await fixture(t, { afterCheckpoint: async phase => {
    if (phase === "archived" && once) { once = false; throw Error("lost archived reply"); }
  } });
  const input = await archiveSource(f);
  await assert.rejects(f.objects.archive(input), /lost archived reply/u);
  const aliases = await intakeAliases(f.objects), idx = path.join(f.objects.root, aliases.find(n => n.endsWith(".idx")));
  await rename(idx, idx + ".fixture-original"); await writeFile(idx, "foreign useful data");
  await assert.rejects(f.objects.archive(input), /alias|custody/u);
  assert.equal(await readFile(idx, "utf8"), "foreign useful data");
  assert.equal((await intakeAliases(f.objects)).length, 2);
  const row = f.store.getReadonly(f.objects.archiveIntent(input).operationId);
  await f.objects.readArchive(row.metadata.archive);
});

test("lost alias unlink reply completes only the remaining index on SAME archived original", async t => {
  let objects, once = true;
  const f = await fixture(t, { assertCurrent: async () => {
    if (!objects || !once) return;
    let names;
    try { names = await intakeAliases(objects); } catch (e) { if (e.code === "ENOENT") return; throw e; }
    if (names.length === 1 && names[0].endsWith(".idx")) { once = false; throw Error("lost alias unlink reply"); }
  } });
  objects = f.objects;
  const input = await archiveSource(f), id = objects.archiveIntent(input).operationId;
  await assert.rejects(objects.archive(input), /lost alias unlink reply/u);
  const row = f.store.getReadonly(id);
  assert.equal(row.status, "succeeded");
  assert.equal((await intakeAliases(objects)).length, 1);
  await objects.withArchiveLease(row.metadata.archive, async stored => {
    assert.equal(stored.archive.operationId, id);
    assert.deepEqual(await intakeAliases(objects), []);
    await gitAt(objects.repository, ["gc", "--prune=now"]);
  });
  assert.equal(f.store.getReadonly(id).revision, row.revision);
  await objects.readArchive(row.metadata.archive);
});


test("native missing-object encoding shares delta history and preserves archive plus live consumers", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t), history = await readFile(path.join(f.source, "history.bin"));
  for (let n = 0; n < 9; n++) {
    history[n] ^= 1;
    await writeFile(path.join(f.source, "history.bin"), history);
    await gitAt(f.source, ["add", "history.bin"]);
    await gitAt(f.source, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "bounded history delta " + n]);
  }
  f.result = await gitAt(f.source, ["rev-parse", "HEAD"]);
  await gitAt(f.source, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "tag", "-a", "original-encoding-tag", "-m", "preserve exact original tag", f.result]);
  const sourceRefs = await gitAt(f.source, ["show-ref"]), sourceIndex = await readFile(path.join(f.source, ".git/index"));
  const first = await compose(f, "encoding-one"), second = await compose(f, "encoding-two");
  assert.equal(first.tree, second.tree);
  const one = path.join(f.root, "encoding-one/repository"), two = path.join(f.root, "encoding-two/repository");
  const a = (await objectFiles(path.join(one, ".git/objects"))).filter(x => x.name.startsWith("pack/"));
  const b = (await objectFiles(path.join(two, ".git/objects"))).filter(x => x.name.startsWith("pack/"));
  for (const files of [a, b]) {
    assert.equal(files.filter(file => file.name.endsWith(".pack")).length, 1);
    assert.equal(files.filter(file => file.name.endsWith(".idx")).length, 1);
  }
  const firstPacks = new Set(a.map(x => x.dev + ":" + x.ino));
  assert.ok(b.every(x => firstPacks.has(x.dev + ":" + x.ino)));
  assert.notEqual((await lstat(path.join(one, ".git/index"))).ino, (await lstat(path.join(two, ".git/index"))).ino);
  const measured = await measureNativeCaptureAllocation([f.objects.root]);
  t.diagnostic("Exact ten-revision pool encoding allocation " + JSON.stringify(measured));
  // The existing incremental pool still retains one delta encoding.
  assert.ok(measured.uniqueAllocatedBytes < history.length * 3, JSON.stringify(measured));
  const originalObjects = await gitAt(f.source, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)"]);
  const tag = await gitAt(f.source, ["rev-parse", "refs/tags/original-encoding-tag"]);
  const archived = await f.objects.archive(await archiveSource(f));
  assert.deepEqual(archived.manifest.objects, originalObjects.split(/\r?\n/u).filter(Boolean)
    .map(x => { const [oid, type] = x.split(" "); return { oid, type }; }).sort((a, b) => a.oid.localeCompare(b.oid)));
  assert.deepEqual(await intakeAliases(f.objects), []);
  await f.objects.withArchiveLease(archived.archive, () => gitAt(f.objects.repository, ["gc", "--prune=now"])); // Disposable fixture only.
  assert.deepEqual((await f.objects.readArchive(archived.archive)).manifest, archived.manifest);
  await gitAt(f.objects.repository, ["cat-file", "-e", tag]);
  await gitAt(one, ["fsck", "--full", "--no-dangling", f.result]);
  await gitAt(two, ["fsck", "--full", "--no-dangling", f.result]);
  assert.deepEqual(await readFile(path.join(one, "history.bin")), history);
  assert.deepEqual(await readFile(path.join(two, "history.bin")), history);
  assert.equal(await gitAt(f.source, ["show-ref"]), sourceRefs);
  assert.deepEqual(await readFile(path.join(f.source, ".git/index")), sourceIndex);
  // The archive repack mixed recovery data with the original source pack.
  // Cover the old closure once in the pool before measuring the next delta.
  await compose(f, "encoding-after-archive-repack");
  const afterProjection = await measureNativeCaptureAllocation([f.objects.root]);
  assert.ok(afterProjection.uniqueAllocatedBytes < history.length * 4, JSON.stringify(afterProjection));
  const before = await objectFiles(path.join(f.objects.repository, "objects"));
  await writeFile(path.join(f.source, "later-encoding.txt"), "one later tiny selection\n"); await gitAt(f.source, ["add", "."]);
  await gitAt(f.source, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "later tiny selection"]);
  f.result = await gitAt(f.source, ["rev-parse", "HEAD"]);
  await compose(f, "encoding-three");
  const ids = new Set(before.map(x => x.dev + ":" + x.ino));
  const added = (await objectFiles(path.join(f.objects.repository, "objects"))).filter(x => !ids.has(x.dev + ":" + x.ino));
  assert.ok(added.reduce((n, x) => n + x.bytes, 0) < 128 * 1024, JSON.stringify(added));
  await gitAt(one, ["fsck", "--full", "--no-dangling"]);
  await gitAt(two, ["fsck", "--full", "--no-dangling"]);
});
