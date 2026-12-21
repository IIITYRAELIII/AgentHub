import { createHash, randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { isCodexBundleSignatureRejectionMessage, sameCodexBundleIdentity, validCodexBundle } from "./codex-executable-bundle.mjs";
import { acquireCodexExecutableCustody } from "./codex-executable-custody.mjs";

import {
  CODEX_CANDIDATE_MISSING,
  codexExecutableRejectionMessage,
  compareCodexVersions,
  discoverOfficialCodexExecutables,
  isCodexExecutablePathMissing,
  isCodexExecutableSignatureRejectionMessage,
  summarizeCodexExecutableRejections,
  verifyRecordedCodexExecutable,
} from "./codex-executable.mjs";

const SCHEMA_VERSION = 1;

class CodexRollbackSelectionWriteError extends Error {}

function identity(candidate) {
  if (!candidate) return null;
  return {
    path: String(candidate.path),
    version: String(candidate.version),
    sha256: String(candidate.sha256),
    publisher: String(candidate.publisher ?? ""),
    source: String(candidate.source ?? ""),
    ...(candidate.bundle ? { bundle: structuredClone(candidate.bundle) } : {}),
  };
}

function sameCoreIdentity(left, right) {
  return Boolean(left && right
    && String(left.path).toLowerCase() === String(right.path).toLowerCase()
    && left.version === right.version
    && left.sha256 === right.sha256
    && left.publisher === right.publisher && left.source === right.source);
}

function sameIdentity(left, right) {
  return sameCoreIdentity(left, right) && sameCodexBundleIdentity(left.bundle, right.bundle);
}

function standaloneFailureKey(candidate) {
  return createHash("sha256").update(JSON.stringify([
    String(candidate.path).toLowerCase(), candidate.version, candidate.sha256, candidate.publisher,
    candidate.bundle?.codeModeHost, candidate.bundle?.files.map(({ name, sha256 }) => [name, sha256]),
  ])).digest("hex");
}

function isRejectedCandidate(candidate, state) {
  return sameIdentity(candidate, state.failedIdentity)
    || (candidate?.source === "standalone" && state.standaloneFailures.includes(standaloneFailureKey(candidate)));
}

function validIdentity(value) {
  return value && typeof value === "object"
    && typeof value.path === "string" && value.path
    && typeof value.version === "string" && value.version
    && typeof value.sha256 === "string" && /^[A-F0-9]{64}$/.test(value.sha256)
    && typeof value.publisher === "string" && value.publisher
    && (value.bundle === undefined || validCodexBundle(value.bundle));
}

function unavailableRecordedIdentity(error) {
  return [CODEX_CANDIDATE_MISSING, "ENOENT", "ENOTDIR", "CODEX_BUNDLE_UNAVAILABLE"].includes(error?.code);
}

function safeToolProof(canary, candidate) {
  if (canary?.status !== "passed" || canary.evidence?.safeToolCount !== 1
    || !validIdentity(canary.identity) || !sameIdentity(canary.identity, candidate)) return null;
  return { identity: identity(candidate), status: "passed", evidence: { safeToolCount: 1 } };
}

function initialState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    active: null,
    selected: null,
    lastKnownGood: null,
    candidate: null,
    prepared: null,
    trustedCandidates: [],
    background: null,
    failedIdentity: null,
    standaloneFailures: [],
    backups: [],
    canary: null,
    lastKnownGoodCanary: null,
    status: "uninitialized",
    reason: null,
    lastError: null,
    recordedSignatureRejection: null,
    updatedAt: null,
  };
}

export class CodexExecutableUpdateService {
  #loaded = false;
  #loadPromise = null;
  #state = initialState();
  #selection = null;
  #missingManualPath = null;
  #selectionCanary = null;
  #startupSelection = null;
  #verifiedCandidates = [];
  #rollbackIdentity = null;
  #rollbackFromDurableVersion = false;
  #savePromise = Promise.resolve();
  #refreshPromise = null;
  #backgroundTimer = null;
  #backgroundCheckRunning = false;
  #backgroundGeneration = 0;
  #backgroundAbort = null;
  #selectionCustody = null;
  #recoverUnavailable = false;
  #rediscoverOnStart = false;
  #custodyReleased = Promise.resolve();

  constructor({
    stateFile,
    requestedExecutable = "",
    getLaunchDirectory = () => process.cwd(),
    autoUpdateEnabled = true,
    manualUpdates = false,
    versionPin = "",
    discover = discoverOfficialCodexExecutables,
    checkDirectPackage = null,
    installMissing = null,
    verifyRecorded = verifyRecordedCodexExecutable,
    runCanary,
    activeRuns = () => [],
    now = () => new Date(),
    readFileImpl = readFile,
    writeFileImpl = writeFile,
    renameImpl = rename,
    unlinkImpl = unlink,
    mkdirImpl = mkdir,
    logger = console,
    platform = process.platform,
    acquireCustody = acquireCodexExecutableCustody,
    canRecoverUnavailableSelection = () => false,
    executableArgs = [],
    rpcTimeoutMs = 30_000,
  }) {
    if (!stateFile) throw new TypeError("Codex executable state file is required");
    if (typeof runCanary !== "function") throw new TypeError("Codex compatibility canary is required");
    Object.assign(this, {
      stateFile,
      requestedExecutable: String(requestedExecutable ?? "").trim(),
      getLaunchDirectory,
      autoUpdateEnabled: autoUpdateEnabled !== false,
      manualUpdates,
      backupDirectory: path.join(path.dirname(stateFile), "codex-executable-backups"),
      versionPin: String(versionPin ?? "").trim(),
      discover,
      checkDirectPackage, installMissing,
      verifyRecorded: (candidate, options) => verifyRecorded(candidate, { ...options,
        backupDirectory: path.join(path.dirname(stateFile), "codex-executable-backups") }),
      runCanary,
      activeRuns,
      now,
      readFileImpl,
      writeFileImpl,
      renameImpl,
      unlinkImpl,
      mkdirImpl,
      logger,
      platform,
      acquireCustody: bundle => acquireCustody(bundle, { timeoutMs: rpcTimeoutMs }),
      canRecoverUnavailableSelection, executableArgs,
    });
  }

  async #load() {
    if (this.#loaded) return;
    if (!this.#loadPromise) this.#loadPromise = this.#readPersistedState({ allowMissing: true }).then((state) => {
      this.#state = state;
      this.#loaded = true;
    }).finally(() => { this.#loadPromise = null; });
    await this.#loadPromise;
  }

  async #readPersistedState({ allowMissing }) {
    try {
      const parsed = JSON.parse(await this.readFileImpl(this.stateFile, "utf8"));
      if (parsed?.schemaVersion !== SCHEMA_VERSION) throw new Error("unsupported schema version");
      for (const key of ["active", "selected", "lastKnownGood", "candidate", "prepared", "failedIdentity"]) {
        if (parsed[key] != null && !validIdentity(parsed[key])) throw new Error(`invalid ${key} identity`);
      }
      if (parsed.trustedCandidates != null && (!Array.isArray(parsed.trustedCandidates)
        || parsed.trustedCandidates.some((entry) => !validIdentity(entry)))) throw new Error("invalid trusted identities");
      if (parsed.standaloneFailures !== undefined && (!Array.isArray(parsed.standaloneFailures)
        || parsed.standaloneFailures.some(key => typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key)))) {
        throw new Error("invalid standalone failure identities");
      }
      const state = { ...initialState(), ...parsed };
      if (!Array.isArray(state.backups) || state.backups.some(value => !validIdentity(value))) {
        throw new Error("invalid backup identities");
      }
      if (this.manualUpdates) state.prepared = null;
      state.lastKnownGoodCanary = safeToolProof(state.lastKnownGoodCanary, state.lastKnownGood)
        ?? safeToolProof(state.canary, state.lastKnownGood);
      if (!isCodexBundleSignatureRejectionMessage(state.recordedSignatureRejection)) {
        state.recordedSignatureRejection = null;
      }
      for (const candidate of [state.lastKnownGood, state.prepared]) {
        if (candidate && !state.trustedCandidates.some((entry) => sameIdentity(entry, candidate))) {
          state.trustedCandidates.push(identity(candidate));
        }
      }
      return state;
    } catch (error) {
      if (allowMissing && error?.code === "ENOENT") return initialState();
      throw new Error(`Cannot read Codex executable state: ${error.message}`);
    }
  }

  async #save({ state = this.#state, checkCommit } = {}) {
    state.updatedAt = this.now().toISOString();
    const serialized = `${JSON.stringify(state, null, 2)}\n`;
    const save = this.#savePromise.then(() => this.#writeState(serialized, checkCommit));
    this.#savePromise = save.catch(() => {});
    return save;
  }

  async #writeState(serialized, checkCommit) {
    const directory = path.dirname(this.stateFile);
    const temporary = path.join(directory, `.${path.basename(this.stateFile)}.${randomUUID()}.tmp`);
    await this.mkdirImpl(directory, { recursive: true });
    try {
      // Persist the bytes before publishing their name; rename alone does not
      // flush cached data when Windows loses power.
      await this.writeFileImpl(temporary, serialized, { encoding: "utf8", flag: "wx", flush: true });
      // Keep the last lifetime check and receipt publication in the same turn.
      checkCommit?.();
      if (checkCommit && this.renameImpl === rename) renameSync(temporary, this.stateFile);
      else await this.renameImpl(temporary, this.stateFile);
    } catch (error) {
      await this.unlinkImpl(temporary).catch(() => null);
      throw error;
    }
  }

  #matchesPin(candidate) {
    return !this.versionPin || candidate.version === this.versionPin;
  }

  #discoverySelection(candidates, state = this.#state) {
    const allowed = candidates.filter(candidate => this.#matchesPin(candidate));
    const verifiedLkg = allowed.find(candidate => sameIdentity(candidate, state.lastKnownGood)) ?? null;
    const legacy = allowed.find(candidate => candidate.source.startsWith("vscode")) ?? null;
    const active = state.lastKnownGood;
    const eligible = allowed.filter(entry => entry.source !== "standalone" || !isRejectedCandidate(entry, state));
    const direct = eligible.find(entry => entry.source === "standalone"
      && (!active || compareCodexVersions(entry.version, active.version) >= 0));
    return { candidate: direct ?? eligible[0] ?? allowed[0] ?? null, verifiedLkg, legacy };
  }

  #recordFailedCandidate(candidate) {
    this.#state.failedIdentity = identity(candidate);
    if (candidate.source === "standalone") {
      const key = standaloneFailureKey(candidate);
      if (!this.#state.standaloneFailures.includes(key)) this.#state.standaloneFailures.push(key);
    }
  }

  #usablePrepared(state) {
    const candidate = state.prepared;
    return this.autoUpdateEnabled && validIdentity(candidate) && this.#matchesPin(candidate)
      && !isRejectedCandidate(candidate, state);
  }

  // Installer observation only. A positive result still requires ordinary
  // startup custody and compatibility checks after cutover.
  async inspectUpgradeReadiness() {
    if (this.requestedExecutable || this.platform !== "win32") return { status: "unchecked" };
    const state = await this.#readPersistedState({ allowMissing: true });
    const recorded = state.lastKnownGood;
    if (!validIdentity(recorded) || !this.#matchesPin(recorded)) return { status: "unchecked" };
    let missing;
    try {
      await this.#freshRecorded(recorded);
      return { status: "eligible" };
    } catch (error) {
      if (error?.code !== CODEX_CANDIDATE_MISSING) return { status: "unchecked" };
      missing = codexExecutableRejectionMessage(error);
    }
    if (this.manualUpdates) return { status: "blocked", rejection: missing, reason: "recorded-version-unavailable" };
    if (this.#usablePrepared(state)) {
      const prepared = await this.#freshRecorded(state.prepared).catch(() => null);
      if (prepared) return { status: "eligible", rejection: missing };
    }
    const discovery = await this.discover(this.#discoveryOptions(state));
    const rejection = discovery.rejected?.map(entry => entry.error)
      .find(isCodexExecutableSignatureRejectionMessage) ?? missing;
    const { candidate, verifiedLkg, legacy } = this.#discoverySelection(discovery.candidates ?? [], state);
    const fallback = verifiedLkg ?? legacy;
    const compatiblePolicy = this.autoUpdateEnabled
      ? !isRejectedCandidate(candidate, state) || sameIdentity(candidate, state.active)
        || sameIdentity(candidate, verifiedLkg) || Boolean(fallback && !sameIdentity(fallback, candidate))
      : Boolean(fallback);
    if (candidate && compatiblePolicy) return { status: "eligible", rejection };
    if (discovery.inspectionComplete !== true) {
      return { status: "unchecked", reason: "inspection-incomplete", rejection };
    }
    return { status: "blocked", rejection, reason: this.versionPin ? "pin-unavailable"
      : this.autoUpdateEnabled ? "no-eligible-trusted-codex" : "automatic-update-disabled" };
  }

  #hasActiveCodexRuns() {
    return this.activeRuns().some((run) => (
      run?.provider === "codex" && !["completed", "failed", "cancelled", "aborted"].includes(run?.status)
    ));
  }

  async #select(candidate, status, reason = null, { measure, retainedCustody } = {}) {
    const previous = this.#selectionCustody;
    let lease = retainedCustody;
    let proof;
    this.#rollbackFromDurableVersion = false;
    try {
      this.#selection = identity(candidate);
      if (candidate.bundle && !lease) {
        lease = await measure("selectionCustodyMs", () => this.acquireCustody(candidate.bundle));
      }
      lease?.assertAlive();
      proof = safeToolProof(this.#state.canary, candidate) ?? safeToolProof(this.#state.lastKnownGoodCanary, candidate);
      if (candidate.bundle?.codeModeHost && !proof) {
        const startedAt = this.now().toISOString();
        const result = await measure("canaryMs", () => this.runCanary(candidate));
        if (result?.ok !== true || result.evidence?.safeToolCount !== 1) {
          throw new Error("Codex compatibility canary did not confirm safe tool execution");
        }
        lease.assertAlive();
        this.#state.canary = { identity: identity(candidate), status: "passed", startedAt,
          completedAt: this.now().toISOString(), evidence: result.evidence };
        proof = safeToolProof(this.#state.canary, candidate);
      }
      this.#state.selected = identity(candidate);
      this.#state.status = status;
      this.#state.reason = reason;
      this.#state.lastError = null;
      try { await measure("stateWriteMs", () => this.#save()); }
      catch (error) {
        if (status !== "rollback-starting") throw error;
        if (!await this.#isDurableLastKnownGood(candidate)) {
          throw new CodexRollbackSelectionWriteError(error.message, { cause: error });
        }
        this.#rollbackFromDurableVersion = true;
        this.logger.warn?.("Codex restored from durable last-known-good while state writes were unavailable");
      }
    } catch (error) {
      await lease?.release();
      throw error;
    }
    this.#selectionCustody = lease ? { identity: this.#selection, bound: false, lease } : null;
    this.#selectionCanary = proof;
    if (previous && !previous.bound) await previous.lease.release();
    return candidate.path;
  }

  async #freshRecorded(candidate, inspection = {}) {
    const verified = await this.verifyRecorded(candidate, { executableArgs: this.executableArgs, ...inspection });
    if (!sameCoreIdentity(candidate, verified)) throw new Error("Recorded Codex executable identity changed");
    return verified;
  }

  async #usableRecorded(candidate, { prepared = false, ...inspection } = {}) {
    try { return await this.#freshRecorded(candidate, inspection); }
    catch (error) {
      this.#state.lastError = codexExecutableRejectionMessage(error);
      if (!prepared && !unavailableRecordedIdentity(error)) {
        this.#state.status = "selection-rejected";
        this.#state.reason = "recorded-identity-unverified";
        await this.#save();
        throw error;
      }
      return null;
    }
  }

  bindSpawnedProcess(child) {
    const custody = this.#selectionCustody;
    if (!custody) return;
    custody.lease.assertAlive();
    custody.bound = true;
    const closed = new Promise(resolve => child.once("close", () => {
      void custody.lease.release().then(resolve);
      if (this.#selectionCustody === custody) this.#selectionCustody = null;
    }));
    this.#custodyReleased = Promise.all([this.#custodyReleased, closed]).then(() => {});
    return closed;
  }

  async releaseUnboundSelection() {
    const custody = this.#selectionCustody;
    if (custody && !custody.bound) {
      await custody.lease.release();
      if (this.#selectionCustody === custody) this.#selectionCustody = null;
    }
  }

  waitForCustodyRelease() { return this.#custodyReleased; }

  async selectForStart(manualCandidate = null) {
    const startedAt = performance.now();
    const selection = { startedAtMs: Date.now(), phases: {} };
    if ((this.#rollbackIdentity || this.#rediscoverOnStart) && this.#startupSelection?.outcome) {
      const { startedAtMs, durationMs, outcome, phases } = this.#startupSelection;
      selection.previousAttempt = { startedAtMs, durationMs, outcome, phases: { ...phases } };
    }
    this.#startupSelection = selection;
    const measure = async (phase, work) => {
      const start = performance.now();
      try { return await work(); }
      finally { selection.phases[phase] = (selection.phases[phase] ?? 0) + Math.round(performance.now() - start); }
    };
    try {
      const command = await this.#selectForStart(measure, manualCandidate);
      selection.outcome = "succeeded";
      return command;
    } catch (error) {
      selection.outcome = "failed";
      if (this.#missingManualPath) {
        const message = `Настроенный Codex не найден: ${this.#missingManualPath}. ${error.message}. Укажи доступный codexExecutable в настройках.`;
        this.#state.lastError = message;
        throw new Error(message, { cause: error });
      }
      throw error;
    } finally {
      selection.durationMs = Math.round(performance.now() - startedAt);
    }
  }

  #manualOverrideIsPath() {
    return this.platform === "win32" && /[\\/]|^[a-z]:/iu.test(this.requestedExecutable);
  }

  async #selectManualOverride(measure) {
    const requested = this.requestedExecutable;
    const explicitPath = this.#manualOverrideIsPath();
    const command = explicitPath ? path.resolve(this.getLaunchDirectory(), requested) : requested;
    const missing = explicitPath && await measure("manualPathMs", () => isCodexExecutablePathMissing(command));
    this.#missingManualPath = missing ? command : null;
    if (missing) {
      this.#selection = null;
      this.#recoverUnavailable = this.canRecoverUnavailableSelection() === true;
      return null;
    }
    this.#selection = { path: command, version: null, sha256: null, source: "manual-override" };
    this.#state.status = "manual-override";
    this.#state.reason = "codexExecutable";
    return command;
  }

  async #selectRecorded(candidate, { status, reason, prepared, measure, onUnavailable }) {
    let held;
    try {
      const verified = await measure("recordedMs", () => this.#usableRecorded(candidate, {
        prepared, measure, retainCustody: custody => { held = custody; },
      }));
      if (verified) {
        const outcome = typeof status === "function" ? status() : status;
        const retainedCustody = held;
        held = null;
        return await this.#select(verified, outcome, reason, { measure, retainedCustody });
      }
    } finally {
      if (held) await measure("inspectionReleaseMs", () => held.release());
    }
    return onUnavailable?.() ?? null;
  }

  async #selectForStart(measure, manualCandidate) {
    if (this.requestedExecutable) {
      const manual = await this.#selectManualOverride(measure);
      if (manual) return manual;
    }
    await measure("stateReadMs", () => this.#load());
    if (this.platform !== "win32") {
      this.#selection = { path: "codex", version: null, sha256: null, source: "path-fallback" };
      this.#state.status = "path-fallback";
      this.#state.reason = "official-install-discovery-is-windows-only";
      return "codex";
    }
    if (this.#rediscoverOnStart) {
      this.#rediscoverOnStart = false;
      return this.#bootstrapSelection(measure);
    }

    if (this.#rollbackIdentity) {
      const rollback = this.#rollbackIdentity;
      this.#rollbackIdentity = null;
      if (this.#matchesPin(rollback)) {
        const options = { status: "rollback-starting", reason: "candidate-startup-failed", measure };
        try {
          const command = await this.#selectRecorded(rollback, options);
          if (command) return command;
        } catch (error) {
          if (!(error instanceof CodexRollbackSelectionWriteError)) throw error;
          const previous = this.#state.lastKnownGood;
          if (!validIdentity(previous) || sameIdentity(rollback, previous) || !this.#matchesPin(previous)
            || !await this.#isDurableLastKnownGood(previous)) throw error;
          const command = await this.#selectRecorded(previous, options);
          if (command) return command;
          throw error;
        }
      }
    }
    if (manualCandidate) {
      const command = await this.#selectRecorded(manualCandidate, {
        prepared: true, status: "candidate-starting", reason: "manual-install", measure,
      });
      if (command) return command;
    }
    const prepared = this.#state.prepared;
    if (this.#usablePrepared(this.#state) && !this.#hasActiveCodexRuns()) {
      const command = await this.#selectRecorded(prepared, {
        prepared: true, status: "candidate-starting", reason: "background-verified", measure,
      });
      if (command) return command;
    }
    const lastKnownGood = this.#state.lastKnownGood;
    if (validIdentity(lastKnownGood) && this.#matchesPin(lastKnownGood)) {
      const command = await this.#selectRecorded(lastKnownGood, { measure, status: () => !this.autoUpdateEnabled ? "disabled"
        : this.#hasActiveCodexRuns() && prepared ? "deferred-active-runs"
          : this.versionPin ? "pinned" : "current",
        onUnavailable: this.#missingManualPath || this.installMissing && !this.versionPin
          && this.canRecoverUnavailableSelection() ? () => {
            this.#recoverUnavailable = this.canRecoverUnavailableSelection() === true;
            return this.#bootstrapSelection(measure);
          } : undefined,
      });
      if (command) return command;
      if (this.manualUpdates) {
        this.#state.status = "recorded-unavailable";
        throw new Error("Сохранённая версия Codex недоступна. Выбери версию в Аккаунтах.");
      }
      this.#recoverUnavailable = this.canRecoverUnavailableSelection() === true;
    }
    if (this.#recoverUnavailable && this.#usablePrepared(this.#state)) {
      const command = await this.#selectRecorded(prepared, {
        prepared: true, status: "candidate-starting", reason: "unavailable-recorded-bundle-recovery", measure,
      });
      if (command) return command;
    }
    return this.#bootstrapSelection(measure);
  }

  async #bootstrapSelection(measure) {
    const discover = () => measure("discoveryMs", () => this.discover({ ...this.#discoveryOptions(), measure }));
    const select = (candidate, status, reason) => this.#select(candidate, status, reason, { measure });
    let discovery = await discover();
    let exact;
    if (!this.#discoverySelection(discovery.candidates ?? []).candidate &&
        discovery.inspectionComplete === true && !this.versionPin && this.autoUpdateEnabled
        && this.canRecoverUnavailableSelection() && this.installMissing) {
      exact = await measure("missingInstallMs", () => this.installMissing());
      if (exact) {
        this.#recoverUnavailable = true;
        discovery = await discover();
      }
    }
    this.#verifiedCandidates = discovery.candidates ?? [];
    this.#state.trustedCandidates = this.#verifiedCandidates.map(identity);
    const { candidate, verifiedLkg, legacy } = this.#discoverySelection(exact
      ? this.#verifiedCandidates.filter(entry => entry.source === "standalone" && entry.version === exact)
      : this.#verifiedCandidates);
    this.#state.candidate = identity(candidate ?? this.#verifiedCandidates[0] ?? null);
    this.#state.rejected = (discovery.rejected ?? []).map((entry) => ({
      path: entry.path,
      source: entry.source,
      error: codexExecutableRejectionMessage(entry.error),
    }));

    if (!candidate) {
      this.#state.status = this.versionPin ? "pin-unavailable" : "no-trusted-candidate";
      this.#state.reason = this.versionPin || null;
      this.#state.lastError = (this.versionPin
        ? `No trusted installed Codex executable matches pin ${this.versionPin}`
        : "No trusted installed official Codex executable was found")
        + summarizeCodexExecutableRejections(this.#state.rejected)
        + (this.#state.recordedSignatureRejection ? `; recorded: ${this.#state.recordedSignatureRejection}` : "");
      await this.#save();
      throw new Error(this.#state.lastError);
    }
    if (!this.autoUpdateEnabled) {
      const fallback = verifiedLkg ?? legacy;
      if (!fallback) {
        this.#state.status = "disabled-no-last-known-good";
        this.#state.reason = "automatic-update-disabled";
        await this.#save();
        throw new Error("Automatic Codex executable adoption is disabled and no trusted previous executable is available");
      }
      return select(fallback, "disabled", "automatic-update-disabled");
    }
    if (sameIdentity(candidate, verifiedLkg) || sameIdentity(candidate, this.#state.active)) {
      return select(candidate, this.versionPin ? "pinned" : "current");
    }
    if (isRejectedCandidate(candidate, this.#state)) {
      const fallback = verifiedLkg ?? legacy;
      if (!fallback || sameIdentity(fallback, candidate)) {
        throw new Error(`Codex ${candidate.version} is blocked after a failed compatibility check`);
      }
      return select(fallback, "candidate-blocked", "failed-identity-unchanged");
    }
    if (this.#hasActiveCodexRuns() && !this.#recoverUnavailable) {
      const fallback = verifiedLkg ?? legacy;
      if (!fallback) {
        this.#state.status = "deferred-active-runs";
        this.#state.reason = "no-safe-current-identity";
        await this.#save();
        throw new Error("Codex executable update is deferred while active runs require recovery");
      }
      return select(fallback, "deferred-active-runs", `candidate-${candidate.version}`);
    }

    const startedAt = this.now().toISOString();
    try {
      const custody = candidate.bundle ? await measure("selectionCustodyMs", () => this.acquireCustody(candidate.bundle)) : null;
      let result;
      try { result = await measure("canaryMs", () => this.runCanary(candidate)); }
      finally { await custody?.release(); }
      if (result?.ok !== true) throw new Error(result?.error || "compatibility canary did not pass");
      const confirmedDiscovery = await discover();
      const confirmedCandidates = confirmedDiscovery.candidates ?? [];
      const confirmed = confirmedCandidates.find((entry) => sameIdentity(entry, candidate));
      if (!confirmed) throw new Error("Codex executable identity changed after compatibility canary");
      this.#verifiedCandidates = confirmedCandidates;
      this.#state.trustedCandidates = confirmedCandidates.map(identity);
      this.#state.rejected = (confirmedDiscovery.rejected ?? []).map((entry) => ({
        path: entry.path,
        source: entry.source,
        error: codexExecutableRejectionMessage(entry.error),
      }));
      this.#state.canary = {
        identity: identity(confirmed),
        status: "passed",
        startedAt,
        completedAt: this.now().toISOString(),
        evidence: result.evidence ?? null,
      };
      return select(confirmed, "candidate-starting", this.versionPin ? "version-pin" : "newest-installed");
    } catch (error) {
      this.#state.canary = {
        identity: identity(candidate),
        status: "failed",
        startedAt,
        completedAt: this.now().toISOString(),
        error: error.message,
      };
      this.#recordFailedCandidate(candidate);
      this.#state.lastError = error.message;
      const fallback = verifiedLkg ?? legacy;
      if (!fallback || sameIdentity(fallback, candidate)) {
        this.#state.status = "canary-failed";
        this.#state.reason = "no-last-known-good";
        await this.#save();
        throw new Error(`Codex ${candidate.version} compatibility canary failed: ${error.message}`);
      }
      return select(fallback, "canary-failed-using-last-known-good", `candidate-${candidate.version}`);
    }
  }

  async verifySelectedForLaunch(expectedPath) {
    const requestedPath = String(expectedPath ?? "").trim();
    const selected = identity(this.#selection);
    if (!requestedPath || !selected
      || selected.path.toLowerCase() !== requestedPath.toLowerCase()) {
      throw new Error("Codex executable launch path does not match the selected identity");
    }
    if (["manual-override", "path-fallback"].includes(selected.source)) return requestedPath;

    await this.#load();
    if (!validIdentity(selected)) throw new Error("Codex executable launch identity is incomplete");
    const durable = await this.#readPersistedState({ allowMissing: false });
    if (!sameIdentity(selected, durable.selected)
      && !(this.#rollbackFromDurableVersion && sameIdentity(selected, durable.lastKnownGood))) {
      throw new Error("Durable selected Codex executable identity changed before process spawn");
    }

    if (this.#selectionCustody && sameIdentity(this.#selectionCustody.identity, selected)) {
      this.#selectionCustody.lease.assertAlive();
      return selected.path;
    }
    const verified = await this.verifyRecorded(selected, { executableArgs: this.executableArgs });
    if (!sameIdentity(verified, selected)) throw new Error("Selected Codex executable identity changed before process spawn");
    return verified.path;
  }

  startBackgroundChecks({ canCheck = () => true, onPrepared = async () => {}, intervalMs = 60_000 } = {}) {
    if (this.manualUpdates) return;
    if (this.#backgroundTimer || this.requestedExecutable || this.platform !== "win32") return;
    this.#backgroundTimer = setInterval(async () => {
      if (this.#backgroundCheckRunning || !canCheck()) return;
      this.#backgroundCheckRunning = true;
      const generation = this.#backgroundGeneration;
      try {
        await this.refreshInBackground();
        if (generation !== this.#backgroundGeneration || !this.#backgroundTimer) return;
        if (this.#state.prepared && !sameIdentity(this.#state.prepared, this.#state.active)) await onPrepared();
      } catch {
        // Discovery and activation retain their own diagnostics.
      } finally {
        this.#backgroundCheckRunning = false;
      }
    }, intervalMs);
    this.#backgroundTimer.unref?.();
  }

  stopBackgroundChecks() {
    clearInterval(this.#backgroundTimer);
    this.#backgroundTimer = null;
    this.#backgroundGeneration += 1;
    this.#backgroundAbort?.abort();
  }

  refreshInBackground() {
    if (this.manualUpdates) return Promise.resolve();
    if (this.#refreshPromise) return this.#refreshPromise;
    const controller = new AbortController();
    this.#backgroundAbort = controller;
    this.#refreshPromise = this.#refresh(this.#backgroundGeneration, controller.signal).finally(() => {
      this.#backgroundAbort = null;
      this.#refreshPromise = null;
    });
    return this.#refreshPromise;
  }

  #discoveryOptions(state = this.#state) {
    return { trustedCandidates: state.trustedCandidates,
      ...(this.executableArgs.length ? { executableArgs: this.executableArgs } : {}) };
  }

  async #refresh(generation, signal) {
    if (this.requestedExecutable || this.platform !== "win32") return;
    await this.#load();
    this.#state.background = { status: "checking", startedAt: this.now().toISOString(), error: null };
    try {
      if (this.autoUpdateEnabled && !this.versionPin && this.checkDirectPackage) {
        try {
          await this.checkDirectPackage({ minimumVersion: this.#state.lastKnownGood?.version, signal });
        } catch {
          if (!signal.aborted) this.logger.warn?.("Cannot stage Codex from the OpenAI release channel");
        }
      }
      if (generation !== this.#backgroundGeneration) return;
      const discovery = await this.discover(this.#discoveryOptions());
      if (generation !== this.#backgroundGeneration) return;
      this.#state.trustedCandidates = (discovery.candidates ?? []).map(identity);
      this.#state.rejected = (discovery.rejected ?? []).map((entry) => ({
        path: entry.path, source: entry.source, error: codexExecutableRejectionMessage(entry.error),
      }));
      const { candidate } = this.#discoverySelection(this.#state.trustedCandidates);
      this.#state.candidate = candidate ?? null;
      if (!candidate) throw new Error("No trusted installed official Codex executable was found");
      if (!this.autoUpdateEnabled || sameIdentity(candidate, this.#state.lastKnownGood)
        || sameIdentity(candidate, this.#state.prepared)) {
        this.#state.background.status = this.autoUpdateEnabled && sameIdentity(candidate, this.#state.prepared)
          && !sameIdentity(candidate, this.#state.active) ? "prepared-for-next-start" : "current";
      } else if (isRejectedCandidate(candidate, this.#state)) {
        this.#state.background.status = "candidate-blocked";
      } else {
        if (this.#hasActiveCodexRuns()) {
          const repairingLostTransport = this.canRecoverUnavailableSelection() === true
            && validIdentity(this.#state.lastKnownGood)
            && await this.#usableRecorded(this.#state.lastKnownGood) === null;
          if (!repairingLostTransport) {
            this.#state.background.status = "deferred-active-runs";
            this.#state.background.completedAt = this.now().toISOString();
            await this.#save(); return;
          }
          this.#recoverUnavailable = true;
        }
        const startedAt = this.now().toISOString();
        this.#state.background.status = "canary";
        try {
          const custody = candidate.bundle ? await this.acquireCustody(candidate.bundle) : null;
          let result;
          try { result = await this.runCanary(candidate); }
          finally { await custody?.release(); }
          if (result?.ok !== true) throw new Error("Codex compatibility canary did not pass");
          const verified = await this.verifyRecorded(candidate, { executableArgs: this.executableArgs });
          if (!sameIdentity(verified, candidate)) throw new Error("Codex executable identity changed after compatibility canary");
          if (generation !== this.#backgroundGeneration) return;
          this.#state.canary = { identity: identity(candidate), status: "passed", startedAt,
            completedAt: this.now().toISOString(), evidence: result.evidence ?? null };
          this.#state.prepared = identity(candidate);
          this.#state.background.status = "prepared-for-next-start";
        } catch (error) {
          if (generation !== this.#backgroundGeneration) return;
          this.#recordFailedCandidate(candidate);
          this.#state.canary = { identity: identity(candidate), status: "failed", startedAt,
            completedAt: this.now().toISOString(), error: "Background Codex compatibility check failed" };
          throw new Error("Background Codex compatibility check failed");
        }
      }
    } catch (error) {
      if (generation !== this.#backgroundGeneration) return;
      this.#state.background.status = "failed";
      this.#state.background.error = "Background Codex executable check failed";
    }
    if (generation !== this.#backgroundGeneration) return;
    this.#state.background.completedAt = this.now().toISOString();
    await this.#save();
  }

  get supportsManualUpdates() {
    return this.platform === "win32" && !this.requestedExecutable && !this.versionPin;
  }

  async recommendedStatus() {
    if (!this.supportsManualUpdates) return { supported: false };
    await this.#load();
    if (this.#state.active?.version && (!this.canRecoverUnavailableSelection()
      || this.#state.status !== "recorded-unavailable" && this.#selection)) {
      return { activeVersion: this.#state.active.version };
    }
    const discovery = await this.discover(this.#discoveryOptions());
    const { candidate } = this.#discoverySelection(discovery.candidates ?? []);
    return candidate ? { activeVersion: candidate.version } : { missing: discovery.inspectionComplete === true };
  }

  async manualStatus() {
    await this.#load();
    const lastKnownGood = this.#state.lastKnownGood;
    const activeVersion = !this.requestedExecutable || sameIdentity(this.#selection, lastKnownGood)
      ? lastKnownGood?.version : undefined;
    let previousVersion;
    for (const backup of this.#state.backups) {
      if ((await lstat(backup.path).catch(() => null))?.isFile()) {
        previousVersion = backup.version;
        break;
      }
    }
    return { activeVersion, previousVersion,
      needsReplacement: this.#state.status === "recorded-unavailable" };
  }

  async #backupManualCurrent() {
    const current = this.#state.lastKnownGood;
    if (!current) return null;
    const verified = await this.#freshRecorded(current);
    if (!verified.bundle) throw new Error("Cannot verify complete Codex backup");
    const { root, installRoot, files } = verified.bundle;
    const backupRoot = path.relative(this.backupDirectory, installRoot).split(path.sep);
    if (/^[a-f0-9]{64}$/u.test(backupRoot[0]) && backupRoot[1] === verified.source) return verified;
    const relative = path.relative(installRoot, root);
    if (relative.split(path.sep).includes("..")) throw new Error("Invalid Codex backup source");
    const key = standaloneFailureKey(verified);
    await mkdir(this.backupDirectory, { recursive: true });
    const directory = path.join(this.backupDirectory, key);
    const command = path.join(directory, verified.source, path.relative(installRoot, verified.path));
    const candidate = { ...verified, path: command };
    try {
      return await this.#freshRecorded(candidate);
    } catch (error) {
      if (!unavailableRecordedIdentity(error)) throw error;
    }
    const stage = await mkdtemp(path.join(this.backupDirectory, ".copy-"));
    let custody;
    try {
      custody = await this.acquireCustody(verified.bundle);
      for (const { name } of files) {
        const destination = path.join(stage, verified.source, relative, name);
        await mkdir(path.dirname(destination), { recursive: true });
        await copyFile(path.join(root, name), destination);
      }
      await rename(stage, directory);
      return await this.#freshRecorded(candidate);
    } finally {
      await custody?.release();
      await rm(stage, { recursive: true, force: true });
    }
  }

  async prepareManualCandidate({ release, previous, provision, signal }) {
    if (!this.supportsManualUpdates) throw new Error("Ручное обновление для закреплённого Codex недоступно");
    await this.#load();
    const current = await this.#backupManualCurrent().catch(error => {
      if (this.canRecoverUnavailableSelection() && unavailableRecordedIdentity(error)) return null;
      throw error;
    });
    let candidate;
    if (previous) {
      for (const backup of this.#state.backups) {
        try { candidate = await this.#freshRecorded(backup); break; }
        catch (error) { if (!unavailableRecordedIdentity(error)) throw error; }
      }
    } else {
      await provision(release);
      const { candidates } = await this.discover(this.#discoveryOptions());
      candidate = candidates.find(entry => entry.source === "standalone" && entry.version === release.version);
    }
    if (!candidate || isRejectedCandidate(candidate, this.#state)) throw new Error("Проверенная версия Codex недоступна");
    const custody = candidate.bundle ? await this.acquireCustody(candidate.bundle) : null;
    let result;
    try { result = await this.runCanary(candidate); }
    finally { await custody?.release(); }
    signal.throwIfAborted();
    const verified = await this.#freshRecorded(candidate);
    if (result?.ok !== true || !sameIdentity(verified, candidate)) throw new Error("Codex compatibility canary did not pass");
    this.#state.canary = { identity: identity(candidate), status: "passed", evidence: result.evidence ?? null };
    return { candidate: identity(candidate), current: identity(current) };
  }

  async #isDurableLastKnownGood(candidate) {
    const durable = await this.#readPersistedState({ allowMissing: false }).catch(() => null);
    return sameIdentity(candidate, durable?.lastKnownGood);
  }

  async markStartupSuccess(manualBackup = null, { checkCommit } = {}) {
    if (!validIdentity(this.#selection)) return;
    await this.#load();
    checkCommit?.();
    const previousState = this.#state;
    const next = { ...previousState };
    const rolledBack = previousState.status === "rollback-starting";
    if (manualBackup) {
      const backups = [manualBackup, ...previousState.backups].filter(entry => entry.version !== this.#selection.version);
      next.backups = backups.filter((entry, index) =>
        backups.findIndex(other => other.version === entry.version) === index).slice(0, 2);
    }
    next.active = identity(this.#selection);
    next.selected = identity(this.#selection);
    next.lastKnownGood = identity(this.#selection);
    next.lastKnownGoodCanary = this.#selectionCanary;
    if (sameIdentity(next.prepared, this.#selection)) next.prepared = null;
    next.status = rolledBack ? "rolled-back" : "ready";
    next.reason = null;
    next.lastError = null;
    try { await this.#save({ state: next, checkCommit }); }
    catch (error) {
      checkCommit?.();
      if (!rolledBack) throw error;
      const durable = await this.#readPersistedState({ allowMissing: false }).catch(() => null);
      const recordedRollback = durable?.status === "rollback-starting"
        && sameIdentity(durable.selected, this.#selection)
        && sameIdentity(durable.lastKnownGood, previousState.lastKnownGood);
      if (!recordedRollback && !sameIdentity(this.#selection, durable?.lastKnownGood)) throw error;
      checkCommit?.();
      next.lastError = "Codex rollback diagnostics could not be persisted";
    }
    this.#state = next;
    this.#recoverUnavailable = false;
    if (manualBackup) {
      const slot = entry => path.relative(this.backupDirectory, entry.path).split(path.sep)[0];
      const retained = new Set([this.#state.active, ...this.#state.backups].map(slot));
      for (const entry of previousState.backups) {
        const name = slot(entry);
        if (!/^[a-f0-9]{64}$/u.test(name) || retained.has(name)) continue;
        const directory = path.join(this.backupDirectory, name);
        const canonical = await realpath(directory).catch(() => null);
        if (canonical === directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async markStartupFailure(error, manualBackup = null) {
    await this.releaseUnboundSelection();
    if (this.#selection?.source === "manual-override" && this.#manualOverrideIsPath()) {
      const command = this.#selection.path;
      const failedSpawn = [error, error?.cause].some(cause => cause?.code === "ENOENT"
        && cause.syscall === `spawn ${command}` && cause.path === command);
      return failedSpawn && await isCodexExecutablePathMissing(command);
    }
    if (!validIdentity(this.#selection)) return false;
    await this.#load();
    const lost = [error, error?.cause].some(unavailableRecordedIdentity);
    if (!lost && ![error, error?.cause].some(cause => cause?.name === "AbortError")) {
      this.#recordFailedCandidate(this.#selection);
    }
    this.#state.lastError = String(error?.message ?? error);
    const verifiedLkg = this.#state.lastKnownGood;
    if (!verifiedLkg || sameCoreIdentity(verifiedLkg, this.#selection)) {
      this.#state.status = "startup-failed";
      this.#state.reason = "rollback-unavailable";
      await this.#save();
      if (lost && !this.manualUpdates && this.autoUpdateEnabled && !this.requestedExecutable) {
        this.#recoverUnavailable = this.canRecoverUnavailableSelection() === true;
        this.#rediscoverOnStart = true;
        // The lifecycle owns one retry. Rediscovery/canary still owns trust;
        // no command or tool invocation is retried by executable recovery.
        return true;
      }
      return false;
    }
    this.#rollbackIdentity = identity(manualBackup ?? verifiedLkg);
    this.#state.status = "startup-failed-rollback-pending";
    this.#state.reason = `failed-${this.#selection.version}`;
    try { await this.#save(); }
    catch (writeError) {
      if (!await this.#isDurableLastKnownGood(verifiedLkg)) throw writeError;
      this.#rollbackIdentity = identity(verifiedLkg);
      this.logger.warn?.("Codex update diagnostics could not be saved; restoring durable last-known-good");
    }
    return true;
  }

  diagnostics() {
    const selection = this.#startupSelection;
    const previousAttempt = selection?.previousAttempt;
    return {
      policy: this.requestedExecutable
        ? "manual-override"
        : this.versionPin ? "version-pin" : this.manualUpdates ? "manual" : this.autoUpdateEnabled ? "automatic" : "disabled",
      versionPin: this.versionPin || null,
      ...(this.requestedExecutable ? {
        manualOverride: {
          path: this.requestedExecutable,
          status: this.#missingManualPath ? "missing" : this.#selection?.source === "manual-override" ? "selected" : "configured",
        },
      } : {}),
      status: this.#state.status,
      reason: this.#state.reason,
      active: this.#state.active,
      selected: this.#selection ?? this.#state.selected,
      candidate: this.#state.candidate,
      prepared: this.#state.prepared,
      background: this.#state.background,
      lastKnownGood: this.#state.lastKnownGood,
      failedIdentity: this.#state.failedIdentity,
      canary: this.#state.canary,
      rejected: this.#state.rejected ?? [],
      lastError: this.#state.lastError,
      recordedSignatureRejection: this.#state.recordedSignatureRejection,
      startupSelection: selection ? {
        ...selection,
        phases: { ...selection.phases },
        ...(previousAttempt ? { previousAttempt: { ...previousAttempt, phases: { ...previousAttempt.phases } } } : {}),
      } : null,
      updatedAt: this.#state.updatedAt,
    };
  }
}

export { sameIdentity as sameCodexExecutableIdentity };
