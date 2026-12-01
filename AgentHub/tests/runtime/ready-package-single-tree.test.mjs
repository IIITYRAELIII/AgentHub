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

async function selectedPackage(root, buildNumber) {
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
  };
  const files = [];
  for (const [file, text] of Object.entries(payload)) {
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
  const sqlite = path.join(data, "fixture.sqlite");
  const writable = new DatabaseSync(sqlite);
  writable.exec("CREATE TABLE entries(value TEXT); INSERT INTO entries VALUES('preserved')");
  writable.close();
  const config = path.join(runtimeRoot, "config.json");
  await writeFile(config, '{"usageSyncServerUrl":"","testMarker":"common"}');
  const originalConfig = await readFile(config);
  const originalSqlite = await identity(sqlite);
  const pointer = () => readFile(path.join(runtimeRoot, "current.json")).then(JSON.parse);
  const install = ({ packageRoot }, options) => installReadyPackage({ packageRoot, runtimeRoot, command: "install" }, options);
  const body = ({ releaseId }) => path.join(runtimeRoot, "releases", releaseId);
  const first = await selectedPackage(fixture, 2001);
  await install(first);
  assert.deepEqual(await identity(body(first)), first.original);
  await assert.rejects(lstat(first.runtime), { code: "ENOENT" });

  const second = await selectedPackage(fixture, 2002);
  let checks = 0;
  await assert.rejects(install(second, { assertCurrent: async () => {
    if (++checks === 2) throw new Error("fixture interruption after move");
  } }), /fixture interruption/u);
  assert.equal((await pointer()).current, first.releaseId);
  assert.deepEqual(await identity(body(second)), second.original);
  await assert.rejects(lstat(second.runtime), { code: "ENOENT" });
  await install(second);
  await install(second);
  assert.equal((await pointer()).current, second.releaseId);
  assert.deepEqual(await identity(body(second)), second.original);

  await installReadyPackage({ packageRoot: second.packageRoot, runtimeRoot, command: "rollback" });
  assert.equal((await pointer()).current, first.releaseId);
  assert.deepEqual(await identity(body(first)), first.original);
  assert.deepEqual(await identity(sqlite), originalSqlite);
  const readback = new DatabaseSync(sqlite, { readOnly: true });
  try { assert.equal(readback.prepare("SELECT value FROM entries").get().value, "preserved"); }
  finally { readback.close(); }
  assert.deepEqual(await readFile(config), originalConfig);
  assert.deepEqual((await readdir(path.join(runtimeRoot, "releases"))).sort(), [first.releaseId, second.releaseId]);
  for (const attempt of [first, second]) assert.deepEqual(await readdir(attempt.packageRoot), ["package-manifest.json"]);
});
