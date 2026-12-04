import { createHash } from "node:crypto";
import { lstat, open, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withInterprocessLocks } from "../process/interprocess-lock.mjs";
import { withRuntimeInstallationLease } from "../filesystem/runtime-installation-custody.mjs";
import { deleteVerifiedLegacySnapshot } from "./windows-delete-verified-entry.mjs";

const OWNER = "work-log-account-legacy-disposition";
const KIND = "storage-retention";
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const bytesDigest = value => createHash("sha256").update(value).digest("hex");
const key = value => path.resolve(value).toLowerCase();
const missing = error => error.code === "ENOENT";
const identity = s => ({ dev: String(s.dev), ino: String(s.ino), birthtimeNs: String(s.birthtimeNs) });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function directory(file) {
  const s = await lstat(file, { bigint: true });
  if (!s.isDirectory() || s.isSymbolicLink() || key(await realpath(file)) !== key(file)) throw Error("legacy-directory-redirected");
  return { path: file, ...identity(s) };
}

async function parents(file) {
  const result = [];
  for (let p = path.dirname(file); ; p = path.dirname(p)) {
    result.push(await directory(p));
    if (p === path.dirname(p)) return result;
  }
}

async function fingerprint(file) {
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) throw Error("legacy-file-unproven");
  const hash = createHash("sha256"), handle = await open(file, "r");
  try {
    if (!same(identity(before), identity(await handle.stat({ bigint: true })))) throw Error("legacy-file-replaced");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await lstat(file, { bigint: true });
    if (!same(identity(before), identity(after)) || before.size !== after.size || before.mtimeNs !== after.mtimeNs
      || before.ctimeNs !== after.ctimeNs || after.nlink !== 1n) throw Error("legacy-file-changed");
    return { path: file, ...identity(after), size: String(after.size), sha256: hash.digest("hex") };
  } finally { await handle.close(); }
}

// Read only a standalone SQLite snapshot: WAL-mode inputs are not opened, so a
// read cannot create WAL/SHM companions. No restore/backfill/checkpoint occurs.
async function inspectAnchor(file) {
  const handle = await open(file, "r"), header = Buffer.alloc(100);
  try { await handle.read(header, 0, header.length, 0); } finally { await handle.close(); }
  if (header.subarray(0, 16).toString() !== "SQLite format 3\0" || header[18] !== 1 || header[19] !== 1) {
    throw Error("legacy-anchor-not-standalone-sqlite");
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON");
    if (db.prepare("PRAGMA integrity_check").all().some(r => r.integrity_check !== "ok")) throw Error("legacy-anchor-integrity");
    const columns = db.prepare("PRAGMA table_info(journal_records)").all().map(r => r.name);
    if (!["provider", "thread_id", "turn_id", "completed_at_ms", "record_json"].every(c => columns.includes(c))) {
      throw Error("legacy-anchor-journal-schema");
    }
    const ledger = db.prepare("SELECT value FROM journal_store_meta WHERE key='ledger_version'").get()?.value;
    if (String(ledger) !== "9") throw Error("legacy-anchor-ledger");
    const schema = db.prepare("SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') ORDER BY type,name").all();
    return { integrity: "ok", ledger: "9", schemaSha256: digest(schema), compatibility: "journal-input-only; production-rollback-not-executed" };
  } finally { db.close(); }
}

export class WorkLogAccountLegacyDisposition {
  constructor({ runtimeRoot, databaseFile, store, readContext,
    deleteEntry = deleteVerifiedLegacySnapshot, beforeDelete = null } = {}) {
    if (!runtimeRoot || !databaseFile || typeof readContext !== "function"
      || ["get", "create", "transition", "activeFor"].some(n => typeof store?.[n] !== "function")) {
      throw TypeError("Legacy disposition requires existing maintenance store and runtime context");
    }
    Object.assign(this, { runtimeRoot: path.resolve(runtimeRoot), databaseFile: path.resolve(databaseFile), store, readContext, deleteEntry, beforeDelete });
    if (key(this.databaseFile) !== key(path.join(this.runtimeRoot, "data", "journal.sqlite"))) throw Error("legacy-canonical-journal-required");
    this.root = path.join(path.dirname(this.databaseFile), "migrations");
  }

  async #context() {
    const state = await this.readContext();
    if (!state?.ready || !state.releaseId || state.isolated || state.busy) throw Error("legacy-runtime-not-ready");
    const pointer = await readFile(path.join(this.runtimeRoot, "current.json"));
    const value = JSON.parse(pointer);
    if (value.current !== state.releaseId) throw Error("legacy-current-context-mismatch");
    const live = await lstat(this.databaseFile, { bigint: true });
    if (!live.isFile() || live.isSymbolicLink()) throw Error("legacy-live-database-unproven");
    return { releaseId: state.releaseId, pointerSha256: bytesDigest(pointer), liveDatabase: identity(live) };
  }

  #legacyReceiptsAbsent(files) {
    const db = new DatabaseSync(this.databaseFile, { readOnly: true });
    try {
      db.exec("PRAGMA query_only=ON");
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_log_account_backup_receipts'").get()) return;
      const names = files.map(file => path.basename(path.dirname(file)));
      if (db.prepare(`SELECT 1 FROM work_log_account_backup_receipts WHERE directory_name IN (${names.map(() => "?").join(",")}) LIMIT 1`).get(...names)) {
        throw Error("legacy-snapshot-now-has-receipt-owner");
      }
    } finally { db.close(); }
  }

  async #file(file) {
    file = path.resolve(file);
    if (path.basename(file) !== path.basename(this.databaseFile) || key(path.dirname(path.dirname(file))) !== key(this.root)
      || !/^work-log-account-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/u.test(path.basename(path.dirname(file)))) {
      throw Error("legacy-exact-snapshot-path-required");
    }
    const ancestry = await parents(file), root = await directory(this.root);
    if (ancestry.some(p => p.dev !== root.dev) || !same(await readdir(path.dirname(file)), [path.basename(file)])) {
      throw Error("legacy-snapshot-scope-changed");
    }
    const bound = await fingerprint(file);
    if (bound.dev !== root.dev) throw Error("legacy-cross-volume");
    return { ...bound, parents: ancestry };
  }

  async preview({ decisionId, intent, targets, keep } = {}) {
    if (typeof decisionId !== "string" || !decisionId.trim() || intent !== "discard-older-rollback-points"
      || !Array.isArray(targets) || !targets.length || !Array.isArray(keep) || keep.length !== 3) {
      throw TypeError("Explicit legacy rollback-loss decision and three kept anchors required");
    }
    if (new Set([...targets, ...keep].map(key)).size !== targets.length + keep.length) throw Error("legacy-duplicate-or-kept-target");
    this.#legacyReceiptsAbsent([...targets, ...keep]);
    const context = await this.#context(), anchors = [], files = [];
    for (const file of keep) {
      const bound = await this.#file(file), sqlite = await inspectAnchor(file);
      if (!same(bound, await this.#file(file))) throw Error("legacy-anchor-changed");
      anchors.push({ ...bound, sqlite });
    }
    for (const file of targets) files.push(await this.#file(file));
    if (new Set([...anchors, ...files].map(f => `${f.dev}:${f.ino}`)).size !== anchors.length + files.length) throw Error("legacy-duplicate-physical-file");
    if (!same(context, await this.#context())) throw Error("legacy-context-changed");
    const plan = { version: 1, owner: OWNER, runtimeRoot: this.runtimeRoot, databaseFile: this.databaseFile,
      decisionId, intent, context, anchors, files, originalMigrationReceipts: "absent-not-adopted" };
    if (Buffer.byteLength(JSON.stringify(plan)) > 64 * 1024) throw Error("legacy-disposition-budget");
    return { plan, sha256: digest(plan) };
  }

  async #guard(plan, target) {
    if (!same(plan.context, await this.#context())) throw Error("legacy-context-changed");
    this.#legacyReceiptsAbsent([...plan.files, ...plan.anchors].map(f => f.path));
    for (const anchor of plan.anchors) {
      const { sqlite, ...bound } = anchor;
      if (!same(bound, await this.#file(anchor.path))) throw Error("legacy-kept-anchor-changed");
    }
    if (!same(target, await this.#file(target.path))) throw Error("legacy-target-changed");
  }

  async retire({ plan, sha256, decisionReceipt } = {}) {
    if (!plan || digest(plan) !== sha256 || plan.owner !== OWNER || plan.version !== 1
      || plan.intent !== "discard-older-rollback-points" || !decisionReceipt?.requestId
      || !/^[a-f0-9]{64}$/u.test(decisionReceipt.textSha256 ?? "")
      || key(plan.databaseFile) !== key(this.databaseFile) || key(plan.runtimeRoot) !== key(this.runtimeRoot)
      || !Array.isArray(plan.anchors) || plan.anchors.length !== 3 || !Array.isArray(plan.files) || !plan.files.length
      || new Set([...plan.anchors, ...plan.files].map(f => key(f.path))).size !== plan.anchors.length + plan.files.length) {
      throw Error("legacy-exact-disposition-required");
    }
    // These are the existing installation and backfill/database resources.
    return withRuntimeInstallationLease(this.runtimeRoot, installation => withInterprocessLocks([this.databaseFile], async lease => {
      const outcomes = [];
      // The same immutable bytes are hash-pinned again by native open handles
      // at each effect. This checks the SQLite interpretation once per call.
      for (const anchor of plan.anchors) {
        if (!same(anchor.sqlite, await inspectAnchor(anchor.path))) throw Error("legacy-anchor-schema-changed");
      }
      for (const target of plan.files) {
        const threadId = `${OWNER}:${digest(key(target.path))}`;
        const operationId = `${OWNER}:${digest([plan.decisionId, key(target.path)])}`;
        let child = this.store.get(operationId), active = this.store.activeFor({ kind: KIND, streamId: "agent-hub-runtime", threadId });
        if (active && active.operationId !== operationId) throw Error("legacy-original-still-unresolved");
        if (child) {
          if (child.metadata?.planSha256 !== sha256 || !same(child.metadata.decisionReceipt, decisionReceipt)) throw Error("legacy-original-binding-changed");
          if (child.metadata.intent || child.outcome === "unknown") return { status: "unknown", operationId, outcomes };
          if (child.status === "succeeded") {
            if (await lstat(target.path).then(() => true, e => { if (missing(e)) return false; throw e; })) throw Error("legacy-completed-path-restored");
            outcomes.push({ operationId, status: "already-removed" }); continue;
          }
        }
        await installation.assertOwned(); await lease.assertOwned();
        if (!same(plan.context, await this.#context())) throw Error("legacy-context-changed");
        child ??= await this.store.checkpointCreate({ operationId, kind: KIND, streamId: "agent-hub-runtime", threadId,
          metadata: { owner: OWNER, planSha256: sha256, decisionId: plan.decisionId, decisionReceipt,
            intentionalOlderRollbackLoss: true, originalMigrationReceipts: "absent-not-adopted", target, anchors: plan.anchors } });
        const save = async patch => {
          const result = await this.store.checkpointTransition(operationId, patch, { expectedRevision: child.revision });
          if (!result.applied) throw Error("legacy-original-cas"); child = result.operation;
        };
        await this.beforeDelete?.({ target, operationId });
        const guardStarted = performance.now();
        await installation.assertOwned(); await lease.assertOwned(); await this.#guard(plan, target);
        const guardMs = performance.now() - guardStarted;
        await save({ status: "running", phase: "pruning", metadata: { intent: { path: target.path, sha256: target.sha256 } } });
        const nativeStarted = performance.now();
        try {
          await this.deleteEntry(target.path, target, plan.anchors);
          if (await lstat(target.path).then(() => true, e => { if (missing(e)) return false; throw e; })) throw Error("legacy-target-still-present");
          await installation.assertOwned(); await lease.assertOwned();
          await save({ status: "succeeded", phase: "complete", outcome: "removed", metadata: { intent: null,
            timings: { guardMs, nativeAndJoinMs: performance.now() - nativeStarted }, result: { status: "removed", logicalBytes: Number(target.size) } } });
          outcomes.push({ operationId, status: "removed", logicalBytes: Number(target.size) });
        } catch (error) {
          // Even a lost native reply cannot create another deletion. Preserve
          // the admitted intent on the same canonical maintenance original.
          try {
            await installation.assertOwned(); await lease.assertOwned();
            await save({ status: "reconciling", phase: "reconciling", outcome: "unknown", metadata: {
              timings: { guardMs, nativeAndJoinMs: performance.now() - nativeStarted }, result: { status: "unknown" } } });
          } catch (settlementError) { throw new AggregateError([error, settlementError], "Legacy deletion and durable settlement failed", { cause: error }); }
          return { status: "unknown", operationId, outcomes };
        }
      }
      return { status: "removed", outcomes };
    }));
  }
}
