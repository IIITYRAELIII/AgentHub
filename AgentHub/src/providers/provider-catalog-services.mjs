// Projects provider-native task records into the shared Agent Hub catalog.
import { providerRunTerminalStatusSupported } from "../domain/provider-run-terminal.mjs";

function requiredFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`${name} is required`);
  return value;
}

export class CodexCatalogProjectionService {
  #d;

  constructor(dependencies = {}) {
    for (const name of [
      "readTitleHistories", "findProject", "rememberRolloutPath",
      "readActivity", "runForTask", "selectActiveTurnId", "capturedOwner", "runtimeActive",
      "agentHubPid", "resolveOwner", "catalogEntry", "modelLabel", "threadResponseTitle",
      "confirmationKey", "expectedTitle", "clearExpectedTitle", "preferredTitle", "pinnedTitle",
      "setThreadName", "reconcilePinnedTitle", "savePinnedTitles", "saveState",
    ]) requiredFunction(dependencies[name], name);
    this.#d = dependencies;
  }

  async project(threads) {
    const d = this.#d;
    const entries = [];
    let pinnedTitlesChanged = false;
    let titleConfirmationsChanged = false;
    const titleHistories = await d.readTitleHistories();
    const batchSize = 16;
    for (let start = 0; start < threads.length; start += batchSize) {
      const values = await Promise.all(threads.slice(start, start + batchSize).map(async (thread) => {
        const project = d.findProject(thread.cwd);
        if (!project) return null;
        if (thread.path) d.rememberRolloutPath(String(thread.id), thread.path);
        const activity = await d.readActivity(thread.path);
        let rolloutRunning = activity.running;
        const existingRun = d.runForTask({ provider: "codex", projectRoot: project.path, threadId: thread.id });
        const ignoredTurnIds = new Set(
          (activity.internalTurnIds ?? []).map((turnId) => String(turnId ?? "").trim()).filter(Boolean),
        );
        const retainedTurnId = String(existingRun?.turnId ?? "").trim();
        const nativeActiveTurnIds = new Set(activity.activeTurnIds);
        for (const [turnId, status] of Object.entries(activity.terminalStatusesByTurnId ?? {})) {
          if (providerRunTerminalStatusSupported(status) && !nativeActiveTurnIds.has(turnId)) {
            ignoredTurnIds.add(turnId);
          }
        }
        // A cold rollout read may have no terminal cache. Consult durable
        // status only for exact identities still claiming to be active.
        if (d.readTerminalStatuses) {
          const suspectTurns = new Set([retainedTurnId, ...(thread.turns ?? [])
            .filter(turn => turn?.status === "inProgress")
            .map(turn => String(turn.id ?? "").trim())]);
          const turnIds = [...suspectTurns].filter(turnId => (
            turnId && !ignoredTurnIds.has(turnId) && !nativeActiveTurnIds.has(turnId)
          ));
          if (turnIds.length) {
            const persisted = d.readTerminalStatuses({ provider: "codex", threadId: thread.id, turnIds });
            for (const turnId of turnIds) {
              if (providerRunTerminalStatusSupported(persisted.get(turnId))) ignoredTurnIds.add(turnId);
            }
          }
        }
        const selectedTurnId = retainedTurnId && !ignoredTurnIds.has(retainedTurnId)
          ? retainedTurnId : String(d.selectActiveTurnId(activity) ?? "").trim();
        const activeTurnId = selectedTurnId && !ignoredTurnIds.has(selectedTurnId)
          ? selectedTurnId
          : null;
        if (!activeTurnId) rolloutRunning = false;
        const existingRunOwnsActiveTurn = Boolean(activeTurnId && retainedTurnId === activeTurnId);
        const capturedOwner = d.capturedOwner(thread.id, activeTurnId);
        if (rolloutRunning && activity.running && !(existingRunOwnsActiveTurn && existingRun?.observer === false)) {
          rolloutRunning = await d.runtimeActive(activity, {
            turnId: activeTurnId, rolloutPath: thread.path,
            agentHubPid: d.agentHubPid(), capturedOwner,
          });
        }
        const executionOwner = !rolloutRunning
          ? null
          : existingRunOwnsActiveTurn && existingRun?.observer === false
            ? d.hubOwner
            : await d.resolveOwner(activity, {
              turnId: activeTurnId, rolloutPath: thread.path,
              agentHubPid: d.agentHubPid(), capturedOwner,
            });
        const activeStartedAtValues = activity.activeTurnIds
          .map((turnId) => Number(activity.startedAtMsByTurnId?.[turnId]))
          .filter(Number.isFinite);
        const entry = d.catalogEntry(thread, project, {
          rolloutRunning,
          activeTurnId,
          ignoredTurnIds: [...ignoredTurnIds],
          executionOwner: rolloutRunning ? executionOwner : null,
          model: activity.model ? d.modelLabel(activity.model) : existingRun?.model ?? null,
          lastActivityAtMs: activity.lastActivityAtMs,
          startedAtMs: activeStartedAtValues.length ? Math.min(...activeStartedAtValues) : null,
        });
        const titleHistory = titleHistories.get(thread.id) ?? { currentTitle: "", recoverableTitle: "" };
        const appServerTitle = d.threadResponseTitle(thread);
        const expectedTitle = d.expectedTitle(entry.provider, entry.threadId);
        if (expectedTitle && titleHistory.currentTitle === expectedTitle) {
          d.clearExpectedTitle(d.confirmationKey(entry));
          titleConfirmationsChanged = true;
        }
        const discoveredTitle = d.preferredTitle(
          appServerTitle,
          titleHistory,
          d.pinnedTitle(entry.provider, entry.threadId),
          d.expectedTitle(entry.provider, entry.threadId),
        );
        if (
          thread.discoverySource !== "local-rollout"
          && discoveredTitle
          && appServerTitle !== discoveredTitle
        ) {
          await d.setThreadName(entry.threadId, discoveredTitle);
        }
        const resolvedTitle = d.reconcilePinnedTitle(entry.provider, entry.threadId, discoveredTitle);
        pinnedTitlesChanged = resolvedTitle.changed || pinnedTitlesChanged;
        entry.title = resolvedTitle.title || entry.title;
        entry.titleAuthoritative = true;
        return entry;
      }));
      entries.push(...values.filter(Boolean));
    }
    if (pinnedTitlesChanged) await d.savePinnedTitles();
    if (titleConfirmationsChanged) await d.saveState();
    return entries;
  }
}

export class ClaudeCatalogProjectionService {
  #d;

  constructor(dependencies = {}) {
    for (const name of ["audit", "findProject", "applyManagedCancellation", "catalogEntry"]) {
      requiredFunction(dependencies[name], name);
    }
    this.#d = dependencies;
  }

  async project(snapshots) {
    void Promise.resolve()
      .then(() => this.#d.audit(snapshots))
      .catch((error) => this.#d.logError?.(
        "Cannot audit Claude journal transcripts:", error.message,
      ));
    const entries = [];
    for (const snapshot of snapshots) {
      const project = snapshot.cwd ? this.#d.findProject(snapshot.cwd) : null;
      if (project && snapshot.sessionId) entries.push({
        ...this.#d.catalogEntry(this.#d.applyManagedCancellation(snapshot), project),
        titleAuthoritative: true,
      });
    }
    return entries;
  }
}
