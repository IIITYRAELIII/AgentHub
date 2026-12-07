import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { installReadyPackage } from "../../src/runtime/ready-package-installation.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const identity = async path => {
  const { dev, ino } = await lstat(path, { bigint: true });
  return { dev, ino };
};

async function selectedPackage(root, buildNumber, nativeManager) {
  const releaseId = `single-tree-${buildNumber}`;
  const packageRoot = path.join(root, releaseId);
  const runtime = path.join(packageRoot, "runtime");
  await mkdir(path.join(runtime, "assets"), { recursive: true });
  const host = `non-executable fixture Host ${buildNumber}`;
  const payload = {
    "AgentHub.RuntimeHost.exe": host,
    "AgentHub.RuntimeHost.exe.sha256": `${sha(host)}\n`,
    "AgentHub.RuntimeHost.source.sha256": `${sha("fixture sources")}\n`,
    "codex-stop-hook-launcher.mjs": "export {};\n",
    "package.json": '{"name":"agent-hub","version":"2.2.0"}',
    ...(nativeManager && { "src/runtime/runtime-manager.mjs": nativeManager }),
  };
  const files = [];
  for (const [file, text] of Object.entries(payload)) {
    await mkdir(path.dirname(path.join(runtime, file)), { recursive: true });
    await writeFile(path.join(runtime, file), text);
    files.push({ path: file, bytes: Buffer.byteLength(text), sha256: sha(text) });
  }
  const publicationRevision = String(buildNumber % 10).repeat(40);
  const releaseVersion = `2.2.0+build.${buildNumber}`;
  const manifest = JSON.stringify({ releaseId, publicationRevision, releaseVersion,
    version: "2.2.0", publicVersion: "2.2.0", versionScheme: "semver-build-v1", buildNumber,
    directories: ["assets"], files });
  await writeFile(path.join(runtime, "runtime-manifest.json"), manifest);
  await writeFile(path.join(packageRoot, "package-manifest.json"), JSON.stringify({
    schema: 1, releaseId, version: releaseVersion, sourceCommit: publicationRevision,
    files: [{ path: "runtime/runtime-manifest.json", sha256: sha(manifest) }],
  }));
  return { releaseId, packageRoot, runtime, original: await identity(runtime) };
}

test("ready package publishes one physical tree, reuses it on retry and rolls back over common SQLite data", {
  skip: process.platform !== "win32",
}, async t => {
  const fixture = await mkdtemp(path.join(process.env.AGENT_HUB_COPY_FREE_TEST_ROOT ?? os.tmpdir(), "hub-no-copies-"));
  t.after(() => rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const runtimeRoot = path.join(fixture, "runtime");
  const data = path.join(runtimeRoot, "data");
  await mkdir(data, { recursive: true });
  const databases = new Map();
  for (const name of ["journal.sqlite", "runtime.sqlite"]) {
    const file = path.join(data, name);
    const writable = new DatabaseSync(file);
    try {
      writable.exec("CREATE TABLE entries(value TEXT)");
      writable.prepare("INSERT INTO entries VALUES(?)").run(name);
    } finally { writable.close(); }
    databases.set(name, { identity: await identity(file), bytes: await readFile(file) });
  }
  const config = path.join(runtimeRoot, "config.json");
  await writeFile(config, '{"usageSyncServerUrl":"","testMarker":"common"}');
  const originalConfig = await readFile(config);
  const expectedDatabases = [...databases.keys()].map(name => path.join(data, name));
  const assertSharedData = async () => {
    const entries = await readdir(fixture, { recursive: true, withFileTypes: true });
    const copies = entries.filter(entry => databases.has(entry.name))
      .map(entry => path.join(entry.parentPath, entry.name)).sort();
    assert.deepEqual(copies, expectedDatabases, "each SQLite has one physical location in the owned fixture");
    for (const [name, original] of databases) {
      const file = path.join(data, name);
      assert.deepEqual(await identity(file), original.identity);
      assert.deepEqual(await readFile(file), original.bytes);
    }
    assert.deepEqual(await readFile(config), originalConfig);
  };
  const pointer = () => readFile(path.join(runtimeRoot, "current.json")).then(JSON.parse);
  const install = ({ packageRoot }, afterCheck) => installReadyPackage({ packageRoot, runtimeRoot, command: "install" }, {
    assertCurrent: async () => {
      await assertSharedData();
      await afterCheck?.();
    },
  });
  const body = ({ releaseId }) => path.join(runtimeRoot, "releases", releaseId);
  const first = await selectedPackage(fixture, 2001);
  await install(first);
  assert.deepEqual(await identity(body(first)), first.original);
  await assert.rejects(lstat(first.runtime), { code: "ENOENT" });
  await assertSharedData();

  const marker = path.join(fixture, "next-owner");
  const manager = new URL("../../src/runtime/runtime-manager.mjs", import.meta.url).href;
  const second = await selectedPackage(fixture, 2002, `
    import { writeFile } from "node:fs/promises";
    import { installPreparedRuntime as install } from ${JSON.stringify(manager)};
    export { activateRuntime, runtimeStatus } from ${JSON.stringify(manager)};
    export async function installPreparedRuntime(options) {
      await writeFile(${JSON.stringify(marker)}, options.releaseId);
      return install(options);
    }
  `);
  let checks = 0;
  await assert.rejects(install(second, () => {
    if (++checks === 2) throw new Error("fixture interruption after move");
  }), /fixture interruption/u);
  assert.equal((await pointer()).current, first.releaseId);
  assert.deepEqual(await identity(body(second)), second.original);
  await assert.rejects(lstat(second.runtime), { code: "ENOENT" });
  await assertSharedData();
  await install(second);
  await assertSharedData();
  await install(second);
  await assertSharedData();
  assert.equal((await pointer()).current, second.releaseId);
  assert.equal(await readFile(marker, "utf8"), second.releaseId);
  assert.deepEqual(await identity(body(second)), second.original);

  await installReadyPackage({ packageRoot: second.packageRoot, runtimeRoot, command: "rollback" }, {
    assertCurrent: assertSharedData,
  });
  assert.equal((await pointer()).current, first.releaseId);
  assert.deepEqual(await identity(body(first)), first.original);
  await assertSharedData();
  assert.deepEqual((await readdir(path.join(runtimeRoot, "releases"))).sort(), [first.releaseId, second.releaseId]);
  for (const attempt of [first, second]) assert.deepEqual(await readdir(attempt.packageRoot), ["package-manifest.json"]);
});
