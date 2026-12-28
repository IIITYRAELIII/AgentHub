import { randomUUID } from "node:crypto";
import { taskRunIsActive } from "../domain/task-runs.mjs";
import { providerRunTerminalStatusSupported } from "../domain/provider-run-terminal.mjs";
import { providerThreadKey } from "../domain/workspace-stream-identity.mjs";

function activeCatalogTurn(entry) {
  return Boolean(entry.turnId && (entry.running || entry.activityUnknown));
}

function sameCatalogTurn(entry, turn) {
  return entry.provider === turn.provider && entry.threadId === turn.threadId && entry.turnId === turn.turnId;
}

function catalogTurnKey({ provider, threadId, turnId }) {
  return JSON.stringify([provider, threadId, turnId]);
}

function applyTerminalRevision(entry, terminalRevision) {
  return {
    ...entry,
    catalogTerminal: terminalRevision == null ? null : {
      provider: entry.provider, threadId: entry.threadId, turnId: entry.turnId, revision: terminalRevision,
    },
    ...(terminalRevision == null ? {} : { running: false, activityUnknown: false }),
  };
}

export class TaskCatalogService {
  #entries;
  #refreshedAt = 0;
  #refreshInFlight = null;
  #revision = 0;
  #invalidationRevision = 0;
  #invalidationCause = null;
  #builtInvalidationRevision = -1;
  #pendingTerminalReads = null;

  constructor({ initialEntries = [], cacheMs = 0, build, onPublished = () => {}, commandTrace = null, readTerminalRevisions = null,
    now = () => Date.now() } = {}) {
    if (!Array.isArray(initialEntries)) throw new TypeError("initialEntries must be an array");
    if (typeof build !== "function") throw new TypeError("build is required");
    this.#entries = [...initialEntries];
    this.cacheMs = Math.max(0, Number(cacheMs) || 0);
    this.build = build;
    this.readTerminalRevisions = readTerminalRevisions;
    this.onPublished = onPublished;
    this.commandTrace = commandTrace;
    this.now = now;
  }

  get entries() { return this.#entries; }
  get refreshedAt() { return this.#refreshedAt; }
  get revision() { return this.#revision; }
  get snapshotRevision() { return `${this.#revision}:${this.#invalidationRevision}`; }
  get refreshing() { return this.#refreshInFlight !== null; }
  get stale() {
    return !this.#entries.length || this.now() - this.#refreshedAt >= this.cacheMs;
  }

  invalidate(cause = "external") {
    this.#invalidationCause = cause;
    this.#invalidationRevision += 1;
    this.#refreshedAt = 0;
  }

  applyRunActivity(run, change = {}) {
    // Match mergeTaskCatalog's clock without extending the provider cache
    // deadline. A concurrent build must still be invalidated and retried.
    const missed = cause => {
      change.cause = cause;
      return false;
    };
    if (this.refreshing) return missed("building");
    if (!run.turnId) return missed("missing-turn");
    if (!taskRunIsActive(run) || run.observer) return missed("not-managed");
    const lastActivityAtMs = Date.parse(run.lastMeaningfulProgressAt ?? run.startedAt ?? "");
    if (!lastActivityAtMs) return missed("missing-progress");
    const index = this.#entries.findIndex(entry => sameCatalogTurn(entry, run));
    const entry = this.#entries[index];
    if (!entry) return missed("turn-not-in-catalog");
    if (!entry.running || entry.catalogTerminal) return missed("inactive");
    // The durable projection can retain activityUnknown even after mergeTaskCatalog
    // overlays the exact live run. Advance its clock without changing that evidence.
    if (entry.activityUnknown && run.activityUnknown) return missed("unknown-activity");
    if (entry.lastActivityAtMs !== lastActivityAtMs) {
      this.#entries[index] = { ...entry, lastActivityAtMs };
      this.#revision += 1;
    }
    return true;
  }

  applyCommittedTerminal(terminal) {
    if (!providerRunTerminalStatusSupported(terminal?.status) || !terminal.threadId || !terminal.turnId
      || !Number.isSafeInteger(terminal.terminalRevision) || terminal.terminalRevision < 1) return;
    const pending = this.#pendingTerminalReads?.get(catalogTurnKey(terminal));
    if (pending && terminal.terminalRevision > pending.committedRevision) {
      pending.committedRevision = terminal.terminalRevision;
    }
    let changed = false;
    for (const [index, entry] of this.#entries.entries()) {
      if (!sameCatalogTurn(entry, terminal) || entry.catalogTerminal?.revision >= terminal.terminalRevision) continue;
      this.#entries[index] = applyTerminalRevision(entry, terminal.terminalRevision);
      changed = true;
    }
    if (changed) this.#revision += 1;
  }

  #prepareTerminalActivity(entries) {
    if (!this.readTerminalRevisions) return { checked: entries, unknown: [] };
    const previous = new Map(this.#entries.filter(entry => entry.catalogTerminal !== undefined)
      .map(entry => [providerThreadKey(entry), entry]));
    const checked = entries.map((entry) => {
      if (!activeCatalogTurn(entry)) return entry;
      const prior = previous.get(providerThreadKey(entry));
      return prior && sameCatalogTurn(entry, prior) && prior.catalogTerminal !== undefined
        ? applyTerminalRevision(entry, prior.catalogTerminal?.revision ?? null) : entry;
    });
    const unknown = checked.flatMap((entry, index) => activeCatalogTurn(entry) && entry.catalogTerminal === undefined
      ? [{ index, provider: entry.provider, threadId: entry.threadId, turnId: entry.turnId }] : []);
    return { checked, unknown };
  }

  async refresh({ force = false } = {}) {
    if (!force && !this.stale) {
      return this.#entries;
    }
    if (this.#refreshInFlight) {
      await this.#refreshInFlight;
      if (this.#builtInvalidationRevision < this.#invalidationRevision) {
        return this.refresh({ force: true });
      }
      return this.#entries;
    }
    const buildInvalidationRevision = this.#invalidationRevision;
    const refreshCause = this.#invalidationCause ?? (force ? "forced" : this.#entries.length ? "expired" : "empty");
    const context = { traceCommandId: this.commandTrace ? `task-catalog:${randomUUID()}` : "" };
    const operation = Promise.resolve()
      .then(() => this.build(context))
      .then(async (built) => {
        if (!Array.isArray(built)) throw new TypeError("task catalog builder must return an array");
        // An invalidated build cannot overwrite a newer acknowledged local change.
        if (buildInvalidationRevision !== this.#invalidationRevision) return this.#entries;
        const { checked: next, unknown } = this.#prepareTerminalActivity(built);
        if (unknown.length) {
          // A commit can reach this build after the SQLite reader has taken its snapshot.
          // Keep the exact active candidates, including those reusing earlier read evidence.
          const pending = new Map();
          for (const [index, entry] of built.entries()) {
            if (!activeCatalogTurn(entry)) continue;
            const key = catalogTurnKey(entry);
            if (!pending.has(key)) pending.set(key, { indexes: [], committedRevision: 0 });
            pending.get(key).indexes.push(index);
          }
          this.#pendingTerminalReads = pending;
          let revisions;
          try {
            revisions = await this.readTerminalRevisions(unknown);
          } finally {
            this.#pendingTerminalReads = null;
          }
          if (buildInvalidationRevision !== this.#invalidationRevision) return this.#entries;
          context.catalogTerminalReads = unknown.length;
          for (const [position, { index }] of unknown.entries()) {
            next[index] = applyTerminalRevision(next[index], revisions[position]);
          }
          for (const { indexes, committedRevision } of pending.values()) {
            if (!committedRevision) continue;
            for (const index of indexes) {
              if ((next[index].catalogTerminal?.revision ?? 0) < committedRevision) {
                next[index] = applyTerminalRevision(next[index], committedRevision);
              }
            }
          }
        }
        // Preserve the array identity used by already constructed controllers.
        this.#entries.splice(0, this.#entries.length, ...next);
        this.#builtInvalidationRevision = buildInvalidationRevision;
        this.#invalidationCause = null;
        this.#refreshedAt = buildInvalidationRevision === this.#invalidationRevision
          ? this.now()
          : 0;
        this.#revision += 1;
        this.commandTrace?.recordBestEffort?.({
          commandId: context.traceCommandId, stage: "task-catalog-published", transport: "server-runtime",
          outcome: "succeeded", metadata: { entryCount: next.length, revision: this.#revision,
            terminalReads: context.catalogTerminalReads ?? 0, refreshCause, forced: force },
        });
        this.onPublished(this.#entries, context);
        return this.#entries;
      });
    this.#refreshInFlight = operation;
    try {
      await operation;
    } finally {
      if (this.#refreshInFlight === operation) this.#refreshInFlight = null;
    }
    if (this.#builtInvalidationRevision < this.#invalidationRevision) {
      return this.refresh({ force: true });
    }
    return this.#entries;
  }
}
