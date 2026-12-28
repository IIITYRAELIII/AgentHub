import { displayUserPrompt } from "../../application/task-history.mjs";
import {
  normalizeInterstreamOrigin,
  trustedInterstreamMessageDetails,
} from "../../domain/interstream-message.mjs";
import { taskDisplayTitle } from "../../domain/task-display-title.mjs";
import { TaskBoardTargetChangedError } from "../../domain/task-board-task.mjs";

const MAX_DESKTOP_RESPONSE_BYTES = 3_500_000;
const MIN_HISTORY_RESPONSE_BYTES = 64 * 1_024;
const RESPONSE_ENVELOPE_RESERVE_BYTES = 16 * 1_024;
const SELECTION_WITHOUT_SNAPSHOT = Symbol("selection-without-snapshot");

function responseBudget(params = {}) {
  return Math.min(
    Math.max(Number(params.maxResponseBytes) || MAX_DESKTOP_RESPONSE_BYTES, MIN_HISTORY_RESPONSE_BYTES),
    MAX_DESKTOP_RESPONSE_BYTES,
  );
}

function historyResponseBudget(value, params = {}) {
  const totalBytes = responseBudget(params);
  const consumedBytes = Buffer.byteLength(JSON.stringify(value), "utf8");
  return totalBytes - consumedBytes - RESPONSE_ENVELOPE_RESERVE_BYTES;
}

function normalizedTaskReference(params = {}) {
  const streamId = String(params.streamId ?? "").trim();
  const provider = String(params.provider ?? "").trim();
  const threadId = String(params.threadId ?? params.taskThreadId ?? "").trim();
  if (streamId) return { streamId, provider, threadId };
  if (!["codex", "claude", "opencode"].includes(provider) || !threadId) {
    throw new Error("Укажите корректный поток");
  }
  return { streamId: "", provider, threadId };
}

function entryMatchesReference(entry, reference) {
  if (reference.streamId && String(entry?.streamId ?? "") !== reference.streamId) return false;
  return entry?.provider === reference.provider && entry?.threadId === reference.threadId;
}

export class DesktopTaskService {
  constructor({
    catalog,
    refreshCatalog,
    activateBinding,
    snapshot,
    taskHistory,
    dispatchCommand,
    commandTaskTarget,
    readTurn,
    committedAnswer = () => null,
    supersededAnswer = () => false,
    searchMessage = () => null,
    threadsForStream = () => [],
    retainedManagedThread = () => null,
    currentThread = () => null,
    streamSettings = () => null,
    streamDetails = () => null,
    samePath,
    chatId,
    warn = console.warn,
  }) {
    this.catalog = catalog;
    this.refreshCatalog = refreshCatalog;
    this.activateBinding = activateBinding;
    this.snapshot = snapshot;
    this.taskHistory = taskHistory;
    this.dispatchCommand = dispatchCommand;
    this.commandTaskTarget = commandTaskTarget;
    this.readTurn = readTurn;
    this.committedAnswer = committedAnswer;
    this.supersededAnswer = supersededAnswer;
    this.searchMessage = searchMessage;
    this.threadsForStream = threadsForStream;
    this.retainedManagedThread = retainedManagedThread;
    this.currentThread = currentThread;
    this.streamSettings = streamSettings;
    this.streamDetails = streamDetails;
    this.samePath = samePath;
    this.chatId = chatId;
    this.warn = warn;
  }

  #find(params, entries = this.catalog()) {
    const reference = normalizedTaskReference(params);
    // A Stream route follows the catalog owner's head. An explicit Thread
    // reference is exact; selection and catalog ordering are not head authority.
    if (reference.streamId && !reference.provider && !reference.threadId) {
      return this.#findCurrentStream(reference.streamId, entries);
    }
    const cached = entries.find((entry) => entryMatchesReference(entry, reference));
    const retained = reference.provider === "codex" && reference.threadId && this.retainedManagedThread(reference);
    if (retained) return { ...cached, ...retained };
    if (cached || !reference.streamId || reference.provider !== "opencode") return cached ?? null;
    const bound = this.#boundOpenCodeEntry(reference.streamId);
    return bound && entryMatchesReference(bound, reference) ? bound : null;
  }

  #findCurrentStream(streamId, entries = this.catalog()) {
    const current = this.currentThread(streamId);
    if (!current) return null;
    const cached = entries.find((entry) => (
      String(entry?.streamId ?? "") === String(streamId)
      && String(entry?.provider ?? "") === String(current.provider ?? "")
      && String(entry?.threadId ?? "") === String(current.threadId ?? "")
    ));
    const retained = current.provider === "codex" && this.retainedManagedThread(current);
    return retained ? { ...cached, ...retained } : cached ?? this.#boundOpenCodeEntry(streamId, current);
  }

  #findHistoricalThread(params, entries = this.catalog()) {
    const reference = normalizedTaskReference(params);
    const owner = entries.find((entry) => entry?.streamId
      && (!reference.streamId || entry.streamId === reference.streamId)
      && this.threadsForStream(entry.streamId).some((thread) => (
      String(thread?.provider ?? "") === reference.provider
      && String(thread?.threadId ?? "") === reference.threadId
    ))) ?? null;
    // Retained historical links may have no separate catalog entry. They still
    // resolve their owning Stream, never another Stream or its first old entry.
    return owner ? this.#findCurrentStream(owner.streamId, entries) : null;
  }

  async #resolveOpenEntry(params, { refreshRetained = true } = {}) {
    let entries = this.catalog();
    let entry = this.#find(params, entries) ?? this.#findHistoricalThread(params, entries);
    if (!entry) {
      entries = await this.refreshCatalog();
      entry = this.#find(params, entries) ?? this.#findHistoricalThread(params, entries);
    } else if (refreshRetained) {
      void this.refreshCatalog().catch((error) => {
        this.warn(`Cannot refresh task catalog after Desktop task open: ${error.message}`);
      });
    }
    if (!entry) throw new Error("Поток не найден в локальном каталоге");
    return entry;
  }

  #boundOpenCodeEntry(streamId, current = this.currentThread(streamId)) {
    if (current?.provider !== "opencode" || !current.threadId || !current.projectRoot) return null;
    const stream = this.streamDetails(streamId);
    if (!stream) return null;
    const binding = this.threadsForStream(streamId).find(thread => thread.provider === current.provider
      && thread.threadId === current.threadId);
    if (!binding || binding.detachedAtMs != null) return null;
    return { ...stream, ...current, streamId };
  }

  async resolveTarget(params, context = null, measure = (_stage, operation) => operation()) {
    const reference = normalizedTaskReference(params);
    // The composer sends its snapshot's Thread fields along with the Stream.
    // Only the catalog's current binding determines delivery for a Stream.
    const lookup = (entries = this.catalog()) => reference.streamId
      ? this.#findCurrentStream(reference.streamId, entries)
      : entries.find(entry => entryMatchesReference(entry, reference));
    let entry = reference.streamId ? await measure("message-target-opencode-binding",
      () => this.#boundOpenCodeEntry(reference.streamId)) : null;
    const launchTarget = context?.taskBoardLaunchTarget;
    if (launchTarget && (!entry || !entryMatchesReference(entry, launchTarget)
      || !this.samePath(entry.projectRoot, launchTarget.projectRoot))) {
      throw new TaskBoardTargetChangedError();
    }
    if (!entry) {
      entry = await measure("message-target-catalog-lookup", () => lookup());
    }
    if (!entry) {
      entry = await measure("message-target-catalog-refresh", async () => {
        const refreshed = await this.refreshCatalog();
        return reference.streamId
          ? this.#boundOpenCodeEntry(reference.streamId) ?? lookup(refreshed)
          : lookup(refreshed);
      });
    }
    if (!entry) throw new Error("Поток сообщения больше не существует в локальном каталоге");
    const binding = entry.streamId ? this.threadsForStream(entry.streamId).find((thread) => (
      String(thread?.provider ?? "") === String(entry.provider ?? "")
      && String(thread?.threadId ?? "") === String(entry.threadId ?? "")
    )) : null;
    if (binding?.detachedAtMs != null) {
      throw new Error("Этот исторический Thread отсоединён. Сначала создай новый Thread в этом Stream");
    }
    const settings = entry.streamId ? this.streamSettings(entry.streamId) : null;
    const settingsProvider = String(settings?.provider ?? "").trim();
    const settingsModelId = String(settings?.model ?? "").trim();
    const catalogModelId = String(entry.model ?? "").trim();
    const modelId = settingsModelId
      && (!settingsProvider || settingsProvider === String(entry.provider ?? "").trim())
      ? settingsModelId
      : catalogModelId || null;
    const messageOrigin = normalizeInterstreamOrigin(context?.messageOrigin);
    return {
      streamId: entry.streamId ?? null,
      provider: entry.provider,
      projectRoot: entry.projectRoot,
      sessionCwd: entry.sessionCwd ?? null,
      ...(launchTarget && context.openCodeTaskStart ? { openCodeTaskStart: context.openCodeTaskStart } : {}),
      threadId: entry.threadId,
      taskTitle: taskDisplayTitle(entry),
      modelId,
      chatId: this.chatId(),
      telegramDeliveryRequested: false,
      clientSource: String(context?.source ?? "desktop").trim() || "desktop",
      ...(messageOrigin ? { messageOrigin } : {}),
    };
  }

  async select(params, context = null) {
    const timing = context?.selectionTiming;
    const measure = (stage, operation) => timing ? timing.measure(stage, operation) : operation();
    if (context?.taskBoardOpenCode && params.provider === "opencode") {
      const entry = this.#boundOpenCodeEntry(params.streamId);
      if (!entry || !entryMatchesReference(entry, params) || !this.samePath(entry.projectRoot, params.projectRoot)) {
        throw new Error("Рабочий поток задачи сменился до выбора");
      }
      const activation = await measure("select-activate", () => this.activateBinding({
        streamId: entry.streamId, provider: entry.provider, projectRoot: entry.projectRoot,
        threadId: entry.threadId, taskTitle: taskDisplayTitle(entry),
      }, timing));
      return { selectionChanged: activation.changed };
    }
    const lookup = (entries) => this.#find(params, entries);
    let entry = timing ? timing.sync("select-catalog-lookup", () => lookup()) : lookup();
    if (!entry) {
      const entries = await measure("select-catalog-refresh", () => this.refreshCatalog());
      entry = lookup(entries);
    } else if (!(params[SELECTION_WITHOUT_SNAPSHOT] && params.preferFastFocus === true)) {
      void measure("select-catalog-background-refresh", () => this.refreshCatalog()).catch((error) => {
        this.warn(`Cannot refresh task catalog after task selection: ${error.message}`);
      });
    }
    if (!entry) throw new Error("Поток не найден в локальном каталоге");
    const activation = await measure("select-activate", () => this.activateBinding({
      streamId: entry.streamId ?? null,
      provider: entry.provider,
      projectRoot: entry.projectRoot,
      threadId: entry.threadId,
      taskTitle: taskDisplayTitle(entry),
    }, timing));
    if (params[SELECTION_WITHOUT_SNAPSHOT] === true) {
      return { selectionChanged: activation.changed };
    }
    if (params.deferSnapshot === true) {
      return { selectionChanged: activation.changed, snapshotDeferred: true };
    }
    return {
      ...await measure("select-snapshot", () => this.snapshot(params, context)),
      selectionChanged: activation.changed,
    };
  }

  async openTask(params, context = null) {
    const timing = context?.historyTiming;
    const measure = (stage, operation) => timing ? timing.measure(stage, operation) : operation();
    const entry = await measure("open-task-binding", () => this.#resolveOpenEntry(params));
    const resolvedParams = {
      ...params,
      streamId: entry.streamId ?? null,
      provider: entry.provider,
      projectRoot: entry.projectRoot,
      threadId: entry.threadId,
      taskTitle: taskDisplayTitle(entry),
    };
    const historyParams = {
      ...(params.includeQuestionAnswers === true ? { includeQuestionAnswers: true } : {}),
      streamId: resolvedParams.streamId,
      provider: resolvedParams.provider,
      threadId: resolvedParams.threadId,
      refreshSource: false,
      limit: params.limit,
      maxAnswerChars: params.maxAnswerChars,
    };
    const [selectionResult, responseResult] = await Promise.allSettled([
      measure("open-task-selection", () => this.dispatchCommand(
        "task.select",
        { ...resolvedParams, [SELECTION_WITHOUT_SNAPSHOT]: true },
        context,
        { target: this.commandTaskTarget(resolvedParams) },
      )),
      this.#openHistoryOnlyResponse(historyParams, params, {}, context),
    ]);
    if (selectionResult.status === "rejected") throw selectionResult.reason;
    if (responseResult.status === "rejected") throw responseResult.reason;
    const selection = selectionResult.value;
    const response = responseResult.value;
    return { ...response, selectionChanged: selection?.selectionChanged === true };
  }

  async #openHistoryOnlyResponse(historyParams, params, extra = {}, context = null) {
    const envelope = { ...extra, snapshot: null, snapshotDeferred: true };
    const maxBytes = historyResponseBudget(envelope, params);
    if (maxBytes < MIN_HISTORY_RESPONSE_BYTES) {
      throw new Error("Содержимое выбранного сообщения превышает общий лимит транспорта");
    }
    // Selection is an ordered mutation, while the exact history page is an
    // independent read. Run them together and let the client fetch the
    // authoritative version-fenced snapshot after the first visible page.
    const history = await this.taskHistory({
      ...historyParams,
      refreshSource: false,
      maxResponseBytes: maxBytes,
    }, context);
    this.#applyFocusedAttachmentMetadata(envelope, history);
    const result = { ...envelope, history };
    if (Buffer.byteLength(JSON.stringify(result), "utf8") > responseBudget(params)) {
      throw new Error("Ответ открытия истории превышает общий лимит транспорта");
    }
    return result;
  }

  async #openHistoryResponse(snapshot, historyParams, params, extra = {}, context = null) {
    let envelope = { snapshot, ...extra };
    let maxBytes = historyResponseBudget(envelope, params);
    const deferSnapshot = () => {
      // Null is absence, not an empty full snapshot: clients retain their
      // canonical collections and request the ordinary delta separately.
      envelope = { ...extra, snapshot: null, snapshotDeferred: true };
      maxBytes = historyResponseBudget(envelope, params);
    };
    if (maxBytes < MIN_HISTORY_RESPONSE_BYTES) deferSnapshot();
    if (maxBytes < MIN_HISTORY_RESPONSE_BYTES) {
      throw new Error("Содержимое выбранного сообщения превышает общий лимит транспорта");
    }
    const read = () => this.taskHistory({ ...historyParams, refreshSource: false, maxResponseBytes: maxBytes }, context);
    let history;
    try {
      history = await read();
    } catch (error) {
      if (error?.code !== "TASK_HISTORY_RESPONSE_BUDGET_EXCEEDED" || envelope.snapshotDeferred) throw error;
      // The first read may contain a complete quote larger than the remaining
      // shared envelope. Retry only that local read, never task.select or a
      // provider refresh, and never cut annotations or their source locators.
      deferSnapshot();
      history = await read();
    }
    if (history?.transportTruncated === true && !envelope.snapshotDeferred) {
      // A fitted response may succeed only because message text was shortened.
      // Give history the whole envelope before presenting that lossy projection.
      deferSnapshot();
      history = await read();
    }
    this.#applyFocusedAttachmentMetadata(envelope, history);
    const result = {
      ...envelope, history,
      ...(context?.addressedRecoveryFocus && history.recoveryDeferred ? { historyContextDeferred: true } : {}),
    };
    if (Buffer.byteLength(JSON.stringify(result), "utf8") > responseBudget(params)) {
      throw new Error("Ответ открытия истории превышает общий лимит транспорта");
    }
    return result;
  }

  #applyFocusedAttachmentMetadata(envelope, history) {
    const focused = envelope.focusedTurn?.messages?.[0];
    if (focused && envelope.focusedMessage?.attachmentNames?.length) {
      const message = [history?.focusedItem, ...(history?.items ?? [])].filter((item) => item?.id === envelope.focusedTurn.turnId
        && item.provider === envelope.focusedTurn.provider
        && item.threadId === envelope.focusedTurn.taskThreadId)
        .flatMap(item => item.messages ?? [])
        .find(item => item.itemId === focused.itemId && item.role === focused.role
          && item.attachments?.some(attachment => attachment.id));
      if (message) {
        // The index lists file names only. Reuse the already projected exact
        // message and carry just the metadata needed to open the same file.
        focused.attachments = message.attachments.map(({ id, name, type, isImage, missing }) => ({
          id, name, type, isImage, missing,
        }));
      }
    }
  }

  async openTurn(params, context = null) {
    const reference = normalizedTaskReference(params);
    const historyOnly = params.historyOnly === true;
    // Turn routes retain the provider/Thread that owns the historical turn.
    // After a Stream rebirth that pair is no longer the catalog's current
    // entry, so resolve it through the same Stream history used by openTask.
    const timing = context?.historyTiming;
    const measure = (stage, operation) => timing ? timing.measure(stage, operation) : operation();
    const entry = await measure("open-turn-binding", () => this.#resolveOpenEntry(params, {
      refreshRetained: !historyOnly && params.preferFastFocus !== true,
    }));
    const taskThread = String(params.taskThreadId || reference.threadId || entry?.threadId || "").trim();
    const turnThread = String(params.turnThreadId ?? taskThread).trim();
    const turnId = String(params.turnId ?? "").trim();
    const itemId = String(params.itemId ?? "").trim();
    if (!taskThread || !turnThread || !turnId) throw new Error("Укажите корректный ход");
    const targetProvider = String(params.provider ?? entry.provider).trim();
    const matchesTaskThread = thread => thread?.provider === targetProvider && thread.threadId === taskThread;
    const entryMatches = matchesTaskThread(entry);
    const taskBinding = entry.streamId
      ? this.threadsForStream(entry.streamId).find(matchesTaskThread)
      : null;
    if (entry.streamId && ((!entryMatches && !taskBinding) || taskBinding?.detachedAtMs != null
      || (entryMatches && entry.detachedAtMs != null))) {
      throw new Error("Ход не относится к выбранному Stream");
    }
    const indexedMessage = itemId ? await measure("open-turn-message-index", () => this.searchMessage({
      provider: targetProvider,
      threadId: taskThread,
      turnId,
      itemId,
    })) : null;
    if (itemId && !indexedMessage) throw new Error("Сообщение не найдено в индексе");
    const requestedRole = String(params.role ?? "").trim();
    if (indexedMessage && (
      (requestedRole && indexedMessage.role !== requestedRole)
      || (indexedMessage.turnThreadId || indexedMessage.threadId) !== turnThread
    )) {
      throw new Error("Сообщение не соответствует указанной identity");
    }
    const identity = { provider: targetProvider, threadId: turnThread, turnId };
    const queued = !itemId && taskThread === turnThread && Number.isSafeInteger(params.answerRevision) && params.answerRevision > 0;
    const queuedAnswer = queued ? await measure("open-turn-committed-answer", () => this.committedAnswer(identity)) : null;
    if (queued && !queuedAnswer && this.supersededAnswer({ ...identity, revision: params.answerRevision })) {
      throw new Error("Ход не найден в журнале");
    }
    const record = queuedAnswer ? { ...queuedAnswer, body: queuedAnswer.text, completedAt: queuedAnswer.updatedAt }
      : await measure("open-turn-journal", () => this.readTurn(identity, {
        traceCommandId: params.clientTraceId ?? context?.commandId,
        wireRequestId: context?.traceWireId,
      }));
    if (!record && !indexedMessage && (queued || taskThread !== turnThread)) throw new Error("Ход не найден в журнале");
    const recordedTaskThread = String(record?.taskThreadId ?? record?.threadId ?? "").trim();
    if (record && (recordedTaskThread !== taskThread
      || (record.provider && record.provider !== targetProvider)
      || (record.threadId && record.threadId !== turnThread)
      || (record.turnId && record.turnId !== turnId))) {
      throw new Error("Ход не относится к выбранному потоку");
    }
    const owningProjectRoot = String((entryMatches ? entry : taskBinding)?.projectRoot ?? "").trim();
    if (record?.projectRoot && owningProjectRoot && !this.samePath(record.projectRoot, owningProjectRoot)) {
      // RunJournalService groups managed worktrees under the registered
      // accounting project. The exact, attached Thread binding owns the route.
      const managed = !queuedAnswer && targetProvider === "codex" && taskBinding
        && this.retainedManagedThread({ provider: targetProvider, threadId: taskThread, streamId: entry.streamId });
      const matchesManagedJournal = matchesTaskThread(managed) && managed.streamId === entry.streamId
        && managed.detachedAtMs == null && this.samePath(managed.projectRoot, owningProjectRoot);
      // A current catalog entry may show the workspace root while its terminal uses the bound project.
      const current = queuedAnswer && entryMatches && entry.streamId ? this.currentThread(entry.streamId) : null;
      const matchesCurrentTerminal = matchesTaskThread(current) && current.projectRoot
        && this.samePath(record.projectRoot, current.projectRoot);
      if (!matchesManagedJournal && !matchesCurrentTerminal) {
        throw new Error("Ход не относится к выбранному потоку");
      }
    }
    const fastFocus = historyOnly || (!queued && params.preferFastFocus === true);
    const historyContext = queued ? context : { ...context, addressedRecoveryFocus: identity };
    const select = (historyOnly = false) => measure("open-turn-selection", () => this.dispatchCommand(
      "task.select",
      {
        ...params,
        ...(queued || fastFocus || historyOnly ? { [SELECTION_WITHOUT_SNAPSHOT]: true } : {}),
        streamId: entry.streamId,
        provider: entry.provider,
        threadId: entry.threadId,
        taskTitle: taskDisplayTitle(entry),
      },
      context,
      {
        target: this.commandTaskTarget({
          streamId: entry.streamId,
          provider: entry.provider,
          projectRoot: entry.projectRoot,
          threadId: entry.threadId,
        }),
      },
    ));
    if (!record && !indexedMessage) {
      // A retained turn can have its original history and items without a
      // provider terminal to index in the journal. Resolve it by exact scope.
      const response = await measure("open-turn-history-response", () => this.#openHistoryOnlyResponse({
        streamId: entry.streamId, provider: targetProvider, threadId: taskThread,
        focusTurnId: turnId, coldHistory: true, limit: 1, maxAnswerChars: params.maxAnswerChars,
      }, params, { historyContextDeferred: true }, { ...historyContext, addressedFirstPaint: true }));
      const turn = response.history?.focusedItem;
      if (turn?.id !== turnId || turn.provider !== targetProvider || turn.threadId !== turnThread
        || (entry.streamId && response.history.streamId !== entry.streamId)) {
        throw new Error("Ход не найден в журнале");
      }
      if (!historyOnly) await select(true);
      return { ...response, focusedTurn: { provider: targetProvider, taskThreadId: taskThread, turnThreadId: turnThread, turnId } };
    }
    const rawPrompt = String(record?.prompt ?? "");
    const rootUserMessage = (Array.isArray(record?.userMessages) ? record.userMessages : [])
      .find((message) => String(message?.role ?? "") === "user") ?? null;
    const interstream = trustedInterstreamMessageDetails(rawPrompt, {
      origin: record?.messageOrigin ?? record?.origin
        ?? rootUserMessage?.origin ?? rootUserMessage?.messageOrigin,
      clientUserMessageId: record?.clientUserMessageId
        ?? rootUserMessage?.clientUserMessageId ?? rootUserMessage?.clientId,
    });
    const focusedTurn = {
      provider: targetProvider,
      taskThreadId: taskThread,
      turnThreadId: turnThread,
      turnId,
      title: String(record?.title ?? ""),
      prompt: displayUserPrompt(interstream?.text ?? rawPrompt),
      ...(interstream ? { promptAuthor: interstream.author, promptOrigin: interstream.origin } : {}),
      answer: String(record?.body ?? record?.text ?? "").slice(
        0,
        Math.max(1_000, Math.min(Number(params.maxAnswerChars) || 200_000, 200_000)),
      ),
      status: String(record?.status ?? ""),
      ...(record?.completedAt ? { terminalRevision: Number(record.terminalRevision) || 1 } : {}),
      startedAt: record?.startedAt ?? null,
      completedAt: record?.completedAt ?? null,
      ...(indexedMessage ? {
        messages: [{
          itemId: indexedMessage.itemId,
          role: indexedMessage.role,
          text: indexedMessage.text,
          messageKey: indexedMessage.messageKey,
          sourceAlias: indexedMessage.sourceAlias,
          semanticSlot: indexedMessage.semanticSlot,
          pinEligible: indexedMessage.pinEligible === true,
          ...(indexedMessage.clientUserMessageId
            ? { clientUserMessageId: indexedMessage.clientUserMessageId }
            : {}),
          ...(indexedMessage.author ? { author: indexedMessage.author } : {}),
          time: indexedMessage.occurredAt,
          attachments: indexedMessage.attachmentNames.map((name) => ({ name })),
        }],
        focusItemId: indexedMessage.itemId,
      } : {}),
    };
    const historyParams = {
      ...(params.includeQuestionAnswers === true ? { includeQuestionAnswers: true } : {}),
      streamId: entry.streamId,
      provider: targetProvider,
      threadId: taskThread,
      ...(indexedMessage || fastFocus || (record?.completedAt && taskThread === turnThread) ? { focusTurnId: turnId } : {}),
      ...(fastFocus ? { coldHistory: true } : {}),
      limit: fastFocus ? 1 : params.limit,
      maxAnswerChars: params.maxAnswerChars,
    };
    const extra = { focusedTurn, ...(indexedMessage ? { focusedMessage: indexedMessage } : {}) };
    const readFirstPage = () => measure("open-turn-history-response", () => this.#openHistoryOnlyResponse(
      historyParams, params, { ...extra, historyContextDeferred: true }, { ...historyContext, addressedFirstPaint: true },
    ));
    if (historyOnly) return readFirstPage();
    if (fastFocus) {
      const [selection, response] = await Promise.allSettled([
        select(),
        readFirstPage(),
      ]);
      if (selection.status === "rejected") throw selection.reason;
      if (response.status === "rejected") throw response.reason;
      return response.value;
    }
    const selection = await select();
    return measure("open-turn-history-response", () => queued
      ? this.#openHistoryOnlyResponse(historyParams, params, extra, context)
      : this.#openHistoryResponse(selection, historyParams, params, extra, historyContext));
  }
}
