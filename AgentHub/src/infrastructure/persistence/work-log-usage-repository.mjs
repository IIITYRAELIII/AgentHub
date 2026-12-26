import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";

import {
  ledgerRecordChanges,
  ledgerRecordFingerprint,
  ledgerRecordSnapshot,
} from "./incremental-ledger.mjs";
import { AsyncSqliteMutationQueue } from "./async-sqlite-mutation-queue.mjs";
import { JournalDatabase } from "./journal-database.mjs";
import { writeTextAtomic } from "./state-store.mjs";
import { withInterprocessLocks } from "../process/interprocess-lock.mjs";

export class WorkLogUsageRepository {
  #ledgerFile;
  #databaseFile;
  #database;
  #terminalProjectionReader;
  #quarantineFile;
  #normalizePersisted;
  #loaded = false;
  #loadedRevision = -1;
  #ledger = { version: 9, turns: {} };
  #recordSnapshot = new Map();
  #pointReadsReady = false;
  #tail = Promise.resolve();
  #queueSequence = 0;
  #activeEntry = null;
  #tailEntry = null;
  #writes = new AsyncSqliteMutationQueue();

  constructor({
    ledgerFile,
    databaseFile = path.join(path.dirname(path.resolve(ledgerFile)), "journal.sqlite"),
    journalDatabase = null,
    terminalProjectionReader = null,
    normalizePersisted,
  } = {}) {
    if (typeof normalizePersisted !== "function") {
      throw new TypeError("WorkLogUsageRepository requires normalizePersisted");
    }
    this.#ledgerFile = path.resolve(ledgerFile);
    this.#databaseFile = path.resolve(databaseFile);
    this.#database = journalDatabase ?? new JournalDatabase(this.#databaseFile);
    this.#terminalProjectionReader = terminalProjectionReader;
    this.#quarantineFile = `${this.#ledgerFile}.invalid-records.json`;
    this.#normalizePersisted = normalizePersisted;
  }

  get databaseFile() {
    return this.#databaseFile;
  }

  get ledger() {
    if (!this.#loaded) throw new Error("Work-log repository is not loaded");
    return this.#ledger;
  }

  diagnostics() {
    return {
      loaded: this.#loaded,
      retainedRecords: this.#loaded ? Object.keys(this.#ledger.turns).length : 0,
      loadedRevision: this.#loadedRevision,
    };
  }

  journalWriteDiagnostics() {
    return this.#writes.diagnostics();
  }

  // Every store opens journal.sqlite with busy_timeout=0 and waits out a foreign
  // write lock in its own mutation queue. Only leaf database writes enter this
  // one: their BEGIN IMMEDIATE either never started or rolled back, so a retry
  // repeats no committed work and no change notification.
  #write(operation) {
    return this.#writes.run(operation);
  }

  #releaseLoadedLedger() {
    this.#loaded = false;
    this.#ledger = { version: 9, turns: {} };
    this.#recordSnapshot = new Map();
  }

  async #load() {
    let imported = null;
    let persisted = null;
    try {
      imported = await this.#write(() => this.#database.importLegacyLedger(this.#ledgerFile));
    } catch (error) {
      persisted = await this.#database.loadLedger();
      if (!Object.keys(persisted?.turns ?? {}).length) throw error;
      console.error(
        `Ignored unreadable retired work-log ledger ${this.#ledgerFile}; SQLite already contains the journal records: ${String(error?.message ?? error)}`,
      );
    }
    const revision = await this.#database.currentRevision();
    if (this.#loaded && revision === this.#loadedRevision) return;
    persisted ??= await this.#database.loadLedger();
    const normalized = this.#normalizePersisted(persisted);
    this.#ledger = normalized.ledger;
    this.#recordSnapshot = ledgerRecordSnapshot(this.#ledger.turns);
    if (normalized.invalidRecords.length) {
      await mkdir(path.dirname(this.#quarantineFile), { recursive: true });
      await writeTextAtomic(
        this.#quarantineFile,
        `${JSON.stringify({
          detectedAt: new Date().toISOString(),
          source: imported?.imported ? this.#ledgerFile : this.#databaseFile,
          records: normalized.invalidRecords,
        }, null, 2)}\n`,
      );
      console.error(
        `Quarantined ${normalized.invalidRecords.length} invalid work-log ledger record(s) in ${this.#quarantineFile}`,
      );
    }
    this.#loaded = true;
    this.#loadedRevision = revision;
    if (normalized.migrated || normalized.invalidRecords.length) {
      await this.save({ forceCheckpoint: true });
    }
  }

  async #preparePointReads() {
    if (this.#pointReadsReady) return;
    let imported = null;
    let importError = null;
    try {
      imported = await this.#write(() => this.#database.importLegacyLedger(this.#ledgerFile));
    } catch (error) {
      importError = error;
    }
    const status = await this.#database.ledgerStatus();
    if (importError && !status.records) throw importError;
    if (importError) {
      console.error(
        `Ignored unreadable retired work-log ledger ${this.#ledgerFile}; SQLite already contains the journal records: ${String(importError?.message ?? importError)}`,
      );
    }
    if (imported?.imported || status.version < 9) {
      await this.#load();
      this.#releaseLoadedLedger();
    }
    this.#pointReadsReady = true;
  }

  async save({ forceCheckpoint = false } = {}) {
    const changes = ledgerRecordChanges(this.#ledger.turns, this.#recordSnapshot);
    if (!forceCheckpoint && !changes.events.length) return;
    if (forceCheckpoint) {
      const result = await this.#write(() => this.#database.replaceLedger(this.#ledger));
      this.#loadedRevision = result.revision;
    } else {
      const upserts = changes.events
        .filter((event) => event.op === "upsert")
        .map((event) => event.record);
      const deletions = changes.events
        .filter((event) => event.op === "delete")
        .map((event) => {
          const [provider, threadId, turnId] = String(event.key).split("\0");
          return { provider, threadId, turnId };
        });
      if (upserts.length) {
        const result = await this.#write(() => this.#database.upsertRecords(upserts));
        this.#loadedRevision = result.revision;
      }
      if (deletions.length) {
        const result = await this.#write(() => this.#database.deleteRecords(deletions));
        this.#loadedRevision = result.revision;
      }
    }
    this.#recordSnapshot = changes.snapshot;
  }

  async saveRecord(key, record) {
    const normalizedKey = String(key ?? "");
    const fingerprint = ledgerRecordFingerprint(record);
    if (!normalizedKey || this.#recordSnapshot.get(normalizedKey) === fingerprint) {
      return { upserted: 0, revision: this.#loadedRevision };
    }
    const result = await this.#write(() => this.#database.upsertRecords([record]));
    this.#loadedRevision = result.revision;
    this.#recordSnapshot.set(normalizedKey, fingerprint);
    return result;
  }

  enqueue(operation, { load = true, retain = true, pointRead = false, timing = null } = {}) {
    const submittedAt = performance.now();
    const preceding = this.#tailEntry;
    const activeAtSubmission = this.#activeEntry;
    const entry = {
      sequence: ++this.#queueSequence,
      started: null,
      finished: null,
      owner: pointRead ? "journal-point" : !load ? "journal-direct" : retain ? "ledger-update" : "ledger-read",
    };
    if (timing) {
      timing.queueSequence = entry.sequence;
      if (activeAtSubmission) {
        timing.activeOwnerSequence = activeAtSubmission.sequence;
        timing.activeOwner = activeAtSubmission.owner;
      }
    }
    const queued = this.#tail.catch(() => {}).then(async () => {
      entry.started = performance.now();
      this.#activeEntry = entry;
      if (timing) {
        timing.queueWaitMs = entry.started - submittedAt;
        if (activeAtSubmission?.finished >= submittedAt) {
          timing.activeOwnerOccupiedMs = activeAtSubmission.finished - submittedAt;
        }
        if (preceding?.finished >= submittedAt) {
          timing.predecessorSequence = preceding.sequence;
          timing.predecessorOwner = preceding.owner;
          timing.predecessorOccupiedMs = preceding.finished - Math.max(submittedAt, preceding.started);
          timing.queueResumeMs = entry.started - preceding.finished;
        }
      }
      let callbackFinished = null;
      try {
        return await withInterprocessLocks([this.#databaseFile], async () => {
          const lockedAt = performance.now();
          let workStarted = null;
          if (timing) timing.lockAcquireMs = lockedAt - entry.started;
          try {
            if (pointRead) await this.#preparePointReads();
            else if (load) await this.#load();
            workStarted = performance.now();
            return await operation();
          } finally {
            if (workStarted !== null && load && !retain) this.#releaseLoadedLedger();
            callbackFinished = performance.now();
            if (timing) {
              timing.prepareMs = (workStarted ?? callbackFinished) - lockedAt;
              if (workStarted !== null) timing.ownerWorkMs = callbackFinished - workStarted;
            }
          }
        });
      } finally {
        entry.finished = performance.now();
        this.#activeEntry = null;
        if (timing) {
          timing.repositoryFinishedAt = entry.finished;
          if (callbackFinished !== null) timing.lockReleaseMs = entry.finished - callbackFinished;
          else timing.lockAcquireMs = entry.finished - entry.started;
        }
      }
    });
    this.#tail = queued;
    this.#tailEntry = entry;
    return queued;
  }

  prepareIndependentRead(timing = null) {
    const reuse = this.#pointReadsReady;
    if (timing) timing.reusedPreparation = reuse;
    return reuse ? Promise.resolve() : this.enqueue(() => null, { load: false, pointRead: true, timing });
  }

  getRecord(identity) {
    return this.#database.getRecord(identity);
  }

  hasPendingProjection() {
    return this.#database.hasPendingProjection();
  }

  turnProjectionStatus(identity) {
    if (this.#terminalProjectionReader) return this.#terminalProjectionReader.read("journal", identity);
    return this.#database.turnProjectionStatus(identity);
  }

  upsertRecords(records, options) {
    return this.applyExternalMutation(() => this.#write(() => this.#database.upsertRecords(records, options)));
  }

  async deleteRecord(identity) {
    const result = await this.#write(() => this.#database.deleteRecords([identity]));
    this.#releaseLoadedLedger();
    this.#loadedRevision = result.revision;
    return result;
  }

  async applyExternalMutation(operation) {
    try {
      const result = await operation();
      this.#loadedRevision = result.revision;
      return result;
    } finally {
      this.#releaseLoadedLedger();
    }
  }

  threadRecords(identities, options) {
    return this.#database.threadRecords(identities, options);
  }

  payload() {
    return this.#database.payload();
  }

  currentRevision() {
    return this.#database.currentRevision();
  }

  accountUsageProjectionVersion() {
    return this.#database.accountUsageProjectionVersion();
  }

  pricingProjectionVersion() {
    return this.#database.pricingProjectionVersion();
  }

  imageBackfillEmptySources() {
    return this.#database.imageBackfillEmptySources();
  }

  saveImageBackfillEmptySources(keys, expectedVersion) {
    return this.#write(() => this.#database.saveImageBackfillEmptySources(keys, expectedVersion));
  }

  imageBackfillVersion() {
    return this.#database.imageBackfillVersion();
  }

  snapshot() {
    return this.#database.snapshot();
  }

  accountCatalog() {
    return typeof this.#database.accountCatalog === "function"
      ? this.#database.accountCatalog()
      : [];
  }

  async replaceProjection(payload, options = {}) {
    const result = await this.#write(() => this.#database.replaceProjection(payload, options));
    this.#loadedRevision = result.revision;
    return result;
  }

  async replaceIndexProjection(html, options = {}) {
    const result = await this.#write(() => this.#database.replaceIndexProjection(html, options));
    if (result.projected) this.#loadedRevision = result.revision;
    return result;
  }

  retireLegacyStorage({
    workLogFile = null,
    backupRoot = path.join(path.dirname(this.#ledgerFile), "migrations"),
    now = new Date(),
  } = {}) {
    const operation = this.#tail.catch(() => {}).then(() => withInterprocessLocks(
      [this.#databaseFile],
      async () => {
        const imported = await this.#write(() => this.#database.importLegacyLedger(this.#ledgerFile));
        const verification = await this.#database.verifyLegacyLedger(this.#ledgerFile);
        if (!verification.verified) {
          const error = new Error(
            `Legacy work-log storage does not match SQLite: ${JSON.stringify({
              reason: verification.reason ?? "mismatch",
              invalid: verification.invalid ?? 0,
              missing: verification.missing?.length ?? 0,
              mismatched: verification.mismatched?.length ?? 0,
              extra: verification.extra?.length ?? 0,
            })}`,
          );
          error.code = "WORK_LOG_LEGACY_VERIFICATION_FAILED";
          error.verification = verification;
          throw error;
        }

        const sources = [...new Set([
          this.#ledgerFile,
          `${this.#ledgerFile}.bak`,
          `${this.#ledgerFile}.delta.jsonl`,
          this.#quarantineFile,
          workLogFile ? path.resolve(workLogFile) : null,
        ].filter(Boolean))];
        const existing = [];
        for (const source of sources) {
          try {
            const info = await stat(source);
            if (info.isFile()) existing.push({ source, size: info.size });
          } catch (error) {
            if (error?.code !== "ENOENT") throw error;
          }
        }

        const timestamp = now.toISOString().replace(/[:.]/gu, "-");
        const backupDirectory = path.join(path.resolve(backupRoot), `sqlite-cutover-${timestamp}`);
        await mkdir(backupDirectory, { recursive: true });
        const archived = [];
        const usedNames = new Set();
        for (const item of existing) {
          const originalName = path.basename(item.source);
          let backupName = originalName;
          for (let suffix = 2; usedNames.has(backupName); suffix += 1) {
            backupName = `${suffix}-${originalName}`;
          }
          usedNames.add(backupName);
          const backupFile = path.join(backupDirectory, backupName);
          await copyFile(item.source, backupFile);
          archived.push({ ...item, backupFile });
        }
        for (const item of existing) await rm(item.source, { force: true });
        return {
          retired: true,
          imported,
          verification,
          backupDirectory,
          archived,
          removed: existing.map((item) => item.source),
        };
      },
    ));
    this.#tail = operation;
    return operation;
  }

  async close() {
    await this.#tail.catch(() => {});
    // Point writes such as saveRecord are accepted outside the repository tail.
    await this.#writes.idle();
    this.#database.close();
    await this.#terminalProjectionReader?.close();
  }
}
