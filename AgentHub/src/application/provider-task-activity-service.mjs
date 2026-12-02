import { TASK_EXECUTION_OWNERS } from "../domain/task-execution-owner.mjs";

const DEFERRED_ACTIVITY_TIMEOUT_MS = 5_000;
const ROLLOUT_PAUSE_REASONS = Object.freeze({
  missing: "codex-rollout-missing",
  invalid: "codex-rollout-corrupt",
  "thread-mismatch": "codex-rollout-mismatch",
  "decoder-unavailable": "codex-rollout-decoder-unavailable",
});

function codexArchiveMetadataFailure(error, threadId) {
  const message = String(error?.message ?? "");
  return Number(error?.code) === -32603 && message.startsWith("failed to read thread:")
    && message.includes("failed to read session metadata ") && message.includes(threadId + ".jsonl:")
    && /(?:Unknown frame descriptor|Src size is incorrect|Restored data doesn't match checksum|Corrupted block detected)$/iu.test(message);
}

function withinAdmissionDeadline(operation, deadline) {
  const remainingMs = deadline - performance.now();
  const timeoutError = () => Object.assign(new Error("Deferred activity read timed out"), {
    code: "ERR_DEFERRED_ACTIVITY_TIMEOUT",
  });
  if (remainingMs <= 0) return Promise.reject(timeoutError());
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timeoutError()), remainingMs);
  });
  return Promise.race([Promise.resolve().then(operation), timeout]).then((value) => {
    if (performance.now() > deadline) throw timeoutError();
    return value;
  }).finally(() => clearTimeout(timer));
}

export class ProviderTaskActivityService {
  constructor({
    knownCodexRolloutPath,
    codexRunning,
    codexPid,
    ensureCodex,
    readCodexThread,
    capturedCodexExecutionOwner,
    isRetiredCodexTurn = () => false,
    claudeTaskSnapshots,
    claudeRuntimeState,
    readRolloutActivity,
    readAdmissionRolloutActivity = null,
    selectActiveTurnId,
    resolveActivity,
  }) {
    this.knownCodexRolloutPath = knownCodexRolloutPath;
    this.codexRunning = codexRunning;
    this.codexPid = codexPid;
    this.ensureCodex = ensureCodex;
    this.readCodexThread = readCodexThread;
    this.capturedCodexExecutionOwner = capturedCodexExecutionOwner;
    this.isRetiredCodexTurn = isRetiredCodexTurn;
    this.claudeTaskSnapshots = claudeTaskSnapshots;
    this.claudeRuntimeState = typeof claudeRuntimeState === "function"
      ? claudeRuntimeState
      : async () => ({ known: false, hasLiveProcess: true });
    this.readRolloutActivity = readRolloutActivity;
    this.readAdmissionRolloutActivity = readAdmissionRolloutActivity;
    this.selectActiveTurnId = selectActiveTurnId;
    this.resolveActivity = resolveActivity;
  }

  async readCodex(target, { forceFresh = false, admissionTrace = null } = {}) {
    const admission = !forceFresh && admissionTrace && this.readAdmissionRolloutActivity;
    const deadline = performance.now() + DEFERRED_ACTIVITY_TIMEOUT_MS;
    const step = (stage, operation, metadata) => admission
      ? admissionTrace(stage, () => withinAdmissionDeadline(operation, deadline), metadata)
      : operation();
    let rolloutPath = await step("deferred-rollout-path", () => this.knownCodexRolloutPath(target.threadId));
    let threadStatus = null;
    let sourceIssue = null;
    let threadMismatch = false;
    const discover = async () => {
      if (!this.codexRunning()) await step("deferred-provider-ready", () => this.ensureCodex());
      let result;
      sourceIssue = null;
      try {
        result = await step("deferred-thread-read", () => this.readCodexThread(target.threadId, {
          fresh: true,
          includeTurns: false,
          ...(admission ? { priority: "interactive" } : {}),
        }));
      } catch (error) {
        // An invalid compressed header can prevent Codex from returning the path at all.
        if (!admission || !codexArchiveMetadataFailure(error, target.threadId)) throw error;
        rolloutPath = "";
        sourceIssue = "invalid";
        return;
      }
      rolloutPath = String(result.thread?.path ?? "").trim();
      threadStatus = result.thread?.status;
      threadMismatch = Boolean(result.thread?.id && result.thread.id !== target.threadId);
      if (threadMismatch) {
        rolloutPath = "";
        threadStatus = null;
      }
    };
    let discovered = !rolloutPath || forceFresh;
    if (discovered) await discover();
    const unknown = { state: "unknown", executionOwner: TASK_EXECUTION_OWNERS.EXTERNAL };
    if (threadMismatch) return unknown;
    const readAdmission = (path) => path
      ? step("deferred-rollout-read", () => this.readAdmissionRolloutActivity(path, target.threadId, performance.timeOrigin + deadline), (observation) => ({
        queueWaitMs: observation?.timing?.queueWaitMs,
        readMs: observation?.timing?.readMs,
        readBytes: observation?.activity?.scanBytes,
        sourceKind: observation?.activity?.sourceKind,
        sourceIssue: observation?.activity?.sourceIssue,
      })).then((observation) => observation.activity)
      : { sourceUnavailable: true, sourceIssue };
    const readActivity = path => admission ? readAdmission(path) : this.readRolloutActivity(path);
    let activity = await readActivity(rolloutPath);
    const active = { ...unknown, state: "active" };
    const retiredRollout = (plain) => plain.running && plain.activeTurnIds?.length > 0
      && plain.activeTurnIds.every(id => this.isRetiredCodexTurn(target.threadId, id));
    const initiallyRetired = retiredRollout(activity);
    if (!discovered && initiallyRetired) {
      const previousPath = rolloutPath;
      await discover();
      discovered = true;
      if (!rolloutPath || !threadStatus) return unknown;
      if (previousPath !== rolloutPath) {
        activity = await readActivity(rolloutPath);
        if (!admission && activity.sourceUnavailable) return unknown;
      }
    }
    const resolveRetiredRollout = async (path, plain) => {
      if (!path || !threadStatus) return unknown;
      const owner = await step("deferred-runtime-owner", () => this.resolveActivity({ threadStatus }, {
        rolloutPath: path, agentHubPid: this.codexPid(), forceFresh: true,
      }), result => ({
        activityState: result.state, executionOwner: result.executionOwner,
        reason: "retired-local-turn", turnId: plain.activeTurnIds?.at(-1),
      }));
      if (owner.state !== "inactive") return owner;
      // A new turn can start on the same path while thread/read and the
      // native owner probe are in flight. Inspect the file after both.
      const current = this.readAdmissionRolloutActivity
        ? await readAdmission(path)
        : await this.readRolloutActivity(path, { activityOnly: true });
      if (current.sourceUnavailable || current.sourceKind === "compressed" || typeof current.running !== "boolean") return unknown;
      return current.running && !retiredRollout(current) ? active : owner;
    };
    const resolveMaterializedRollout = (plain) => {
      if (retiredRollout(plain)) return resolveRetiredRollout(plain.rolloutPath ?? rolloutPath, plain);
      if (threadStatus?.type === "active" || plain.running) return active;
      if (!["idle", "notLoaded"].includes(threadStatus?.type)) return unknown;
      return step("deferred-runtime-owner", () => this.resolveActivity({ threadStatus, activity: plain }, {
        rolloutPath: plain.rolloutPath ?? rolloutPath, agentHubPid: this.codexPid(), forceFresh: true,
      }), (result) => ({ activityState: result.state }));
    };
    // Discovery can replace a compressed spelling with a newly materialized plain path.
    const observedArchive = activity.sourceKind === "compressed" || /\.jsonl\.zst$/iu.test(rolloutPath);
    if (admission && (activity.sourceUnavailable || observedArchive) && !discovered) {
      const previousPath = rolloutPath;
      await discover();
      if (rolloutPath !== previousPath) activity = await readAdmission(rolloutPath);
    }
    if (admission && observedArchive && activity.sourceKind === "plain" && !activity.sourceUnavailable) {
      return resolveMaterializedRollout(activity);
    }
    if (admission && (activity.sourceUnavailable || activity.sourceKind === "compressed")) {
      if (threadStatus?.type === "active") return active;
      if (activity.sourceUnavailable) {
        const waitReason = ROLLOUT_PAUSE_REASONS[activity.sourceIssue];
        return waitReason ? { ...unknown, waitReason } : unknown;
      }
      if (!["idle", "notLoaded"].includes(threadStatus?.type)) return unknown;
      const state = await step("deferred-runtime-owner", async () => {
        // The compressed file describes history; check the live owner of both paths.
        const owners = await Promise.all([activity.rolloutPath, activity.archivePath].map((path) => (
          this.resolveActivity({ threadStatus }, { rolloutPath: path, agentHubPid: this.codexPid(), forceFresh: true })
        )));
        return owners.find((owner) => owner.state === "active")
          ?? (owners.every((owner) => owner.state === "inactive") ? { state: "inactive", executionOwner: null } : unknown);
      }, (result) => ({ activityState: result.state }));
      if (state.state !== "inactive") return state;
      const current = await readAdmission(rolloutPath);
      // An external resume may have materialized the plain file during the probes.
      if (current.sourceKind === "compressed" && current.sourceGeneration === activity.sourceGeneration) return state;
      if (current.sourceUnavailable || current.sourceKind !== "plain") return unknown;
      const previousPath = rolloutPath;
      await discover();
      if (threadStatus?.type === "active") return active;
      const plain = rolloutPath === previousPath ? current : await readAdmission(rolloutPath);
      return !plain.sourceUnavailable && plain.sourceKind === "plain" ? resolveMaterializedRollout(plain) : unknown;
    }
    if (retiredRollout(activity) || (initiallyRetired && !activity.running)) {
      return resolveRetiredRollout(rolloutPath, activity);
    }
    const activeTurnId = this.selectActiveTurnId(activity);
    return step("deferred-runtime-owner", () => this.resolveActivity({ threadStatus, activity }, {
      turnId: activeTurnId,
      rolloutPath,
      agentHubPid: this.codexPid(),
      capturedOwner: this.capturedCodexExecutionOwner(target.threadId, activeTurnId),
      forceFresh,
    }), (result) => ({ activityState: result.state }));
  }

  async readClaude(target) {
    const {
      forceFresh = false,
      notBeforeMs = 0,
    } = arguments[1] ?? {};
    const snapshot = await this.claudeTaskSnapshots.read(target.threadId);
    if (!forceFresh && !snapshot?.activityUnknown) {
      return {
        state: snapshot?.active ? "active" : "inactive",
        executionOwner: TASK_EXECUTION_OWNERS.EXTERNAL,
      };
    }
    const runtime = await this.claudeRuntimeState({
      ...snapshot,
      sessionId: target.threadId,
    }, { forceFresh, notBeforeMs });
    return {
      state: runtime?.known
        ? runtime.hasLiveProcess ? "active" : "inactive"
        : "unknown",
      executionOwner: TASK_EXECUTION_OWNERS.EXTERNAL,
      processEvidence: {
        complete: runtime?.complete === true,
        generation: runtime?.generation ?? null,
        scannedAt: runtime?.scannedAt ?? null,
        requestedAfterMs: runtime?.requestedAfterMs ?? 0,
      },
    };
  }
}
