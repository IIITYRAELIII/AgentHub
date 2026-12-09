import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import { copyFile, cp, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  activateRuntime,
  deployRuntime,
  prepareRuntime,
  installPreparedRuntime,
  verifyInstalledRuntime,
  prepareRuntimeConfig,
  rollbackRuntime,
  runtimeStatus,
} from "../../runtime-manager.mjs";
import { isRuntimeSourceFile, verifyRuntimeImportClosure } from "../../src/infrastructure/filesystem/runtime-manifest-verifier.mjs";

import { captureRuntimeReleaseBinding } from "../../src/infrastructure/filesystem/runtime-installation-custody.mjs";
import { relativeModuleSpecifiers } from "../../src/infrastructure/filesystem/module-import-specifiers.mjs";
import { ProviderTurnTerminalStore } from "../../src/infrastructure/persistence/provider-turn-terminal-store.mjs";
import { rewriteTerminalOutboxPayloadPage } from "../../src/infrastructure/persistence/terminal-outbox-payload-maintenance.mjs";
import { openCodeSettings } from "../../src/providers/opencode/opencode-server.mjs";
import { managedOpenCodeExecutable, OPEN_CODE_MANAGED_RELEASE } from "../../src/providers/opencode/opencode-release.mjs";
import { zipFixture } from "../fixtures/document-fixtures.mjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..");

test("Windows app shortcuts are added once and removed on recovery to a pre-app Host", {
  skip: process.platform !== "win32",
}, async t => {
  const { buildWindowsRuntimeHost } = await import("../helpers/external-runtime-builder.fixture.mjs");
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "hub-app-rollback-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const priorIsolation = process.env.AGENT_HUB_ISOLATED_ACCEPTANCE;
  process.env.AGENT_HUB_ISOLATED_ACCEPTANCE = "1";
  t.after(() => {
    if (priorIsolation === undefined) delete process.env.AGENT_HUB_ISOLATED_ACCEPTANCE;
    else process.env.AGENT_HUB_ISOLATED_ACCEPTANCE = priorIsolation;
  });
  const chromiumEntry = "src/infrastructure/process/open-chromium-app.mjs";
  const legacyHost = Buffer.from("historical Host without the app command");
  for (const releaseId of ["old", "new"]) {
    const directory = path.join(runtimeRoot, "releases", releaseId);
    await mkdir(directory, { recursive: true });
    const host = path.join(directory, "AgentHub.RuntimeHost.exe");
    if (releaseId === "new") await buildWindowsRuntimeHost({ sourceRoot: ROOT, outputFile: host });
    else await writeFile(host, legacyHost);
    const fixture = {
      "package.json": JSON.stringify({ name: "agent-hub", version: "2.5.1" }),
      "agent-hub-main.mjs": "process.exitCode = 7;",
      "codex-stop-hook-launcher.mjs": "export {};",
      "AgentHub.RuntimeHost.source.sha256": `${"a".repeat(64)}\n`,
      "AgentHub.RuntimeHost.exe.sha256": `${createHash("sha256").update(await readFile(host)).digest("hex")}\n`,
      ...(releaseId === "new" && { [chromiumEntry]: "export {};" }),
    };
    for (const [relative, contents] of Object.entries(fixture)) {
      const file = path.join(directory, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, contents);
    }
    const files = await Promise.all([...Object.keys(fixture), "AgentHub.RuntimeHost.exe"].map(async relative => {
      const bytes = await readFile(path.join(directory, relative));
      return { path: relative, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    }));
    await writeFile(path.join(directory, "runtime-manifest.json"), JSON.stringify({ releaseId, version: "2.5.1", files }));
  }
  const install = releaseId => installPreparedRuntime({ runtimeRoot, releaseId });
  const host = path.join(runtimeRoot, "AgentHub.RuntimeHost.exe");
  const appLink = path.join(runtimeRoot, "Agent Hub Window.lnk");
  const desktopLink = path.join(runtimeRoot, "data", "acceptance-desktop", "Agent Hub Window.lnk");
  const desktopProof = path.join(runtimeRoot, ".agent-hub-desktop-window-shortcut.sha256");
  const legacyLink = path.join(runtimeRoot, "Agent Hub.lnk");
  await writeFile(legacyLink, "untouched legacy shortcut");
  await install("old");
  await install("new");
  const initialDesktop = await readFile(desktopLink);
  const initialApp = await readFile(appLink);
  await assert.rejects(promisify(execFile)(host, [], { windowsHide: true }), { code: 7 });
  assert.deepEqual(await readFile(desktopLink), initialDesktop);
  assert.deepEqual(await readFile(appLink), initialApp);
  assert.match(await readFile(desktopProof, "ascii"), /\nopen-on-ready\n$/u);

  // Recover the filesystem state left by a stop after publishing proof but
  // before the native move into the desktop shortcut's final name.
  const desktop = path.dirname(desktopLink);
  const attemptId = "b".repeat(32);
  const staged = path.join(desktop, `.agent-hub-window-${attemptId}.lnk`);
  const initialDigest = createHash("sha256").update(initialDesktop).digest("hex");
  await rename(desktopLink, staged);
  await writeFile(desktopProof, `${initialDigest}\npublishing:${attemptId}\n`);
  await install("new");
  assert.deepEqual(await readFile(desktopLink), initialDesktop);
  assert.equal(await readFile(desktopProof, "ascii"), `${initialDigest}\nopen-on-ready\n`);
  await assert.rejects(stat(staged), { code: "ENOENT" });

  const current = path.join(runtimeRoot, "releases", "new");
  const redirected = path.join(runtimeRoot, "redirected-release");
  await rename(current, redirected);
  await symlink(redirected, current, "junction");
  try {
    await assert.rejects(promisify(execFile)(host, ["--install-chromium-app-shortcuts"], { windowsHide: true }), { code: 1 });
    assert.match(await readFile(path.join(runtimeRoot, "launcher-error.log"), "utf8"), /runtime release is missing or unsafe/u);
  } finally {
    await rm(current, { force: true });
    await rename(redirected, current);
  }

  await assert.rejects(installPreparedRuntime({ runtimeRoot, releaseId: "old",
    beforePointerCommit() { throw new Error("fixture pointer failure"); },
  }), /fixture pointer failure/u);
  assert.deepEqual(await readFile(desktopLink), initialDesktop);
  assert.deepEqual(await readFile(appLink), initialApp);

  await assert.rejects(installPreparedRuntime({ runtimeRoot, releaseId: "old", async beforePointerCommit() {
    await writeFile(desktopLink, "user replacement during rollback", { flag: "wx" });
    throw new Error("fixture pointer failure after replacement");
  } }), /fixture pointer failure after replacement/u);
  assert.equal(await readFile(desktopLink, "utf8"), "user replacement during rollback");
  const displaced = (await readdir(desktop)).filter(name => /^\.agent-hub-recovery-.*\.lnk$/u.test(name));
  assert.equal(displaced.length, 1);
  assert.deepEqual(await readFile(path.join(desktop, displaced[0])), initialDesktop);
  await writeFile(desktopLink, initialDesktop);

  const originalRename = fsPromises.rename;
  let replacedAtMove = false;
  const moveHook = t.mock.method(fsPromises, "rename", async (source, target) => {
    if (source === desktopLink && path.basename(target).startsWith(".agent-hub-recovery-")) {
      await writeFile(desktopLink, "user replacement before move");
      replacedAtMove = true;
    }
    return originalRename(source, target);
  });
  syncBuiltinESMExports();
  try {
    await install("old");
  } finally {
    moveHook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(replacedAtMove);
  assert.deepEqual(await readFile(host), legacyHost);
  assert.equal(await readFile(desktopLink, "utf8"), "user replacement before move");
  assert.ok((await readFile(desktopProof, "ascii")).startsWith(initialDigest));
  const recoveryCopies = (await readdir(desktop)).filter(name => /^\.agent-hub-recovery-.*\.lnk$/u.test(name));
  assert.ok((await Promise.all(recoveryCopies.map(name => readFile(path.join(desktop, name), "utf8"))))
    .includes("user replacement before move"));
  await writeFile(desktopLink, initialDesktop);

  await install("old");
  assert.deepEqual(await readFile(host), legacyHost);
  await assert.rejects(stat(appLink), { code: "ENOENT" });
  await assert.rejects(stat(desktopLink), { code: "ENOENT" });
  await assert.rejects(stat(desktopProof), { code: "ENOENT" });
  assert.equal(await readFile(legacyLink, "utf8"), "untouched legacy shortcut");

  await install("new");
  const pendingDigest = (await readFile(desktopProof, "ascii")).slice(0, 64);
  await rename(desktopLink, staged);
  await writeFile(desktopProof, `${pendingDigest}\npublishing:${attemptId}\n`);
  await install("old");
  assert.deepEqual(await readFile(host), legacyHost);
  await assert.rejects(stat(staged), { code: "ENOENT" });
  await assert.rejects(stat(desktopLink), { code: "ENOENT" });
  await assert.rejects(stat(desktopProof), { code: "ENOENT" });

  await install("new");
  await readFile(desktopLink); // Rolling back a failed attempt does not consume the one-time creation.
  const newDesktopDigest = (await readFile(desktopProof, "ascii")).slice(0, 64);
  await unlink(desktopLink);
  await install("new");
  await assert.rejects(stat(desktopLink), { code: "ENOENT" });
  // The link may also have been removed between the native move and sealing
  // the publication. No staged link remains, so the move must not be replayed.
  await writeFile(desktopProof, `${newDesktopDigest}\npublishing:${attemptId}\n`);
  await install("new");
  await assert.rejects(stat(desktopLink), { code: "ENOENT" });
  assert.equal(await readFile(desktopProof, "ascii"), newDesktopDigest);
  await writeFile(desktopLink, "user-owned");
  // A denied read on the redirected Desktop must not fence the old Host.
  const acl = args => promisify(execFile)("icacls.exe", [desktopLink, ...args], { windowsHide: true });
  const owner = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
  await acl(["/deny", `${owner}:(R)`]);
  try {
    await assert.rejects(readFile(desktopLink), error => ["EACCES", "EPERM"].includes(error.code));
    await install("old");
  } finally {
    await acl(["/remove:d", owner]);
  }
  assert.deepEqual(await readFile(host), legacyHost);
  assert.equal(await readFile(desktopLink, "utf8"), "user-owned");
  await writeFile(desktopProof, `${newDesktopDigest}\npublishing:${attemptId}\n`);
  await writeFile(staged, "not the staged shortcut recorded in the proof");
  await install("old");
  assert.equal(await readFile(staged, "utf8"), "not the staged shortcut recorded in the proof");
  assert.equal(await readFile(desktopProof, "ascii"), `${newDesktopDigest}\npublishing:${attemptId}\n`);
});

test("runtime updates prepare the incoming managed OpenCode pin before switching and preserve rollback", {
  skip: process.platform !== "win32" || process.arch !== "x64",
}, async t => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "hub-opencode-pin-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const configPath = path.join(runtimeRoot, "config.json");
  const pointer = path.join(runtimeRoot, "current.json");
  const oldExe = Buffer.from("previous verified executable");
  const newExe = Buffer.from("incoming verified executable");
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  const pin = (version, bytes) => {
    const archive = zipFixture([["opencode.exe", bytes]]);
    return { archive, release: {
      version, archiveBytes: archive.length, archiveSha256: sha(archive), executableSha256: sha(bytes),
    } };
  };
  const old = pin("2.4.4", oldExe);
  const next = pin("2.5.0", newExe);
  for (const [id, pin] of [["old", old], ["next", next]]) {
    const directory = path.join(runtimeRoot, "releases", id);
    const entries = [
      ["AgentHub.RuntimeHost.exe", Buffer.from(id)],
      ["AgentHub.RuntimeHost.source.sha256", Buffer.from(id)],
      ["AgentHub.RuntimeHost.exe.sha256", Buffer.from(id)],
      ["codex-stop-hook-launcher.mjs", Buffer.from("export {};")],
      ["runtime-launch.sh", Buffer.from(id)],
      ["package.json", Buffer.from('{"name":"agent-hub","version":"2.2.0"}')],
      ["src/providers/opencode/opencode-release.mjs",
        Buffer.from(`export const OPEN_CODE_MANAGED_RELEASE = ${JSON.stringify(pin.release)};`)],
    ];
    for (const [relative, bytes] of entries) {
      const target = path.join(directory, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes);
    }
    const files = entries.map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha(bytes) }));
    await writeFile(path.join(directory, "runtime-manifest.json"), JSON.stringify({ releaseId: id, version: "2.2.0", files }));
  }
  const configuration = JSON.stringify({ openCode: { enabled: true, allowTools: false,
    executable: managedOpenCodeExecutable(old.release) }, another: "keep" });
  await writeFile(configPath, configuration);
  let available = old;
  const requests = [];
  t.mock.method(globalThis, "fetch", url => {
    requests.push(String(url));
    return available ? new Response(available.archive) : new Response(null, { status: 503 });
  });
  await installPreparedRuntime({ runtimeRoot, releaseId: "old" });
  const priorConfiguration = await readFile(configPath, "utf8");
  const priorPointer = await readFile(pointer, "utf8");
  const priorHost = await readFile(path.join(runtimeRoot, "AgentHub.RuntimeHost.exe"));
  const previousBinary = path.join(runtimeRoot, managedOpenCodeExecutable(old.release));
  const newBinary = path.join(runtimeRoot, managedOpenCodeExecutable(next.release));

  available = null;
  await assert.rejects(installPreparedRuntime({ runtimeRoot, releaseId: "next" }), /OpenCode download failed/u);
  assert.equal(await readFile(pointer, "utf8"), priorPointer);
  assert.deepEqual(await readFile(path.join(runtimeRoot, "AgentHub.RuntimeHost.exe")), priorHost);
  assert.deepEqual(await readFile(previousBinary), oldExe);
  assert.equal(await readFile(configPath, "utf8"), priorConfiguration);

  available = next;
  await installPreparedRuntime({ runtimeRoot, releaseId: "next", beforePointerCommit: async () => {
    assert.deepEqual(await readFile(newBinary), newExe);
    assert.equal(await readFile(pointer, "utf8"), priorPointer);
  } });
  await installPreparedRuntime({ runtimeRoot, releaseId: "next" });
  assert.deepEqual(await rollbackRuntime({ runtimeRoot }), { current: "old", previous: "next" });
  assert.deepEqual(await readFile(previousBinary), oldExe);
  assert.equal(await readFile(configPath, "utf8"), priorConfiguration);
  assert.deepEqual(requests.map(url => /\/v([\d.]+)\//u.exec(url)?.[1]), ["2.4.4", "2.5.0", "2.5.0"]);

  const explicit = path.join(runtimeRoot, "custom", "opencode.exe");
  await unlink(newBinary);
  available = null;
  for (const openCode of [undefined, {
    enabled: false, executable: managedOpenCodeExecutable(old.release),
  }, {
    enabled: true, executable: explicit,
  }]) {
    await writeFile(configPath, JSON.stringify({ usageSyncServerUrl: "", openCode }));
    await installPreparedRuntime({ runtimeRoot, releaseId: "next" });
  }
  assert.equal(requests.length, 3);
  assert.equal(openCodeSettings({ enabled: true, executable: explicit }, runtimeRoot).executable, explicit);
  assert.equal(openCodeSettings(JSON.parse(configuration).openCode, runtimeRoot).executable,
    path.join(runtimeRoot, managedOpenCodeExecutable(OPEN_CODE_MANAGED_RELEASE)));
});

test("rollback leaves the pointer unchanged while an older runtime cannot read terminal references", async t => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "runtime-outbox-rollback-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  await mkdir(path.join(runtimeRoot, "data"));
  await mkdir(path.join(runtimeRoot, "releases", "old"), { recursive: true });
  const pointerFile = path.join(runtimeRoot, "current.json");
  await writeFile(pointerFile, JSON.stringify({ current: "new", previous: "old" }));
  const db = new DatabaseSync(path.join(runtimeRoot, "data", "runtime.sqlite"));
  try {
    db.exec("CREATE TABLE provider_turn_terminal_outbox (payload_json TEXT NOT NULL); INSERT INTO provider_turn_terminal_outbox VALUES ('')");
    await assert.rejects(rollbackRuntime({ runtimeRoot }), /Restore the terminal outbox payloads/u);
    assert.equal(JSON.parse(await readFile(pointerFile, "utf8")).current, "new");
    db.exec("UPDATE provider_turn_terminal_outbox SET payload_json = '{}'");
    assert.deepEqual(await rollbackRuntime({ runtimeRoot }), { current: "old", previous: "new" });
  } finally {
    db.close();
  }
});

test("terminal rollback stays guarded through failed Ready, restore, and writer reactivation", async t => {
  await t.test("stdio local window", t => checkTerminalRollback(t, "src/composition/local-window-control-stdio.mjs"));
  await t.test("web local window", t => checkTerminalRollback(t, "src/composition/local-window-web/panel-server.mjs"));
});

test("the installer hands off an older browser panel after selecting the new pin", {
  skip: process.platform !== "win32",
}, async t => {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "runtime-panel-handoff-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const pointerFile = path.join(runtimeRoot, "current.json");
  const previous = "prerelease-panel";
  const selected = "local-branch-new-panel";
  const entry = "src/composition/local-window-web/browser-entry.mjs";
  for (const releaseId of [previous, selected, "older-install"]) {
    const root = path.join(runtimeRoot, "releases", releaseId);
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "package.json"), '{"name":"agent-hub","version":"2.2.0"}');
    const sources = ["codex-stop-hook-launcher.mjs", "AgentHub.RuntimeHost.exe",
      "AgentHub.RuntimeHost.source.sha256", "AgentHub.RuntimeHost.exe.sha256", "runtime-launch.sh",
      "src/composition/local-window-web/panel-server.mjs"];
    if (releaseId !== "older-install") sources.push(entry);
    if (releaseId === selected) sources.push("src/domain/local-window-panel-package.mjs");
    const files = [];
    for (const relative of sources) {
      const target = path.join(root, relative);
      const content = Buffer.from(relative.endsWith(".mjs") ? "export {};" : relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
      files.push({ path: relative, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") });
    }
    await writeFile(path.join(root, "runtime-manifest.json"), JSON.stringify({ releaseId, version: "2.2.0", files }));
  }
  const readPointer = async () => JSON.parse(await readFile(pointerFile, "utf8"));
  await installPreparedRuntime({ runtimeRoot, releaseId: previous });
  const originalPointer = await readPointer();
  assert.equal(originalPointer.localWindowRelease, previous);
  await installPreparedRuntime({ runtimeRoot, releaseId: selected });
  assert.equal((await readPointer()).localWindowRelease, previous);
  await installPreparedRuntime({ runtimeRoot, releaseId: previous });
  const beforeHandoff = await readPointer();
  let transfers = 0;
  const update = refuse => installPreparedRuntime({
    runtimeRoot, releaseId: selected,
    panelHandoff: {
      async inspect(oldPin) {
        assert.equal(oldPin, previous);
        assert.equal((await readPointer()).localWindowRelease, previous);
        return { oldPin };
      },
      async retire(binding, newPin) {
        transfers += 1;
        assert.deepEqual(binding, { oldPin: previous });
        assert.equal(newPin, selected);
        assert.equal((await readPointer()).localWindowRelease, selected);
        if (refuse) throw new Error("Cannot prove old panel");
      },
    },
  });
  await assert.rejects(update(true), /Cannot prove old panel/u);
  assert.deepEqual(await readPointer(), beforeHandoff);
  await update(false);
  assert.equal((await readPointer()).localWindowRelease, selected);
  await update(false);
  await installPreparedRuntime({ runtimeRoot, releaseId: "older-install" });
  assert.equal((await readPointer()).localWindowRelease, selected);
  assert.equal(transfers, 2);
});

async function checkTerminalRollback(t, localWindowEntry) {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "runtime-failed-ready-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const dataDir = path.join(runtimeRoot, "configured-data");
  await mkdir(dataDir);
  await writeFile(path.join(runtimeRoot, "config.json"), '{"dataDir":"configured-data","usageSyncServerUrl":""}');
  const pointerFile = path.join(runtimeRoot, "current.json");
  const supportModule = "src/infrastructure/persistence/terminal-outbox-payload-maintenance.mjs";
  for (const releaseId of ["old", "new"]) {
    const releaseRoot = path.join(runtimeRoot, "releases", releaseId);
    await mkdir(releaseRoot, { recursive: true });
    await writeFile(path.join(releaseRoot, "package.json"), '{"name":"agent-hub","version":"2.1.32"}');
    const sources = ["codex-stop-hook-launcher.mjs", "AgentHub.RuntimeHost.exe",
      "AgentHub.RuntimeHost.source.sha256", "AgentHub.RuntimeHost.exe.sha256", "runtime-launch.sh"];
    if (releaseId === "new") sources.push(supportModule, localWindowEntry);
    const files = [];
    for (const relative of sources) {
      const target = path.join(releaseRoot, relative);
      const content = Buffer.from(relative.endsWith(".mjs") ? "export {};" : relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
      files.push({ path: relative, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") });
    }
    await writeFile(path.join(releaseRoot, "runtime-manifest.json"), JSON.stringify({ releaseId, version: "2.1.32", files }));
  }

  await installPreparedRuntime({ runtimeRoot, releaseId: "old" });
  await installPreparedRuntime({ runtimeRoot, releaseId: "new" });
  assert.equal((await installPreparedRuntime({ runtimeRoot, releaseId: "new" })).reused, true);
  // Panel installation has its own tests. Start this rollback scenario with
  // a known pin, including on runtimes that do not create one for this entry.
  const pinnedLocalWindowRelease = "new";
  const installedPointer = JSON.parse(await readFile(pointerFile, "utf8"));
  await writeFile(pointerFile, JSON.stringify({ ...installedPointer, localWindowRelease: pinnedLocalWindowRelease }));
  const committedPointer = await readFile(pointerFile, "utf8");
  const pointer = JSON.parse(committedPointer);
  assert.equal(pointer.localWindowRelease, pinnedLocalWindowRelease);
  assert.equal(pointer.previous, null);
  assert.equal(pointer.guardedPrevious, "old");
  assert.equal(pointer.runtimeRetention.previous.releaseId, "old");
  assert.equal((await runtimeStatus({ runtimeRoot })).previous, "old");

  const identity = { provider: "codex", threadId: "failed-ready-thread", turnId: "turn" };
  const payload = { completion: { ...identity, status: "completed", completedAt: "2026-11-30T00:00:00.000Z" },
    history: { clientUserMessageId: "original-command", sample: "exact replay payload" } };
  const store = new ProviderTurnTerminalStore({ dataDir });
  await store.commit({ ...identity, status: "completed", finalAnswer: "fixture", payload });
  const databaseFile = path.join(dataDir, "runtime.sqlite");
  const stagedFile = path.join(runtimeRoot, "staged.sqlite");
  const db = new DatabaseSync(databaseFile);
  let expected;
  try {
    assert.equal(db.prepare("SELECT payload_json FROM provider_turn_terminal_outbox").get().payload_json, "");
    expected = db.prepare("SELECT payload_json FROM provider_turn_terminals").get().payload_json;
    db.prepare("VACUUM INTO ?").run(stagedFile);
  } finally {
    db.close();
  }
  // This is the same sink the installer calls after its first Ready attempt fails.
  await assert.rejects(installPreparedRuntime({ runtimeRoot, releaseId: "old" }), /Restore the terminal outbox payloads/u);
  await assert.rejects(rollbackRuntime({ runtimeRoot }), /Restore the terminal outbox payloads/u);
  assert.equal(await readFile(pointerFile, "utf8"), committedPointer);
  await assert.rejects(rewriteTerminalOutboxPayloadPage(runtimeRoot, { databaseFile, mode: "restore" }), /staged copy/u);
  assert.equal((await rewriteTerminalOutboxPayloadPage(runtimeRoot, { databaseFile: stagedFile, mode: "restore" })).changed, 1);
  const restored = new DatabaseSync(stagedFile, { readOnly: true });
  try {
    assert.equal(restored.prepare("SELECT payload_json FROM provider_turn_terminal_outbox").get().payload_json, expected);
  } finally {
    restored.close();
  }
  await copyFile(stagedFile, databaseFile);
  assert.deepEqual(await rollbackRuntime({ runtimeRoot }), { current: "old", previous: "new" });
  const rolledBack = JSON.parse(await readFile(pointerFile, "utf8"));
  assert.equal(rolledBack.previous, null);
  assert.equal(rolledBack.guardedPrevious, "new");
  assert.equal(rolledBack.runtimeRetention.previous.releaseId, "new");
  assert.equal(rolledBack.localWindowRelease, pinnedLocalWindowRelease);
  assert.equal((await installPreparedRuntime({ runtimeRoot, releaseId: "old" })).reused, true);

  assert.deepEqual(await rollbackRuntime({ runtimeRoot }), { current: "new", previous: "old" });
  const reactivated = await readFile(pointerFile, "utf8");
  const reactivatedPointer = JSON.parse(reactivated);
  assert.equal(reactivatedPointer.previous, null);
  assert.equal(reactivatedPointer.guardedPrevious, "old");
  assert.equal(reactivatedPointer.localWindowRelease, pinnedLocalWindowRelease);
  await store.commit({ ...identity, status: "completed", finalAnswer: "correction",
    payload: { ...payload, history: { ...payload.history, sample: "second revision" } } });
  const pending = await store.pendingProjections();
  assert.equal(pending[0].terminalRevision, 2);
  assert.equal(pending[0].payload.history.sample, "second revision");
  await assert.rejects(rollbackRuntime({ runtimeRoot }), /Restore the terminal outbox payloads/u);
  assert.equal(await readFile(pointerFile, "utf8"), reactivated);
}

async function copyFixtureModuleClosure(sourceRoot, selected) {
  const copied = new Set();
  async function copy(relative) {
    if (copied.has(relative)) return;
    copied.add(relative);
    const source = path.join(ROOT, relative);
    const target = path.join(sourceRoot, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(source, target);
    if (!relative.endsWith(".mjs")) return;
    for (const specifier of relativeModuleSpecifiers(await readFile(source, "utf8"))) {
      await copy(path.posix.normalize(path.posix.join(path.posix.dirname(relative), specifier)));
    }
  }
  for (const relative of selected) await copy(relative);
}

test("prepared runtime ships the shared Git policy and refuses a missing policy before dependency work", async t => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  const module = "src/infrastructure/filesystem/preparation-git-isolation.mjs";
  const asset = "src/infrastructure/filesystem/git-invocation-policy.json";
  await mkdir(path.dirname(path.join(sourceRoot, module)), { recursive: true });
  for (const file of [module, asset]) await cp(path.join(ROOT, file), path.join(sourceRoot, file));
  const prepared = await prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "git-policy-companion" });
  const manifest = JSON.parse(await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json"), "utf8"));
  const entry = manifest.files.find(value => value.path.replaceAll("\\", "/") === asset);
  assert.ok(entry);
  const bytes = await readFile(path.join(sourceRoot, asset));
  assert.deepEqual(await readFile(path.join(prepared.releaseRoot, asset)), bytes);
  assert.equal(entry.sha256, createHash("sha256").update(bytes).digest("hex"));
  const consumer = await import(pathToFileURL(path.join(prepared.releaseRoot, module)).href);
  assert.deepEqual(consumer.ownedGitArguments(["status"], { platform: "win32" }), ["-c", "core.longpaths=true", "status"]);
  await rm(path.join(sourceRoot, asset));
  let dependencyCalls = 0;
  await assert.rejects(prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "missing-git-policy",
    installProductionDependencies: async () => { dependencyCalls += 1; } }), /Runtime module asset is missing/u);
  assert.equal(dependencyCalls, 0);
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json")), { code: "ENOENT" });
});

test("prepared runtime retains the Codex custody companion and refuses its absence", async t => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  const module = "src/infrastructure/process/codex-executable-custody.mjs";
  const asset = "src/infrastructure/process/codex-executable-custody.cs";
  await mkdir(path.dirname(path.join(sourceRoot, module)), { recursive: true });
  await writeFile(path.join(sourceRoot, module),
    'import {readFile} from "node:fs/promises"; export const readCompanion = () => readFile(new URL("./codex-executable-custody.cs", import.meta.url));\n');
  await writeFile(path.join(sourceRoot, asset), "// exact disposable custody companion\n");
  const prepared = await prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "codex-custody-companion" });
  const manifest = JSON.parse(await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json"), "utf8"));
  assert.ok(manifest.files.some(entry => entry.path === asset));
  const installed = await import(pathToFileURL(path.join(prepared.releaseRoot, module)).href);
  assert.deepEqual(await installed.readCompanion(), await readFile(path.join(sourceRoot, asset)));
  await rm(path.join(sourceRoot, asset));
  await assert.rejects(prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "missing-codex-custody" }), /Runtime module asset is missing/u);
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json")), { code: "ENOENT" });
});





test("canonical runtime source membership retains JSON and assets but excludes test and tooling imports", async t => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  await mkdir(path.join(sourceRoot, "assets/runtime"), { recursive: true });
  await mkdir(path.join(sourceRoot, "tools"), { recursive: true });
  await writeFile(path.join(sourceRoot, "agent-hub-server.mjs"),
    'import "./package.json";\nimport "./assets/runtime/entry.MJS";\nimport "./src/application/service.mjs";\n');
  await writeFile(path.join(sourceRoot, "assets/runtime/entry.MJS"), 'import "./data.json";\n');
  await writeFile(path.join(sourceRoot, "assets/runtime/data.json"), '{}\n');
  for (const file of ["syntax-check.mjs", "helper.test.mjs", "helper.test.cjs", "helper.e2e.test.mjs",
    "src/application/ignored.test.mjs", "tools/ignored.mjs"]) {
    await writeFile(path.join(sourceRoot, file), 'import "./deliberately-absent.mjs";\n');
  }
  const prepared = await prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "source-membership" });
  const manifest = JSON.parse(await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json"), "utf8"));
  const included = new Set(manifest.files.map(entry => entry.path));
  for (const file of ["package.json", "assets/runtime/entry.MJS", "assets/runtime/data.json",
    "src/application/service.mjs"]) assert.ok(included.has(file), file);
  for (const file of ["syntax-check.mjs", "helper.test.mjs", "helper.test.cjs", "helper.e2e.test.mjs",
    "src/application/ignored.test.mjs", "tools/ignored.mjs"]) assert.equal(included.has(file), false, file);
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json")), /ENOENT/u);
});

test("prepared runtime ships native test accounting and its own monitor consumes it", async (t) => {
  if (process.platform !== "win32") return t.skip("Native job accounting is Windows-only");
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  const monitorPath = "src/infrastructure/process/test-resource-monitor.mjs";
  const nativePath = "src/infrastructure/process/test-resource-accounting.cs";
  await mkdir(path.dirname(path.join(sourceRoot, monitorPath)), { recursive: true });
  for (const relative of [monitorPath, nativePath]) {
    await cp(path.join(ROOT, relative), path.join(sourceRoot, relative));
  }
  await writeFile(path.join(sourceRoot, "src/infrastructure/process/unrelated.cs"), "not a module asset");
  const prepared = await prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "native-test-accounting" });
  const manifest = JSON.parse(await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json"), "utf8"));
  for (const relative of [monitorPath, nativePath]) {
    assert.ok(manifest.files.some((entry) => entry.path === relative), `manifest retains ${relative}`);
    assert.deepEqual(await readFile(path.join(prepared.releaseRoot, relative)), await readFile(path.join(sourceRoot, relative)));
  }
  await assert.rejects(readFile(path.join(prepared.releaseRoot, "src/infrastructure/process/unrelated.cs")), /ENOENT/u);
  // Resolve from the prepared artifact in a separate consumer process: the
  // source checkout and its already available C# sibling cannot mask omission.
  const consumer = `
    import {createTestResourceMonitor} from ${JSON.stringify(pathToFileURL(path.join(prepared.releaseRoot, monitorPath)).href)};
    const monitor = await createTestResourceMonitor();
    try { process.stdout.write(JSON.stringify(await monitor.sample())); }
    finally { await monitor.close(); }
  `;
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", consumer], {
    cwd: path.dirname(runtimeRoot), windowsHide: true,
  });
  assert.equal(stderr, "");
  const sample = JSON.parse(stdout);
  assert.ok(Number.isFinite(sample.cpuFraction));
  assert.ok(sample.rssBytes > 0);
  assert.ok(sample.processes >= 1);
  assert.equal(sample.limitFlags, 0, "shipment must not introduce OS execution limits");
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json")), /ENOENT/u);
});

test("runtime preparation refuses a missing native test accounting asset without publication", async (t) => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  const relative = "src/infrastructure/process/test-resource-monitor.mjs";
  await mkdir(path.dirname(path.join(sourceRoot, relative)), { recursive: true });
  await cp(path.join(ROOT, relative), path.join(sourceRoot, relative));
  await assert.rejects(prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "missing-test-accounting" }), {
    message: "Runtime module asset is missing: src/infrastructure/process/test-resource-accounting.cs",
  });
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json")), /ENOENT/u);
  await assert.rejects(stat(path.join(runtimeRoot, "releases", "missing-test-accounting")), /ENOENT/u);
});

test("frozen runtime version refuses before build and uses the canonical next suffix", async t => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  let dependencyCalls = 0, customizationCalls = 0;
  const options = { sourceRoot, runtimeRoot, releaseId: "frozen-first",
    installProductionDependencies: async () => { dependencyCalls += 1; },
    beforeManifest: async () => { customizationCalls += 1; } };
  await assert.rejects(prepareRuntime({ ...options, expectedReleaseVersion: "2026.8.23.2" }), /Frozen runtime version/u);
  assert.equal(dependencyCalls, 0);
  assert.equal(customizationCalls, 0);
  await assert.rejects(stat(path.join(runtimeRoot, "releases", "frozen-first")), /ENOENT/u);
  const prepared = await prepareRuntime({ ...options, expectedReleaseVersion: "2026.8.23.1" });
  const bytes = await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json"));
  assert.equal(JSON.parse(bytes).releaseVersion, "2026.8.23.1");
  await assert.rejects(prepareRuntime({ ...options, releaseId: "frozen-second", expectedReleaseVersion: "2026.8.23.1" }), /Frozen runtime version/u);
  assert.deepEqual(await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json")), bytes);
  assert.equal(customizationCalls, 1);
});

test("semantic frozen build survives clock advance and competing allocation refuses before work", async t => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  const file = path.join(sourceRoot, "package.json");
  const metadata = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...metadata, version: "2.0.0" }));
  let calls = 0;
  const options = { sourceRoot, runtimeRoot, expectedReleaseVersion: "2.0.0+build.42",
    beforeManifest: async () => { calls++; } };
  // Actual wall clock is far beyond build 42. Preparation uses the frozen floor.
  const prepared = await prepareRuntime({ ...options, releaseId: "semantic-original" });
  const raw = await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json"));
  const manifest = JSON.parse(raw);
  assert.equal(manifest.publicVersion, "2.0.0");
  assert.equal(manifest.buildNumber, 42);
  assert.equal(manifest.releaseVersion, options.expectedReleaseVersion);
  assert.equal(manifest.versionScheme, "semver-build-v1");
  await assert.rejects(prepareRuntime({ ...options, releaseId: "competing" }), /Frozen runtime version/u);
  assert.equal(calls, 1);
  await assert.rejects(stat(path.join(runtimeRoot, "releases/competing")), /ENOENT/u);
  assert.deepEqual(await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json")), raw);
});

test("actual prepared update preserves old sync address, explicit settings and retry identity", async t => {
  const previousEnv = process.env.AGENT_HUB_USAGE_SYNC_SERVER_URL;
  delete process.env.AGENT_HUB_USAGE_SYNC_SERVER_URL;
  t.after(() => {
    if (previousEnv === undefined) delete process.env.AGENT_HUB_USAGE_SYNC_SERVER_URL;
    else process.env.AGENT_HUB_USAGE_SYNC_SERVER_URL = previousEnv;
  });
  for (const source of ["legacy-default", "enrolled", "explicit", "environment"]) await t.test(source, async t => {
    const { sourceRoot, runtimeRoot } = await fixture();
    t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
    const module = path.join(sourceRoot, "src/domain/default-usage-sync-server.mjs");
    await mkdir(path.dirname(module), { recursive: true });
    await writeFile(module, 'export const DEFAULT_USAGE_SYNC_SERVER_URL = "https://legacy.example.invalid/sync";\n');
    await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "sync-old" });
    const config = { dataDir: "custom-data", token: "synthetic-token", unrelated: { retained: true } };
    if (source === "explicit") config.usageSyncServerUrl = "https://chosen.example.invalid";
    await writeFile(path.join(runtimeRoot, "config.json"), JSON.stringify(config));
    const data = path.join(runtimeRoot, "custom-data"); await mkdir(data);
    const remote = { deviceId: "original-device", lastUsagePushJournalRevision: 19, lastUsagePullRevision: 27 };
    if (source === "enrolled") remote.serverUrl = "https://enrolled.example.invalid";
    const remoteBytes = JSON.stringify(remote), identityBytes = JSON.stringify({ deviceId: "original-device", privateKey: "synthetic-key" });
    await writeFile(path.join(data, "usage-sync-remote.json"), remoteBytes);
    await writeFile(path.join(data, "usage-sync-identity.json"), identityBytes);
    if (source === "environment") process.env.AGENT_HUB_USAGE_SYNC_SERVER_URL = "https://environment.example.invalid";
    await writeFile(module, 'export const DEFAULT_USAGE_SYNC_SERVER_URL = "";\n');
    const prepared = await prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "sync-new" });
    const oldPointer = await readFile(path.join(runtimeRoot, "current.json"));
    await assert.rejects(installPreparedRuntime({ runtimeRoot, ...prepared,
      beforePointerCommit: () => { throw new Error("synthetic cutpoint"); } }), /synthetic cutpoint/u);
    assert.deepEqual(await readFile(path.join(runtimeRoot, "current.json")), oldPointer);
    const expected = ({ "legacy-default": "https://legacy.example.invalid/sync", enrolled: "https://enrolled.example.invalid",
      explicit: "https://chosen.example.invalid", environment: "https://environment.example.invalid" })[source];
    assert.deepEqual(JSON.parse(await readFile(path.join(runtimeRoot, "config.json"))), { ...config, usageSyncServerUrl: expected });
    await installPreparedRuntime({ runtimeRoot, ...prepared });
    const saved = await readFile(path.join(runtimeRoot, "config.json"));
    await installPreparedRuntime({ runtimeRoot, ...prepared });
    assert.deepEqual(await readFile(path.join(runtimeRoot, "config.json")), saved);
    assert.equal(await readFile(path.join(data, "usage-sync-remote.json"), "utf8"), remoteBytes);
    assert.equal(await readFile(path.join(data, "usage-sync-identity.json"), "utf8"), identityBytes);
    assert.equal(JSON.parse(await readFile(path.join(runtimeRoot, "current.json"))).current, "sync-new");
    delete process.env.AGENT_HUB_USAGE_SYNC_SERVER_URL;
  });
});

test("source installer publishes migrated settings before runtime selection and rolls them back on refusal", async t => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "source-old" });
  const prepared = await prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "source-new" });
  const pointer = path.join(runtimeRoot, "current.json");
  const configFile = path.join(runtimeRoot, "config.json");
  const previous = '{ "dataDir":"data", "ttsSpeaker":"custom" }\r\n';
  const originalPointer = await readFile(pointer);
  await writeFile(configFile, previous);
  await mkdir(path.join(runtimeRoot, "data"), { recursive: true });
  const enrolled = "https://enrolled-source.example.invalid";
  await writeFile(path.join(runtimeRoot, "data", "usage-sync-remote.json"),
    JSON.stringify({ deviceId: "existing", serverUrl: enrolled }));
  const sourceConfiguration = {
    config: { dataDir: "data", ttsSpeaker: "custom", ttsEnabled: false },
    previousSha256: createHash("sha256").update(previous).digest("hex"),
    secretFile: "absent-parent/required.secret",
  };
  await assert.rejects(installPreparedRuntime({ runtimeRoot, ...prepared, sourceConfiguration }), { code: "ENOENT" });
  assert.deepEqual(await readFile(pointer), originalPointer);
  assert.equal(await readFile(configFile, "utf8"), previous);
  sourceConfiguration.secretFile = "required.secret";
  const secret = path.join(runtimeRoot, sourceConfiguration.secretFile);
  const checkBeforePointer = async () => {
    assert.deepEqual(await readFile(pointer), originalPointer);
    assert.deepEqual(JSON.parse(await readFile(configFile, "utf8")),
      { ...sourceConfiguration.config, usageSyncServerUrl: enrolled });
    assert.match(await readFile(secret, "utf8"), /^[A-Za-z0-9_-]+\n$/u);
  };
  await assert.rejects(installPreparedRuntime({ runtimeRoot, ...prepared, sourceConfiguration,
    async beforePointerCommit() {
      await checkBeforePointer();
      throw new Error("synthetic pointer refusal");
    },
  }), /synthetic pointer refusal/u);
  assert.deepEqual(await readFile(pointer), originalPointer);
  assert.equal(await readFile(configFile, "utf8"), previous);
  await assert.rejects(stat(secret), { code: "ENOENT" });
  await installPreparedRuntime({ runtimeRoot, ...prepared, sourceConfiguration, beforePointerCommit: checkBeforePointer });
  assert.equal(JSON.parse(await readFile(pointer, "utf8")).current, prepared.releaseId);
  assert.deepEqual(JSON.parse(await readFile(configFile, "utf8")),
    { ...sourceConfiguration.config, usageSyncServerUrl: enrolled });
});

test("actual fresh install has no private sync default; changed old source refuses cutover", async t => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  const module = path.join(sourceRoot, "src/domain/default-usage-sync-server.mjs");
  await mkdir(path.dirname(module), { recursive: true });
  await writeFile(module, 'export const DEFAULT_USAGE_SYNC_SERVER_URL = "https://legacy.example.invalid";\n');
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "sync-initial" });
  await writeFile(path.join(runtimeRoot, "config.json"), JSON.stringify({ dataDir: "data" }));
  await writeFile(module, 'export const DEFAULT_USAGE_SYNC_SERVER_URL = "";\n');
  const prepared = await prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "sync-update" });
  const pointer = await readFile(path.join(runtimeRoot, "current.json"));
  await writeFile(path.join(runtimeRoot, "releases/sync-initial/src/domain/default-usage-sync-server.mjs"), "changed source");
  await assert.rejects(installPreparedRuntime({ runtimeRoot, ...prepared }), /Previous usage sync source changed/u);
  assert.deepEqual(await readFile(path.join(runtimeRoot, "current.json")), pointer);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(path.join(runtimeRoot, "config.json"))), "usageSyncServerUrl"), false);
  const fresh = path.join(path.dirname(runtimeRoot), "fresh"); await mkdir(fresh);
  await writeFile(path.join(fresh, "config.json"), "{}");
  const clean = await prepareRuntime({ sourceRoot, runtimeRoot: fresh, releaseId: "sync-clean" });
  await installPreparedRuntime({ runtimeRoot: fresh, ...clean });
  assert.equal(JSON.parse(await readFile(path.join(fresh, "config.json"))).usageSyncServerUrl, "");
});

test("semantic frozen preparation observes retained pre-migration suffixes without rewriting them", async t => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  await writeFile(path.join(sourceRoot, "package.json"), JSON.stringify({ name: "agent-hub", version: "2.0.0" }));
  const priorFiles = [];
  for (const n of [1, 2]) {
    const old = path.join(runtimeRoot, "releases", `legacy-${n}`);
    await mkdir(old, { recursive: true });
    const file = path.join(old, "runtime-manifest.json");
    const bytes = Buffer.from(JSON.stringify({ releaseId: `legacy-${n}`, version: "2.0.0",
      releaseVersion: `2.0.0.${n}`, files: [] }));
    await writeFile(file, bytes); priorFiles.push({ file, bytes });
  }
  let calls = 0;
  const options = { sourceRoot, runtimeRoot, expectedReleaseVersion: "2.0.0+build.3",
    beforeManifest: async () => { calls++; } };
  const prepared = await prepareRuntime({ ...options, releaseId: "semantic-after-legacy" });
  const raw = await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json"));
  const manifest = JSON.parse(raw);
  assert.equal(manifest.releaseVersion, options.expectedReleaseVersion);
  assert.equal(manifest.versionScheme, "semver-build-v1");
  assert.equal(manifest.buildNumber, 3);
  await assert.rejects(prepareRuntime({ ...options, releaseId: "competing-after-legacy" }), /Frozen runtime version/u);
  assert.equal(calls, 1);
  await assert.rejects(stat(path.join(runtimeRoot, "releases/competing-after-legacy")), /ENOENT/u);
  assert.deepEqual(await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json")), raw);
  for (const prior of priorFiles) assert.deepEqual(await readFile(prior.file), prior.bytes);
});

test("prepared runtime carries its retirement owner and refuses wrong native custody", async (t) => {
  if (process.platform !== "win32") return t.skip("Native Windows custody");
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  const owner = "src/infrastructure/filesystem/sealed-runtime-release";
  await copyFixtureModuleClosure(sourceRoot,
    [`${owner}.mjs`, `${owner}.cs`, "src/infrastructure/process/system-boot-identity.mjs"]);
  const prepared = await prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "retirement-owner" });
  const binding = await captureRuntimeReleaseBinding(prepared.releaseRoot, prepared.releaseId);
  const bytes = await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json"));
  const { retireSealedRuntimeRelease } = await import(pathToFileURL(path.join(prepared.releaseRoot, `${owner}.mjs`)));
  await assert.rejects(retireSealedRuntimeRelease(prepared.releaseRoot,
    { ...binding, root: { ...binding.root, ino: String(BigInt(binding.root.ino) + 1n) } }), /runtime-root-changed/u);
  assert.deepEqual(await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json")), bytes);
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json")), /ENOENT/u);
});

test("prepared runtime retains the verified deletion helper and executes its exact identity guard", async (t) => {
  if (process.platform !== "win32") return t.skip("Handle deletion is Windows-only");
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  const helper = "src/infrastructure/persistence/windows-delete-verified-entry";
  await mkdir(path.join(sourceRoot, "src/infrastructure/persistence"), { recursive: true });
  await mkdir(path.join(sourceRoot, "src/infrastructure/process"), { recursive: true });
  for (const name of [`${helper}.mjs`, `${helper}.cs`, "src/infrastructure/process/system-boot-identity.mjs"]) {
    await cp(path.join(ROOT, name), path.join(sourceRoot, name));
  }
  await writeFile(path.join(sourceRoot, "src/infrastructure/persistence/unrelated.cs"), "not a runtime asset");
  const prepared = await prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "verified-delete" });
  const manifest = JSON.parse(await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json"), "utf8"));
  assert.ok(manifest.files.find((entry) => entry.path === `${helper}.cs`));
  assert.deepEqual(await readFile(path.join(prepared.releaseRoot, `${helper}.cs`)), await readFile(path.join(sourceRoot, `${helper}.cs`)));
  await assert.rejects(readFile(path.join(prepared.releaseRoot, "src/infrastructure/persistence/unrelated.cs")), /ENOENT/u);
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json")), /ENOENT/u);
  const { deleteVerifiedWindowsEntry } = await import(pathToFileURL(path.join(prepared.releaseRoot, `${helper}.mjs`)));
  const target = path.join(path.dirname(runtimeRoot), "disposable-backup.sqlite");
  await writeFile(target, "disposable recovery bytes");
  const identity = await stat(target, { bigint: true });
  await assert.rejects(deleteVerifiedWindowsEntry(target, { ...identity, ino: identity.ino + 1n }), /./u);
  assert.equal(await readFile(target, "utf8"), "disposable recovery bytes");
  await deleteVerifiedWindowsEntry(target, identity);
  await assert.rejects(readFile(target), /ENOENT/u);
});

test("runtime preparation refuses a missing verified deletion asset before publishing a pointer", async (t) => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  const relative = "src/infrastructure/persistence/windows-delete-verified-entry.mjs";
  await mkdir(path.dirname(path.join(sourceRoot, relative)), { recursive: true });
  await writeFile(path.join(sourceRoot, relative), "export const deletionOwner = true;\n");
  await assert.rejects(prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "missing-delete-source" }), /Runtime module asset is missing/u);
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json")), /ENOENT/u);
});

test("prepared runtime carries Codex custody asset and its actual native consumer protects a safe tool", async (t) => {
  if (process.platform !== "win32") return t.skip("Native Windows bundle custody");
  const { sourceRoot, runtimeRoot } = await fixture();
  const root = path.dirname(runtimeRoot);
  t.after(() => rm(root, { recursive: true, force: true }));
  const helper = "src/infrastructure/process/codex-executable-custody";
  for (const name of [`${helper}.mjs`, `${helper}.cs`, "src/infrastructure/process/system-boot-identity.mjs"]) {
    const target = path.join(sourceRoot, name);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(path.join(ROOT, name), target);
  }
  const foreign = "src/infrastructure/process/unrelated.cs";
  await writeFile(path.join(sourceRoot, foreign), "not a runtime asset");
  const prepared = await prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "codex-bundle-custody" });
  const manifest = JSON.parse(await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json"), "utf8"));
  const native = manifest.files.find(entry => entry.path === `${helper}.cs`);
  assert.ok(native, "required custody CS must be manifested by ordinary preparation");
  const sourceBytes = await readFile(path.join(sourceRoot, `${helper}.cs`));
  assert.deepEqual(await readFile(path.join(prepared.releaseRoot, `${helper}.cs`)), sourceBytes);
  assert.equal(native.sha256, createHash("sha256").update(sourceBytes).digest("hex"));
  assert.equal(manifest.files.some(entry => entry.path === foreign), false);
  await assert.rejects(readFile(path.join(prepared.releaseRoot, foreign)), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json")), { code: "ENOENT" });

  const bundle = path.join(root, "own-bundle"); await mkdir(bundle);
  const target = path.join(bundle, "codex-code-mode-host.exe");
  await cp(path.join(process.env.SystemRoot, "System32", "cmd.exe"), target);
  const bytes = await readFile(target), sha256 = createHash("sha256").update(bytes).digest("hex").toUpperCase();
  const { acquireCodexExecutableCustody } = await import(pathToFileURL(path.join(prepared.releaseRoot, `${helper}.mjs`)));
  const custody = await acquireCodexExecutableCustody({ root: bundle, installRoot: bundle,
    files: [{ name: "codex-code-mode-host.exe", sha256 }] });
  try {
    custody.assertAlive();
    await assert.rejects(unlink(target));
    const { stdout } = await promisify(execFile)(target, ["/d", "/c", "echo HUB348_PREPARED_SAFE_TOOL"], { windowsHide: true });
    assert.equal(stdout.trim(), "HUB348_PREPARED_SAFE_TOOL");
    assert.deepEqual(await readFile(target), bytes);
  } finally { await custody.release(); }
  await unlink(target);
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json")), { code: "ENOENT" });
});

test("runtime preparation refuses a missing Codex custody asset before dependencies, manifest or application", async (t) => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  const helper = "src/infrastructure/process/codex-executable-custody.mjs";
  for (const name of [helper, "src/infrastructure/process/system-boot-identity.mjs"]) {
    const target = path.join(sourceRoot, name);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(path.join(ROOT, name), target);
  }
  let manifestCalls = 0, dependencyCalls = 0;
  await assert.rejects(prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "missing-codex-custody",
    beforeManifest: async () => { manifestCalls += 1; },
    installProductionDependencies: async () => { dependencyCalls += 1; },
  }), /Runtime module asset is missing: src\/infrastructure\/process\/codex-executable-custody\.cs/u);
  assert.equal(manifestCalls, 0); assert.equal(dependencyCalls, 0);
  await assert.rejects(stat(path.join(runtimeRoot, "releases", "missing-codex-custody")), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json")), { code: "ENOENT" });
});

test("preparing a runtime leaves the current installation intact; applying consumes exact prepared bytes", async (t) => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "old" });
  const pointer = await readFile(path.join(runtimeRoot, "current.json"));
  const launcher = await readFile(path.join(runtimeRoot, "codex-stop-hook-launcher.mjs"));
  await writeFile(path.join(sourceRoot, "helper.mjs"), "export const value = 2;\n");
  const prepared = await prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "prepared", publicationRevision: "a".repeat(40) });
  assert.deepEqual(await readFile(path.join(runtimeRoot, "current.json")), pointer);
  assert.deepEqual(await readFile(path.join(runtimeRoot, "codex-stop-hook-launcher.mjs")), launcher);
  assert.equal(await verifyInstalledRuntime({ runtimeRoot, ...prepared }), false);
  await writeFile(path.join(sourceRoot, "helper.mjs"), "export const value = 3;\n");
  await installPreparedRuntime({ runtimeRoot, ...prepared });
  assert.equal(await readFile(path.join(prepared.releaseRoot, "helper.mjs"), "utf8"), "export const value = 2;\n");
  assert.equal(await verifyInstalledRuntime({ runtimeRoot, ...prepared }), true);
  const installedPointer = await readFile(path.join(runtimeRoot, "current.json"));
  const repeated = await installPreparedRuntime({ runtimeRoot, ...prepared, beforePointerCommit: () => assert.fail("no duplicate pointer write") });
  assert.equal(repeated.reused, true);
  assert.deepEqual(await readFile(path.join(runtimeRoot, "current.json")), installedPointer);
  await writeFile(path.join(prepared.releaseRoot, "helper.mjs"), "damaged");
  await assert.rejects(installPreparedRuntime({ runtimeRoot, ...prepared }), /mismatch/);
});

test("prepared runtime manifests locked production modules and resolves them from its own release", async (t) => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  await writeFile(path.join(sourceRoot, "package.json"), JSON.stringify({
    name: "agent-hub", version: "2026.8.23", dependencies: { "example-runtime": "1.0.0" },
  }));
  await writeFile(path.join(sourceRoot, "package-lock.json"), JSON.stringify({
    name: "agent-hub", lockfileVersion: 3, packages: { "": {
      dependencies: { "example-runtime": "1.0.0" },
    } },
  }));
  const prepared = await prepareRuntime({
    sourceRoot, runtimeRoot, releaseId: "locked-production-dependency",
    installProductionDependencies: async (stagingRoot) => {
      const modules = path.join(stagingRoot, "node_modules");
      const dependency = path.join(modules, "example-runtime");
      await mkdir(dependency, { recursive: true });
      await writeFile(path.join(modules, ".package-lock.json"), "{}\n");
      await writeFile(path.join(dependency, "package.json"), JSON.stringify({
        name: "example-runtime", version: "1.0.0", type: "module", exports: "./index.mjs",
      }));
      await writeFile(path.join(dependency, "index.mjs"), "export const ready = true;\n");
    },
  });
  const manifest = JSON.parse(await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json"), "utf8"));
  const names = manifest.files.map((file) => file.path);
  assert.ok(names.includes("package-lock.json"));
  assert.ok(names.includes("node_modules/example-runtime/index.mjs"));
  assert.ok(names.includes("node_modules/.package-lock.json"));
  const fromInstalledModule = createRequire(path.join(prepared.releaseRoot, "src", "application", "service.mjs"));
  assert.equal(fromInstalledModule.resolve("example-runtime"),
    path.join(prepared.releaseRoot, "node_modules", "example-runtime", "index.mjs"));
});

test("runtime dependency admission rejects a missing lock before installation", async (t) => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  await writeFile(path.join(sourceRoot, "package.json"), JSON.stringify({
    name: "agent-hub", version: "2026.8.23", dependencies: { "example-runtime": "1.0.0" },
  }));
  await assert.rejects(prepareRuntime({
    sourceRoot, runtimeRoot, releaseId: "missing-lock",
    installProductionDependencies: () => assert.fail("npm must not start without the lock"),
  }), /pinned package-lock/u);
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json"), "utf8"), /ENOENT/u);
});



async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "telegram-runtime-"));
  const sourceRoot = path.join(root, "source");
  const runtimeRoot = path.join(root, "runtime");
  await mkdir(path.join(sourceRoot, "assets"), { recursive: true });
  await mkdir(path.join(sourceRoot, "src", "application"), { recursive: true });
  await cp(path.join(ROOT, "RuntimeHost"), path.join(sourceRoot, "RuntimeHost"), {
    recursive: true,
  });
  await mkdir(path.join(sourceRoot, "VSCodeExtension", "media"), { recursive: true });
  await cp(
    path.join(ROOT, "VSCodeExtension", "media", "agent-hub-mark.png"),
    path.join(sourceRoot, "VSCodeExtension", "media", "agent-hub-mark.png"),
  );
  await writeFile(path.join(sourceRoot, "agent-hub-server.mjs"), "export const ready = true;\n", "utf8");
  await writeFile(path.join(sourceRoot, "helper.mjs"), "export const value = 1;\n", "utf8");
  await writeFile(
    path.join(sourceRoot, "release-operation-publication-runner.mjs"),
    "export const durableReleaseRunner = true;\n",
    "utf8",
  );
  await writeFile(path.join(sourceRoot, "helper.cjs"), "module.exports = { value: 1 };\n", "utf8");
  await writeFile(path.join(sourceRoot, "helper.test.mjs"), "throw new Error('not runtime');\n", "utf8");
  await writeFile(
    path.join(sourceRoot, "src", "application", "service.mjs"),
    "export const layered = true;\n",
    "utf8",
  );
  await writeFile(
    path.join(sourceRoot, "src", "application", "service.test.mjs"),
    "throw new Error('not runtime');\n",
    "utf8",
  );
  await writeFile(path.join(sourceRoot, "work-log.css"), "[data-work-log-table] { display: grid; }\n", "utf8");
  await writeFile(path.join(sourceRoot, "runtime-launch.sh"), "#!/usr/bin/env sh\nexec node agent-hub-server.mjs\n", "utf8");
  await writeFile(
    path.join(sourceRoot, "codex-stop-hook-launcher.mjs"),
    "export const ready = true;\n",
    "utf8",
  );
  await writeFile(path.join(sourceRoot, "start.ps1"), "node agent-hub-server.mjs\n", "utf8");
  await writeFile(path.join(sourceRoot, "package.json"), JSON.stringify({
    name: "agent-hub",
    version: "2026.8.23",
  }), "utf8");
  await writeFile(path.join(sourceRoot, "AGENT_HUB_GUIDE.md"), "Guide\n", "utf8");
  await writeFile(path.join(sourceRoot, "config.json"), JSON.stringify({
    telegramBotToken: "123:secret",
    allowedUserIds: [1],
    projectRoot: root,
  }), "utf8");
  await mkdir(path.join(sourceRoot, "data"), { recursive: true });
  await writeFile(path.join(sourceRoot, "data", "state.json"), "{\"offset\":1}\n", "utf8");
  return { sourceRoot, runtimeRoot };
}

test("deployRuntime publishes an atomic release without tests or local config", async (t) => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  const first = await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-1" });
  assert.equal(JSON.parse(await readFile(path.join(runtimeRoot, "current.json"), "utf8")).current, "release-1");
  const firstManifest = JSON.parse(await readFile(path.join(first.releaseRoot, "runtime-manifest.json"), "utf8"));
  assert.equal(firstManifest.version, "2026.8.23");
  assert.equal(firstManifest.releaseVersion, "2026.8.23.1");
  assert.match(await readFile(path.join(first.releaseRoot, "agent-hub-server.mjs"), "utf8"), /ready/);
  assert.match(await readFile(path.join(first.releaseRoot, "helper.cjs"), "utf8"), /module\.exports/u);
  assert.match(
    await readFile(path.join(first.releaseRoot, "release-operation-publication-runner.mjs"), "utf8"),
    /durableReleaseRunner/u,
  );
  assert.match(
    await readFile(path.join(first.releaseRoot, "src", "application", "service.mjs"), "utf8"),
    /layered/u,
  );
  assert.match(await readFile(path.join(first.releaseRoot, "work-log.css"), "utf8"), /display: grid/);
  assert.equal(await readFile(path.join(first.releaseRoot, "AGENT_HUB_GUIDE.md"), "utf8"), "Guide\n");
  if (process.platform === "win32") {
    assert.ok((await readFile(path.join(runtimeRoot, "AgentHub.RuntimeHost.exe"))).length > 0);
    assert.ok((await readFile(path.join(first.releaseRoot, "AgentHub.RuntimeHost.exe"))).length > 0);
  }
  assert.match(
    await readFile(path.join(runtimeRoot, "codex-stop-hook-launcher.mjs"), "utf8"),
    /ready/,
  );
  await assert.rejects(readFile(path.join(first.releaseRoot, "helper.test.mjs"), "utf8"), /ENOENT/);
  await assert.rejects(
    readFile(path.join(first.releaseRoot, "src", "application", "service.test.mjs"), "utf8"),
    /ENOENT/,
  );
  await assert.rejects(readFile(path.join(first.releaseRoot, "config.json"), "utf8"), /ENOENT/);

  const firstRuntimeHost = process.platform === "win32"
    ? await readFile(path.join(runtimeRoot, "AgentHub.RuntimeHost.exe"))
    : null;
  const second = await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-2" });
  assert.equal(
    JSON.parse(await readFile(path.join(second.releaseRoot, "runtime-manifest.json"), "utf8")).releaseVersion,
    "2026.8.23.2",
  );
  if (firstRuntimeHost) {
    assert.deepEqual(await readFile(path.join(runtimeRoot, "AgentHub.RuntimeHost.exe")), firstRuntimeHost);
  }
  const pointer = JSON.parse(await readFile(path.join(runtimeRoot, "current.json"), "utf8"));
  assert.deepEqual({ current: pointer.current, previous: pointer.previous }, {
    current: "release-2",
    previous: "release-1",
  });
  const third = await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-3" });
  assert.equal(
    JSON.parse(await readFile(path.join(third.releaseRoot, "runtime-manifest.json"), "utf8")).releaseVersion,
    "2026.8.23.3",
  );
  assert.match(await readFile(path.join(first.releaseRoot, "agent-hub-server.mjs"), "utf8"), /ready/u);
  const retired = JSON.parse(await readFile(path.join(runtimeRoot, "current.json"), "utf8")).runtimeRetention.retired;
  assert.deepEqual(retired.map(entry => entry.releaseId), ["release-1"]);
  assert.equal(third.pruningDeferred, true);
});

test("deployRuntime treats a legacy same-day release as sequence one", async () => {
  const { sourceRoot, runtimeRoot } = await fixture();
  const legacyRoot = path.join(runtimeRoot, "releases", "legacy-release");
  await mkdir(legacyRoot, { recursive: true });
  await writeFile(
    path.join(legacyRoot, "runtime-manifest.json"),
    JSON.stringify({ releaseId: "legacy-release", version: "2026.8.23", files: [] }),
    "utf8",
  );
  const deployed = await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-2" });
  assert.equal(
    JSON.parse(await readFile(path.join(deployed.releaseRoot, "runtime-manifest.json"), "utf8")).releaseVersion,
    "2026.8.23.2",
  );
});

test("deployRuntime rejects a release with a missing relative import before cutover", async () => {
  const { sourceRoot, runtimeRoot } = await fixture();
  await writeFile(
    path.join(sourceRoot, "agent-hub-server.mjs"),
    'import "./missing-runtime-module.mjs";\nexport const ready = true;\n',
    "utf8",
  );
  await assert.rejects(
    deployRuntime({ sourceRoot, runtimeRoot, releaseId: "broken-release" }),
    /missing relative imports.*agent-hub-server\.mjs -> \.\/missing-runtime-module\.mjs/u,
  );
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json"), "utf8"), /ENOENT/u);
});

test("deployRuntime defers old-body deletion to the exact after-ready owner", async (t) => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-1" });
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-2" });
  const result = await deployRuntime({
    sourceRoot,
    runtimeRoot,
    releaseId: "release-3",
    removeRelease: async () => assert.fail("installation cannot adopt old releases for deletion"),
  });
  const pointer = JSON.parse(await readFile(path.join(runtimeRoot, "current.json"), "utf8"));
  assert.equal(pointer.current, "release-3");
  assert.equal(pointer.previous, "release-2");
  assert.equal(result.pruningDeferred, true);
  assert.deepEqual(pointer.runtimeRetention.retired.map(entry => entry.releaseId), ["release-1"]);
  assert.match(await readFile(path.join(runtimeRoot, "releases", "release-1", "agent-hub-server.mjs"), "utf8"), /ready/);
});

test("installing another runtime preserves an unrelated prepared body and rollback custody", async (t) => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "first" });
  const pending = await prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "not-yet-selected" });
  const original = await readFile(path.join(pending.releaseRoot, "runtime-manifest.json"));
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "second" });
  assert.deepEqual(await readFile(path.join(pending.releaseRoot, "runtime-manifest.json")), original);
  const before = JSON.parse(await readFile(path.join(runtimeRoot, "current.json"), "utf8"));
  assert.equal(before.previous, "first");
  assert.deepEqual(before.runtimeRetention.retired, []);
  await rollbackRuntime({ runtimeRoot });
  const after = JSON.parse(await readFile(path.join(runtimeRoot, "current.json"), "utf8"));
  assert.deepEqual(after.runtimeRetention.current, before.runtimeRetention.previous);
  assert.deepEqual(after.runtimeRetention.previous, before.runtimeRetention.current);
  assert.deepEqual(await readFile(path.join(pending.releaseRoot, "runtime-manifest.json")), original);
});

test("deployRuntime recompiles a tampered cached RuntimeHost", async (t) => {
  if (process.platform !== "win32") return t.skip("RuntimeHost is Windows-only");
  const { sourceRoot, runtimeRoot } = await fixture();
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-1" });
  const launcher = path.join(runtimeRoot, "AgentHub.RuntimeHost.exe");
  await writeFile(launcher, "tampered\n", "utf8");

  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-2" });

  assert.notEqual((await readFile(launcher, "utf8")).trim(), "tampered");
});

test("deployRuntime restores a missing RuntimeHost without changing user data", async (context) => {
  if (process.platform !== "win32") return context.skip("RuntimeHost is Windows-only");
  const { sourceRoot, runtimeRoot } = await fixture();
  context.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-1" });
  const configFile = path.join(runtimeRoot, "config.json");
  const journalFile = path.join(runtimeRoot, "data", "journal.sqlite");
  await mkdir(path.dirname(journalFile), { recursive: true });
  await writeFile(configFile, '{"provider":"codex","customSetting":true,"usageSyncServerUrl":""}\n');
  await writeFile(journalFile, "retained journal bytes");
  const configBefore = await readFile(configFile);
  const journalBefore = await readFile(journalFile);
  const launcher = path.join(runtimeRoot, "AgentHub.RuntimeHost.exe");
  await rm(launcher);
  await rm(path.join(runtimeRoot, "releases", "release-1", "AgentHub.RuntimeHost.exe"));

  const restored = await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-2" });

  const binary = await readFile(launcher);
  assert.equal(binary.subarray(0, 2).toString(), "MZ");
  assert.deepEqual(binary, await readFile(path.join(restored.releaseRoot, "AgentHub.RuntimeHost.exe")));
  assert.deepEqual(await readFile(configFile), configBefore);
  assert.deepEqual(await readFile(journalFile), journalBefore);
  assert.equal(JSON.parse(await readFile(path.join(runtimeRoot, "current.json"), "utf8")).current, "release-2");
});

test("deployRuntime does not replace unchanged stable runtime files", async () => {
  const { sourceRoot, runtimeRoot } = await fixture();
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-1" });
  const stableFiles = [path.join(runtimeRoot, "codex-stop-hook-launcher.mjs")];
  if (process.platform === "win32") {
    stableFiles.push(path.join(runtimeRoot, "AgentHub.RuntimeHost.exe"));
  }
  const preservedTime = new Date("2000-01-01T00:00:00.000Z");
  for (const target of stableFiles) await utimes(target, preservedTime, preservedTime);

  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-2" });

  for (const target of stableFiles) {
    assert.equal((await stat(target)).mtime.toISOString(), preservedTime.toISOString());
  }
});

test("deployRuntime replaces a locked Windows stable launcher before release cutover", async (t) => {
  if (process.platform !== "win32") return t.skip("locked executable replacement is Windows-only");
  const { sourceRoot, runtimeRoot } = await fixture();
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-1" });
  const stableHook = path.join(runtimeRoot, "codex-stop-hook-launcher.mjs");
  const originalHook = await readFile(stableHook, "utf8");
  await writeFile(
    path.join(sourceRoot, "codex-stop-hook-launcher.mjs"),
    "export const changed = true;\n",
    "utf8",
  );

  const deferred = await deployRuntime({
    sourceRoot,
    runtimeRoot,
    releaseId: "release-2",
    commitStableFile: async (source, target) => {
      const targetExists = await stat(target).then(() => true, () => false);
      if (path.resolve(target) === path.resolve(stableHook) && targetExists) {
        const error = new Error("locked stable launcher");
        error.code = "EPERM";
        throw error;
      }
      await cp(source, target, { force: true });
    },
  });

  assert.equal(deferred.stableUpdateDeferred, false);
  assert.equal(deferred.blockedStableTarget, null);
  assert.notEqual(await readFile(stableHook, "utf8"), originalHook);
  assert.match(await readFile(stableHook, "utf8"), /changed/u);
  assert.equal(
    JSON.parse(await readFile(path.join(runtimeRoot, "current.json"), "utf8")).current,
    "release-2",
  );
});

test("deployRuntime does not publish a pointer before the stable launchers are ready", async () => {
  const { sourceRoot, runtimeRoot } = await fixture();
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-1" });
  const beforePointer = await readFile(path.join(runtimeRoot, "current.json"), "utf8");
  const beforeHook = await readFile(path.join(runtimeRoot, "codex-stop-hook-launcher.mjs"), "utf8");

  await assert.rejects(
    deployRuntime({
      sourceRoot,
      runtimeRoot,
      releaseId: "release-2",
      beforeStableLauncherCommit: async () => { throw new Error("injected stable launcher failure"); },
    }),
    /injected stable launcher failure/,
  );

  assert.equal(await readFile(path.join(runtimeRoot, "current.json"), "utf8"), beforePointer);
  assert.equal(await readFile(path.join(runtimeRoot, "codex-stop-hook-launcher.mjs"), "utf8"), beforeHook);
});

test("deployRuntime completes release preparation before publishing current.json", async () => {
  const { sourceRoot, runtimeRoot } = await fixture();
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-1" });

  await deployRuntime({
    sourceRoot,
    runtimeRoot,
    releaseId: "release-2",
    beforePointerCommit: async ({ releaseRoot }) => {
      const pointer = JSON.parse(await readFile(path.join(runtimeRoot, "current.json"), "utf8"));
      assert.equal(pointer.current, "release-1");
      await writeFile(path.join(releaseRoot, "prepared.marker"), "ready\n", "utf8");
    },
  });

  assert.equal(
    JSON.parse(await readFile(path.join(runtimeRoot, "current.json"), "utf8")).current,
    "release-2",
  );
  assert.equal(
    await readFile(path.join(runtimeRoot, "releases", "release-2", "prepared.marker"), "utf8"),
    "ready\n",
  );
});

test("deployRuntime rolls stable launchers back when publishing current.json fails", async () => {
  const { sourceRoot, runtimeRoot } = await fixture();
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-1" });
  const beforePointer = await readFile(path.join(runtimeRoot, "current.json"), "utf8");
  const beforeHook = await readFile(path.join(runtimeRoot, "codex-stop-hook-launcher.mjs"), "utf8");
  await writeFile(path.join(sourceRoot, "codex-stop-hook-launcher.mjs"), "export const changed = true;\n", "utf8");

  await assert.rejects(
    deployRuntime({
      sourceRoot,
      runtimeRoot,
      releaseId: "release-2",
      writePointer: async () => { throw new Error("injected pointer commit failure"); },
    }),
    /injected pointer commit failure/,
  );
  assert.equal(await readFile(path.join(runtimeRoot, "current.json"), "utf8"), beforePointer);
  assert.equal(await readFile(path.join(runtimeRoot, "codex-stop-hook-launcher.mjs"), "utf8"), beforeHook);
});

test("deployRuntime reports a pointer rollback failure without hiding the publish error", async () => {
  const { sourceRoot, runtimeRoot } = await fixture();
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-1" });

  await assert.rejects(
    deployRuntime({
      sourceRoot,
      runtimeRoot,
      releaseId: "release-2",
      protectPointer: async () => { throw new Error("pointer protection failed"); },
      restorePointer: async () => { throw new Error("pointer rollback failed"); },
    }),
    (error) => {
      assert.equal(error instanceof AggregateError, true);
      assert.match(error.message, /pointer protection failed/u);
      assert.deepEqual(error.errors.map((item) => item.message), [
        "pointer protection failed",
        "pointer rollback failed",
      ]);
      return true;
    },
  );
});

test("activation preserves source data when an incomplete runtime target already exists", async () => {
  const { sourceRoot, runtimeRoot } = await fixture();
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-1" });
  await mkdir(path.join(runtimeRoot, "data"), { recursive: true });
  await writeFile(path.join(runtimeRoot, "data", "partial.json"), "{}\n", "utf8");

  await assert.rejects(
    activateRuntime({ sourceRoot, runtimeRoot }),
    /data migration is incomplete/,
  );
  assert.equal(JSON.parse(await readFile(path.join(sourceRoot, "data", "state.json"), "utf8")).offset, 1);
  assert.equal(JSON.parse(await readFile(path.join(runtimeRoot, "data", "partial.json"), "utf8")).constructor, Object);
});

test("runtime config and data are external, activation is explicit and rollback is atomic", async () => {
  const { sourceRoot, runtimeRoot } = await fixture();
  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-1" });
  await prepareRuntimeConfig({ sourceRoot, runtimeRoot });
  const config = JSON.parse(await readFile(path.join(runtimeRoot, "config.json"), "utf8"));
  assert.equal(config.telegramBotToken, "123:secret");
  assert.equal(config.dataDir, "data");
  assert.equal((await runtimeStatus({ runtimeRoot })).active, false);

  await activateRuntime({ sourceRoot, runtimeRoot });
  assert.equal((await runtimeStatus({ runtimeRoot })).active, true);
  assert.equal(JSON.parse(await readFile(path.join(runtimeRoot, "data", "state.json"), "utf8")).offset, 1);
  await assert.rejects(readFile(path.join(sourceRoot, "config.json"), "utf8"), /ENOENT/);
  await assert.rejects(readFile(path.join(sourceRoot, "data", "state.json"), "utf8"), /ENOENT/);

  await deployRuntime({ sourceRoot, runtimeRoot, releaseId: "release-2" });
  await writeFile(path.join(runtimeRoot, "data", "bot.lock"), JSON.stringify({
    pid: process.pid,
    instanceToken: "test-runtime",
    releaseId: "release-1",
    ready: true,
  }), "utf8");
  assert.deepEqual(await runtimeStatus({ runtimeRoot }), {
    root: path.resolve(runtimeRoot),
    current: "release-2",
    previous: "release-1",
    configured: true,
    active: true,
    running: true,
    ready: true,
    pid: process.pid,
    runningRelease: "release-1",
    restartRequired: true,
  });
  assert.deepEqual(await rollbackRuntime({ runtimeRoot }), {
    current: "release-1",
    previous: "release-2",
  });
});

test("prepared native capture owner ships its exact CSharp companion and refuses missing source before dependencies", async t => {
  const { sourceRoot, runtimeRoot } = await fixture();
  t.after(() => rm(path.dirname(runtimeRoot), { recursive: true, force: true }));
  const module = "src/infrastructure/filesystem/sealed-native-capture.mjs";
  const asset = "src/infrastructure/filesystem/sealed-native-capture.cs";
  const boot = "src/infrastructure/process/system-boot-identity.mjs";
  await copyFixtureModuleClosure(sourceRoot, [module, asset, boot]);
  const unrelated = "src/infrastructure/filesystem/unrelated-capture.cs";
  await writeFile(path.join(sourceRoot, unrelated), "foreign unselected CSharp source");
  const prepared = await prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "native-capture-companion" });
  const manifest = JSON.parse(await readFile(path.join(prepared.releaseRoot, "runtime-manifest.json"), "utf8"));
  const entry = manifest.files.find(f => f.path.replaceAll("\\", "/") === asset);
  assert.ok(entry, "native capture companion must be part of the immutable manifest");
  assert.equal(isRuntimeSourceFile(asset), true);
  assert.equal(isRuntimeSourceFile(unrelated), false);
  await assert.rejects(verifyRuntimeImportClosure(prepared.releaseRoot, manifest.files.filter(f => f.path !== asset)), /sealed-native-capture\.cs/u);
  await verifyRuntimeImportClosure(prepared.releaseRoot, manifest.files);
  const raw = await readFile(path.join(sourceRoot, asset));
  assert.equal(entry.sha256, createHash("sha256").update(raw).digest("hex"));
  assert.deepEqual(await readFile(path.join(prepared.releaseRoot, asset)), raw);
  assert.equal(manifest.files.some(f => f.path === unrelated), false);
  await assert.rejects(readFile(path.join(prepared.releaseRoot, unrelated)), { code: "ENOENT" });
  if (process.platform === "win32") {
    const consumer = await import(pathToFileURL(path.join(prepared.releaseRoot, module)).href);
    const measured = await consumer.measureNativeCaptureAllocation([sourceRoot]);
    assert.ok(measured.files > 0); assert.ok(measured.uniqueAllocatedBytes > 0);
  }
  await unlink(path.join(sourceRoot, asset));
  let dependencyCalls = 0;
  await assert.rejects(prepareRuntime({ sourceRoot, runtimeRoot, releaseId: "missing-native-capture-companion",
    installProductionDependencies: async () => { dependencyCalls++; } }), /Runtime module asset is missing: src\/infrastructure\/filesystem\/sealed-native-capture\.cs/u);
  assert.equal(dependencyCalls, 0);
  await assert.rejects(readFile(path.join(runtimeRoot, "current.json")), { code: "ENOENT" });
});
