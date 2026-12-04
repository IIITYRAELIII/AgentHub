import { spawn, execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { access } from "node:fs/promises";
import { RUNTIME_RESTART_SCOPE } from "../domain/maintenance-operation.mjs";
import { withBackupProgressProbe } from "../interfaces/web/maintenance-startup-probe.mjs";
import { MaintenanceOperationStore } from "../infrastructure/persistence/maintenance-operation-store.mjs";
import { assertRuntimeExternalDirectory, backupStoppedRuntime, preflightRuntimeBackupDestination, preflightRuntimeBackupScope } from "../infrastructure/persistence/runtime-maintenance-backup.mjs";
import { sealRuntimeUpdateBackup } from "../infrastructure/persistence/runtime-update-backup-retention.mjs";
import { verifyExistingRuntimePackage, verifyRuntimeManifest } from "../infrastructure/filesystem/runtime-manifest-verifier.mjs";
import { protectRuntimeDirectory } from "../infrastructure/filesystem/runtime-security.mjs";
import { assertPackageFiles, capturePackageRuntime, packageBindingDigest, packageDigest,
  packageFile, packageDirectory, verifyPublicPackageTarget } from "../infrastructure/filesystem/runtime-package-target.mjs";
import { waitForReplacementLock, directWindowsLauncherInvocation } from "./runtime-restart.mjs";
import { waitForRuntimeReplacement } from "./publication-readiness.mjs";
import { runtimeManifestMatchesPackage, packageHandoffBinding, packageRestartInput, packageResumeInput } from "../domain/runtime-package-identity.mjs";
import { assertOldPackageCurrent } from "../infrastructure/filesystem/runtime-package-current.mjs";
import { manifestVersionIdentity } from "../domain/agent-hub-version.mjs";
import { callDesktopControl } from "../infrastructure/process/desktop-control.mjs";
import { runtimeStatus } from "./runtime-manager.mjs";
import { assertReadyPackageVolume } from "./ready-package-installation.mjs";

const execute = promisify(execFile);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const terminal = (operation) => ["succeeded", "failed"].includes(operation?.status);

const inspectArchiveManifests = String.raw`
import base64, hashlib, json, sys, zipfile
archive, expected_sha = sys.argv[1:]
with open(archive, "rb") as stream:
    digest = hashlib.sha256()
    while chunk := stream.read(1024 * 1024):
        digest.update(chunk)
    if digest.hexdigest() != expected_sha:
        raise ValueError("Selected archive SHA-256 differs")
    stream.seek(0)
    with zipfile.ZipFile(stream) as package:
        def exact(name):
            entries = [entry for entry in package.infolist() if entry.filename.casefold() == name]
            if len(entries) != 1 or entries[0].filename != name or entries[0].file_size > 8 * 1024 * 1024:
                raise ValueError("Package manifest identity differs")
            return package.read(entries[0])
        descriptor = exact("package-manifest.json")
        manifest = exact("runtime/runtime-manifest.json")
        print(json.dumps({"schema":1,"kind":"verified-package-input","releaseId":json.loads(descriptor)["releaseId"],
                          "packageManifestSha256":hashlib.sha256(descriptor).hexdigest(),
                          "runtimeManifestSha256":hashlib.sha256(manifest).hexdigest(),
                          "runtimeManifestBase64":base64.b64encode(manifest).decode("ascii")}))
`;

const extractAndInstallPackage = String.raw`
import hashlib, json, os, subprocess, sys, tempfile, types, zipfile
from pathlib import Path
installer, installer_sha, archive, archive_sha, parent, node, source, binding, runtime_root = sys.argv[1:]
code = Path(installer).read_bytes()
if hashlib.sha256(code).hexdigest() != installer_sha:
    raise ValueError("Admitted package reader changed")
reader = types.ModuleType("agent_hub_verified_archive_reader")
reader.__file__ = installer
sys.modules[reader.__name__] = reader
exec(compile(code, installer, "exec"), reader.__dict__)
with tempfile.TemporaryDirectory(prefix=".agenthub-payload-", dir=parent) as staging:
    package = Path(staging)/"verified"
    target = json.loads(binding)["target"]
    installed = Path(runtime_root)/"releases"/target["releaseId"]/"runtime-manifest.json"
    admitted = Path(target["runtimeManifest"]["file"]).read_bytes()
    if hashlib.sha256(admitted).hexdigest() != target["runtimeManifest"]["sha256"]:
        raise ValueError("Admitted runtime manifest changed")
    prepared_sha = json.loads(admitted).get("distributionSource", {}).get("preparedManifestSha256")
    if installed.is_file() and reader.file_hash(installed) in (target["runtimeManifest"]["sha256"], prepared_sha):
        if reader.file_hash(Path(archive)) != archive_sha:
            raise ValueError("Selected archive SHA-256 differs")
        with zipfile.ZipFile(archive) as source_zip:
            descriptor = source_zip.read("package-manifest.json")
        if hashlib.sha256(descriptor).hexdigest() != target["packageManifestSha256"]:
            raise ValueError("Admitted package inventory changed")
        package.mkdir()
        (package/"package-manifest.json").write_bytes(descriptor)
    else:
        reader.extract_verified(Path(archive), archive_sha, package)
    environment = {key: value for key, value in os.environ.items()
                   if key.upper() not in ("NODE_OPTIONS", "NODE_PATH")}
    installed = subprocess.run([node, "--input-type=module", "--eval", source, str(package), binding],
                               env=environment, check=False)
sys.exit(installed.returncode)
`;

async function installStoppedPackage(binding) {
  const { archive, installer } = binding.target;
  const source = `
    import { installReadyPackage } from ${JSON.stringify(new URL("./ready-package-installation.mjs", import.meta.url).href)};
    import { assertOldPackageCurrent } from ${JSON.stringify(new URL("../infrastructure/filesystem/runtime-package-current.mjs", import.meta.url).href)};
    const [packageRoot, serialized] = process.argv.slice(1);
    const binding = JSON.parse(serialized);
    await installReadyPackage({ packageRoot, runtimeRoot: binding.runtimeRoot, command: "install" }, {
      expectedPackage: binding.target, assertCurrent: () => assertOldPackageCurrent(binding),
    });
  `;
  try {
    await execute("python", ["-I", "-B", "-c", extractAndInstallPackage, installer.file, installer.sha256,
      archive.file, archive.sha256, binding.payloadParent?.directory ?? path.dirname(binding.runtimeRoot),
      process.execPath, source, JSON.stringify(binding),
      binding.runtimeRoot],
    { cwd: binding.scratchRoot, windowsHide: true, maxBuffer: 1024 * 1024 });
  } catch (error) {
    if (typeof error.stderr === "string" && error.stderr.trim()) error.message = error.stderr.trim();
    throw error;
  }
}

function assertRetainedPackageRequest(input, evidence, root, existing) {
  if (!existing) throw new Error("Original package is missing");
  const modern = packageRestartInput({ operationId: input.operationId, tag: input.tag,
    archive: input.archive, descriptor: input.descriptor, installer: input.installer });
  if (existing.metadata?.packageBootstrap?.inputSha256 !== evidence.sha256
    && !(existing.metadata?.packageInputSha256 === packageBindingDigest(modern)
      && existing.metadata?.packageHandoff?.binding?.runtimeRoot === root)) throw new Error("Original package update input changed");
}

export { packageHandoffBinding };

function packageIntakeReadback(operation, retainedPackage) {
  const result = { operationId: operation.operationId, status: operation.status,
    phase: operation.phase, outcome: operation.outcome, retainedPackage, effectsReplayed: false };
  if (["requested", "blocked", "running"].includes(operation.status) && operation.outcome === null
    && operation.metadata?.packageInputSha256 && (!operation.metadata.packageIncoming
      || operation.metadata.packageIncoming.native && operation.metadata.packageIncoming.outsideAllJobs === true)) {
    packageHandoffBinding(operation);
    result.handoff = { action: "yield_current_turn", reason: "public_package_restart",
      operationId: operation.operationId };
  }
  return result;
}

export { packageRestartInput, packageResumeInput };

export async function preparePackageRestart(input, { dataDir, environment = process.env,
  verifyTarget = verifyPublicPackageTarget, captureCurrent = capturePackageRuntime,
  inspect = execute } = {}) {
  input = packageRestartInput(input);
  if (process.platform !== "win32" || !environment.AGENT_HUB_RUNTIME_ROOT
    || !environment.AGENT_HUB_HOST_PID) throw new Error("Installed package handoff Host is unavailable");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(input?.operationId ?? "")) {
    throw new Error("Package restart requires its original operationId");
  }
  const target = await verifyTarget(input);
  const current = await captureCurrent(environment.AGENT_HUB_RUNTIME_ROOT, dataDir,
    { hostPid: Number(environment.AGENT_HUB_HOST_PID), verifyReady: waitForRuntimeReplacement });
  if (current.old.releaseId === target.releaseId) throw new Error("Target is already the running release");
  // The verified public installer already belongs to the retained external
  // package. Ambient TEMP can be inside the installed runtime (acceptance too).
  const packageParent = await packageDirectory(path.dirname(target.installer.file));
  await assertRuntimeExternalDirectory(current.runtimeRoot, packageParent.directory);
  const scratchRoot = await mkdtemp(path.join(packageParent.directory, "agent-hub-package-"));
  await protectRuntimeDirectory(scratchRoot);
  const scratch = await packageDirectory(scratchRoot);
  const payloadParent = await packageDirectory(path.dirname(current.runtimeRoot));
  await assertReadyPackageVolume({ packageRoot: payloadParent.directory, runtimeRoot: path.join(current.runtimeRoot, "releases") });
  const inspection = await inspect("python", ["-I", "-B", "-c", inspectArchiveManifests, target.archive.file, target.archive.sha256], {
    windowsHide: true, encoding: "utf8", maxBuffer: 12 * 1024 * 1024,
  });
  const inspected = JSON.parse(inspection.stdout);
  const publicManifest = Buffer.from(inspected.runtimeManifestBase64 ?? "", "base64");
  if (inspected.schema !== 1 || inspected.kind !== "verified-package-input" || inspected.releaseId !== target.releaseId
    || inspected.packageManifestSha256 !== target.packageManifestSha256 || publicManifest.length > 8 * 1024 * 1024
    || packageDigest(publicManifest) !== inspected.runtimeManifestSha256) throw new Error("Package inspection identity differs");
  const manifestFile = path.join(scratchRoot, "runtime-manifest.public.json");
  await writeFile(manifestFile, publicManifest, { flag: "wx" });
  target.runtimeManifest = await packageFile(manifestFile);
  await assertPackagePreflight({ ...current, target, payloadParent });
  const hostCopy = path.join(current.runtimeRoot, "releases", current.old.releaseId, "AgentHub.RuntimeHost.exe");
  if ((await packageFile(hostCopy)).sha256 !== current.old.launcher.sha256) {
    throw new Error("Manifested handoff Host differs from the admitted current Host");
  }
  const binding = { operationId: input.operationId, ...current, target, scratchRoot, hostCopy, scratch, payloadParent,
    stopPolicy: { schema: 1, gracefulMs: 120_000, forcedMs: 45_000 } };
  return { schema: 1, binding, sha256: packageBindingDigest(binding) };
}

export async function packageCheckpoint(store, operationId, phase, metadata = {}) {
  const current = store.getReadonly(operationId);
  packageHandoffBinding(current);
  if (terminal(current)) throw new Error("Package restart is already terminal");
  const patch = { phase, metadata };
  const expectedRevision = current.revision;
  const result = await (store.checkpointTransition
    ? store.checkpointTransition(operationId, patch, { expectedRevision })
    : store.runRestartMutation(() => store.transition(operationId, patch, { expectedRevision }), { requestId: operationId }));
  if (!result.applied) throw new Error("Package restart checkpoint changed");
  return result.operation;
}

export { assertOldPackageCurrent };

// Verify both owners before retirement. The stopped installer independently
// checks the selected payload and current installation.
export async function assertPackagePreflight(binding) {
  await assertOldPackageCurrent(binding);
  const nextRaw = await readFile(binding.target.runtimeManifest.file);
  if (packageDigest(nextRaw) !== binding.target.runtimeManifest.sha256) throw new Error("Admitted target manifest changed");
  const next = JSON.parse(nextRaw);
  if (next.releaseId !== binding.target.releaseId || next.releaseVersion !== binding.target.version
    || next.publicationRevision !== binding.target.sourceCommit) throw new Error("Target version/source binding changed");
  manifestVersionIdentity(next);
  await verifyExistingRuntimePackage(path.join(binding.runtimeRoot, "releases", next.releaseId), next.releaseId, nextRaw);
}

export async function preflightPackageRestart(request) {
  const binding = packageHandoffBinding(request);
  await assertPackageFiles(binding.target);
  await assertPackagePreflight(binding);
  if (!binding.payloadParent) await preflightRuntimeBackupScope({ runtimeRoot: binding.runtimeRoot });
  await assertPackageScratch(binding);
}

export async function assertPackageScratch(binding) {
  const actual = await packageDirectory(binding.scratchRoot);
  if (binding.scratch && packageBindingDigest(actual) !== packageBindingDigest(binding.scratch)) {
    throw new Error("Admitted package scratch physical identity changed");
  }
  if (binding.payloadParent) {
    const parent = await packageDirectory(binding.payloadParent.directory);
    if (packageBindingDigest(parent) !== packageBindingDigest(binding.payloadParent)) {
      throw new Error("Admitted runtime volume staging parent changed");
    }
    return assertReadyPackageVolume({ packageRoot: parent.directory, runtimeRoot: path.join(binding.runtimeRoot, "releases") });
  }
  await preflightRuntimeBackupDestination({ runtimeRoot: binding.runtimeRoot,
    destination: path.join(binding.scratchRoot, "backup") });
}

async function verifyRecoverableCurrent(binding) {
  await assertOldPackageCurrent(binding);
  await verifyRuntimeManifest(path.join(binding.runtimeRoot, "releases", binding.old.releaseId), binding.old.releaseId);
  const host = await packageFile(path.join(binding.runtimeRoot, "AgentHub.RuntimeHost.exe"));
  if (host.sha256 !== binding.old.launcher.sha256 || host.bytes !== binding.old.launcher.bytes) {
    throw new Error("Stable Host no longer matches the admitted previous current");
  }
}

async function confirmLegacyStop() {
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await new Promise((resolve, reject) => {
      lines.once("close", () => reject(new Error("Manual update cancelled before admission")));
      lines.question("One-time legacy step: finish active work first; keep old Hub running. Press Enter when ready to arm the updater, then stop old Hub yourself within two minutes. No process will be killed: ",
        (answer) => answer.trim() === "" ? resolve() : reject(new Error("Manual update cancelled before admission")));
    });
  } finally { lines.close(); }
}

export async function startPackageBootstrap(requestFile, { spawnImpl = spawn, readMetadata,
  control = callDesktopControl, confirmManualStop = confirmLegacyStop,
  ownershipTimeoutMs = 120_000, now = Date.now, wait = delay, reconcileOnly = false } = {}) {
  const inputEvidence = await packageFile(requestFile);
  if (inputEvidence.bytes > 65536) throw new Error("Package update request exceeds budget");
  const input = JSON.parse(await readFile(inputEvidence.file, "utf8"));
  const keys = ["archive", "descriptor", "installer", "operationId", "packageRoot", "runtimeRoot", "schema", "tag"];
  if (Object.keys(input).sort().join(",") !== keys.join(",") || input.schema !== 1
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(input.operationId ?? "")) throw new Error("Invalid package update request");
  const root = await realpath(input.runtimeRoot), payload = await realpath(path.join(input.packageRoot, "runtime"));
  const store = new MaintenanceOperationStore({ dataDir: path.join(root, "data"), externalRuntimeRoot: root });
  const existing = store.getReadonly(input.operationId);
  if (reconcileOnly && !existing) throw new Error("Incoming reconciliation requires the existing original");
  if (existing) {
    assertRetainedPackageRequest(input, inputEvidence, root, existing);
    // A recorded bridge intent is never another permission to spawn. Its
    // independent native owner is reconciled through this same original.
    if (terminal(existing) || existing.metadata.packageIncoming) {
      return packageIntakeReadback(existing, path.dirname(inputEvidence.file));
    }
  }
  const scratchRoot = path.dirname(inputEvidence.file);
  if (root === scratchRoot || root.startsWith(`${scratchRoot}${path.sep}`)
    || scratchRoot.startsWith(`${root}${path.sep}`)) {
    throw new Error("Runtime and retained package scratch roots must be separate before admission");
  }
  const target = await verifyPublicPackageTarget(input, readMetadata ? { readMetadata } : {});
  const inventoryEvidence = await packageFile(path.join(input.packageRoot, "package-manifest.json"));
  if (inventoryEvidence.bytes > 8 * 1024 * 1024 || inventoryEvidence.sha256 !== target.packageManifestSha256) {
    throw new Error("Incoming package inventory differs from its canonical public descriptor");
  }
  const inventory = JSON.parse(await readFile(inventoryEvidence.file, "utf8"));
  await verifyRuntimeManifest(payload, target.releaseId);
  target.runtimeManifest = await packageFile(path.join(payload, "runtime-manifest.json"));
  const runtimeEntries = inventory.files?.filter((file) => file.path === "runtime/runtime-manifest.json");
  if (inventory.releaseId !== target.releaseId || inventory.sourceCommit !== target.sourceCommit || inventory.version !== target.version
    || runtimeEntries?.length !== 1 || runtimeEntries[0].sha256 !== target.runtimeManifest.sha256
    || runtimeEntries[0].bytes !== target.runtimeManifest.bytes) throw new Error("Incoming runtime manifest is not the exact published payload");
  const host = await packageFile(path.join(payload, "AgentHub.RuntimeHost.exe"));
  const manifest = JSON.parse(await readFile(target.runtimeManifest.file, "utf8"));
  const declared = manifest.files.find((file) => file.path === "AgentHub.RuntimeHost.exe");
  if (!declared || declared.sha256 !== host.sha256 || declared.bytes !== host.bytes
    || manifest.publicationRevision !== target.sourceCommit || manifest.releaseVersion !== target.version) {
    throw new Error("Incoming package Host/source/version binding differs");
  }
  await protectRuntimeDirectory(path.dirname(await realpath(input.packageRoot)));
  const pointerRaw = await readFile(path.join(root, "current.json")), pointer = JSON.parse(pointerRaw);
  const instance = JSON.parse(await readFile(path.join(root, "data", "bot.lock"), "utf8"));
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(pointer.current ?? "")
    || instance.releaseId !== pointer.current || instance.ready !== true || !Number.isSafeInteger(instance.pid)
    || instance.pid <= 0 || typeof instance.instanceToken !== "string") throw new Error("Old ready instance is unavailable");
  await assertPackagePreflight({ runtimeRoot: root, dataDir: path.join(root, "data"),
    roots: { runtime: await packageDirectory(root), data: await packageDirectory(path.join(root, "data")) },
    old: { releaseId: pointer.current, currentSha256: packageDigest(pointerRaw),
      manifestSha256: packageDigest(await readFile(path.join(root, "releases", pointer.current, "runtime-manifest.json"))) }, target });
  const health = await control("runtime-health", {}, { runtimeRoot: root, timeoutMs: 10000 });
  if (health?.live !== true || health?.ready !== true || health?.process?.pid !== instance.pid
    || health?.process?.releaseId !== pointer.current) throw new Error("Old runtime health does not match its exact instance");
  await preflightRuntimeBackupScope({ runtimeRoot: root });
  if (health.packageHandoff?.protocol === 1) {
    const business = packageRestartInput({ operationId: input.operationId, tag: input.tag,
      archive: input.archive, descriptor: input.descriptor, installer: input.installer });
    // Once dispatched, failure/timeout is UNKNOWN. It never falls through to a
    // manual bootstrap or a second original; the same restart owns readback.
    let result = { waiting: true, accepted: true };
    if (!existing) {
      try { result = await control("restart-package", business, { runtimeRoot: root, timeoutMs: 120000 }); }
      catch (error) {
        // Lost transport acceptance is resolved only against the exact original
        // and input below. No record means the original outcome stays unknown.
        const retained = store.getReadonly(input.operationId);
        if (!retained) throw error;
        assertRetainedPackageRequest(input, inputEvidence, root, retained);
      }
    }
    const original = store.getReadonly(input.operationId);
    assertRetainedPackageRequest(input, inputEvidence, root, original);
    let admissionError;
    try {
      await admitIncomingPackageContinuation({ store, original, input, inputEvidence, target,
        host, spawnImpl, ownershipTimeoutMs, now, wait });
    } catch (error) { admissionError = error; }
    const current = store.getReadonly(input.operationId);
    assertRetainedPackageRequest(input, inputEvidence, root, current);
    if (packageBindingDigest(packageHandoffBinding(current)) !== packageBindingDigest(packageHandoffBinding(original))) {
      throw new Error("Original binding changed during incoming admission");
    }
    if (terminal(current)) return packageIntakeReadback(current, scratchRoot);
    if (admissionError) throw admissionError;
    return { ...packageIntakeReadback(current, scratchRoot), status: "accepted-graceful",
      originalStatus: original.status, waiting: result.waiting === true, accepted: result.accepted === true };
  }
  await confirmManualStop();
  // Read-only preflight: an initiating operator in the old Hub job would itself
  // prevent retirement. This does not start, stop or install an application.
  await execute(host.file, ["--check-package-bootstrap", root], { windowsHide: true, maxBuffer: 16384 });
  const oldManifest = await readFile(path.join(root, "releases", pointer.current, "runtime-manifest.json"));
  await verifyRuntimeManifest(path.join(root, "releases", pointer.current), pointer.current);
  if (store.getReadonly(input.operationId) || store.activeForReadonly({ kind: "restart", ...RUNTIME_RESTART_SCOPE })) {
    throw new Error("Another original maintenance operation owns the runtime");
  }
  await store.checkpointCreate({ operationId: input.operationId, kind: "restart", ...RUNTIME_RESTART_SCOPE,
    status: "reconciling", phase: "package-bootstrap-intent", outcome: "unknown", blockers: ["manual-legacy-stop"],
    metadata: { packageBootstrap: { schema: 1, inputFile: inputEvidence, inputSha256: inputEvidence.sha256,
      packageRoot: path.resolve(input.packageRoot), target, host, old: { pid: instance.pid, releaseId: pointer.current,
        currentSha256: packageDigest(pointerRaw), manifestSha256: packageDigest(oldManifest),
        instanceSha256: packageDigest(instance.instanceToken) } } } });
  const child = spawnImpl(host.file, ["--package-bootstrap", root, input.packageRoot, input.operationId], {
    cwd: input.packageRoot, detached: true, stdio: "ignore", windowsHide: true,
    env: { ...process.env, AGENT_HUB_PACKAGE_LAUNCHER_PID: "", AGENT_HUB_RESTART_OPERATION_ID: input.operationId },
  });
  let failure;
  child.once("error", (error) => { failure = error; });
  child.once("exit", (code) => { if (code !== 0) failure = new Error("Package bootstrap bridge refused"); });
  child.unref();
  const deadline = now() + ownershipTimeoutMs;
  while (now() < deadline) {
    const original = store.getReadonly(input.operationId);
    if (original?.metadata?.packageNative?.launcherPid === child.pid && original.phase === "package-manual-stop") {
      return { operationId: input.operationId, status: "awaiting-user-stop", effectsReplayed: false,
        oldHostPid: original.metadata.packageNative.oldHostPid, oldNodePid: original.metadata.packageNative.oldNodePid,
        oldReleaseId: original.metadata.packageBootstrap.old.releaseId, stopWindowSeconds: 120 };
    }
    if (failure) throw failure;
    await wait(100);
  }
  throw new Error("Package bootstrap admission is unknown; do not replay the original");
}

async function admitIncomingPackageContinuation({ store, original, input, inputEvidence,
  target, host, spawnImpl, ownershipTimeoutMs, now, wait }) {
  const binding = packageHandoffBinding(original);
  if (terminal(original) || original.metadata.packageIncoming) throw new Error("Incoming continuation requires original readback");
  await preflightPackageRestart(original);
  if (["releaseId", "sourceCommit", "version", "packageManifestSha256"].some(key => binding.target[key] !== target[key])) {
    throw new Error("Incoming continuation target differs from the original");
  }
  const entry = await packageFile(path.join(input.packageRoot, "runtime/src/runtime/runtime-package-handoff.mjs"));
  const intent = { schema: 1, bindingSha256: packageBindingDigest(binding), input: inputEvidence,
    packageRoot: await realpath(input.packageRoot), host, entry,
    runtimeManifest: target.runtimeManifest, target: { releaseId: target.releaseId,
      sourceCommit: target.sourceCommit, version: target.version, packageManifestSha256: target.packageManifestSha256 },
    stopPolicy: { schema: 1, gracefulMs: 120_000, forcedMs: 45_000 } };
  const current = store.getReadonly(original.operationId);
  if (current.revision !== original.revision || current.metadata.packageIncoming || terminal(current)
    || packageBindingDigest(packageHandoffBinding(current)) !== intent.bindingSha256) throw new Error("Original changed before incoming admission");
  const admitted = await store.checkpointTransition(original.operationId,
    { metadata: { packageIncoming: { intent, sha256: packageBindingDigest(intent) } } },
    { expectedRevision: current.revision });
  if (!admitted.applied) throw new Error("Original changed before incoming admission");
  const child = spawnImpl(host.file, ["--package-observe", binding.runtimeRoot, intent.packageRoot,
    original.operationId, String(binding.old.pid), String(binding.old.hostPid)], {
    cwd: path.dirname(host.file), detached: true, stdio: "ignore", windowsHide: true,
    env: { ...process.env, AGENT_HUB_PACKAGE_LAUNCHER_PID: "", AGENT_HUB_RESTART_OPERATION_ID: original.operationId },
  });
  let failure;
  child.once("error", error => { failure = error; });
  child.once("exit", code => { if (code !== 0) failure = new Error(`Incoming package bridge refused (${code})`); });
  child.unref();
  const deadline = now() + ownershipTimeoutMs;
  while (now() < deadline) {
    const current = store.getReadonly(original.operationId), incoming = current?.metadata?.packageIncoming;
    if (incoming?.sha256 !== packageBindingDigest(intent)
      || packageBindingDigest(packageHandoffBinding(current)) !== intent.bindingSha256) throw new Error("Incoming package intent changed");
    if (terminal(current)) return;
    if (incoming.native?.launcherPid === child.pid) return incoming.native;
    if (failure) throw failure;
    await wait(100);
  }
  throw new Error("Incoming package admission is unknown; retain the original");
}

async function incomingPackageStage(stage, store, current, binding, native, environment) {
  const incoming = current.metadata.packageIncoming, intent = incoming?.intent;
  if (!intent || incoming.sha256 !== packageBindingDigest(intent) || intent.schema !== 1
    || intent.bindingSha256 !== packageBindingDigest(binding)
    || await realpath(environment.AGENT_HUB_PACKAGE_BOOTSTRAP_ROOT ?? "") !== intent.packageRoot) {
    throw new Error("Incoming package continuation authority changed");
  }
  for (const file of [intent.input, intent.host, intent.entry, intent.runtimeManifest]) {
    if (packageBindingDigest(await packageFile(file.file)) !== packageBindingDigest(file)) throw new Error("Incoming package continuation bytes changed");
  }
  await verifyRuntimeManifest(path.join(intent.packageRoot, "runtime"), intent.target.releaseId);
  if (stage === "observe-arm") {
    if (incoming.native || terminal(current) || environment.AGENT_HUB_PACKAGE_OWNER_OUTSIDE_JOBS !== "1") throw new Error("Incoming native admission requires independent-owner readback");
    await preflightPackageRestart(current);
    await assertOldPackageCurrent(binding, { requireInstance: true });
    await packageCheckpoint(store, current.operationId, current.phase, {
      packageIncoming: { ...incoming, native, outsideAllJobs: true, armedAt: new Date().toISOString() },
    });
    return { status: "incoming-armed", operationId: current.operationId };
  }
  if (packageBindingDigest(incoming.native) !== packageBindingDigest(native)) throw new Error("Incoming native identity changed");
  if (stage === "observe") {
    // The old controller retains ordinary turn drain and its original native
    // attempt. This observer neither takes its gate nor resubmits that attempt.
    let readPendingRecorded = false;
    for (;;) {
      if (await access(path.join(binding.runtimeRoot, ".agent-hub-release-acceptance.closed")).then(() => true, error => {
        if (error.code === "ENOENT") return false; throw error;
      })) throw new Error("Closed acceptance forbids incoming package continuation");
      try { current = store.getReadonly(current.operationId); }
      catch (error) {
        if (![5, 6, 1546].includes(error.errcode)) throw error;
        // A WAL/SHM or writer-reservation observation failure establishes no
        // original outcome. Keep observing; never open a second SQLite writer
        // alongside the old native backup to manufacture readable evidence.
        if (!readPendingRecorded) console.log("AGENT_HUB_PACKAGE_READ_PENDING");
        readPendingRecorded = true;
        await delay(100);
        continue;
      }
      if (packageBindingDigest(packageHandoffBinding(current)) !== intent.bindingSha256
        || current.metadata.packageIncoming?.sha256 !== incoming.sha256) throw new Error("Observed package original changed");
      if (terminal(current)) { console.log("AGENT_HUB_PACKAGE_DONE"); return { status: "already-terminal" }; }
      const old = current.metadata.packageNative;
      if (old) {
        for (const [pid, started] of [[old.hostPid, old.hostStarted], [old.launcherPid, null]]) {
          if (!Number.isSafeInteger(pid) || pid <= 0 || pid === native.hostPid || pid === native.launcherPid) throw new Error("Foreign old native identity");
          await nativeReply(`AGENT_HUB_PACKAGE_JOIN ${pid} ${started ?? "absent"}`, "AGENT_HUB_PACKAGE_JOINED");
        }
        return { status: "old-native-joined" };
      }
      await delay(100);
    }
  }
  if (stage !== "observe-recover") throw new Error("Unknown incoming package stage");
  if (terminal(current)) { console.log("AGENT_HUB_PACKAGE_DONE"); return { status: "already-terminal" }; }
  if (!["package-armed", "package-writers-closed", "package-force-stopping", "package-reconciling"].includes(current.phase)
    || current.metadata.packageBackup || current.metadata.packageLaunchSha256 || current.metadata.packageLaunchAdmission
    || (current.phase === "package-reconciling" && !["package-armed", "package-writers-closed", "package-force-stopping"].includes(current.metadata.packageFailurePhase))) {
    throw new Error("Old package attempt requires authoritative reconciliation");
  }
  const old = current.metadata.packageNative;
  if (!old || old.oldNodePid !== binding.old.pid || old.oldHostPid !== binding.old.hostPid
    || environment.AGENT_HUB_PACKAGE_OLD_NATIVE_JOINED !== "1") throw new Error("Old native join is not proven");
  await preflightPackageRestart(current);
  await assertOldPackageCurrent(binding);
  const recovery = { schema: 1, incomingSha256: incoming.sha256, native,
    priorRevision: current.revision, priorSha256: packageBindingDigest(current), prior: current,
    at: new Date().toISOString(), effects: "retained_unknown" };
  await packageCheckpoint(store, current.operationId, "package-armed", {
    packageIncoming: { ...incoming, recovery },
  });
  return { status: "incoming-recovery-admitted", operationId: current.operationId };
}

// Read-only creation of an explicit continuation request. The caller retains
// this document unchanged across a lost reply/current change; it is not a ledger.
export async function packageContinuationRequest(requestFile, expectedRevision, expectedBindingSha256) {
  const evidence = await packageFile(requestFile);
  if (evidence.bytes > 65536) throw new Error("Package update request exceeds budget");
  const retained = JSON.parse(await readFile(evidence.file, "utf8"));
  const root = await realpath(retained.runtimeRoot), store = new MaintenanceOperationStore({ dataDir: path.join(root, "data") });
  const original = store.getReadonly(retained.operationId);
  if (!original) throw new Error("Original package is missing");
  // Existing bootstrap performs its ordinary exact retained-request join and
  // returns this existing row before any transport/dispatch/legacy branch.
  assertRetainedPackageRequest(retained, evidence, root, original);
  const pointerRaw = await readFile(path.join(root, "current.json")), pointer = JSON.parse(pointerRaw);
  const lock = JSON.parse(await readFile(path.join(root, "data", "bot.lock"), "utf8"));
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(pointer.current ?? "") || lock.ready !== true
    || lock.releaseId !== pointer.current) throw new Error("Package continuation current is not ready");
  const request = packageResumeInput({ input: { operationId: retained.operationId, tag: retained.tag,
    archive: retained.archive, descriptor: retained.descriptor, installer: retained.installer },
    expectedRevision: Number(expectedRevision), expectedBindingSha256,
    expectedCurrent: { releaseId: pointer.current, pid: lock.pid, currentSha256: packageDigest(pointerRaw),
      instanceSha256: packageDigest(lock.instanceToken),
      manifestSha256: packageDigest(await readFile(path.join(root, "releases", pointer.current, "runtime-manifest.json"))) } });
  store.assertPackageContinuation(original, request);
  return request;
}

export async function resumePackageBootstrap(requestFile, continuationFile, { control = callDesktopControl } = {}) {
  const continuation = await packageFile(continuationFile);
  if (continuation.bytes > 65536) throw new Error("Package continuation request exceeds budget");
  const request = packageResumeInput(JSON.parse(await readFile(continuation.file, "utf8")));
  const evidence = await packageFile(requestFile);
  if (evidence.bytes > 65536) throw new Error("Package update request exceeds budget");
  const retained = JSON.parse(await readFile(evidence.file, "utf8"));
  const root = await realpath(retained.runtimeRoot), store = new MaintenanceOperationStore({ dataDir: path.join(root, "data") });
  const current = store.getReadonly(request.input.operationId);
  if (!current || retained.operationId !== request.input.operationId
    || packageBindingDigest(request.input) !== packageBindingDigest(packageRestartInput({
      operationId: retained.operationId, tag: retained.tag, archive: retained.archive,
      descriptor: retained.descriptor, installer: retained.installer }))) throw new Error("Retained package continuation input changed");
  assertRetainedPackageRequest(retained, evidence, root, current);
  if (current.metadata?.packageRecovery?.requestSha256 === packageBindingDigest(request)) {
    return { operationId: current.operationId, status: current.status, phase: current.phase, effectsReplayed: false };
  }
  return control("resume-package", request, { runtimeRoot: root, timeoutMs: 120_000 });
}

export async function armPackageRestart({ request, store, spawnImpl = spawn,
  ownershipTimeoutMs = 120_000, now = Date.now, wait = delay } = {}) {
  const binding = packageHandoffBinding(request);
  await assertOldPackageCurrent(binding, { requireInstance: true });
  await assertPackageFiles(binding.target);
  if ((await packageFile(binding.hostCopy)).sha256 !== binding.old.launcher.sha256) {
    throw new Error("Admitted handoff Host changed");
  }
  const original = store.getReadonly(request.operationId);
  packageHandoffBinding(original);
  if (original.metadata.packageNative || original.phase === "package-arming") {
    throw new Error("Original Host admission requires readback, not another launch");
  }
  await packageCheckpoint(store, request.operationId, "package-arming");
  const child = spawnImpl(binding.hostCopy, ["--package-handoff", binding.runtimeRoot,
    binding.old.releaseId, request.operationId, String(binding.old.pid), String(binding.old.hostPid)], {
    cwd: binding.scratchRoot, detached: true, stdio: "ignore", windowsHide: true,
    env: { ...process.env, AGENT_HUB_RESTART_OPERATION_ID: request.operationId, AGENT_HUB_PACKAGE_LAUNCHER_PID: "" },
  });
  let failure;
  child.once("error", (error) => { failure = error; });
  // The addressed bridge exits after native creation of the externally
  // parented continuation. Only its durable exact arm proves admission.
  child.once("exit", (code) => { if (code !== 0) failure = new Error(`Handoff Host exited (${code})`); });
  child.unref();
  const deadline = now() + ownershipTimeoutMs;
  while (now() < deadline) {
    const current = store.getReadonly(request.operationId);
    const actual = packageHandoffBinding(current);
    if (packageBindingDigest(actual) !== packageBindingDigest(binding)) throw new Error("Package intent drift");
    const native = current.metadata.packageNative;
    if (native && native.launcherPid === child.pid && native.oldNodePid === binding.old.pid
      && native.oldHostPid === binding.old.hostPid && current.phase === "package-armed") return native;
    if (failure) throw failure;
    await wait(100);
  }
  throw new Error("Handoff Host admission is unknown; original identity must be reconciled");
}

function nativeContext(binding, environment) {
  if (process.platform !== "win32" || Number(environment.AGENT_HUB_PACKAGE_HOST_PID) !== process.ppid
    || Number(environment.AGENT_HUB_PACKAGE_OLD_NODE_PID) !== binding.old.pid
    || Number(environment.AGENT_HUB_PACKAGE_OLD_HOST_PID) !== binding.old.hostPid
    || !/^\d+$/u.test(environment.AGENT_HUB_PACKAGE_LAUNCHER_PID ?? "")
    || !/^\d+$/u.test(environment.AGENT_HUB_PACKAGE_HOST_STARTED ?? "")
    || !/^\d+$/u.test(environment.AGENT_HUB_PACKAGE_OLD_NODE_STARTED ?? "")
    || !/^\d+$/u.test(environment.AGENT_HUB_PACKAGE_OLD_HOST_STARTED ?? "")) {
    throw new Error("Package continuation requires its exact native Host parent");
  }
  return { hostPid: process.ppid, launcherPid: Number(environment.AGENT_HUB_PACKAGE_LAUNCHER_PID),
    oldNodePid: binding.old.pid, oldHostPid: binding.old.hostPid,
    hostStarted: environment.AGENT_HUB_PACKAGE_HOST_STARTED,
    oldNodeStarted: environment.AGENT_HUB_PACKAGE_OLD_NODE_STARTED,
    oldHostStarted: environment.AGENT_HUB_PACKAGE_OLD_HOST_STARTED };
}

async function armPackageBootstrap(store, current, root, environment) {
  const bootstrap = current.metadata.packageBootstrap;
  if (current.phase !== "package-bootstrap-intent" || bootstrap.schema !== 1
    || await realpath(environment.AGENT_HUB_PACKAGE_BOOTSTRAP_ROOT ?? "") !== bootstrap.packageRoot
    || (await packageFile(bootstrap.inputFile.file)).sha256 !== bootstrap.inputSha256) {
    throw new Error("Original package bootstrap binding changed");
  }
  await assertPackageFiles(bootstrap.target);
  const captured = await capturePackageRuntime(root, path.join(root, "data"), {
    pid: Number(environment.AGENT_HUB_PACKAGE_OLD_NODE_PID), hostPid: Number(environment.AGENT_HUB_PACKAGE_OLD_HOST_PID),
    verifyReady: waitForRuntimeReplacement,
  });
  for (const field of ["pid", "releaseId", "currentSha256", "manifestSha256", "instanceSha256"]) {
    if (captured.old[field] !== bootstrap.old[field]) throw new Error("Old runtime drifted before package admission");
  }
  const binding = { operationId: current.operationId, ...captured, target: bootstrap.target,
    scratchRoot: path.dirname(bootstrap.packageRoot), hostCopy: bootstrap.host.file, legacyManualStop: true };
  const native = nativeContext(binding, environment);
  const armed = await store.checkpointTransition(current.operationId, {
    phase: "package-manual-stop", metadata: { packageNative: native,
      packageHandoff: { schema: 1, binding, sha256: packageBindingDigest(binding) } },
  }, { expectedRevision: current.revision });
  if (!armed.applied) throw new Error("Original package bootstrap checkpoint changed");
  return { status: "awaiting-user-stop", operationId: current.operationId };
}

async function nativeReply(command, expected) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    await new Promise((resolve, reject) => {
      lines.once("line", (line) => line === expected ? resolve() : reject(new Error("Native package boundary refused")));
      lines.once("close", () => reject(new Error("Native package boundary is unknown")));
      process.stdout.write(`${command}\n`);
    });
  } finally { lines.close(); }
}

export async function verifyInstalledPackage(binding) {
  const target = binding.target;
  const pointer = JSON.parse(await readFile(path.join(binding.runtimeRoot, "current.json"), "utf8"));
  if (pointer.current !== target.releaseId) throw new Error("Installer did not retain the exact admitted target");
  const releaseRoot = path.join(binding.runtimeRoot, "releases", target.releaseId);
  await verifyRuntimeManifest(releaseRoot, target.releaseId);
  const rawManifest = await readFile(path.join(releaseRoot, "runtime-manifest.json"));
  if (!target.runtimeManifest) throw new Error("Admitted public runtime manifest is unavailable");
  const publicManifest = await readFile(target.runtimeManifest.file);
  if (packageDigest(publicManifest) !== target.runtimeManifest.sha256
    || !runtimeManifestMatchesPackage(rawManifest, publicManifest)) throw new Error("Installed whole manifest differs from the admitted package");
  const manifest = JSON.parse(rawManifest);
  if (manifest.publicationRevision !== target.sourceCommit || manifest.releaseVersion !== target.version) {
    throw new Error("Installed target source or artifact identity differs");
  }
  const host = await packageFile(path.join(binding.runtimeRoot, "AgentHub.RuntimeHost.exe"));
  const declared = manifest.files.find((entry) => entry.path === "AgentHub.RuntimeHost.exe");
  if (!declared || host.sha256 !== declared.sha256 || host.bytes !== declared.bytes) {
    throw new Error("Installed stable Host differs from the exact target");
  }
}

// Effect ports default to the existing installer, Host and ready owners. Tests
// can replace these ports, not the durable original's eligibility/state machine.
export async function waitForPackageReplacement({ store, binding, replacement,
  admissionTimeoutMs = 120_000, readinessTimeoutMs = 120_000,
  now = Date.now, wait = delay, waitLock = waitForReplacementLock,
  verifyReady = waitForRuntimeReplacement } = {}) {
  if (!Number.isSafeInteger(replacement?.pid) || replacement.pid <= 0) throw new Error("Exact replacement Host identity is unavailable");
  const original = store.getReadonly(binding.operationId), originalBinding = packageHandoffBinding(original);
  const restoring = original.metadata.packageCurrentRecovery?.releaseId === originalBinding.old.releaseId
    && binding.target.releaseId === originalBinding.old.releaseId
    && packageBindingDigest({ ...binding, target: originalBinding.target }) === packageBindingDigest(originalBinding);
  if (!restoring && packageBindingDigest(originalBinding) !== packageBindingDigest(binding)) throw new Error("Readiness original binding changed");
  const deadline = now() + admissionTimeoutMs;
  let admission;
  while (now() < deadline) {
    const current = store.getReadonly(binding.operationId);
    if (packageBindingDigest(packageHandoffBinding(current)) !== packageBindingDigest(originalBinding)) throw new Error("Readiness original binding changed");
    admission = current.metadata.packageLaunchAdmission;
    if (admission) {
      if (admission.hostPid !== replacement.pid || !/^\d+$/u.test(admission.hostStarted ?? "")) {
        throw new Error("Ready runtime is not the exact admitted replacement Host");
      }
      break;
    }
    await wait(100);
  }
  if (!admission) throw new Error("Exact package Host admission is unknown");
  // Manifest verification belongs to Host admission. Node's independent Ready
  // budget starts only after that exact Host has admitted this original.
  const lock = await waitLock({ lockFile: path.join(binding.dataDir, "bot.lock"),
    currentPid: binding.old.pid, expectedReleaseId: binding.target.releaseId,
    expectedOperationId: binding.operationId, timeoutMs: readinessTimeoutMs });
  if (!lock) throw new Error("Exact package replacement readiness is unknown");
  await verifyReady({ runtimeRoot: binding.runtimeRoot, expectedReleaseId: binding.target.releaseId });
  const confirmed = store.getReadonly(binding.operationId)?.metadata?.packageLaunchAdmission;
  if (packageBindingDigest(confirmed) !== packageBindingDigest(admission)) throw new Error("Replacement Host admission changed during readiness");
  return { pid: lock.pid, instanceSha256: packageDigest(lock.instanceToken) };
}

export async function continuePackageRestart({ store, operationId, assertRetired,
  install = installStoppedPackage,
  backup = backupStoppedRuntime, verifyInstalled = verifyInstalledPackage,
  launch = async (binding) => {
    const invocation = directWindowsLauncherInvocation({ launcher: path.join(binding.runtimeRoot,
      "AgentHub.RuntimeHost.exe"), environment: { ...process.env,
      AGENT_HUB_RESTART_OPERATION_ID: binding.operationId } });
    const child = spawn(invocation.command, invocation.args, invocation.options);
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref();
    return { pid: child.pid };
  },
  ready = (binding, replacement) => waitForPackageReplacement({ store, binding, replacement }),
  validateFiles = assertPackageFiles, validateOld = assertOldPackageCurrent } = {}) {
  const current = store.getReadonly(operationId);
  const binding = packageHandoffBinding(current);
  if (current.phase !== "package-writers-closed" || terminal(current)) {
    // A lost install/start reply is read back, never submitted again here.
    return { status: "reconciliation-required", operationId, phase: current.phase };
  }
  let installerFailed = false;
  try {
  await assertRetired();
  await validateOld(binding);
  await validateFiles(binding.target);
  await assertPackageScratch(binding);
  if (binding.payloadParent) {
    await packageCheckpoint(store, operationId, "package-installing");
  } else {
    await packageCheckpoint(store, operationId, "package-backup");
    const backupTiming = [];
    const packageBackup = await withBackupProgressProbe({
      runtimeRoot: binding.runtimeRoot, operationId, createdAt: current.createdAt, onTiming: timing => backupTiming.push(timing),
    }, async onProgress => {
      const snapshot = await backup({ runtimeRoot: binding.runtimeRoot, onProgress,
        destination: path.join(binding.scratchRoot, "backup"), assertStopped: assertRetired });
      return sealRuntimeUpdateBackup(snapshot);
    });
    await packageCheckpoint(store, operationId, "package-installing", { packageBackup, backupTiming });
  }
  await assertRetired();
  await validateOld(binding);
  await validateFiles(binding.target);
  try {
    await install(binding);
  } catch (error) {
    // execFile joins the recipient reader and its stopped installation owner. Signal/timeout/transport/buffer
    // errors do not establish its outcome and cannot authorize another launch.
    installerFailed = [1, 2].includes(error.code) && !error.signal && !error.killed;
    throw error;
  }
  await verifyInstalled(binding);
  await packageCheckpoint(store, operationId, "package-launching", {
    expectedReleaseId: binding.target.releaseId, oldPid: binding.old.pid,
  });
  await assertRetired();
  const replacement = await launch(binding);
  const observed = await ready(binding, replacement);
  const completed = store.getReadonly(operationId);
  if (completed.status !== "succeeded" || packageBindingDigest(packageHandoffBinding(completed))
    !== packageBindingDigest(binding)) throw new Error("Replacement did not settle the original restart");
  return { status: "replaced", operationId, releaseId: binding.target.releaseId, ...observed };
  } catch (error) {
    const failed = store.getReadonly(operationId);
    if (installerFailed && failed.phase === "package-installing" && !terminal(failed)
      && !failed.metadata.packageLaunchSha256 && !failed.metadata.packageLaunchAdmission) {
      try {
        await assertRetired();
        await verifyRecoverableCurrent(binding);
        await packageCheckpoint(store, operationId, "package-recovery-launching", {
          expectedReleaseId: binding.old.releaseId, oldPid: binding.old.pid,
          packageFailurePhase: failed.phase, packageFailureCode: String(error.code),
          packageFailureMessage: String(error.message).slice(0, 1_000),
          packageCurrentRecovery: { schema: 1, bindingSha256: packageBindingDigest(binding),
            releaseId: binding.old.releaseId, installerExitCode: error.code },
        });
        await assertRetired();
        await verifyRecoverableCurrent(binding);
        // Keep the immutable handoff/target untouched. Only this local launch
        // view addresses the positively verified previous current.
        const previous = { ...binding, target: { ...binding.target, releaseId: binding.old.releaseId } };
        const replacement = await launch(previous);
        const observed = await ready(previous, replacement);
        const completed = store.getReadonly(operationId);
        if (completed.status !== "failed" || completed.metadata.packageCurrentRecoveryReady !== true) {
          throw new Error("Restored runtime did not retain the failed update outcome");
        }
        return { status: "restored", operationId, releaseId: binding.old.releaseId, originalOutcome: "failed", ...observed };
      } catch (recoveryError) {
        error.recoveryError = recoveryError;
      }
    }
    const latest = store.getReadonly(operationId);
    if (!terminal(latest)) await store.checkpointTransition(operationId, {
        status: "reconciling", phase: "package-reconciling", outcome: "unknown",
        metadata: { packageFailurePhase: latest.metadata.packageFailurePhase ?? latest.phase,
          packageFailureCode: String(error?.code ?? "").slice(0, 100) || null,
          packageFailureMessage: String(error?.message ?? error).slice(0, 1_000),
          ...(latest.phase === "package-backup" && error.code === "MAINTENANCE_BACKUP_INSIDE_RUNTIME"
            ? { packageBackupDestinationFailure: { schema: 1, bindingSha256: packageBindingDigest(binding),
              fromRevision: latest.revision, reason: "inside-runtime" } } : {}),
          ...(error.recoveryError ? { packageRecoveryFailureMessage: String(error.recoveryError.message).slice(0, 1_000) } : {}) },
      }, { expectedRevision: latest.revision });
    throw error;
  }
}

export async function packageHostMain(args, environment = process.env) {
  if (args.length === 6 && args[0] === "backup-recovery-input") {
    const owner = await import("./runtime-package-backup-recovery.mjs");
    return owner.packageBackupRecoveryRequest(...args.slice(1));
  }
  if (args.length === 2 && args[0] === "recover-backup") {
    const owner = await import("./runtime-package-backup-recovery.mjs");
    return owner.recoverPackageBackup(args[1]);
  }
  if (args.length === 2 && ["bootstrap-start", "bootstrap-reconcile"].includes(args[0])) {
    return startPackageBootstrap(args[1], { reconcileOnly: true });
  }
  if (args.length === 4 && args[0] === "resume-input") return packageContinuationRequest(args[1], args[2], args[3]);
  if (args.length === 3 && args[0] === "resume") return resumePackageBootstrap(args[1], args[2]);
  if (args.length === 3 && args[0] === "read") {
    const root = await realpath(args[1]);
    const store = new MaintenanceOperationStore({ dataDir: path.join(root, "data"), externalRuntimeRoot: root });
    const operation = store.getReadonly(args[2]);
    const binding = packageHandoffBinding(operation);
    if (root !== binding.runtimeRoot) throw new Error("Original package root mismatch");
    const pointer = JSON.parse(await readFile(path.join(root, "current.json"), "utf8"));
    return { operationId: operation.operationId, status: operation.status, phase: operation.phase,
      outcome: operation.outcome, expectedReleaseId: binding.target.releaseId,
      currentReleaseId: pointer.current, effectsReplayed: false };
  }
  if (args.length === 2 && args[0] === "probe") {
    const root = await realpath(args[1]);
    const exists = await access(path.join(root, "data", "runtime.sqlite")).then(() => true, (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (!exists) return { status: "no-original" };
    const store = new MaintenanceOperationStore({ dataDir: path.join(root, "data"), externalRuntimeRoot: root });
    const current = store.activeForReadonly({ kind: "restart", ...RUNTIME_RESTART_SCOPE });
    if (current?.metadata?.packageBootstrap && !current.metadata.packageHandoff) {
      throw new Error("An unresolved package bootstrap original fences runtime admission");
    }
    if (!current?.metadata?.packageHandoff) return { status: "no-package-original" };
    const binding = packageHandoffBinding(current);
    const restoring = current.phase === "package-recovery-launching";
    if ((!restoring && current.phase !== "package-launching") || current.metadata.packageLaunchAdmission
      || environment.AGENT_HUB_RESTART_OPERATION_ID !== current.operationId
      || packageDigest(environment.AGENT_HUB_PACKAGE_LAUNCH_TOKEN ?? "") !== current.metadata.packageLaunchSha256
      || Number(environment.AGENT_HUB_PACKAGE_BOOTSTRAP_HOST_PID) !== process.ppid) {
      throw new Error("An unresolved package original fences runtime admission");
    }
    if (restoring) {
      const recovery = current.metadata.packageCurrentRecovery;
      if (recovery?.schema !== 1 || recovery.bindingSha256 !== packageBindingDigest(binding)
        || recovery.releaseId !== binding.old.releaseId || ![1, 2].includes(recovery.installerExitCode)) throw new Error("Previous current recovery authority changed");
      await verifyRecoverableCurrent(binding);
    } else await verifyInstalledPackage(binding);
    await packageCheckpoint(store, current.operationId, current.phase, {
      packageLaunchAdmission: { hostPid: process.ppid,
        hostStarted: environment.AGENT_HUB_PACKAGE_BOOTSTRAP_HOST_STARTED,
        outsideInheritedJobs: environment.AGENT_HUB_PACKAGE_REPLACEMENT_OUTSIDE_JOBS === "1" },
    });
    return { status: "admitted-original", operationId: current.operationId };
  }
  const [stage, root, operationId] = args;
  if (args.length !== 3 || !["arm", "continue", "force-stop", "retired", "recover-backup", "observe-arm", "observe", "observe-recover", "failed"].includes(stage)) throw new Error("Unknown package Host stage");
  const store = new MaintenanceOperationStore({ dataDir: path.join(await realpath(root), "data"), externalRuntimeRoot: root });
  let current = store.getReadonly(operationId);
  if (stage === "arm" && current?.metadata?.packageBootstrap) return armPackageBootstrap(store, current, await realpath(root), environment);
  const binding = packageHandoffBinding(current);
  if (binding.runtimeRoot !== await realpath(root)) throw new Error("Package Host root changed");
  const native = nativeContext(binding, environment);
  if (["observe-arm", "observe", "observe-recover"].includes(stage)) {
    return incomingPackageStage(stage, store, current, binding, native, environment);
  }
  const incoming = current.metadata.packageIncoming;
  const recoveringIncoming = incoming?.recovery && incoming.recovery.incomingSha256 === incoming.sha256
    && packageBindingDigest(incoming?.recovery?.native) === packageBindingDigest(native);
  const admittedNative = recoveringIncoming ? incoming.native : current.metadata.packageNative;
  if (stage === "failed") {
    if (terminal(current)) return { status: current.status };
    if (packageBindingDigest(admittedNative) !== packageBindingDigest(native)) throw new Error("Failed native owner changed");
    const latest = store.getReadonly(operationId);
    if (terminal(latest)) return { status: latest.status };
    return (await store.checkpointTransition(operationId, { status: "reconciling", phase: "package-reconciling", outcome: "unknown",
      metadata: { packageFailurePhase: latest.metadata.packageFailurePhase ?? latest.phase,
        packageNativeFailure: { schema: 1, native, at: new Date().toISOString(), outcome: "retained_unknown",
          message: String(environment.AGENT_HUB_PACKAGE_NATIVE_FAILURE ?? "").slice(0, 1_000) } } },
    { expectedRevision: latest.revision })).operation;
  }
  if (stage === "recover-backup") {
    const owner = await import("./runtime-package-backup-recovery.mjs");
    return owner.settlePackageBackupRecoveryStage(store, operationId, native, environment, async () => {
      await nativeReply("AGENT_HUB_PACKAGE_CHECK_STOPPED", "AGENT_HUB_PACKAGE_STOPPED");
      await assertPackageRuntimeStopped(binding);
    });
  }
  if (stage === "arm") {
    if (current.phase !== "package-arming") throw new Error("Package Host is not awaiting admission");
    await assertOldPackageCurrent(binding, { requireInstance: true });
    await packageCheckpoint(store, operationId, "package-armed", { packageNative: native });
    return { status: "armed", operationId };
  }
  if (["force-stop", "retired"].includes(stage)) {
    if (JSON.stringify(admittedNative) !== JSON.stringify(native)
        || !["package-armed", "package-writers-closed", "package-force-stopping"].includes(current.phase)
        || current.metadata.packageBackup || current.metadata.packageLaunchSha256) throw new Error("Package retirement original changed");
    if (stage === "force-stop") {
      const policy = recoveringIncoming ? incoming.intent.stopPolicy : binding.stopPolicy;
      if (policy?.schema !== 1 || policy.gracefulMs !== 120_000
          || policy.forcedMs !== 45_000) throw new Error("Original package has no bounded forced-stop authority");
      await packageCheckpoint(store, operationId, "package-force-stopping", {
        packageForcedStop: { schema: 1, native, bindingSha256: packageBindingDigest(binding),
          at: new Date().toISOString(), priorWorkEffects: "retained_unknown" },
      });
      return { status: "force-stop-admitted", operationId };
    }
    await nativeReply("AGENT_HUB_PACKAGE_CHECK_STOPPED", "AGENT_HUB_PACKAGE_STOPPED");
    await assertPackageRuntimeStopped(binding);
    await packageCheckpoint(store, operationId, "package-writers-closed", {
      packageRetirement: { schema: 1, native, bindingSha256: packageBindingDigest(binding),
        forced: Boolean(current.metadata.packageForcedStop), at: new Date().toISOString() },
    });
    return { status: "retired", operationId };
  }
  if (JSON.stringify(admittedNative) !== JSON.stringify(native)
    || environment.AGENT_HUB_PACKAGE_COHORT_RETIRED !== "1") throw new Error("Old cohort retirement is not proven");
  if (binding.legacyManualStop && current.phase === "package-manual-stop") {
    current = await packageCheckpoint(store, operationId, "package-writers-closed", { legacyUserStopped: true });
  }
  const assertRetired = async () => {
    // Native Host holds the launch gate and the original job handle throughout
    // this child. Only that parent can supply the retirement proof.
    if (process.ppid !== native.hostPid) throw new Error("Native handoff parent changed");
    await nativeReply("AGENT_HUB_PACKAGE_CHECK_STOPPED", "AGENT_HUB_PACKAGE_STOPPED");
    await assertPackageRuntimeStopped(binding);
  };
  return continuePackageRestart({ store, operationId, assertRetired, launch: async (actual) => {
    // The native parent releases its root gate only after the installer and the
    // durable ONE launch intent. No old process signal/console injection occurs.
    const launchToken = randomBytes(32).toString("hex");
    const restoring = store.getReadonly(operationId).phase === "package-recovery-launching";
    await packageCheckpoint(store, operationId, restoring ? "package-recovery-launching" : "package-launching", {
      packageLaunchSha256: packageDigest(launchToken),
    });
    await nativeReply("AGENT_HUB_PACKAGE_LAUNCH", "AGENT_HUB_PACKAGE_GATE_RELEASED");
    if (restoring) await verifyRecoverableCurrent(binding);
    else await verifyInstalledPackage(actual);
    const invocation = directWindowsLauncherInvocation({ launcher: path.join(actual.runtimeRoot,
      "AgentHub.RuntimeHost.exe"), environment: { ...process.env,
      AGENT_HUB_RESTART_OPERATION_ID: operationId, AGENT_HUB_PACKAGE_LAUNCH_TOKEN: launchToken } });
    const child = spawn(invocation.command, invocation.args, invocation.options);
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref();
    return { pid: child.pid };
  } });
}

async function assertPackageRuntimeStopped(binding) {
  const lock = await readFile(path.join(binding.dataDir, "bot.lock"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (lock !== null) {
    const originalLock = JSON.parse(lock);
    if (originalLock.pid !== binding.old.pid || originalLock.releaseId !== binding.old.releaseId
      || packageDigest(originalLock.instanceToken ?? "") !== binding.old.instanceSha256) {
      throw new Error("A foreign instance changed the stopped boundary");
    }
  }
  // User termination can leave the exact original ephemeral lock file. The
  // existing process owner must still prove it is dead; we neither delete the
  // file nor treat a foreign/reused live PID as the retired original.
  if ((await runtimeStatus({ runtimeRoot: binding.runtimeRoot, requireProcessEvidence: true })).running) {
    throw new Error("A runtime process still owns the stopped boundary");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  packageHostMain(process.argv.slice(2)).then((result) => console.log(JSON.stringify(result)))
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
