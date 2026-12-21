import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CodexExecutableUpdateService } from "../../../src/infrastructure/process/codex-executable-update-service.mjs";
import { acquireCodexExecutableCustody } from "../../../src/infrastructure/process/codex-executable-custody.mjs";
import { codexBundleDigest } from "../../../src/infrastructure/process/codex-executable-bundle.mjs";
import { discoverOfficialCodexExecutables, verifyOpenAiAuthenticode, verifyRecordedCodexExecutable }
  from "../../../src/infrastructure/process/codex-executable.mjs";

function candidate(version, source = "desktop") {
  return {
    path: `C:/official/${source}/${version}/codex.exe`,
    version,
    sha256: version.includes("152") ? "B".repeat(64) : "A".repeat(64),
    publisher: "CN=OpenAI OpCo, LLC",
    source,
  };
}

async function fixture(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-hub-codex-update-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  return path.join(root, "codex-executable-state.json");
}

test("Codex without a verified local copy installs the exact recommendation and checks before activation", async t => {
  const stateFile = await fixture(t);
  const prior = candidate("0.178.0", "vscode");
  const exact = candidate("0.179.0", "standalone");
  const requestedExecutable = path.join(path.dirname(stateFile), "removed-extension", "codex.exe");
  await writeFile(stateFile, JSON.stringify({ schemaVersion: 1, active: prior, lastKnownGood: prior }));
  let provisioned = false;
  const canary = [];
  const make = (overrides = {}) => new CodexExecutableUpdateService({
    stateFile, platform: "win32", manualUpdates: true, requestedExecutable,
    canRecoverUnavailableSelection: () => true,
    discover: async () => ({
      candidates: provisioned ? [exact] : [], rejected: [], inspectionComplete: true,
    }),
    verifyRecorded: async old => {
      if (old.path !== prior.path) return old;
      throw Object.assign(new Error("Old extension vanished"), { code: "ENOENT" });
    },
    installMissing: async () => { provisioned = true; return exact.version; },
    runCanary: async entry => { canary.push(entry.version); return { ok: true }; },
    ...overrides,
  });
  await assert.rejects(make({ installMissing: async () => null }).selectForStart(), /No trusted installed/u);
  assert.equal(provisioned, false);
  const service = make();
  assert.equal(await service.selectForStart(), exact.path);
  assert.equal(service.diagnostics().manualOverride.path, requestedExecutable);
  assert.deepEqual(canary, [exact.version]);
  await service.markStartupSuccess();
  assert.equal(service.diagnostics().active.version, exact.version);
});

function service(stateFile, {
  candidates,
  checkDirectPackage,
  discover = async () => ({ candidates, rejected: [] }),
  verifyRecorded = async (recorded) => ({ ...recorded }),
  runCanary = async () => ({ ok: true, evidence: { scenario: "passed" } }),
  activeRuns = () => [],
  autoUpdateEnabled = true,
  versionPin = "",
  readFileImpl = readFile,
  writeFileImpl = writeFile,
  mkdirImpl,
} = {}) {
  return new CodexExecutableUpdateService({
    stateFile,
    autoUpdateEnabled,
    versionPin,
    activeRuns,
    platform: "win32",
    discover,
    checkDirectPackage,
    verifyRecorded,
    runCanary,
    readFileImpl,
    writeFileImpl,
    mkdirImpl,
  });
}

test("equal signed standalone Codex replaces VS Code only at idle and remains the selected source", async context => {
  const stateFile = await fixture(context);
  const legacy = candidate("0.177.3", "vscode");
  const direct = candidate("0.177.3", "standalone");
  const newExtension = candidate("0.177.4", "vscode");
  await writeFile(stateFile, JSON.stringify({ schemaVersion: 1, active: legacy, lastKnownGood: legacy }));
  let busy = true;
  let staged = 0;
  let canary = 0;
  const updater = service(stateFile, { candidates: [newExtension, legacy, direct],
    checkDirectPackage: async options => {
      assert.equal(options.minimumVersion, "0.177.3");
      staged++;
    },
    activeRuns: () => busy ? [{ provider: "codex", status: "running" }] : [],
    runCanary: async entry => {
      assert.equal(entry.source, "standalone");
      canary++;
      return { ok: true };
    },
  });
  await updater.refreshInBackground();
  assert.equal(updater.diagnostics().active.source, "vscode");
  assert.equal(canary, 0);
  busy = false;
  await updater.refreshInBackground();
  assert.equal(await updater.selectForStart(), direct.path);
  await updater.markStartupSuccess();
  await updater.refreshInBackground();
  assert.equal(updater.diagnostics().active.source, "standalone");
  assert.equal(updater.diagnostics().candidate.source, "standalone");
  assert.equal(canary, 1);
  assert.equal(staged, 3);
});

test("a failed standalone candidate leaves the previous Codex update channel eligible", async context => {
  const stateFile = await fixture(context);
  const current = candidate("0.177.1", "vscode");
  const direct = candidate("0.177.3", "standalone");
  const alternative = candidate("0.177.4", "vscode");
  await writeFile(stateFile, JSON.stringify({ schemaVersion: 1, active: current, lastKnownGood: current }));
  const checked = [];
  const ports = { candidates: [alternative, direct, current],
    runCanary: async entry => {
      checked.push(entry.path);
      return { ok: false };
    },
  };
  await service(stateFile, ports).refreshInBackground();
  await service(stateFile, ports).refreshInBackground();
  const afterRestart = service(stateFile, ports);
  await afterRestart.refreshInBackground();
  assert.deepEqual(checked, [direct.path, alternative.path]);
  assert.equal(afterRestart.diagnostics().active.path, current.path);
});

test("background ticks share one activation while discovery and activation are pending", async context => {
  const stateFile = await fixture(context);
  const canary = Promise.withResolvers();
  const canaryStarted = Promise.withResolvers();
  const activation = Promise.withResolvers();
  const activationStarted = Promise.withResolvers();
  const updater = service(stateFile, {
    candidates: [candidate("0.152.0")],
    runCanary: async () => {
      canaryStarted.resolve();
      return canary.promise;
    },
  });
  let tick;
  let activations = 0;
  const timer = context.mock.method(globalThis, "setInterval", callback => {
    tick = callback;
    return { unref() {} };
  });
  updater.startBackgroundChecks({ onPrepared: async () => {
    activations++;
    activationStarted.resolve();
    await activation.promise;
  } });
  timer.mock.restore();
  context.after(() => updater.stopBackgroundChecks());

  const first = tick();
  await canaryStarted.promise;
  const overlappingDiscovery = tick();
  canary.resolve({ ok: true });
  await activationStarted.promise;
  const overlappingActivation = tick();
  activation.resolve();
  await Promise.all([first, overlappingDiscovery, overlappingActivation]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(activations, 1);
});

test("a rejected update does not discard the exact last-known-good safe-tool proof", async context => {
  const stateFile = await fixture(context);
  const make = version => {
    const root = path.join(path.dirname(stateFile), version);
    const core = { ...candidate(version), path: path.join(root, "codex.exe") };
    const files = [{ name: "codex.exe", sha256: core.sha256 }, { name: "codex-code-mode-host.exe", sha256: "C".repeat(64) }];
    return { ...core, bundle: { schemaVersion: 1, root, installRoot: path.dirname(root), files,
      codeModeHost: true, digest: codexBundleDigest(files, true) } };
  };
  const current = make("0.151.0");
  const replacement = make("0.152.0");
  await writeFile(stateFile, JSON.stringify({
    schemaVersion: 1, active: current, lastKnownGood: current,
    canary: { status: "passed", identity: current, evidence: { safeToolCount: 1 } },
  }));
  const canaries = [];
  const ports = {
    stateFile, platform: "win32",
    verifyRecorded: async recorded => recorded,
    discover: async () => ({ candidates: [replacement, current], rejected: [] }),
    acquireCustody: async () => ({ assertAlive() {}, async release() {} }),
    runCanary: async entry => {
      canaries.push(entry.version);
      return entry.version === current.version ? { ok: true, evidence: { safeToolCount: 1 } } : { ok: false };
    },
  };
  const first = new CodexExecutableUpdateService(ports);
  assert.equal(await first.selectForStart(), current.path);
  await first.markStartupSuccess();
  await first.releaseUnboundSelection();
  await first.refreshInBackground();
  assert.equal(first.diagnostics().failedIdentity.version, replacement.version);
  const cold = new CodexExecutableUpdateService(ports);
  try {
    assert.equal(await cold.selectForStart(), current.path);
    assert.equal(await cold.verifySelectedForLaunch(current.path), current.path);
    assert.deepEqual(canaries, [replacement.version]);
    assert.equal(cold.diagnostics().startupSelection.outcome, "succeeded");
  } finally {
    await cold.releaseUnboundSelection();
  }

  // Older state can have lost that proof already. It must earn it once.
  const old = JSON.parse(await readFile(stateFile, "utf8"));
  delete old.lastKnownGoodCanary;
  await writeFile(stateFile, JSON.stringify(old));
  const legacy = new CodexExecutableUpdateService(ports);
  try {
    assert.equal(await legacy.selectForStart(), current.path);
    assert.deepEqual(canaries, [replacement.version, current.version]);
    assert.ok(Number.isFinite(legacy.diagnostics().startupSelection.phases.canaryMs));
  } finally {
    await legacy.releaseUnboundSelection();
  }
});

test("malformed optional canary evidence leaves the valid last-known-good proof and held lease usable", async context => {
  const stateFile = await fixture(context);
  const root = path.join(path.dirname(stateFile), "bin");
  const current = { ...candidate("0.151.0"), path: path.join(root, "codex.exe") };
  const files = [{ name: "codex.exe", sha256: current.sha256 }];
  current.bundle = { schemaVersion: 1, root, installRoot: path.dirname(root), files,
    codeModeHost: true, digest: codexBundleDigest(files, true) };
  const good = { identity: current, status: "passed", evidence: { safeToolCount: 1 } };
  await writeFile(stateFile, JSON.stringify({
    schemaVersion: 1, lastKnownGood: current, lastKnownGoodCanary: good,
    canary: { ...good, identity: { path: { toString: null } } },
  }));
  let acquired = 0;
  let released = 0;
  const owner = new CodexExecutableUpdateService({
    stateFile, platform: "win32",
    verifyRecorded: async (recorded, { retainCustody }) => {
      acquired++;
      retainCustody({ assertAlive() {}, async release() { released++; } });
      return recorded;
    },
    acquireCustody: async () => assert.fail("the recorded lease was already acquired"),
    runCanary: async () => assert.fail("the valid last-known-good proof should be reused"),
  });
  try {
    assert.equal(await owner.selectForStart(), current.path);
    assert.equal(await owner.verifySelectedForLaunch(current.path), current.path);
    assert.deepEqual([acquired, released], [1, 0]);
    await owner.markStartupSuccess();
  } finally {
    await owner.releaseUnboundSelection();
  }
  assert.deepEqual([acquired, released], [1, 1]);
  const stored = JSON.parse(await readFile(stateFile, "utf8"));
  assert.deepEqual(stored.lastKnownGoodCanary, good);
});

test("unsigned rg remains eligible in discovery, preflight and cold startup with a legacy bundle", {
  skip: process.platform !== "win32",
}, async context => {
  const stateFile = await fixture(context);
  const stateDirectory = path.dirname(stateFile);
  const requestedRoot = path.join(stateDirectory, "OpenAI", "Codex", "bin", "fixture");
  await mkdir(requestedRoot, { recursive: true });
  const root = await realpath(requestedRoot);
  const main = path.join(root, "codex.exe");
  const helper = path.join(root, "rg.exe");
  await writeFile(main, "inert fixture main");
  await writeFile(helper, "inert unsigned search helper");
  const unsigned = await verifyOpenAiAuthenticode(helper);
  assert.equal(unsigned.valid, false);
  const publisher = 'CN="OpenAI Opco, LLC", O=OpenAI';
  const signaturePaths = [];
  let versionChecks = 0, featureChecks = 0, discoveries = 0, canaries = 0;
  const inspection = {
    environment: { LOCALAPPDATA: stateDirectory },
    verifySignature: async file => {
      signaturePaths.push(file);
      return file === main ? { valid: true, status: "Valid", publisher } : unsigned;
    },
    readVersion: async file => {
      assert.equal(file, main);
      versionChecks++;
      return "0.152.0";
    },
    readFeatures: async file => {
      assert.equal(file, main);
      featureChecks++;
      return { codeModeHost: false };
    },
  };
  const ownerOptions = {
    stateFile,
    discover: options => {
      discoveries++;
      return discoverOfficialCodexExecutables({ ...options, ...inspection });
    },
    verifyRecorded: (entry, options) => verifyRecordedCodexExecutable(entry, { ...options, ...inspection }),
    runCanary: async () => { canaries++; return { ok: true }; },
  };
  const first = new CodexExecutableUpdateService(ownerOptions);
  try {
    assert.equal(await first.selectForStart(), main);
    assert.equal(await first.verifySelectedForLaunch(main), main);
    await first.markStartupSuccess();
  } finally {
    await first.releaseUnboundSelection();
  }
  assert.deepEqual(signaturePaths, [main]);
  assert.equal(versionChecks, 1);
  assert.equal(canaries, 1);
  const recorded = first.diagnostics().lastKnownGood;
  assert.equal(recorded.bundle.files.find(file => file.name === "rg.exe").publisher, undefined);
  const files = recorded.bundle.files.map(file => ({ ...file, publisher }));
  const legacy = { ...recorded, bundle: { ...recorded.bundle, files, digest: codexBundleDigest(files, false) } };
  assert.notEqual(legacy.bundle.digest, recorded.bundle.digest);
  const persisted = JSON.stringify({ schemaVersion: 1, active: legacy, lastKnownGood: legacy });
  await writeFile(stateFile, persisted);
  const beforeCold = { versionChecks, discoveries, canaries, featureChecks };

  const restarted = new CodexExecutableUpdateService(ownerOptions);
  assert.deepEqual(await restarted.inspectUpgradeReadiness(), { status: "eligible" });
  assert.equal(await readFile(stateFile, "utf8"), persisted);
  try {
    assert.equal(await restarted.selectForStart(), main);
    const timing = restarted.diagnostics().startupSelection.phases;
    assert.ok(Number.isFinite(timing.inspectionCustodyMs));
    assert.equal(timing.selectionCustodyMs, undefined);
    assert.equal(timing.inspectionReleaseMs, undefined);
    await assert.rejects(writeFile(helper, "must remain held until release"));
    assert.equal(await restarted.verifySelectedForLaunch(main), main);
    await restarted.markStartupSuccess();
  } finally {
    await restarted.releaseUnboundSelection();
  }
  assert.equal(restarted.diagnostics().lastKnownGood.bundle.digest, recorded.bundle.digest);
  assert.deepEqual(signaturePaths, [main]);
  assert.deepEqual({ versionChecks, discoveries, canaries, featureChecks }, {
    ...beforeCold, featureChecks: beforeCold.featureChecks + 2,
  });

  const failedSave = new CodexExecutableUpdateService({
    ...ownerOptions, writeFileImpl: async () => { throw new Error("selection state write refused"); },
  });
  await assert.rejects(failedSave.selectForStart(), /selection state write refused/u);
  assert.equal(featureChecks, beforeCold.featureChecks + 3);
  await writeFile(helper, "changed helper bytes");
  await assert.rejects(verifyRecordedCodexExecutable(legacy, inspection), /Recorded Codex bundle identity changed/u);
  assert.equal(featureChecks, beforeCold.featureChecks + 3);
});

test("recorded selection hashes once under custody, refuses replacement, and recovers absence", {
  skip: process.platform !== "win32",
}, async context => {
  const stateFile = await fixture(context);
  const environment = { LOCALAPPDATA: path.dirname(stateFile) };
  const installRoot = path.join(environment.LOCALAPPDATA, "OpenAI", "Codex", "bin");
  const install = path.join(installRoot, "fixture");
  await mkdir(install, { recursive: true });
  const root = await realpath(install);
  const main = path.join(root, "codex.exe");
  const helper = path.join(root, "rg.exe");
  const original = "inert main bytes";
  const adjacent = "inert helper bytes";
  await writeFile(main, original);
  await writeFile(helper, adjacent);
  const digest = value => createHash("sha256").update(value).digest("hex").toUpperCase();
  const publisher = 'CN="OpenAI OpCo, LLC"';
  const files = [
    { name: "codex.exe", sha256: digest(original), publisher },
    { name: "rg.exe", sha256: digest(adjacent) },
  ];
  const recorded = { path: main, sha256: digest(original), publisher, source: "desktop", version: "0.152.0",
    bundle: { schemaVersion: 1, installRoot: await realpath(installRoot), root, files, codeModeHost: false,
      digest: codexBundleDigest(files, false) } };
  let beforeCustody;
  let featureProbes = 0;
  const reads = [];
  const options = { environment,
    async hashFile(file) {
      reads.push(file);
      return digest(await readFile(file));
    },
    async acquireInspectionCustody(bundle) {
      await beforeCustody?.();
      return acquireCodexExecutableCustody(bundle);
    },
    async readFeatures() { featureProbes++; return { codeModeHost: false }; },
  };
  assert.equal((await verifyRecordedCodexExecutable(recorded, options)).bundle.digest, recorded.bundle.digest);
  assert.deepEqual(reads, []);
  assert.equal(featureProbes, 1);

  await writeFile(stateFile, JSON.stringify({ schemaVersion: 1, active: recorded, lastKnownGood: recorded }));
  let discoveryCalls = 0;
  let recoveryChecks = 0;
  const ownerOptions = {
    stateFile,
    verifyRecorded: (entry, inspection) => verifyRecordedCodexExecutable(entry, { ...inspection, ...options }),
    discover: async () => { discoveryCalls++; return { candidates: [], rejected: [] }; },
    canRecoverUnavailableSelection: () => { recoveryChecks++; return false; },
    runCanary: async () => assert.fail("no verified replacement"),
  };
  beforeCustody = () => writeFile(main, "inert replacement");
  const changed = new CodexExecutableUpdateService(ownerOptions);
  await assert.rejects(changed.selectForStart(), /Codex executable changed during bundle verification/u);
  assert.deepEqual(reads, []);
  assert.equal(featureProbes, 1);
  assert.equal(changed.diagnostics().status, "selection-rejected");
  assert.equal(changed.diagnostics().reason, "recorded-identity-unverified");
  assert.equal(discoveryCalls, 0);
  assert.equal(recoveryChecks, 0);
  assert.deepEqual(JSON.parse(await readFile(stateFile, "utf8")).lastKnownGood, recorded);

  // Failed native custody released the files. A recorded executable that
  // disappears before custody still uses recovery/discovery.
  await writeFile(main, original);
  beforeCustody = () => unlink(main);
  const missing = new CodexExecutableUpdateService(ownerOptions);
  await assert.rejects(missing.selectForStart(), /No trusted installed official Codex/u);
  assert.equal(missing.diagnostics().status, "no-trusted-candidate");
  assert.equal(discoveryCalls, 1);
  assert.equal(recoveryChecks, 1);
  assert.equal(featureProbes, 1);
});

for (const policy of [
  "fallback", "no-candidate", "pinned", "disabled", "timeout",
  "rejected-alternative", "custody-unavailable", "missing-required-helper",
]) {
  test(`a missing recorded main executable preserves trust and upgrade policy: ${policy}`, {
    skip: process.platform !== "win32",
  }, async context => {
    const stateFile = await fixture(context);
    const stateDirectory = path.dirname(stateFile);
    const installRoot = path.join(stateDirectory, "OpenAI", "Codex", "bin");
    const environment = { LOCALAPPDATA: stateDirectory };
    const oldRoot = path.join(installRoot, "old");
    const newRoot = path.join(installRoot, "new");
    await mkdir(oldRoot, { recursive: true });
    const oldPath = path.join(await realpath(oldRoot), "codex.exe");
    const sha256 = createHash("sha256").update("previous installed main bytes").digest("hex").toUpperCase();
    const publisher = 'CN="OpenAI Opco, LLC", O=OpenAI';
    const lastKnownGood = { ...candidate("0.151.0"), path: oldPath, sha256, publisher };
    const persisted = JSON.stringify({ schemaVersion: 1, lastKnownGood });
    await writeFile(stateFile, persisted);
    let nextPath, genuineRejection;
    if (policy !== "no-candidate") {
      await mkdir(newRoot, { recursive: true });
      nextPath = path.join(await realpath(newRoot), "codex.exe");
      await writeFile(nextPath, "inert replacement fixture");
      if (policy === "rejected-alternative") {
        genuineRejection = await verifyOpenAiAuthenticode(nextPath);
        assert.equal(genuineRejection.valid, false);
      }
    }
    const checkedVersions = [], checkedFeatures = [];
    let custodyHeld = false;
    const inspected = {
      environment,
      verifySignature: async file => {
        assert.equal(file, nextPath);
        if (genuineRejection) return genuineRejection;
        if (policy === "timeout") throw new Error("Process timed out after 5000 ms");
        return { valid: true, status: "Valid", publisher };
      },
      acquireInspectionCustody: async ({ files }) => {
        assert.ok(files.some(member => member.name === "codex.exe"));
        assert.equal(custodyHeld, false);
        if (policy === "custody-unavailable") {
          throw Object.assign(new Error("Codex bundle custody could not be established"), { code: "CODEX_BUNDLE_UNAVAILABLE" });
        }
        custodyHeld = true;
        return { assertAlive() { assert.equal(custodyHeld, true); }, async release() { custodyHeld = false; } };
      },
      readVersion: async file => {
        assert.equal(file, nextPath);
        assert.equal(custodyHeld, true);
        checkedVersions.push(file);
        return "0.152.0";
      },
      readFeatures: async file => {
        assert.equal(file, nextPath);
        assert.equal(custodyHeld, true);
        checkedFeatures.push(file);
        return { codeModeHost: policy === "missing-required-helper" };
      },
    };
    const canaries = [];
    const owner = new CodexExecutableUpdateService({ stateFile,
      autoUpdateEnabled: policy !== "disabled", versionPin: policy === "pinned" ? "0.151.0" : "",
      verifyRecorded: (entry, options) => verifyRecordedCodexExecutable(entry, { ...options, ...inspected }),
      discover: options => discoverOfficialCodexExecutables({ ...options, ...inspected }),
      acquireCustody: async () => ({ assertAlive() {}, async release() {} }),
      runCanary: async entry => { canaries.push(entry.path); return { ok: true }; },
    });
    const check = await owner.inspectUpgradeReadiness();
    const incomplete = ["timeout", "custody-unavailable"].includes(policy);
    const expectedStatus = policy === "fallback" ? "eligible" : incomplete ? "unchecked" : "blocked";
    assert.equal(check.status, expectedStatus);
    if (incomplete) assert.equal(check.reason, "inspection-incomplete");
    if (policy === "missing-required-helper") assert.equal(check.reason, "no-eligible-trusted-codex");
    assert.equal(custodyHeld, false);
    if (incomplete || policy === "rejected-alternative") {
      assert.deepEqual(checkedVersions, []);
      assert.deepEqual(checkedFeatures, []);
    }
    if (genuineRejection) assert.match(check.rejection, /^Codex executable signature is not trusted \(/u);
    else assert.equal(check.rejection, "Codex executable inspection failed (ENOENT)");
    assert.equal(await readFile(stateFile, "utf8"), persisted);
    assert.deepEqual(canaries, []);
    if (policy === "fallback") {
      assert.equal(await owner.selectForStart(), nextPath);
      await owner.verifySelectedForLaunch(nextPath);
      await owner.markStartupSuccess();
      await owner.releaseUnboundSelection();
      assert.deepEqual(canaries, [nextPath]);
      assert.equal(owner.diagnostics().lastKnownGood.path, nextPath);
      assert.ok(checkedVersions.length > 0);
    } else {
      await assert.rejects(owner.selectForStart(), /trusted|disabled/u);
      assert.deepEqual(canaries, []);
      assert.equal(owner.diagnostics().lastKnownGood.path, oldPath);
    }
    if (genuineRejection) {
      assert.ok(owner.diagnostics().rejected.some(({ error }) => error === check.rejection));
    }
  });
}

test("state flush failure preserves the last durable identity and prevents selection", async (context) => {
  const stateFile = await fixture(context);
  const known = candidate("0.152.1");
  const baseline = service(stateFile, { candidates: [known] });
  await baseline.selectForStart();
  await baseline.markStartupSuccess();
  const before = await readFile(stateFile, "utf8");
  let flushAttempts = 0;
  const update = service(stateFile, {
    candidates: [known],
    writeFileImpl: async (file, content, options) => {
      await writeFile(file, content, { encoding: "utf8", flag: "wx" });
      // Model storage accepting buffered bytes but refusing their durable flush.
      if (options?.flush) {
        flushAttempts += 1;
        throw Object.assign(new Error("state flush failed"), { code: "EIO" });
      }
    },
  });
  await assert.rejects(update.selectForStart(), /state flush failed/u);
  assert.equal(flushAttempts, 1);
  assert.equal(await readFile(stateFile, "utf8"), before);
  assert.deepEqual(await readdir(path.dirname(stateFile)), [path.basename(stateFile)]);
  const restarted = service(stateFile, { candidates: [known] });
  assert.equal(await restarted.selectForStart(), known.path);
  assert.equal(await restarted.verifySelectedForLaunch(known.path), known.path);
});

test("newest trusted identity is canaried once and reused idempotently", async (context) => {
  const stateFile = await fixture(context);
  const newest = candidate("0.152.1");
  let canaries = 0;
  const first = service(stateFile, {
    candidates: [newest],
    runCanary: async () => { canaries += 1; return { ok: true, evidence: { allSteps: true } }; },
  });
  assert.equal(await first.selectForStart(), newest.path);
  assert.equal(first.diagnostics().status, "candidate-starting");
  await first.markStartupSuccess();
  const second = service(stateFile, {
    discover: async () => { assert.fail("persisted startup must not discover"); },
    runCanary: async () => { assert.fail("persisted startup must not canary"); },
  });
  assert.equal(await second.selectForStart(), newest.path);
  assert.equal(await second.verifySelectedForLaunch(newest.path), newest.path);
  assert.equal(canaries, 1);
  assert.equal(second.diagnostics().status, "current");
  assert.equal(second.diagnostics().lastKnownGood.version, "0.152.1");
});

test("active Codex run defers adoption and bootstraps the legacy VS Code identity", async (context) => {
  const stateFile = await fixture(context);
  const newest = candidate("0.152.1");
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  let canaries = 0;
  const update = service(stateFile, {
    candidates: [newest, legacy],
    activeRuns: () => [{ provider: "codex", status: "running" }],
    runCanary: async () => { canaries += 1; return { ok: true }; },
  });
  assert.equal(await update.selectForStart(), legacy.path);
  assert.equal(update.diagnostics().status, "deferred-active-runs");
  assert.equal(update.diagnostics().candidate.version, "0.152.1");
  assert.equal(canaries, 0);
  await update.markStartupSuccess();
  assert.equal(update.diagnostics().lastKnownGood.version, legacy.version);
});

test("disable and exact version pin produce deterministic selection", async (context) => {
  const stateFile = await fixture(context);
  const newest = candidate("0.152.1");
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  const baseline = service(stateFile, { candidates: [legacy] });
  assert.equal(await baseline.selectForStart(), legacy.path);
  await baseline.markStartupSuccess();

  const disabled = service(stateFile, { candidates: [newest, legacy], autoUpdateEnabled: false });
  assert.equal(await disabled.selectForStart(), legacy.path);
  assert.equal(disabled.diagnostics().status, "disabled");

  const pinned = service(stateFile, { candidates: [newest, legacy], versionPin: legacy.version });
  assert.equal(await pinned.selectForStart(), legacy.path);
  assert.equal(pinned.diagnostics().policy, "version-pin");

  const missing = service(stateFile, { candidates: [newest, legacy], versionPin: "9.9.9" });
  await assert.rejects(missing.selectForStart(), /matches pin 9\.9\.9/u);
});

test("disabled first-run policy preserves the trusted legacy VS Code path without canary", async (context) => {
  const stateFile = await fixture(context);
  const newest = candidate("0.152.1");
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  let canaries = 0;
  const disabled = service(stateFile, {
    candidates: [newest, legacy],
    autoUpdateEnabled: false,
    runCanary: async () => { canaries += 1; return { ok: true }; },
  });
  assert.equal(await disabled.selectForStart(), legacy.path);
  assert.equal(disabled.diagnostics().status, "disabled");
  assert.equal(canaries, 0);
});

test("candidate identity is verified again after canary before Hub startup", async (context) => {
  const stateFile = await fixture(context);
  const original = candidate("0.152.1");
  const replaced = { ...original, sha256: "C".repeat(64) };
  let discoveries = 0;
  const update = new CodexExecutableUpdateService({
    stateFile,
    platform: "win32",
    activeRuns: () => [],
    discover: async () => ({ candidates: [discoveries++ === 0 ? original : replaced], rejected: [] }),
    runCanary: async () => ({ ok: true, evidence: { completed: true } }),
  });

  await assert.rejects(update.selectForStart(), /identity changed after compatibility canary/u);
  assert.equal(update.diagnostics().status, "canary-failed");
  assert.equal(update.diagnostics().failedIdentity.sha256, original.sha256);
});

test("manual path and non-Windows PATH compatibility bypass automatic discovery", async (context) => {
  const stateFile = await fixture(context);
  const manualPath = path.join(path.dirname(stateFile), "codex.exe");
  await writeFile(manualPath, "");
  let discoveries = 0;
  const manual = new CodexExecutableUpdateService({
    stateFile,
    requestedExecutable: manualPath,
    platform: "win32",
    discover: async () => { discoveries += 1; return { candidates: [], rejected: [] }; },
    runCanary: async () => ({ ok: true }),
  });
  assert.equal(await manual.selectForStart(), manualPath);
  assert.equal(manual.diagnostics().policy, "manual-override");
  assert.equal(manual.diagnostics().selected.source, "manual-override");

  const compatible = new CodexExecutableUpdateService({
    stateFile,
    platform: "linux",
    discover: async () => { discoveries += 1; return { candidates: [], rejected: [] }; },
    runCanary: async () => ({ ok: true }),
  });
  assert.equal(await compatible.selectForStart(), "codex");
  assert.equal(compatible.diagnostics().status, "path-fallback");
  assert.equal(discoveries, 0);
});

test("an explicit executable never reports a historical managed version as its own", async context => {
  const stateFile = await fixture(context);
  const old = candidate("0.177.4", "standalone");
  const requestedExecutable = path.join(path.dirname(stateFile), "manual-codex.exe");
  await writeFile(requestedExecutable, "");
  await writeFile(stateFile, JSON.stringify({ schemaVersion: 1, active: old, lastKnownGood: old }));
  const owner = new CodexExecutableUpdateService({
    stateFile, requestedExecutable, platform: "win32", manualUpdates: true,
    runCanary: async () => assert.fail("manual override does not need canary"),
  });
  assert.equal(owner.supportsManualUpdates, false);
  assert.equal((await owner.manualStatus()).activeVersion, undefined);
  assert.equal(await owner.selectForStart(), requestedExecutable);
  await owner.markStartupSuccess();
  assert.equal((await owner.manualStatus()).activeVersion, undefined);
});

test("manual path is an explicit recovery boundary when automatic state is corrupt", async (context) => {
  const stateFile = await fixture(context);
  const manualPath = path.join(path.dirname(stateFile), "codex.exe");
  await writeFile(manualPath, "");
  await writeFile(stateFile, "{not-json", "utf8");
  const manual = new CodexExecutableUpdateService({
    stateFile,
    requestedExecutable: manualPath,
    platform: "win32",
    discover: async () => { throw new Error("must not discover"); },
    runCanary: async () => { throw new Error("must not canary"); },
  });
  assert.equal(await manual.selectForStart(), manualPath);
  await manual.markStartupSuccess();
  assert.equal(await manual.markStartupFailure(new Error("ignored manual failure")), false);
  assert.equal(manual.diagnostics().status, "manual-override");

  const automatic = service(stateFile, { candidates: [candidate("0.152.1")] });
  await assert.rejects(automatic.selectForStart(), /Cannot read Codex executable state/u);
});

test("a missing manual executable uses a verified installed version and respects an exact version pin", async context => {
  const stateFile = await fixture(context);
  const requestedExecutable = path.join(path.dirname(stateFile), "removed-extension", "codex.exe");
  const pinned = candidate("0.151.0");
  const newest = candidate("0.152.0");
  await writeFile(stateFile, JSON.stringify({
    schemaVersion: 1,
    lastKnownGood: { ...pinned, path: requestedExecutable },
  }));
  const canaries = [];
  const owner = new CodexExecutableUpdateService({
    stateFile, requestedExecutable, platform: "win32", versionPin: pinned.version,
    verifyRecorded: async recorded => {
      if (recorded.path === requestedExecutable) throw Object.assign(new Error("Removed"), { code: "ENOENT" });
      return recorded;
    },
    discover: async () => ({ candidates: [newest, pinned], rejected: [] }),
    runCanary: async entry => { canaries.push(entry.version); return { ok: true }; },
  });
  assert.equal(await owner.selectForStart(), pinned.path);
  assert.deepEqual(canaries, [pinned.version]);
  assert.equal(await owner.verifySelectedForLaunch(pinned.path), pinned.path);
  await owner.markStartupSuccess();
  assert.deepEqual(owner.diagnostics().manualOverride, { path: requestedExecutable, status: "missing" });
  assert.equal(owner.diagnostics().active.path, pinned.path);
  assert.equal(owner.requestedExecutable, requestedExecutable);
  await mkdir(path.dirname(requestedExecutable));
  await writeFile(requestedExecutable, "");
  assert.equal(await owner.selectForStart(), requestedExecutable);
  assert.deepEqual(owner.diagnostics().manualOverride, { path: requestedExecutable, status: "selected" });
});

test("a missing override with no trusted candidate reports how to correct the path", async context => {
  const stateFile = await fixture(context);
  const requestedExecutable = path.join(path.dirname(stateFile), "removed", "codex.exe");
  const owner = new CodexExecutableUpdateService({
    stateFile, requestedExecutable, platform: "win32",
    discover: async () => ({ candidates: [], rejected: [] }),
    runCanary: async () => assert.fail("No trusted candidate"),
  });
  await assert.rejects(owner.selectForStart(), error => {
    assert.ok(error.message.includes(requestedExecutable));
    assert.match(error.message, /No trusted installed official Codex/u);
    assert.match(error.message, /codexExecutable/u);
    return true;
  });
});

test("only spawn ENOENT with the selected manual file gone requests startup recovery", async context => {
  const stateFile = await fixture(context);
  const requestedExecutable = path.join(path.dirname(stateFile), "codex.exe");
  const next = candidate("0.152.0");
  const owner = new CodexExecutableUpdateService({
    stateFile, requestedExecutable, platform: "win32",
    discover: async () => ({ candidates: [next], rejected: [] }),
    verifyRecorded: async recorded => recorded,
    runCanary: async () => ({ ok: true }),
  });
  await writeFile(requestedExecutable, "");
  assert.equal(await owner.selectForStart(), requestedExecutable);
  const missing = Object.assign(new Error("spawn ENOENT"), {
    code: "ENOENT", syscall: `spawn ${requestedExecutable}`, path: requestedExecutable,
  });
  assert.equal(await owner.markStartupFailure(missing), false, "ENOENT can mean the child cwd is gone");
  await unlink(requestedExecutable);
  assert.equal(await owner.markStartupFailure(Object.assign(new Error("RPC ENOENT"), { code: "ENOENT" })), false);
  assert.equal(await owner.markStartupFailure(missing), true);
  assert.equal(await owner.selectForStart(), next.path);
});

test("Windows keeps an explicit path that spawn resolves with its executable suffix", {
  skip: process.platform !== "win32",
}, async context => {
  const stateFile = await fixture(context);
  const requestedExecutable = process.execPath.replace(/\.exe$/iu, "");
  assert.notEqual(requestedExecutable, process.execPath);
  const child = spawnSync(requestedExecutable, ["--version"], { windowsHide: true, encoding: "utf8" });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  const owner = new CodexExecutableUpdateService({
    stateFile, requestedExecutable, platform: "win32",
    discover: async () => assert.fail("A working override must not enter discovery"),
    runCanary: async () => assert.fail("A working override must not run a canary"),
  });
  assert.equal(await owner.selectForStart(), requestedExecutable);
  const missing = Object.assign(new Error("spawn ENOENT"), {
    code: "ENOENT", syscall: `spawn ${requestedExecutable}`, path: requestedExecutable,
  });
  assert.equal(await owner.markStartupFailure(missing), false);
});

test("failed background canary keeps last-known-good and blocks identical bytes across reload", async (context) => {
  const stateFile = await fixture(context);
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  const newest = candidate("0.152.1");
  const baseline = service(stateFile, { candidates: [legacy] });
  await baseline.selectForStart();
  await baseline.markStartupSuccess();
  let canaries = 0;
  const failed = service(stateFile, {
    candidates: [newest, legacy],
    runCanary: async () => { canaries += 1; throw new Error("protocol mismatch"); },
  });
  assert.equal(await failed.selectForStart(), legacy.path);
  await failed.markStartupSuccess();
  await failed.refreshInBackground();
  assert.equal(failed.diagnostics().status, "ready");
  assert.equal(failed.diagnostics().background.status, "failed");
  assert.deepEqual(failed.diagnostics().failedIdentity, newest);
  assert.deepEqual(failed.diagnostics().active, legacy);
  const retried = service(stateFile, {
    candidates: [newest, legacy],
    runCanary: async () => { canaries += 1; return { ok: true }; },
  });
  assert.equal(await retried.selectForStart(), legacy.path);
  await retried.refreshInBackground();
  await retried.refreshInBackground();
  assert.equal(retried.diagnostics().status, "current");
  assert.equal(retried.diagnostics().background.status, "candidate-blocked");
  assert.equal(retried.diagnostics().prepared, null);
  assert.equal(canaries, 1);
  const changed = { ...newest, sha256: "D".repeat(64) };
  const replacement = service(stateFile, {
    candidates: [changed, legacy],
    runCanary: async () => { canaries += 1; return { ok: true }; },
  });
  await replacement.refreshInBackground();
  assert.equal(canaries, 2);
  assert.deepEqual(replacement.diagnostics().prepared, changed);
  assert.deepEqual(replacement.diagnostics().active, legacy);
});

test("candidate startup failure permits exactly one last-known-good rollback", async (context) => {
  const stateFile = await fixture(context);
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  const newest = candidate("0.152.1");
  const baseline = service(stateFile, { candidates: [legacy] });
  await baseline.selectForStart();
  await baseline.markStartupSuccess();

  const update = service(stateFile, { candidates: [newest, legacy] });
  await update.refreshInBackground();
  assert.equal(await update.selectForStart(), newest.path);
  const firstSelection = update.diagnostics().startupSelection;
  assert.equal(await update.markStartupFailure(new Error("startup protocol failure")), true);
  assert.equal(await update.selectForStart(), legacy.path);
  const rollbackSelection = update.diagnostics().startupSelection;
  assert.equal(rollbackSelection.outcome, "succeeded");
  assert.deepEqual(rollbackSelection.previousAttempt, firstSelection);
  rollbackSelection.previousAttempt.phases.stateReadMs = -1;
  assert.deepEqual(update.diagnostics().startupSelection.previousAttempt, firstSelection);
  assert.equal(update.diagnostics().status, "rollback-starting");
  await update.markStartupSuccess();
  assert.equal(update.diagnostics().status, "rolled-back");
  assert.equal(update.diagnostics().lastKnownGood.version, legacy.version);
  const saved = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(JSON.stringify(saved).includes("auth"), false);
  assert.equal(await update.selectForStart(), legacy.path);
  assert.equal(update.diagnostics().startupSelection.previousAttempt, undefined);
});

test("launch verification rejects post-canary replacement and permits only verified last-known-good", async (context) => {
  const stateFile = await fixture(context);
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  const newest = candidate("0.152.1");
  const replaced = { ...newest, sha256: "C".repeat(64) };
  const baseline = service(stateFile, { candidates: [legacy] });
  await baseline.selectForStart();
  await baseline.markStartupSuccess();

  let installed = newest;
  const update = service(stateFile, {
    candidates: [newest, legacy],
    verifyRecorded: async (recorded) => recorded.path === newest.path ? installed : legacy,
  });
  await update.refreshInBackground();
  assert.equal(await update.selectForStart(), newest.path);
  installed = replaced;
  await assert.rejects(
    update.verifySelectedForLaunch(newest.path),
    /identity changed before process spawn/u,
  );
  assert.equal(await update.markStartupFailure(new Error("launch identity mismatch")), true);
  assert.equal(await update.selectForStart(), legacy.path);
  assert.equal(await update.verifySelectedForLaunch(legacy.path), legacy.path);
  assert.equal(update.diagnostics().status, "rollback-starting");
});

test("changed last-known-good identity fails closed during fresh selection without discovery or rollback", async (context) => {
  const stateFile = await fixture(context);
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  const replaced = { ...legacy, publisher: "CN=Different Publisher" };
  const baseline = service(stateFile, { candidates: [legacy] });
  await baseline.selectForStart();
  await baseline.markStartupSuccess();

  const update = service(stateFile, {
    discover: async () => { assert.fail("persisted startup must not discover"); },
    verifyRecorded: async () => replaced,
  });
  await assert.rejects(
    update.selectForStart(),
    /Recorded Codex executable identity changed/u,
  );
  assert.equal(await update.markStartupFailure(new Error("last-known-good identity mismatch")), false);
  assert.equal(update.diagnostics().status, "selection-rejected");
  assert.equal(update.diagnostics().reason, "recorded-identity-unverified");
});

test("launch verification fails closed when durable selected identity is altered", async (context) => {
  const stateFile = await fixture(context);
  const selected = candidate("0.152.1");
  const update = service(stateFile, { candidates: [selected] });
  assert.equal(await update.selectForStart(), selected.path);

  const durable = JSON.parse(await readFile(stateFile, "utf8"));
  durable.selected.publisher = "CN=Different Publisher";
  await writeFile(stateFile, `${JSON.stringify(durable, null, 2)}\n`, "utf8");

  await assert.rejects(
    update.verifySelectedForLaunch(selected.path),
    /Durable selected Codex executable identity changed before process spawn/u,
  );
});

test("launch verifies only the recorded identity and preserves bounded rollback eligibility", async (context) => {
  const stateFile = await fixture(context);
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  const newest = candidate("0.152.1");
  const baseline = service(stateFile, { candidates: [legacy] });
  await baseline.selectForStart();
  await baseline.markStartupSuccess();
  const discoveries = [];
  const verifications = [];
  const update = service(stateFile, {
    discover: async (options) => {
      discoveries.push(options);
      return {
        candidates: [newest, legacy],
        rejected: [],
      };
    },
    verifyRecorded: async (recorded) => {
      verifications.push({ ...recorded });
      return { ...recorded };
    },
  });
  await update.refreshInBackground();
  assert.equal(await update.selectForStart(), newest.path);
  assert.equal(await update.verifySelectedForLaunch(newest.path), newest.path);
  assert.deepEqual(discoveries, [{ trustedCandidates: [legacy] }]);
  assert.deepEqual(verifications, [newest, newest, newest]);
  assert.equal(await update.markStartupFailure(new Error("startup failed")), true);
  assert.equal(await update.selectForStart(), legacy.path);
  assert.equal(await update.verifySelectedForLaunch(legacy.path), legacy.path);
  assert.equal(discoveries.length, 1);
  assert.deepEqual(verifications, [newest, newest, newest, legacy, legacy]);
  assert.equal(await update.markStartupFailure(new Error("rollback failed")), false);
});

test("no-candidate failure persists bounded exact rejection diagnostics without arbitrary content", async (context) => {
  const stateFile = await fixture(context);
  const rejected = [
    { source: "desktop", error: "Process timed out after 5000 ms" },
    { source: "vscode", error: "Codex executable signature is not trusted (NotSigned)" },
    { source: "vscode-insiders", error: "Authenticode inspection returned invalid JSON" },
    { source: "synthetic-secret", error: "synthetic-secret".repeat(1000) },
    { source: "desktop", error: "Process timed out after 5000 ms" },
  ];
  const update = service(stateFile, { discover: async () => ({ candidates: [], rejected }) });
  const expected = "No trusted installed official Codex executable was found; rejected: "
    + "desktop: Process timed out after 5000 ms; vscode: Codex executable signature is not trusted (NotSigned); "
    + "vscode-insiders: Authenticode inspection returned invalid JSON; candidate: Codex executable inspection failed; 1 more rejected";
  await assert.rejects(update.selectForStart(), { message: expected });
  assert.equal(update.diagnostics().lastError, expected);
  const durable = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(durable.lastError, expected);
  assert.equal(durable.rejected[3].error, "Codex executable inspection failed");
});

test("selected launch rejection includes its timeout and still fails closed", async (context) => {
  const stateFile = await fixture(context);
  const selected = candidate("0.152.1");
  const update = service(stateFile, {
    candidates: [selected],
    verifyRecorded: async () => { throw new Error("Process timed out after 5000 ms"); },
  });
  await update.selectForStart();
  await assert.rejects(update.verifySelectedForLaunch(selected.path), {
    message: "Process timed out after 5000 ms",
  });
});

test("background preparation survives a fresh service and activates only at the next safe start", async (context) => {
  const stateFile = await fixture(context);
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  const newest = candidate("0.152.1");
  const baseline = service(stateFile, { candidates: [legacy] });
  await baseline.selectForStart();
  await baseline.markStartupSuccess();
  let canaries = 0;
  const update = service(stateFile, {
    candidates: [newest, legacy],
    runCanary: async (selected) => {
      assert.deepEqual(selected, newest);
      canaries += 1;
      return { ok: true };
    },
  });
  await update.selectForStart();
  await update.markStartupSuccess();
  await update.refreshInBackground();
  await update.refreshInBackground();
  const prepared = JSON.parse(await readFile(stateFile, "utf8"));
  assert.deepEqual(prepared.prepared, newest);
  assert.deepEqual(prepared.active, legacy);
  assert.deepEqual(prepared.selected, legacy);
  assert.deepEqual(prepared.lastKnownGood, legacy);
  assert.equal(prepared.status, "ready");
  assert.equal(canaries, 1);

  const next = service(stateFile, {
    discover: async () => { assert.fail("prepared startup must not discover"); },
    runCanary: async () => { assert.fail("prepared startup must not repeat canary"); },
  });
  assert.equal(await next.selectForStart(), newest.path);
  assert.equal(await next.verifySelectedForLaunch(newest.path), newest.path);
  assert.deepEqual(next.diagnostics().active, legacy);
  assert.deepEqual(next.diagnostics().lastKnownGood, legacy);
  await next.markStartupSuccess();
  const activated = JSON.parse(await readFile(stateFile, "utf8"));
  assert.deepEqual(activated.active, newest);
  assert.deepEqual(activated.lastKnownGood, newest);
  assert.equal(activated.prepared, null);
});

test("active run recovery defers background canary and activation of an already prepared candidate", async (context) => {
  const stateFile = await fixture(context);
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  const newest = candidate("0.152.1");
  const baseline = service(stateFile, { candidates: [legacy] });
  await baseline.selectForStart();
  await baseline.markStartupSuccess();
  let runs = [{ provider: "codex", status: "recovering" }];
  let canaries = 0;
  const update = service(stateFile, {
    candidates: [newest, legacy],
    activeRuns: () => runs,
    runCanary: async () => { canaries += 1; return { ok: true }; },
  });
  await update.selectForStart();
  await update.refreshInBackground();
  assert.equal(update.diagnostics().background.status, "deferred-active-runs");
  assert.equal(update.diagnostics().prepared, null);
  assert.equal(canaries, 0);
  runs = [{ provider: "codex", status: "completed" }, { provider: "claude", status: "running" }];
  await update.refreshInBackground();
  assert.deepEqual(update.diagnostics().prepared, newest);
  assert.equal(canaries, 1);
  runs = [{ provider: "codex", status: "running" }];
  assert.equal(await update.selectForStart(), legacy.path);
  assert.equal(update.diagnostics().status, "deferred-active-runs");
  assert.deepEqual(update.diagnostics().prepared, newest);
  runs = [];
  assert.equal(await update.selectForStart(), newest.path);
  assert.equal(canaries, 1);
});

test("disabled and pinned policy cannot activate a prepared candidate from a previous policy", async (context) => {
  for (const policy of [{ autoUpdateEnabled: false }, { versionPin: "0.151.0-alpha.7.2" }]) {
    const stateFile = await fixture(context);
    const legacy = candidate("0.151.0-alpha.7.2", "vscode");
    const newest = candidate("0.152.1");
    const baseline = service(stateFile, { candidates: [legacy] });
    await baseline.selectForStart();
    await baseline.markStartupSuccess();
    const prepare = service(stateFile, { candidates: [newest, legacy] });
    await prepare.refreshInBackground();
    const restricted = service(stateFile, {
      ...policy,
      candidates: [newest, legacy],
      runCanary: async () => { assert.fail("restricted policy must not canary the newer version"); },
    });
    assert.equal(await restricted.selectForStart(), legacy.path);
    await restricted.refreshInBackground();
    assert.equal(await restricted.selectForStart(), legacy.path);
    assert.deepEqual(restricted.diagnostics().active, legacy);
    assert.deepEqual(restricted.diagnostics().lastKnownGood, legacy);
  }
});

test("background discovery and verification failures preserve active startup state and bound diagnostics", async (context) => {
  for (const failure of ["discovery", "canary", "verification"]) {
    const stateFile = await fixture(context);
    const legacy = candidate("0.151.0-alpha.7.2", "vscode");
    const newest = candidate("0.152.1");
    const baseline = service(stateFile, { candidates: [legacy] });
    await baseline.selectForStart();
    await baseline.markStartupSuccess();
    const fail = async () => { throw new Error("synthetic-private-content".repeat(1000)); };
    const update = service(stateFile, {
      candidates: [newest, legacy],
      ...(failure === "discovery" ? { discover: fail } : {}),
      ...(failure === "canary" ? { runCanary: fail } : {}),
      ...(failure === "verification" ? { verifyRecorded: recorded => recorded.path === legacy.path ? recorded : fail() } : {}),
    });
    await update.selectForStart();
    await update.markStartupSuccess();
    await update.refreshInBackground();
    const saved = JSON.parse(await readFile(stateFile, "utf8"));
    assert.deepEqual(saved.active, legacy, failure);
    assert.deepEqual(saved.selected, legacy, failure);
    assert.deepEqual(saved.lastKnownGood, legacy, failure);
    assert.equal(saved.prepared, null, failure);
    assert.equal(saved.status, "ready", failure);
    assert.equal(saved.lastError, null, failure);
    assert.equal(saved.background.status, "failed", failure);
    assert.equal(JSON.stringify(saved).includes("synthetic-private-content"), false, failure);
  }
});

test("concurrent background refresh shares discovery and canary without clobbering a concurrent startup", async (context) => {
  const stateFile = await fixture(context);
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  const newest = candidate("0.152.1");
  const baseline = service(stateFile, { candidates: [legacy] });
  await baseline.selectForStart();
  await baseline.markStartupSuccess();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  context.after(() => release.resolve());
  let discoveries = 0;
  let canaries = 0;
  const update = service(stateFile, {
    discover: async ({ trustedCandidates }) => {
      discoveries += 1;
      assert.deepEqual(trustedCandidates, [legacy]);
      return { candidates: [newest, legacy], rejected: [] };
    },
    runCanary: async () => {
      canaries += 1;
      entered.resolve();
      await release.promise;
      return { ok: true };
    },
  });
  await update.selectForStart();
  const first = update.refreshInBackground();
  await entered.promise;
  const concurrent = update.refreshInBackground();
  assert.equal(first, concurrent);
  assert.equal(await update.selectForStart(), legacy.path);
  await update.markStartupSuccess();
  release.resolve();
  await Promise.all([first, concurrent]);
  const saved = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(discoveries, 1);
  assert.equal(canaries, 1);
  assert.deepEqual(saved.selected, legacy);
  assert.deepEqual(saved.active, legacy);
  assert.deepEqual(saved.prepared, newest);
  assert.equal(saved.status, "ready");
});

test("stopping background checks fences a late canary result without changing selected identity", async (context) => {
  const stateFile = await fixture(context);
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  const newest = candidate("0.152.1");
  const baseline = service(stateFile, { candidates: [legacy] });
  await baseline.selectForStart();
  await baseline.markStartupSuccess();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  context.after(() => release.resolve());
  const update = service(stateFile, {
    candidates: [newest, legacy],
    runCanary: async () => { entered.resolve(); await release.promise; return { ok: true }; },
  });
  await update.selectForStart();
  const refresh = update.refreshInBackground();
  await entered.promise;
  update.stopBackgroundChecks();
  await update.markStartupSuccess();
  release.resolve();
  await refresh;
  const saved = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(saved.prepared, null);
  assert.deepEqual(saved.active, legacy);
  assert.deepEqual(saved.selected, legacy);
  assert.equal(saved.status, "ready");
});

test("background preparation rejects a same-path identity replacement returned by verification", async (context) => {
  const stateFile = await fixture(context);
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  const newest = candidate("0.152.1");
  const baseline = service(stateFile, { candidates: [legacy] });
  await baseline.selectForStart();
  await baseline.markStartupSuccess();
  const update = service(stateFile, {
    candidates: [newest, legacy],
    verifyRecorded: async (recorded) => recorded.path === legacy.path ? recorded : ({ ...recorded, sha256: "C".repeat(64) }),
  });
  await update.selectForStart();
  await update.refreshInBackground();
  assert.equal(update.diagnostics().prepared, null);
  assert.equal(update.diagnostics().background.status, "failed");
  assert.deepEqual(update.diagnostics().failedIdentity, newest);
  assert.deepEqual(update.diagnostics().selected, legacy);
  assert.deepEqual(update.diagnostics().active, legacy);
});

test("stop during pending discovery prevents preparation and every late state write", async (context) => {
  for (const rejectDiscovery of [false, true]) {
    const stateFile = await fixture(context);
    const legacy = candidate("0.151.0-alpha.7.2", "vscode");
    const newest = candidate("0.152.1");
    const baseline = service(stateFile, { candidates: [legacy] });
    await baseline.selectForStart();
    await baseline.markStartupSuccess();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    context.after(() => release.resolve());
    let writes = 0;
    const update = service(stateFile, {
      discover: async () => {
        entered.resolve();
        await release.promise;
        if (rejectDiscovery) throw new Error("late discovery failure");
        return { candidates: [newest, legacy], rejected: [] };
      },
      runCanary: async () => { assert.fail("stopped refresh must not start a canary"); },
      verifyRecorded: async recorded => {
        if (recorded.path === legacy.path) return recorded;
        assert.fail("stopped refresh must not verify candidates");
      },
      writeFileImpl: async (...args) => { writes += 1; return writeFile(...args); },
    });
    await update.selectForStart();
    const before = await readFile(stateFile, "utf8");
    const writesBefore = writes;
    const refresh = update.refreshInBackground();
    await entered.promise;
    update.stopBackgroundChecks();
    release.resolve();
    await refresh;
    assert.equal(writes, writesBefore);
    assert.equal(await readFile(stateFile, "utf8"), before);
    assert.equal(update.diagnostics().prepared, null);
    assert.deepEqual(update.diagnostics().selected, legacy);
    assert.deepEqual(update.diagnostics().active, legacy);
  }
});

test("schema-1 identities seed the trusted cache without discovery or canary on cold startup", async (context) => {
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  const newest = candidate("0.152.1");
  for (const prepared of [null, newest]) {
    const stateFile = await fixture(context);
    await writeFile(stateFile, JSON.stringify({
      schemaVersion: 1,
      active: legacy,
      selected: legacy,
      lastKnownGood: legacy,
      ...(prepared ? { prepared } : {}),
    }), "utf8");
    const verifications = [];
    const update = service(stateFile, {
      discover: async () => { assert.fail("schema migration must not discover"); },
      runCanary: async () => { assert.fail("schema migration must not canary"); },
      verifyRecorded: async (recorded) => { verifications.push(recorded); return { ...recorded }; },
    });
    const expected = prepared ?? legacy;
    assert.equal(await update.selectForStart(), expected.path);
    assert.equal(await update.verifySelectedForLaunch(expected.path), expected.path);
    assert.deepEqual(verifications, [expected, expected]);
    const saved = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(saved.schemaVersion, 1);
    assert.deepEqual(saved.trustedCandidates, prepared ? [legacy, newest] : [legacy]);
    assert.deepEqual(saved.active, legacy);
    assert.deepEqual(saved.lastKnownGood, legacy);
    const restarted = service(stateFile, {
      discover: async () => { assert.fail("migrated restart must not discover"); },
      runCanary: async () => { assert.fail("migrated restart must not canary"); },
    });
    assert.equal(await restarted.selectForStart(), expected.path);
    assert.equal(await restarted.verifySelectedForLaunch(expected.path), expected.path);
  }
});

test("cold startup and background refresh share one pending persisted-state load", async (context) => {
  const stateFile = await fixture(context);
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  await writeFile(stateFile, JSON.stringify({
    schemaVersion: 1, active: legacy, selected: legacy, lastKnownGood: legacy,
  }), "utf8");
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  context.after(() => release.resolve());
  let reads = 0;
  const discoveries = [];
  const update = service(stateFile, {
    readFileImpl: async (...args) => {
      reads += 1;
      entered.resolve();
      await release.promise;
      return readFile(...args);
    },
    discover: async (options) => {
      discoveries.push(options);
      return { candidates: [legacy], rejected: [] };
    },
    runCanary: async () => { assert.fail("cold concurrent load must not lose persisted LKG"); },
  });
  const selection = update.selectForStart();
  await entered.promise;
  const refresh = update.refreshInBackground();
  release.resolve();
  const [selected] = await Promise.all([selection, refresh]);
  assert.equal(selected, legacy.path);
  assert.equal(reads, 1);
  assert.deepEqual(discoveries, [{ trustedCandidates: [legacy] }]);
  const saved = JSON.parse(await readFile(stateFile, "utf8"));
  assert.deepEqual(saved.selected, legacy);
  assert.deepEqual(saved.active, legacy);
  assert.deepEqual(saved.trustedCandidates, [legacy]);
});

test("ordered state writes keep a concurrent successful startup newer than background preparation", async (context) => {
  const stateFile = await fixture(context);
  const legacy = candidate("0.151.0-alpha.7.2", "vscode");
  const newest = candidate("0.152.1");
  const baseline = service(stateFile, { candidates: [legacy] });
  await baseline.selectForStart();
  await baseline.markStartupSuccess();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  context.after(() => release.resolve());
  let blockNextWrite = false;
  let writesInFlight = 0;
  let maximumWrites = 0;
  const update = service(stateFile, {
    candidates: [newest, legacy],
    mkdirImpl: async () => {},
    writeFileImpl: async (...args) => {
      writesInFlight += 1;
      maximumWrites = Math.max(maximumWrites, writesInFlight);
      try {
        if (blockNextWrite) {
          blockNextWrite = false;
          entered.resolve();
          await release.promise;
        }
        return await writeFile(...args);
      } finally {
        writesInFlight -= 1;
      }
    },
  });
  await update.selectForStart();
  blockNextWrite = true;
  const refresh = update.refreshInBackground();
  await entered.promise;
  const selection = update.selectForStart();
  await new Promise(setImmediate);
  release.resolve();
  await Promise.all([refresh, selection]);
  await update.markStartupSuccess();
  const saved = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(maximumWrites, 1);
  assert.deepEqual(saved.selected, newest);
  assert.deepEqual(saved.active, newest);
  assert.deepEqual(saved.lastKnownGood, newest);
  assert.equal(saved.prepared, null);
  assert.equal(saved.status, "ready");
});
