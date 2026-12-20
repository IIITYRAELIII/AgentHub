import { randomUUID } from "node:crypto";
import { providerRunTerminalStatusSupported } from "../domain/provider-run-terminal.mjs";
import { providerThreadKey } from "../domain/workspace-stream-identity.mjs";

function activeCatalogTurn(entry) {
  return Boolean(entry.turnId && (entry.running || entry.activityUnknown));
}

function sameCatalogTurn(entry, turn) {
  return entry.provider === turn.provider && entry.threadId === turn.threadId && entry.turnId === turn.turnId;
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
  #builtInvalidationRevision = -1;
  #terminalWrites = 0;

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

  invalidate() {
    this.#invalidationRevision += 1;
    this.#refreshedAt = 0;
  }

  applyCommittedTerminal(terminal) {
    if (!providerRunTerminalStatusSupported(terminal?.status) || !terminal.threadId || !terminal.turnId
      || !Number.isSafeInteger(terminal.terminalRevision) || terminal.terminalRevision < 1) return;
    this.#terminalWrites += 1;
    let changed = false;
    for (const [index, entry] of this.#entries.entries()) {
      if (!sameCatalogTurn(entry, terminal) || entry.catalogTerminal?.revision >= terminal.terminalRevision) continue;
      this.#entries[index] = applyTerminalRevision(entry, terminal.terminalRevision);
      changed = true;
    }
    if (changed) this.#revision += 1;
  }

  async #prepareTerminalActivity(entries, context) {
    if (!this.readTerminalRevisions) return entries;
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
    if (unknown.length) {
      const revisions = await this.readTerminalRevisions(unknown);
      context.catalogTerminalReads = (context.catalogTerminalReads ?? 0) + unknown.length;
      for (const [position, { index }] of unknown.entries()) {
        checked[index] = applyTerminalRevision(checked[index], revisions[position]);
      }
    }
    return checked;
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
    const context = { traceCommandId: this.commandTrace ? `task-catalog:${randomUUID()}` : "" };
    const operation = Promise.resolve()
      .then(() => this.build(context))
      .then(async (built) => {
        if (!Array.isArray(built)) throw new TypeError("task catalog builder must return an array");
        // An invalidated build cannot overwrite a newer acknowledged local change.
        if (buildInvalidationRevision !== this.#invalidationRevision) return this.#entries;
        let next;
        for (;;) {
          const terminalWrites = this.#terminalWrites;
          next = await this.#prepareTerminalActivity(built, context);
          if (buildInvalidationRevision !== this.#invalidationRevision) return this.#entries;
          // Publish only a view that includes terminal evidence committed during a catalog build.
          if (terminalWrites === this.#terminalWrites) break;
        }
        // Preserve the array identity used by already constructed controllers.
        this.#entries.splice(0, this.#entries.length, ...next);
        this.#builtInvalidationRevision = buildInvalidationRevision;
        this.#refreshedAt = buildInvalidationRevision === this.#invalidationRevision
          ? this.now()
          : 0;
        this.#revision += 1;
        this.commandTrace?.recordBestEffort?.({
          commandId: context.traceCommandId, stage: "task-catalog-published", transport: "server-runtime",
          outcome: "succeeded", metadata: { entryCount: next.length, revision: this.#revision, terminalReads: context.catalogTerminalReads ?? 0 },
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
