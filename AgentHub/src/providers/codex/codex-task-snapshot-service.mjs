import { normalizeProviderRunTerminalStatus } from "../../domain/provider-run-terminal.mjs";
import { CODEX_ACCEPTED_WAITING, CODEX_WAITING_FOR_UPDATE, providerTurnAcceptance } from "../../domain/task-runs.mjs";
import { preserveRunActivityAnnotationTargets, retainPartialAnswerGroups } from "../../domain/run-activity.mjs";
import { codexAssistantResponseProjection, preferredResponseAnnotationTarget, responseAnnotationTargetAtIndex } from "../../domain/codex-response-annotation.mjs";
import {
  codexExplicitFinalTurnAnswer,
  codexFinalTurnAnswer,
  codexSubagentAuthor,
  codexTurnHasExplicitFinalAnswer,
} from "../../application/task-history.mjs";
import { codexTurnAnswer, codexTurnAnswerItems } from "./codex-turn-answers.mjs";
import { codexAgentMessageRevision, observeCodexAgentMessage } from "./codex-agent-message-reducer.mjs";
import { codexThreadHistory } from "../../application/task-history.mjs";
import { codexThreadWaitingOnApproval } from "./codex-approvals.mjs";
import {
  mergeCanonicalUserMessages,
  mergedUserMessageSnapshotAuthority,
} from "../../domain/canonical-user-messages.mjs";

function requiredFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`${name} is required`);
  return value;
}

export function describeCodexItem(item, completed) {
  if (!item || typeof item !== "object") return completed ? "Этап завершён." : CODEX_WAITING_FOR_UPDATE;
  if (item.type === "userMessage") return CODEX_WAITING_FOR_UPDATE;
  if (item.type === "agentMessage") {
    return String(item.text ?? "").trim() ? "Codex прислал обновление." : CODEX_WAITING_FOR_UPDATE;
  }
  const mark = completed ? "✓" : "⚙";
  if (item.type === "commandExecution") {
    const command = String(item.command ?? "команда").replace(/\s+/g, " ").slice(0, 180);
    return `${mark} ${completed ? "Команда выполнена" : `Выполняется команда: ${command}`}`;
  }
  if (item.type === "fileChange") return `${mark} ${completed ? "Изменения файлов применены" : "Изменяются файлы…"}`;
  if (item.type === "mcpToolCall") return `${mark} Инструмент ${item.server ?? "MCP"}/${item.tool ?? ""}${completed ? " завершён" : " выполняется…"}`;
  if (item.type === "dynamicToolCall") return `${mark} Инструмент ${item.tool ?? ""}${completed ? " завершён" : " выполняется…"}`;
  if (item.type === "webSearch") return `${mark} ${completed ? "Поиск завершён" : "Выполняется поиск…"}`;
  if (item.type === "imageView") return `${mark} ${completed ? "Изображение изучено" : "Изучается изображение…"}`;
  if (item.type === "reasoning") return completed ? "Этап анализа завершён; ход продолжается." : "Анализирую поток…";
  if (item.type === "plan") return completed ? "✓ План подготовлен." : "Составляю план…";
  return completed ? "Этап завершён." : CODEX_WAITING_FOR_UPDATE;
}

function activeStage(run, stage = CODEX_WAITING_FOR_UPDATE) {
  return stage === CODEX_WAITING_FOR_UPDATE && providerTurnAcceptance(run).accepted
    && !(Number(run.providerStart.firstContentAtMs) > 0)
    ? CODEX_ACCEPTED_WAITING : stage;
}

function codexTurnTimestamp(value) {
  const numeric = Number(value);
  const timestamp = Number.isFinite(numeric) && value !== null && value !== ""
    ? (numeric < 1_000_000_000_000 ? numeric * 1_000 : numeric)
    : Date.parse(String(value ?? ""));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

export function codexTurnStartedAt(turn) {
  return codexTurnTimestamp(turn?.startedAt ?? turn?.createdAt ?? null);
}

export function codexTurnCompletedAt(turn) {
  return codexTurnTimestamp(turn?.completedAt ?? turn?.lastActivityAt ?? null);
}

export function recoveredCodexAnswer(turn) {
  return codexTurnAnswer(turn);
}

export function codexTurnSnapshot(turn, threadStatus = null) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const lastItem = items.at(-1);
  const answer = recoveredCodexAnswer(turn);
  const hasExplicitFinalAnswer = codexTurnHasExplicitFinalAnswer(turn);
  const waitingOnApproval = codexThreadWaitingOnApproval(threadStatus);
  const exchange = codexThreadHistory([turn]).at(-1);
  const responseMessage = (exchange?.messages ?? []).findLast((message) => message?.role === "agent");
  const responseAnnotationReferences = responseMessage?.responseAnnotationReferences ?? [];
  const turnMessages = (exchange?.messages ?? [])
    .filter((message) => message.role === "user" || message.kind === "subagent")
    .map((message) => ({ ...message }));
  const userMessages = turnMessages.filter((message) => message.role === "user");
  const prompt = exchange?.prompt ?? "";
  return {
    answer,
    userMessageSnapshotAuthority: "complete",
    finalAnswer: turn?.status === "inProgress"
      ? codexExplicitFinalTurnAnswer(turn)
      : codexFinalTurnAnswer(turn),
    reasoning: "",
    prompt,
    clientUserMessageId: userMessages[0]?.clientUserMessageId ?? null,
    userMessages: turnMessages,
    responseAnnotationReferences: structuredClone(responseAnnotationReferences),
    responseItemId: responseMessage?.itemId ?? null,
    activities: exchange?.activities ?? [],
    activityGroups: exchange?.activityGroups ?? [],
    startedAt: codexTurnStartedAt(turn),
    completedAt: codexTurnCompletedAt(turn),
    completed: turn?.status !== "inProgress",
    active: turn?.status === "inProgress",
    status: turn?.status === "completed" ? "completed" : String(turn?.status ?? "stopped"),
    ...(exchange?.terminalFailureCode ? { terminalFailureCode: exchange.terminalFailureCode } : {}),
    ...(exchange?.terminalFailureDetail ? { terminalFailureDetail: exchange.terminalFailureDetail } : {}),
    waitingOnApproval,
    stage: turn?.status === "inProgress"
      ? waitingOnApproval
        ? "🔐 Ожидается подтверждение разрешений."
        : describeCodexItem(lastItem, false)
      : turn?.status === "completed" || hasExplicitFinalAnswer
        ? "Поток завершён."
        : `Поток остановлен: ${turn?.status ?? "неизвестно"}.`,
  };
}

function withRolloutUserIdentity(snapshot, rolloutState) {
  const rolloutMessages = Array.isArray(rolloutState?.userMessages)
    ? rolloutState.userMessages.map((message) => ({ ...message }))
    : [];
  if (!rolloutMessages.length) return snapshot;
  const currentMessages = Array.isArray(snapshot?.userMessages) ? snapshot.userMessages : [];
  const currentUsers = currentMessages.filter((message) => message?.role === "user");
  const currentOther = currentMessages.filter((message) => message?.role !== "user");
  const observedUsers = rolloutMessages.filter((message) => message?.role === "user");
  const observedOther = rolloutMessages.filter((message) => message?.role !== "user");
  const observedAuthority = rolloutState?.userMessageSnapshotAuthority ?? "incremental";
  const userMessages = [
    ...mergeCanonicalUserMessages(currentUsers, observedUsers, {
      currentSnapshotAuthority: snapshot?.userMessageSnapshotAuthority ?? "complete",
      snapshotAuthority: observedAuthority,
    }),
    ...currentOther.map((message) => ({ ...message })),
    ...observedOther.map((message) => ({ ...message })),
  ];
  const rootUser = userMessages.find((message) => message?.role === "user");
  const prompt = String(rootUser?.text ?? "").trim();
  const clientUserMessageId = String(
    userMessages.find((message) => message?.role === "user" && message?.clientUserMessageId)
      ?.clientUserMessageId ?? "",
  ).trim();
  return {
    ...snapshot,
    userMessageSnapshotAuthority: mergedUserMessageSnapshotAuthority(
      currentUsers,
      snapshot,
      { userMessageSnapshotAuthority: observedAuthority },
    ),
    ...(prompt ? { prompt } : {}),
    clientUserMessageId: clientUserMessageId || snapshot.clientUserMessageId || null,
    userMessages,
  };
}

export class CodexTaskSnapshotService {
  #d;
  #subagentAuthors = new Map();

  constructor(dependencies = {}) {
    for (const name of [
      "knownRolloutPath", "readRolloutActivity", "rolloutTurnState", "capturedOwner",
      "runtimeActive", "resolveOwner", "readThread", "selectTurn", "turnSnapshot",
      "turnStartedAt", "describeItem", "hubOwner", "agentHubPid", "modelLabel",
      "runtimeLabel", "delay", "reindexRun",
    ]) requiredFunction(dependencies[name], name);
    this.#d = dependencies;
  }

  async read(run, { threadResult = null, fresh = false } = {}) {
    const d = this.#d;
    const responseObservationRevision = codexAgentMessageRevision(run);
    if (run.observer !== true && !String(run.turnId ?? "").trim()) return null;
    if (run.observer === true) {
      const rolloutPath = String(
        threadResult?.thread?.path
          ?? run.rolloutPath
          ?? await d.knownRolloutPath(run.threadId, run.startedAt),
      ).trim();
      if (rolloutPath) {
        run.rolloutPath = rolloutPath;
        const exact = run.exactTurnObserver === true;
        const activity = await d.readRolloutActivity(
          rolloutPath,
          {
            ...(exact ? { freshnessMs: Number.POSITIVE_INFINITY } : {}),
            pinCache: true,
            ...(exact ? { exactTerminalTurnId: run.turnId, includeHistoricalImages: false } : {}),
          },
        );
        const state = await this.#hydrateSubagentMessages(d.rolloutTurnState(activity, run.turnId, {
          exact,
          threadActive: activity.running,
        }));
        const capturedOwner = d.capturedOwner(run.threadId, state.turnId);
        const runtimeActive = !state.active || await d.runtimeActive(activity, {
          turnId: state.turnId, rolloutPath, agentHubPid: d.agentHubPid(), capturedOwner,
        });
        const interrupted = state.active && !runtimeActive;
        const active = state.active && runtimeActive;
        const executionOwner = await d.resolveOwner(activity, {
          turnId: state.turnId, rolloutPath, agentHubPid: d.agentHubPid(), capturedOwner,
        });
        return this.#rolloutSnapshot(state, activity, {
          responseObservationRevision,
          active,
          completed: state.completed,
          activityUnknown: interrupted || (!active && !state.completed),
          status: state.completed ? state.terminalStatus : active ? "inProgress" : "unknown",
          stage: active
             ? activeStage(run)
            : interrupted
              ? "Поток прерван вместе с клиентом Codex."
              : state.finalAnswer ? "Поток завершён." : "Поток остановлен или неактивен.",
          executionOwner,
        });
      }
    }

    // Only an existing current managed execution can reach this read. After
    // uncertainty, confirm its exact native turn freshly: a retained rollout
    // task_started marker alone must not restore a running display.
    const confirmCurrentActivity = run.observer !== true && run.activityUnknown === true;
    const result = threadResult ?? await d.readThread(run.threadId, {
      fresh: fresh || confirmCurrentActivity,
      includeTurns: confirmCurrentActivity,
      ...(confirmCurrentActivity ? { turnLimit: 1, turnPageSize: 1 } : {}),
      priority: "interactive",
    });
    const turns = Array.isArray(result.thread?.turns) ? result.thread.turns : [];
    const exact = run.observer !== true || run.exactTurnObserver === true;
    const activity = await d.readRolloutActivity(
      result.thread?.path,
      {
        ...(exact ? { freshnessMs: Number.POSITIVE_INFINITY } : {}),
        pinCache: run.observer === true,
        ...(exact ? { exactTerminalTurnId: run.turnId, includeHistoricalImages: false } : {}),
      },
    );
    const turn = turns.length ? d.selectTurn(turns, {
      requestedTurnId: run.turnId,
      rolloutActiveTurnIds: activity.activeTurnIds,
      strictRequested: exact || run.observer !== true,
    }) : null;
    if (!turn) {
      const state = await this.#hydrateSubagentMessages(d.rolloutTurnState(activity, run.turnId, {
        exact,
        threadActive: result.thread?.status?.type === "active",
      }));
      const executionOwner = run?.observer === true
        ? await d.resolveOwner(activity, {
          turnId: state.turnId,
          rolloutPath: result.thread?.path,
          agentHubPid: d.agentHubPid(),
          capturedOwner: d.capturedOwner(run.threadId, state.turnId),
        })
        : d.hubOwner();
      return this.#rolloutSnapshot(state, activity, {
        responseObservationRevision,
        active: state.active,
        completed: state.completed,
        activityUnknown: (!state.active || confirmCurrentActivity) && !state.completed,
        status: state.completed ? state.terminalStatus : state.active ? "inProgress" : "unknown",
        stage: state.active
           ? activeStage(run)
          : state.finalAnswer ? "Поток завершён." : "Поток остановлен или неактивен.",
        executionOwner,
      });
    }

    const rolloutState = await this.#hydrateSubagentMessages(d.rolloutTurnState(activity, turn.id, {
      exact: true,
      threadActive: result.thread?.status?.type === "active",
    }));
    const turnSnapshot = withRolloutUserIdentity(
      d.turnSnapshot(turn, result.thread?.status),
      rolloutState,
    );
    const completedAtMs = Number(activity.completedAtMsByTurnId?.[turn.id]);
    const snapshot = {
      ...turnSnapshot,
      stage: turnSnapshot.active ? activeStage(run, turnSnapshot.stage) : turnSnapshot.stage,
      turnId: turn.id,
      activeTurnCount: activity.activeTurnIds.length || (turn?.status === "inProgress" ? 1 : 0),
      activityAtMs: Number(activity.activityAtMsByTurnId?.[turn.id]) || activity.lastActivityAtMs,
      model: activity.model,
      reasoningEffort: activity.reasoningEffort,
      startedAt: Number.isFinite(Number(activity.startedAtMsByTurnId?.[turn.id]))
        ? new Date(Number(activity.startedAtMsByTurnId[turn.id])).toISOString()
        : d.turnStartedAt(turn),
      completedAt: Number.isFinite(completedAtMs)
        ? new Date(completedAtMs).toISOString()
        : turnSnapshot.completedAt,
      executionOwner: run?.observer === true
        ? await d.resolveOwner(activity, {
          turnId: turn.id,
          rolloutPath: result.thread?.path,
          agentHubPid: d.agentHubPid(),
          capturedOwner: d.capturedOwner(run.threadId, turn.id),
        })
        : d.hubOwner(),
    };
    if (activity.activeTurnIds.includes(turn.id)) {
      const nativeCurrentActive = result.thread?.id === run.threadId
        && result.thread?.status?.type === "active" && turn.status === "inProgress";
      const messages = codexThreadHistory([turn]).at(-1)?.messages ?? [];
      const responseItems = codexTurnAnswerItems(turn).filter(item => item.id).map(item => {
        const matches = messages.filter(message => message.role === "agent" && message.itemId === item.id);
        const projection = codexAssistantResponseProjection(item.text);
        return { ...structuredClone(item), ...projection, rawProviderText: item.text,
          ...(matches.length === 1 ? { responseAnnotationReferences:
            structuredClone(matches[0].responseAnnotationReferences ?? []) } : {}) };
      });
      const responseItem = responseItems.at(-1) ?? rolloutState.responseItem;
      return { ...snapshot, completed: false, active: true,
        ...(responseItem?.id ? { responseItem: structuredClone(responseItem), responseObservationRevision } : {}),
        ...(responseItems.length ? { responseItems } : {}),
        ...(confirmCurrentActivity && !nativeCurrentActive ? { activityUnknown: true } : {}),
         stage: snapshot.waitingOnApproval
           ? snapshot.stage : activeStage(run, d.describeItem(turn.items?.at(-1), false)) };
    }
    if (!rolloutState.completed) {
      return {
        ...snapshot,
        completed: false,
        active: false,
        activityUnknown: true,
        status: "unknown",
        stage: "Ожидаю подтверждения завершения хода провайдером…",
      };
    }
    return { ...snapshot, completed: true, active: false, status: rolloutState.terminalStatus,
      ...(rolloutState.terminalFailureCode ? { terminalFailureCode: rolloutState.terminalFailureCode } : {}),
      ...(rolloutState.terminalFailureDetail ? { terminalFailureDetail: rolloutState.terminalFailureDetail } : {}) };
  }

  async completedAnswer(run, completedTurnId, eventTurn = null, {
    measure = (_stage, operation) => operation(), onEmptyFinal, onFailure,
  } = {}) {
    const turnId = String(completedTurnId ?? "").trim();
    if (!turnId) return "";
    const eventStatus = String(eventTurn?.status ?? "").trim().toLowerCase();
    const interrupted = eventStatus && eventStatus !== "completed";
    let rolloutPath = "";
    let triedProviderRollout = false;
    const rolloutAnswer = async ({ includeLatest = false } = {}) => {
      try {
        rolloutPath ||= await measure("codex-terminal-answer-path", () => this.#d.knownRolloutPath(run.threadId));
        if (!rolloutPath) return "";
        const activity = this.#d.readStoppedTurnRollout && run.turnId === turnId
          && normalizeProviderRunTerminalStatus(eventStatus) === "aborted"
          ? await this.#d.readStoppedTurnRollout(run, turnId, rolloutPath)
          : await measure("codex-terminal-answer-rollout", () => this.#d.readRolloutActivity(rolloutPath));
        const failure = activity?.terminalFailuresByTurnId?.[turnId];
        if (eventStatus === "failed" && failure) onFailure?.(failure);
        return String(
          activity?.finalMessages?.[turnId]
          || (includeLatest ? activity?.latestMessages?.[turnId] : "")
          || "",
        ).trim();
      } catch (error) {
        this.#d.logger?.warn?.(
          `Cannot read Codex rollout answer ${turnId || "unknown"}: ${error.message}`,
        );
        return "";
      }
    };

    if (eventStatus === "completed" && turnId
      && typeof this.#d.readCompletedTurnAnswer === "function") {
      try {
        const threadId = run.threadId;
        rolloutPath = await measure("codex-terminal-answer-path", () => this.#d.knownRolloutPath(threadId));
        let proof;
        const completed = rolloutPath
          ? await measure("codex-terminal-answer-tail", () => this.#d.readCompletedTurnAnswer(
              rolloutPath, threadId, turnId, { onEmptyFinalProof: (value) => { proof = value; } },
            ))
          : "";
        if (completed) return completed;
        if (completed === null && !codexExplicitFinalTurnAnswer(eventTurn)) {
          if (proof && run.threadId === threadId && run.turnId === turnId) onEmptyFinal?.(proof);
          return "";
        }
      } catch (error) {
        this.#d.logger?.warn?.(
          `Cannot read Codex completed rollout answer ${turnId}: ${error.message}`,
        );
      }
    }
    let answer = await rolloutAnswer({ includeLatest: interrupted });
    if (answer) return answer;
    let fallbackAnswer = codexExplicitFinalTurnAnswer(eventTurn);
    for (const waitMs of [0, 100, 250, 500]) {
      if (waitMs) await this.#d.delay(waitMs);
      try {
        answer = await rolloutAnswer({ includeLatest: interrupted });
        if (answer) return answer;
        const result = await measure("codex-terminal-answer-thread", () => this.#d.readThread(run.threadId, {
          fresh: true,
          priority: "interactive",
        }));
        const completedTurn = (result.thread?.turns ?? [])
          .find((turn) => String(turn?.id ?? "") === turnId);
        answer = codexExplicitFinalTurnAnswer(completedTurn);
        if (answer) fallbackAnswer = answer;
        if (!rolloutPath && !triedProviderRollout && eventStatus === "completed" && this.#d.readCompletedTurnAnswer
          && result.thread?.id === run.threadId && result.thread.path && run.turnId === turnId) {
          triedProviderRollout = true;
          const { id: threadId, path } = result.thread;
          const exact = await this.#d.readCompletedTurnAnswer(path, threadId, turnId);
          if (exact) {
            if (run.threadId === threadId && run.turnId === turnId) run.rolloutPath = path;
            return exact;
          }
        }
      } catch (error) {
        this.#d.logger?.warn?.(
          `Cannot read completed Codex turn ${completedTurnId ?? "unknown"}: ${error.message}`,
        );
      }
    }
    if (fallbackAnswer) return fallbackAnswer;
    if (!interrupted) return "";
    return String((await rolloutAnswer({ includeLatest: true })) || run.responseText || "").trim();
  }

  applyObserved(run, snapshot) {
    if (!run.turnId && snapshot?.turnId) {
      run.turnId = snapshot.turnId;
      this.#d.reindexRun(run);
    }
    const observationChanged = snapshot?.responseObservationRevision !== codexAgentMessageRevision(run);
    const observedItem = snapshot?.active && snapshot.responseItem?.id && run.turnId === snapshot.turnId
      ? snapshot.responseItem : null;
    if (observedItem) {
      const items = snapshot.responseItems?.length ? snapshot.responseItems : [observedItem];
      // Reject the whole held read before observing its ordered legacy items.
      // The synchronous batch itself advances the existing reducer revision.
      if (observationChanged) {
        observeCodexAgentMessage(run, { turnId: snapshot.turnId, item: observedItem,
          expectedRevision: snapshot.responseObservationRevision });
      } else for (const item of items) {
        observeCodexAgentMessage(run, { turnId: snapshot.turnId, item,
          expectedRevision: codexAgentMessageRevision(run) });
      }
      run.responseText = codexTurnAnswer({ items: run.responseItems });
    }
    if (snapshot?.model) run.model = this.#d.modelLabel(snapshot.model);
    if (snapshot?.reasoningEffort) {
      run.reasoning = this.#d.reasoningLabels?.[snapshot.reasoningEffort]
        ?? snapshot.reasoningEffort;
    }
    if (!observedItem && Array.isArray(snapshot?.responseAnnotationReferences)) {
      const matchingItems = run.turnId === snapshot.turnId && snapshot.responseItemId
        ? (run.responseItems ?? []).filter(item => item.id === snapshot.responseItemId && item.turnId === run.turnId)
        : [];
      run.responseAnnotationReferences = snapshot.responseAnnotationReferences.map(reference => {
        const capture = matchingItems.length === 1 ? matchingItems[0].responseAnnotationTarget : null;
        const target = preferredResponseAnnotationTarget(
          responseAnnotationTargetAtIndex(capture, reference.index), reference.target);
        return structuredClone(target ? { ...reference, target } : reference);
      });
    }
    if (Array.isArray(snapshot?.activityGroups) && snapshot.activityGroups.length) {
      const existingActivities = new Map((run.activities ?? []).map((activity) => [activity.id, activity]));
      const groups = preserveRunActivityAnnotationTargets(run, snapshot.activityGroups, snapshot);
      const exactTurn = run.turnId === snapshot.turnId && (!snapshot.threadId || run.threadId === snapshot.threadId);
      const currentGroups = exactTurn
        ? retainPartialAnswerGroups(run.activityGroups, groups, {
          preferRetained: observationChanged,
          retainCommentary: snapshot.active === true,
        })
        : groups;
      run.activityGroups = currentGroups.map((group) => ({
        ...group,
        activities: (group.activities ?? []).map((activity) => {
          const previous = existingActivities.get(activity.id);
          if (!previous) return { ...activity };
          const { sourceItemId, nativeOrder, exchangeAfterUser, ...details } = previous;
          return { ...activity, ...details, ...(!nativeOrder && exchangeAfterUser ? { exchangeAfterUser } : {}) };
        }),
      }));
      run.currentActivityGroupId = run.activityGroups.at(-1)?.id ?? null;
    }
  }

  applyActive(run, snapshot) {
    run.appServer = this.#d.runtimeLabel(run.executionOwner);
    run.activeTurnCount = Math.max(1, Number(snapshot?.activeTurnCount) || 1);
  }

  #rolloutSnapshot(state, activity, overrides) {
    const rootUser = state.userMessages.find((message) => message?.role !== "agent");
    return {
      answer: overrides.active || overrides.status === "failed" ? state.latestAnswer : state.finalAnswer,
      ...(overrides.active && state.responseItem
        ? { responseItem: structuredClone(state.responseItem),
          responseObservationRevision: overrides.responseObservationRevision } : {}),
      userMessageSnapshotAuthority: activity.userMessageSnapshotAuthorityByTurnId?.[state.turnId]
        ?? activity.userMessageSnapshotAuthority
        ?? "incremental",
      finalAnswer: state.finalAnswer,
      reasoning: "",
      prompt: rootUser?.text ?? "",
      clientUserMessageId: rootUser?.clientUserMessageId ?? null,
      userMessages: state.userMessages,
      responseAnnotationReferences: structuredClone(state.responseAnnotationReferences ?? []),
      responseItemId: state.responseItem?.id ?? null,
      activityGroups: structuredClone(activity.activityGroups?.[state.turnId] ?? []),
      startedAt: state.startedAt,
      completedAt: state.completedAt,
      completed: overrides.completed,
      active: overrides.active,
      ...(overrides.activityUnknown ? { activityUnknown: true } : {}),
      status: overrides.status,
      ...(overrides.status === "failed" && state.terminalFailureCode ? { terminalFailureCode: state.terminalFailureCode } : {}),
      ...(overrides.status === "failed" && state.terminalFailureDetail ? { terminalFailureDetail: state.terminalFailureDetail } : {}),
      waitingOnApproval: false,
      stage: overrides.stage,
      turnId: state.turnId,
      activeTurnCount: activity.activeTurnIds.length,
      activityAtMs: Number(activity.activityAtMsByTurnId?.[state.turnId]) || activity.lastActivityAtMs,
      model: activity.model,
      reasoningEffort: activity.reasoningEffort,
      executionOwner: overrides.executionOwner,
    };
  }

  async #hydrateSubagentMessages(state) {
    const messages = Array.isArray(state?.userMessages) ? state.userMessages : [];
    const hydrated = await Promise.all(messages.map(async (message) => {
      if (message?.kind !== "subagent"
        || String(message.author ?? "") !== codexSubagentAuthor("")) {
        return { ...message };
      }
      const threadId = String(message.agentThreadId ?? "").trim();
      if (!threadId) return { ...message };
      let author = this.#subagentAuthors.get(threadId);
      let model = String(message.model ?? "").trim();
      if (!author) {
        try {
          const rolloutPath = await this.#d.knownRolloutPath(threadId);
          const activity = rolloutPath ? await this.#d.readRolloutActivity(rolloutPath) : null;
          model ||= String(activity?.model ?? "").trim();
          author = codexSubagentAuthor(model);
          if (model) {
            this.#subagentAuthors.set(threadId, author);
            if (this.#subagentAuthors.size > 200) {
              this.#subagentAuthors.delete(this.#subagentAuthors.keys().next().value);
            }
          }
        } catch {
          author = codexSubagentAuthor("");
        }
      }
      return { ...message, author: author || codexSubagentAuthor(""), ...(model ? { model } : {}) };
    }));
    return { ...state, userMessages: hydrated };
  }
}
