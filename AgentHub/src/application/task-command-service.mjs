export class TaskCommandService {
  constructor({
    resolveTarget,
    pinTitle,
    renameCodexTask,
    expectTitleConfirmation,
    invalidateCatalog,
    runForTask,
    updateRunTitle,
    catalogEntries,
    catalogEntryIsSelected,
    selection,
    saveTitles,
    saveState,
    snapshot,
    readCodexTask,
    archiveCodexTask,
    deleteCodexSettings,
    listCodexTasks,
    codexTaskTitle,
    restoreCodexSettings,
    diffs,
    providerCancel,
    commandTrace = null,
    cancelContextMaintenance = () => null,
    progress,
    dismissedExternalTasks,
    completeRun,
    createTask,
    activeProvider,
    switchProvider,
    workspaceCatalog,
    selectionStore,
    rotateStream,
    prepareTaskCreation,
    providerAvailable = provider => ["codex", "claude"].includes(provider),
    streamHandoff = null,
  }) {
    Object.assign(this, {
      resolveTarget,
      pinTitle,
      renameCodexTask,
      expectTitleConfirmation,
      invalidateCatalog,
      runForTask,
      updateRunTitle,
      catalogEntries,
      catalogEntryIsSelected,
      selection,
      saveTitles,
      saveState,
      snapshot,
      readCodexTask,
      archiveCodexTask,
      deleteCodexSettings,
      listCodexTasks,
      codexTaskTitle,
      restoreCodexSettings,
      diffs,
      providerCancel,
      commandTrace,
      cancelContextMaintenance,
      progress,
      dismissedExternalTasks,
      completeRun,
      createTask,
      activeProvider,
      switchProvider,
      workspaceCatalog,
      selectionStore,
      rotateStream,
      prepareTaskCreation,
      providerAvailable,
      streamHandoff,
    });
  }

  // A Thread created inside an existing Stream continues that Stream, but no
  // provider can resume another provider's native context. Request a Hub-built
  // handoff package so the new Thread does not start blind.
  async #requestStreamHandoff({ stream, provider, previousThread, reason }) {
    if (!this.streamHandoff || !previousThread) return;
    try {
      await this.streamHandoff.request({
        streamId: stream.id,
        targetProvider: provider,
        sourceProvider: previousThread.provider,
        sourceThreadId: previousThread.threadId,
        reason,
      });
    } catch (error) {
      console.warn(`Cannot prepare Stream handoff for ${stream.id}: ${error.message}`);
    }
  }

  #mutateWorkspace(operation, requestId = null) {
    void requestId;
    return Promise.resolve().then(operation);
  }

  async rename(params) {
    const target = await this.resolveTarget(params);
    const title = this.pinTitle(target.provider, target.threadId, String(params.title ?? ""));
    if (!title) throw new Error("Укажите непустое название");
    if (target.provider === "codex") {
      this.expectTitleConfirmation(target.provider, target.threadId, title);
      await this.renameCodexTask(target.threadId, title);
      this.invalidateCatalog();
    }
    const run = this.runForTask(target);
    if (run) this.updateRunTitle(run, title);
    const entry = this.catalogEntries().find((item) => this.catalogEntryIsSelected(item, target));
    if (entry) entry.title = title;
    if (this.catalogEntryIsSelected(target, this.selection.current())) this.selection.setTitle(title);
    await this.saveTitles();
    await this.saveState();
    return { ...await this.snapshot({ refresh: true }), renamedTitle: title };
  }

  async archive(params) {
    const target = await this.resolveTarget(params);
    if (target.provider !== "codex") throw new Error("Claude не поддерживает архивирование");
    if (this.runForTask(target)) throw new Error("Сначала остановите активный ход");
    const archivedThread = await this.readCodexTask(target.threadId);
    await this.archiveCodexTask(target.threadId);
    this.invalidateCatalog();
    this.deleteCodexSettings(target.threadId);
    const [nextThread = null] = (await this.listCodexTasks())
      .filter((item) => item.id !== target.threadId);
    if (this.catalogEntryIsSelected(target, this.selection.current())) {
      this.selection.clearCodex();
      this.diffs.setLatest("");
      if (nextThread) {
        this.selection.selectCodex(nextThread.id, this.codexTaskTitle(nextThread));
        this.restoreCodexSettings(nextThread.id);
        this.diffs.setLatest(this.diffs.forTask(this.selection.current()));
      }
    }
    await this.saveState();
    return {
      ...await this.snapshot({ refresh: true }),
      archivedThread: archivedThread ?? { id: target.threadId },
      nextThread,
    };
  }

  async diff(params) {
    const target = await this.resolveTarget(params);
    const run = this.runForTask(target);
    const text = run ? await this.diffs.refresh(run) : this.diffs.forTask(target);
    return { text, empty: !text };
  }

  async cancel(params) {
    const commandId = params.clientTraceId;
    const measure = (stage, operation, metadata) => commandId && this.commandTrace?.measureBestEffort
      ? this.commandTrace.measureBestEffort({ commandId, stage, transport: "runtime", metadata }, operation)
      : operation();
    const target = await measure("cancel-run-target", () => this.resolveTarget(params));
    const run = this.runForTask(target);
    if (params.expectedRunId && (!run || run.id !== params.expectedRunId
      || (run.turnId ?? null) !== (params.expectedTurnId ?? null))) {
      return { accepted: false, state: "selection-changed", message: "Исходный ход больше не удерживает ресурс" };
    }
    if (params.expectedMaintenanceReservationId) {
      if (run) return { accepted: false, state: "selection-changed" };
      return await measure("cancel-run-preparation", () => this.cancelContextMaintenance(target, {
        reservationId: params.expectedMaintenanceReservationId, wakeQueue: false,
      })) ?? { accepted: false, state: "selection-changed" };
    }
    if (!run) return await measure("cancel-run-preparation", () => this.cancelContextMaintenance(target))
      ?? { accepted: false, message: "В выбранном потоке сейчас ничего не выполняется" };
    const span = commandId ? this.commandTrace?.startBestEffortSpan?.({
      commandId, stage: "cancel-run-provider", transport: "runtime", recordStarted: true,
      metadata: { provider: run.provider, threadId: run.threadId, turnId: run.turnId, runId: run.id },
    }) : null;
    let result;
    try {
      result = await this.providerCancel(run);
    } catch (error) {
      span?.finish({ outcome: "failed", metadata: { decision: "provider-error", observer: Boolean(run.observer) } });
      throw error;
    }
    const observer = Boolean(run.observer);
    if (span) {
      const decision = result.stopRequested ? "stop-requested"
        : result.interruptFailed ? (result.accepted ? "already-ended-reconciled" : "interrupt-unconfirmed")
        : observer || result.detach ? "observer-detach-required"
        : result.accepted ? "provider-accepted" : "provider-declined";
      span.finish({
        outcome: result.accepted || result.detach ? "succeeded" : "failed",
        metadata: { decision, observer },
      });
    }
    if (result.interruptFailed) {
      if (observer) {
        this.progress.setStage(run, result.message);
        return { ...result, message: `${result.message}. Параллельный ход не будет запущен.` };
      }
      return result;
    }
    if (!observer && !result.detach) return result;
    if (observer) this.dismissedExternalTasks.add(run);
    await measure("cancel-run-observer-finalize", async () => {
      await this.progress.finish(run, observer && result.stopRequested
        ? "Остановка запрошена; наблюдение отключено."
        : observer
          ? "Наблюдение отключено; внешний ход продолжает работу."
          : "Наблюдение отключено; внешний Claude продолжает работу.");
      await this.completeRun(run);
    });
    if (!observer) return result;
    return {
      accepted: true,
      message: result.stopRequested
        ? "Запрошена остановка этого потока. Пока внешний ход фактически активен, новые сообщения будут сохранены, а не запущены параллельно."
        : "Отключил наблюдение. Внешний Claude продолжает работу; новые сообщения будут сохранены до его завершения.",
    };
  }

  async create(params = {}, context = {}) {
    const commandId = params.clientTraceId;
    const measure = (stage, operation) => commandId && this.commandTrace?.measureBestEffort
      ? this.commandTrace.measureBestEffort({ commandId, stage, transport: "runtime" }, operation)
      : operation();
    const normalizedSourceStreamId = String(params.sourceStreamId ?? "").trim();
    let workspace = null;
    let stream = null;
    let sourceStream = null;
    if (params.streamId) {
      stream = this.workspaceCatalog.stream(params.streamId);
      if (!stream) throw new Error("Stream не найден");
      workspace = this.workspaceCatalog.workspace(stream.workspaceId);
    } else if (normalizedSourceStreamId) {
      sourceStream = this.workspaceCatalog.stream(normalizedSourceStreamId);
      if (!sourceStream) throw new Error("Исходный Stream не найден");
      workspace = this.workspaceCatalog.workspace(sourceStream.workspaceId);
      if (!workspace) throw new Error("Workspace исходного Stream не найден");
    } else if (params.workspaceId) {
      workspace = this.workspaceCatalog.workspace(params.workspaceId);
      if (!workspace) throw new Error("Workspace не найден");
    }
    if (stream && params.settings && typeof this.workspaceCatalog.updateStreamSettings === "function") {
      stream = await this.#mutateWorkspace(
        () => measure("task-create-catalog-settings", () => this.workspaceCatalog.updateStreamSettings(stream.id, params.settings)),
        `desktop-stream-settings:${stream.id}`,
      );
    }
    const streamSettings = {
      ...(stream?.settings ?? sourceStream?.settings ?? {}),
      ...(params.settings && typeof params.settings === "object" ? params.settings : {}),
    };
    const provider = String(params.provider ?? streamSettings.provider ?? this.activeProvider()).trim();
    if (!this.providerAvailable(provider)) throw new Error("Неизвестный или отключённый агент");
    if (provider !== "opencode" && provider !== this.activeProvider()) await this.switchProvider(provider);
    if (!stream && workspace) {
      stream = await this.#mutateWorkspace(() => measure("task-create-catalog-stream", () => this.workspaceCatalog.createStream({
        workspaceId: workspace.id,
        name: params.streamName,
        settings: streamSettings,
      })), `desktop-stream-create:${workspace.id}`);
    } else if (!workspace) {
      workspace = await this.#mutateWorkspace(() => measure("task-create-catalog-workspace", () => this.workspaceCatalog.createWorkspace({
        name: String(params.workspaceName ?? "New Workspace").trim(),
      })), "desktop-workspace-create");
      stream = await this.#mutateWorkspace(() => measure("task-create-catalog-stream", () => this.workspaceCatalog.createStream({
        workspaceId: workspace.id,
        name: params.streamName,
        ...(provider === "opencode" ? { settings: { ...streamSettings, provider } } : {}),
      })), `desktop-stream-create:${workspace.id}`);
    }
    const workingDirectory = [
      params.workingDirectory,
      streamSettings.workingDirectory,
      workspace?.settings?.workingDirectory,
      streamSettings.project,
    ].map((value) => String(value ?? "").trim()).find(Boolean) ?? "";
    const previousThread = params.streamId && typeof this.workspaceCatalog.activeThread === "function"
      ? this.workspaceCatalog.activeThread(stream.id)
      : null;
    let creationTarget;
    if (typeof this.prepareTaskCreation === "function") {
      creationTarget = await measure("task-create-preparation", () => this.prepareTaskCreation({
        ...streamSettings,
        workingDirectory,
        provider,
        streamId: stream.id,
        title: workspace?.name ?? "",
        ...(String(params.taskId ?? "").trim() ? {
          taskId: params.taskId,
          taskNumber: params.taskNumber,
        } : {}),
      }));
    } else {
      this.selectionStore.setThread(null, {
        provider,
        streamId: stream.id,
        title: workspace.name,
      });
      await this.saveState();
    }
    const created = await measure("task-create-provider", () => provider === "opencode" && creationTarget
      ? this.createTask(creationTarget) : this.createTask());
    if (created?.threadId) {
      await this.#mutateWorkspace(() => measure("task-create-catalog-bind", () => this.workspaceCatalog.bindThread({
        provider: created.provider,
        threadId: created.threadId,
        streamId: stream.id,
        projectRoot: created.projectRoot,
        source: params.streamId ? "rebirth" : "created",
      })), `desktop-thread-bind:${created.provider}:${created.threadId}`);
    }
    if (params.streamId && previousThread?.threadId !== created?.threadId) {
      await this.#requestStreamHandoff({
        stream,
        provider,
        previousThread,
        reason: params.handoffReason,
      });
    }
    this.selectionStore.setThread(created?.threadId ?? null, {
      provider,
      streamId: stream.id,
      title: created?.title ?? workspace.name,
    });
    this.invalidateCatalog();
    await measure("task-create-state-save", () => this.saveState());
    return {
      ...(context.taskBoardOpenCode && provider === "opencode" ? {}
        : await measure("task-create-snapshot", () => this.snapshot({ refresh: true }))),
      createdTask: {
        ...created,
        streamId: stream.id,
        taskTitle: created?.title ?? workspace.name,
      },
      clientId: String(context?.clientId ?? "").trim() || null,
    };
  }

  async rotate(params = {}) {
    const target = await this.resolveTarget(params);
    if (!["codex", "claude"].includes(target.provider)) {
      throw new Error(`Ротация не поддерживается для агента ${target.provider}`);
    }
    if (this.runForTask(target)) throw new Error("Сначала завершите или остановите текущий ход");
    const binding = this.workspaceCatalog.thread({
      provider: target.provider,
      threadId: target.threadId,
    });
    const streamId = String(params.streamId ?? binding?.streamId ?? "").trim();
    const stream = streamId ? this.workspaceCatalog.stream(streamId) : null;
    if (!binding || !stream || binding.streamId !== stream.id) throw new Error("Stream не найден");
    const workspace = this.workspaceCatalog.workspace(stream.workspaceId);
    if (!workspace) throw new Error("Workspace не найден");

    const workingDirectory = [
      params.workingDirectory,
      stream.settings?.workingDirectory,
      workspace.settings?.workingDirectory,
    ].map((value) => String(value ?? "").trim()).find(Boolean) ?? "";
    if (target.provider === "claude") {
      const created = await this.create({
        streamId: stream.id,
        provider: "claude",
        handoffReason: params.handoffReason ?? "manual-rotation",
        ...(workingDirectory ? { workingDirectory } : {}),
      });
      const claudeThreadId = String(created?.createdTask?.threadId ?? "").trim();
      if (!claudeThreadId) throw new Error("Не удалось создать новый Thread Claude");
      return {
        ...created,
        rotation: {
          sourceThreadId: target.threadId,
          threadId: claudeThreadId,
          streamId: stream.id,
        },
      };
    }

    const rotated = await this.rotateStream({
      ...target,
      streamId: stream.id,
      ...(workingDirectory ? { workingDirectory } : {}),
    });
    const threadId = String(rotated?.thread?.id ?? "").trim();
    if (!threadId) throw new Error("Codex App Server не создал новый Thread");
    return {
      ...await this.snapshot({ refresh: true }),
      rotation: {
        sourceThreadId: target.threadId,
        threadId,
        streamId: stream.id,
      },
    };
  }
}
