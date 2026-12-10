import { runtimeWorkerMemorySnapshot } from "./runtime-worker-memory.mjs";
import { monitorEventLoopDelay } from "node:perf_hooks";

const CAPABILITY_STATES = new Set(["pending", "ready", "degraded", "failed", "disabled"]);
const OPERATION_STATES = new Set(["pending", "running", "completed", "failed", "skipped"]);

function capabilityName(value) {
  const name = String(value ?? "").trim();
  if (!name) throw new TypeError("runtime health capability name is required");
  return name;
}

function capabilityState(value) {
  const state = String(value ?? "").trim().toLowerCase();
  if (!CAPABILITY_STATES.has(state)) throw new TypeError(`unsupported runtime health state: ${value}`);
  return state;
}

function operationId(value) {
  const id = String(value ?? "").trim();
  if (!id) throw new TypeError("runtime health operation id is required");
  return id;
}

function operationState(value) {
  const state = String(value ?? "pending").trim().toLowerCase();
  if (!OPERATION_STATES.has(state)) throw new TypeError(`unsupported runtime operation state: ${value}`);
  return state;
}

function capabilitySnapshot(capability) {
  return {
    name: capability.name,
    critical: capability.critical,
    state: capability.state,
    ...(["degraded", "failed"].includes(capability.state) && capability.error
      ? { error: capability.error }
      : {}),
  };
}

function operationSnapshot(operation) {
  return {
    id: operation.id,
    label: operation.label,
    state: operation.state,
    ...(operation.background ? { background: true } : {}),
    ...(operation.startedAtMs ? { startedAtMs: operation.startedAtMs } : {}),
    ...(operation.completedAtMs ? { completedAtMs: operation.completedAtMs } : {}),
    ...(operation.state === "failed" && operation.error ? { error: operation.error } : {}),
  };
}

export class RuntimeHealth {
  #capabilities = new Map();
  #now;
  #phase = "starting";
  #startup = null;
  #diagnosticSources = new Map();
  #eventLoopDelay = null;

  constructor({ now = Date.now } = {}) {
    this.#now = typeof now === "function" ? now : Date.now;
  }

  setDiagnosticSource(name, source) {
    const normalizedName = capabilityName(name);
    if (source == null) {
      this.#diagnosticSources.delete(normalizedName);
      return this;
    }
    if (typeof source !== "function") throw new TypeError("runtime diagnostic source must be a function");
    this.#diagnosticSources.set(normalizedName, source);
    if (!this.#eventLoopDelay) {
      this.#eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
      this.#eventLoopDelay.enable();
    }
    return this;
  }

  readDiagnostic(name) {
    try {
      return this.#diagnosticSources.get(name)?.();
    } catch (error) {
      return { error: String(error?.message ?? error) };
    }
  }

  begin({ operations = [], operationId: originalId, startedAtMs = this.#now() } = {}) {
    this.#capabilities.clear();
    this.#phase = "starting";
    startedAtMs = Number(startedAtMs);
    const normalized = operations.map((entry) => {
      const id = operationId(entry?.id);
      const label = String(entry?.label ?? "").trim();
      if (!label) throw new TypeError(`runtime health operation label is required: ${id}`);
      const state = operationState(entry?.state);
      const settled = ["completed", "failed", "skipped"].includes(state);
      return {
        id,
        label,
        state,
        background: entry.background === true,
        startedAtMs: state === "pending" ? 0 : startedAtMs,
        completedAtMs: settled ? startedAtMs : 0,
        error: state === "failed" ? String(entry?.error ?? "").trim() : "",
      };
    });
    if (new Set(normalized.map((entry) => entry.id)).size !== normalized.length) {
      throw new TypeError("runtime health operation ids must be unique");
    }
    this.#startup = normalized.length ? {
      startedAtMs,
      operationId: originalId,
      completedAtMs: 0,
      operations: new Map(normalized.map((entry) => [entry.id, entry])),
    } : null;
    return this;
  }

  isOperationRunning(id) {
    return this.#phase === "starting" && this.#startup?.operations.get(id)?.state === "running";
  }

  #operation(id) {
    const normalizedId = operationId(id);
    const operation = this.#startup?.operations.get(normalizedId);
    if (!operation) throw new TypeError(`unknown runtime health operation: ${normalizedId}`);
    return operation;
  }

  startOperation(id, { background = false } = {}) {
    const operation = this.#operation(id);
    const running = [...this.#startup.operations.values()]
      .find((entry) => entry.state === "running" && !entry.background && entry.id !== operation.id);
    if (running && !background) throw new Error(`runtime health operation already running: ${running.id}`);
    if (!["pending", "running"].includes(operation.state)) {
      throw new Error(`runtime health operation cannot start from ${operation.state}: ${operation.id}`);
    }
    operation.state = "running";
    operation.background = background;
    operation.startedAtMs ||= Number(this.#now());
    operation.completedAtMs = 0;
    operation.error = "";
    return this;
  }

  completeOperation(id) {
    const operation = this.#operation(id);
    if (!["pending", "running"].includes(operation.state)) {
      throw new Error(`runtime health operation cannot complete from ${operation.state}: ${operation.id}`);
    }
    operation.state = "completed";
    operation.startedAtMs ||= Number(this.#now());
    operation.completedAtMs = Number(this.#now());
    operation.error = "";
    return this;
  }

  retryOperation(id, { background = false } = {}) {
    const operation = this.#operation(id);
    if (!["failed", "skipped"].includes(operation.state)) {
      throw new Error(`runtime health operation cannot retry from ${operation.state}: ${operation.id}`);
    }
    if (!background && [...this.#startup.operations.values()].some((entry) => entry.state === "running" && !entry.background)) {
      throw new Error("runtime health operation is already running");
    }
    operation.state = "pending";
    operation.startedAtMs = 0;
    if (!background) {
      this.#phase = "starting";
      this.#startup.completedAtMs = 0;
    }
    return this.startOperation(id, { background });
  }

  failOperation(id, error = "") {
    const operation = this.#operation(id);
    if (!["pending", "running"].includes(operation.state)) {
      throw new Error(`runtime health operation cannot fail from ${operation.state}: ${operation.id}`);
    }
    operation.state = "failed";
    operation.startedAtMs ||= Number(this.#now());
    operation.completedAtMs = Number(this.#now());
    operation.error = String(error?.message ?? error ?? "").trim();
    return this;
  }

  skipOperation(id) {
    const operation = this.#operation(id);
    if (!["pending", "running"].includes(operation.state)) {
      throw new Error(`runtime health operation cannot skip from ${operation.state}: ${operation.id}`);
    }
    operation.state = "skipped";
    operation.startedAtMs = Number(this.#now());
    operation.completedAtMs = Number(this.#now());
    operation.error = "";
    return this;
  }

  setCapability(name, {
    critical = false,
    state = "pending",
    error = "",
  } = {}) {
    const normalizedName = capabilityName(name);
    const normalizedState = capabilityState(state);
    this.#capabilities.set(normalizedName, {
      name: normalizedName,
      critical: critical === true,
      state: normalizedState,
      error: ["degraded", "failed"].includes(normalizedState) ? String(error ?? "").trim() : "",
    });
    return this;
  }

  complete() {
    this.#phase = "complete";
    if (this.#startup) this.#startup.completedAtMs = Number(this.#now());
    return this;
  }

  entryStarting() {
    return this.#phase === "starting" && this.#startup !== null;
  }

  entryReady() {
    return this.#phase === "complete"
      && [...this.#capabilities.values()].every(item => !item.critical || item.state === "ready" || item.state === "disabled");
  }

  snapshot() {
    const capabilities = [...this.#capabilities.values()].map(capabilitySnapshot);
    const impaired = capabilities.filter((capability) => ["degraded", "failed"].includes(capability.state));
    const ready = this.entryReady();
    const degraded = impaired.length > 0;
    const diagnostics = {};
    for (const name of this.#diagnosticSources.keys()) {
      diagnostics[name] = this.readDiagnostic(name);
    }
    const workerMemory = runtimeWorkerMemorySnapshot();
    if (this.#diagnosticSources.size || Object.keys(workerMemory).length) {
      const memory = process.memoryUsage();
      const cpu = process.cpuUsage();
      const mainCpu = process.threadCpuUsage?.();
      diagnostics.process = {
        cpuUserUs: cpu.user, cpuSystemUs: cpu.system,
        ...(mainCpu ? { mainCpuUserUs: mainCpu.user, mainCpuSystemUs: mainCpu.system } : {}),
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        externalBytes: memory.external,
        ...(this.#eventLoopDelay ? {
          eventLoopDelayP95Ms: Number(this.#eventLoopDelay.percentile(95)) / 1e6,
          eventLoopDelayMaxMs: Number(this.#eventLoopDelay.max) / 1e6,
        } : {}),
      };
    }
    if (Object.keys(workerMemory).length) diagnostics.workerMemory = workerMemory;
    return {
      live: true,
      ready,
      degraded,
      status: ready ? (degraded ? "degraded" : "ready") : (degraded ? "unready" : "starting"),
      capabilities,
      ...(this.#diagnosticSources.size || Object.keys(workerMemory).length ? { diagnostics } : {}),
      ...(this.#startup ? {
        startup: {
          startedAtMs: this.#startup.startedAtMs,
          ...(this.#startup.operationId ? { operationId: this.#startup.operationId } : {}),
          ...(this.#startup.completedAtMs ? { completedAtMs: this.#startup.completedAtMs } : {}),
          operations: [...this.#startup.operations.values()].map(operationSnapshot),
        },
      } : {}),
    };
  }
}

export function createRuntimeHealth(options) {
  return new RuntimeHealth(options);
}

export const agentHubRuntimeHealth = createRuntimeHealth();
