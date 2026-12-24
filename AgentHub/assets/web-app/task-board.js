"use strict";

(() => {
  const modalOverlays = window.AgentHubModalOverlays;
  const t = (key, fallback, parameters = {}) => window.AgentHubInterfaceLanguage?.text(key, parameters)
    ?? fallback.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/gu, (token, name) => parameters[name] ?? token);

  function fitTaskCardWidth({ baseWidth, maxWidth, maxHeight, measureHeight } = {}) {
    const minimum = Math.max(1, Math.ceil(Number(baseWidth) || 0));
    const maximum = Math.max(minimum, Math.floor(Number(maxWidth) || minimum));
    const heightLimit = Math.max(1, Number(maxHeight) || 0);
    if (typeof measureHeight !== "function" || measureHeight(minimum) <= heightLimit) return minimum;
    if (measureHeight(maximum) > heightLimit) return maximum;

    let lower = minimum;
    let upper = maximum;
    while (upper - lower > 1) {
      const candidate = Math.floor((lower + upper) / 2);
      if (measureHeight(candidate) <= heightLimit) upper = candidate;
      else lower = candidate;
    }
    return upper;
  }

  function fitTaskCardHeight({ contentHeight, maxHeight } = {}) {
    const maximum = Math.max(1, Math.floor(Number(maxHeight) || 0));
    return Math.min(maximum, Math.max(1, Math.ceil(Number(contentHeight) || 0)));
  }

  window.AgentHubTaskCardSizing = Object.freeze({
    fitHeight: fitTaskCardHeight,
    fitWidth: fitTaskCardWidth,
  });

  function cleanupValue(value, fallback = t("board.cleanup.none", "<нет>")) {
    const text = String(value ?? "");
    return text.trim() ? text : fallback;
  }

  function cleanupPaths(title, values) {
    const paths = (Array.isArray(values) ? values : []).map((value) => cleanupValue(value)).filter(Boolean);
    return [`${title}:`, ...(paths.length ? paths.map((value) => `  - ${value}`) : [`  - ${t("board.cleanup.none", "<нет>")}`])];
  }

  function taskCleanupConfirmationText(confirmation = {}) {
    const preview = confirmation.preview ?? {};
    if (preview.retainedWithoutCleanup) return t("board.cleanup.retained", "Карточка будет закрыта. Статус работы, ветки, рабочие копии и история сохранятся.");
    if (preview.archive && preview.remainingArtifacts?.length) {
      return [t("board.cleanup.leftArtifacts", "Останутся файлы и ветки:"), ...preview.remainingArtifacts.map(item => {
        if (item.kind === "worktree_registration") return t("board.cleanup.worktree", "Запись worktree: ") + item.path;
        if (item.kind === "unverified_repository") return [t("board.cleanup.repoUnverified", "Репозиторий не проверен"), item.path, item.name].filter(Boolean).join(" · ");
        return item.path ?? [item.name, item.repositoryRoot].filter(Boolean).join(" · ");
      })].join("\n");
    }
    const lines = [t("board.cleanup.gitHeading", "Состояние Git задачи:")];
    const workspaces = Array.isArray(preview.workspaces) ? preview.workspaces : [];
    if (!workspaces.length) lines.push(`  ${t("board.cleanup.noWorktree", "Управляемая рабочая копия отсутствует")}`);
    for (const [index, workspace] of workspaces.entries()) {
      const status = workspace.dirty === true ? t("board.cleanup.dirty", "есть изменения") : t("board.cleanup.clean", "без изменений");
      lines.push(
        `  ${t("board.cleanup.worktreeNumber", "Рабочая копия {index}:", { index: index + 1 })}`,
        `    ${t("board.cleanup.branch", "Ветка: {branch}", { branch: cleanupValue(workspace.branch) })}`,
        `    ${t("board.cleanup.worktreePath", "Путь рабочей копии: {path}", { path: cleanupValue(workspace.projectRoot) })}`,
        `    ${t("board.cleanup.head", "Коммит HEAD: {commit}", { commit: cleanupValue(workspace.headCommit) })}`,
        `    ${t("board.cleanup.status", "Состояние: {status}", { status })}`,
        ...cleanupPaths(`    ${t("board.cleanup.pathsChanged", "Изменённые пути")}`, workspace.changedPaths),
        ...cleanupPaths(`    ${t("board.cleanup.pathsUntracked", "Неотслеживаемые пути")}`, workspace.untrackedPaths),
        ...cleanupPaths(preview.deleteWorktreeContents
          ? `    ${t("board.cleanup.ignoredRemoving", "Игнорируемые данные (будут удалены)")}`
          : `    ${t("board.cleanup.ignoredRetaining", "Игнорируемые данные (будут сохранены)")}`, workspace.ignoredPaths),
      );
    }
    const status = preview.dirty === true ? t("board.cleanup.dirty", "есть изменения") : t("board.cleanup.clean", "без изменений");
    lines.push("", t("board.cleanup.gitSummary", `Общее состояние Git: ${status}`, { status }), "", t("board.cleanup.resultHeading", "Результат и публикация:"));
    const references = Array.isArray(preview.gitReferences) ? preview.gitReferences : [];
    if (!references.length) lines.push(`  ${t("board.cleanup.noResult", "Результирующий коммит отсутствует")}`);
    for (const [index, reference] of references.entries()) {
      const status = reference.published === true ? t("board.cleanup.published", "опубликован") : t("board.cleanup.unpublished", "не опубликован");
      lines.push(
        `  ${t("board.cleanup.resultNumber", "Результат {index}:", { index: index + 1 })}`,
        `    ${t("board.cleanup.repository", "Репозиторий: {path}", { path: cleanupValue(reference.projectRoot) })}`,
        `    ${t("board.cleanup.branch", "Ветка: {branch}", { branch: cleanupValue(reference.branch) })}`,
        `    ${t("board.cleanup.resultCommit", "Результирующий коммит: {commit}", { commit: cleanupValue(reference.resultCommit) })}`,
        `    ${t("board.cleanup.publicationStatus", `Состояние публикации: ${status}`, { status })}`,
        `    ${t("board.cleanup.publicationRevision", "Ревизия публикации: {revision}", { revision: cleanupValue(reference.publishedRevision) })}`,
        `    ${t("board.cleanup.publicationGeneration", "Поколение публикации: {generation}", { generation: cleanupValue(reference.publicationGeneration) })}`,
      );
    }
    lines.push("", t("board.cleanup.willDelete", "Будет удалено:"));
    const deleting = Array.isArray(preview.deleting) ? preview.deleting : [];
    if (!deleting.length) lines.push(`  ${t("board.cleanup.nothing", "ничего")}`);
    for (const item of deleting) {
      const target = cleanupValue(item.path ?? item.name);
      const repository = cleanupValue(item.repositoryRoot, "");
      const type = cleanupValue(item.kind, t("common.unknown", "неизвестно"));
      lines.push(`  ${t("board.cleanup.type", "Тип: {type}", { type })}`,
        item.path != null ? `  ${t("board.cleanup.path", "Путь: {path}", { path: target })}`
          : `  ${t("board.cleanup.name", "Имя: {name}", { name: target })}`);
      if (repository) lines.push(`  ${t("board.cleanup.repository", "Репозиторий: {path}", { path: repository })}`);
    }
    if (confirmation.warning) lines.push("", t("board.cleanup.serverMessage", "Сообщение сервера:"), String(confirmation.warning));
    return lines.join("\n");
  }

  let dismissCleanupConfirmation = null;

  function showTaskCleanupConfirmation(text, { action, task, deletingCount, remaining, submit } = {}) {
    if (dismissCleanupConfirmation?.() === false) throw new Error(t("board.cleanup.waitConfirmation", "Дождитесь завершения текущего подтверждения."));
    return new Promise((resolve, reject) => {
      const removing = action === "board-task-remove";
      const opener = document.activeElement;
      const dialog = document.createElement("dialog");
      dialog.className = "task-delete-modal";
      dialog.setAttribute("data-task-cleanup-modal", "");
      dialog.setAttribute("data-task-cleanup-action", removing ? "remove" : "complete");
      dialog.setAttribute("aria-labelledby", "task-cleanup-title");
      dialog.setAttribute("aria-describedby", "task-cleanup-summary task-cleanup-helper");
      dialog.tabIndex = -1;
      const section = document.createElement("section");
      const eyebrow = document.createElement("p");
      eyebrow.className = "eyebrow";
      eyebrow.textContent = removing ? t("ui.deleteTaskTitle", "Удаление задачи") : t("board.cleanup.closeTitle", "Закрытие задачи");
      const title = document.createElement("h2");
      title.id = "task-cleanup-title";
      const label = removing ? t("ui.deleteTask", "Удалить задачу") : t("board.cleanup.closeAction", "Закрыть задачу");
      const confirmLabel = remaining ? t("board.cleanup.yes", "Да") : label;
      const taskNumber = task?.taskNumber ? ` ${task.taskNumber}` : "";
      title.textContent = remaining ? t("board.cleanup.closeAnyway", "Всё равно закрыть?")
        : removing ? t("board.cleanup.deleteQuestion", "Удалить задачу{task} безвозвратно?", { task: taskNumber })
          : t("board.cleanup.closeQuestion", "Закрыть задачу{task}?", { task: taskNumber });
      const summary = document.createElement("p");
      summary.id = "task-cleanup-summary";
      summary.textContent = removing
        ? t("board.cleanup.irreversible", "Карточка и вся рабочая папка задачи вместе с локальными файлами будут удалены без возможности восстановления.")
        : t("board.cleanup.archived", "Задача будет закрыта и останется доступной в архиве.");
      const helper = document.createElement("p");
      helper.id = "task-cleanup-helper";
      helper.textContent = deletingCount > 0
        ? (removing ? t("board.cleanup.gitIgnored", "В список удаления входят и файлы, игнорируемые Git.")
          : t("board.cleanup.onlyPreview", "Будут удалены только Git-артефакты, перечисленные в предпросмотре."))
        : t("board.cleanup.gitKept", "Git-артефакты не будут удалены.");
      const technical = document.createElement("details");
      technical.className = "task-cleanup-technical";
      technical.open = remaining;
      const technicalHeading = document.createElement("summary");
      technicalHeading.textContent = t("board.cleanup.technical", "Технические сведения");
      const preview = document.createElement("pre");
      preview.className = "task-cleanup-preview";
      preview.textContent = text;
      technical.append(technicalHeading, preview);
      const errorMessage = document.createElement("p");
      errorMessage.className = "task-cleanup-error";
      errorMessage.setAttribute("role", "alert");
      errorMessage.hidden = true;
      section.append(eyebrow, title, summary, helper, technical, errorMessage);
      const footer = document.createElement("footer");
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "board-task-quiet";
      cancel.textContent = t("common.cancel", "Отмена");
      cancel.setAttribute("data-task-cleanup-cancel", "");
      const accept = document.createElement("button");
      accept.type = "button";
      accept.className = removing ? "task-delete-confirm" : "board-task-primary";
      accept.textContent = confirmLabel;
      accept.setAttribute("data-task-cleanup-confirm", "");
      footer.append(cancel, accept);
      dialog.append(section, footer);
      let settled = false;
      let busy = false;
      let failed = false;
      let uninstall = () => {};
      const settle = (confirmed) => {
        if (settled) return;
        settled = true;
        uninstall();
        if (dismissCleanupConfirmation === dismiss) dismissCleanupConfirmation = null;
        if (dialog.open) dialog.close();
        dialog.remove();
        if (opener?.isConnected && !opener.disabled) opener.focus();
        resolve(confirmed);
        return true;
      };
      const dismiss = () => {
        if (busy) { modalOverlays.activateOverlay(dialog); return false; }
        return settle(false);
      };
      dismissCleanupConfirmation = dismiss;
      cancel.addEventListener("click", dismiss);
      accept.addEventListener("click", async () => {
        if (busy || failed || settled) return;
        busy = true;
        dialog.setAttribute("aria-busy", "true");
        cancel.disabled = accept.disabled = true;
        technical.inert = true;
        accept.textContent = removing ? t("board.cleanup.deleting", "Удаляю…") : t("board.cleanup.closing", "Закрываю…");
        dialog.focus();
        try {
          await submit();
          busy = false;
          settle(true);
        } catch (error) {
          busy = false;
          failed = true;
          dialog.setAttribute("aria-busy", "false");
          cancel.disabled = false;
          technical.inert = false;
          accept.textContent = confirmLabel;
          errorMessage.textContent = t("board.cleanup.actionFailed", "Не удалось выполнить действие. Отмените подтверждение и откройте его заново.");
          preview.textContent += `\n\n${t("board.cleanup.serverError", "Ошибка сервера:")}\n${String(error?.message ?? error)}`;
          errorMessage.hidden = false;
          cancel.focus();
          // The original command has settled as an error. Keep its explanation
          // visible, but never create an implicit retry with a fresh identity.
          reject(error);
        }
      });
      dialog.addEventListener("keydown", event => {
        if (event.key !== "Tab") return;
        const controls = [technicalHeading, cancel, accept].filter(n => !n.disabled && !n.closest("[inert]"));
        if (busy || (event.shiftKey && document.activeElement === controls[0])) {
          event.preventDefault(); (controls.at(-1) ?? dialog).focus();
        } else if (!event.shiftKey && document.activeElement === controls.at(-1)) {
          event.preventDefault(); controls[0]?.focus();
        }
      });
      dialog.addEventListener("close", dismiss);
      uninstall = modalOverlays.installDismissibleOverlay({ dialog, close: dismiss, returnFocus: () => opener });
      document.body.append(dialog);
      try {
        dialog.showModal();
        cancel.focus();
      } catch (error) {
        settled = true;
        uninstall();
        if (dismissCleanupConfirmation === dismiss) dismissCleanupConfirmation = null;
        dialog.remove();
        reject(error);
      }
    });
  }

  async function confirmTaskCleanup({ confirmation, action, params = {}, request, confirm = showTaskCleanupConfirmation } = {}) {
    if (typeof request !== "function") throw new TypeError("Task cleanup request is required");
    if (typeof confirm !== "function") throw new TypeError("Task cleanup confirmation UI is required");
    if (confirmation?.previewOmitted) throw new Error(t("board.cleanup.tooManyArtifacts", "Список артефактов слишком велик для подтверждения"));
    const text = taskCleanupConfirmationText(confirmation);
    const confirmedParams = structuredClone({
      ...params,
      confirmCleanup: true,
      expectedCleanupToken: confirmation?.cleanupToken,
      ...(confirmation?.preview?.archive ? {
        completionMode: "archive", retainArtifacts: confirmation.preview.retainArtifacts,
      } : {}),
    });
    const remaining = Boolean(confirmation?.preview?.archive && confirmation.preview.remainingArtifacts?.length);
    let submission;
    const submit = () => submission ??= Promise.resolve().then(() => request(action, confirmedParams));
    if (!await confirm(text, { action, task: structuredClone(confirmation?.task), remaining,
      deletingCount: Array.isArray(confirmation?.preview?.deleting) ? confirmation.preview.deleting.length : 0,
      submit })) return { confirmed: false, text, result: null };
    const result = await submit();
    return { confirmed: true, text, result };
  }

  async function readArchiveCleanupPreview(capsule, readPage) {
    const { cleanupToken, previewIdentity } = capsule;
    if (!capsule.archivePreview || !capsule.previewOmitted || !previewIdentity?.sha256) {
      throw new Error(t("board.cleanup.cannotReadArtifacts", "Не удалось прочитать список артефактов задачи"));
    }
    const chunks = [];
    let offset = 0;
    do {
      const page = await readPage({ cleanupToken, previewSha256: previewIdentity.sha256, offset });
      if (page?.offset !== offset || typeof page.chunk !== "string" || !page.chunk.length
          || (page.nextOffset !== null && page.nextOffset !== offset + page.chunk.length)) {
        throw new Error(t("board.cleanup.wrongArtifactPage", "Страница списка артефактов не соответствует исходному предпросмотру"));
      }
      chunks.push(page.chunk);
      offset = page.nextOffset;
    } while (offset !== null);
    const raw = chunks.join("");
    const bytes = new TextEncoder().encode(raw);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const hash = Array.from(digest, value => value.toString(16).padStart(2, "0")).join("");
    if (bytes.length !== previewIdentity.bytes || hash !== previewIdentity.sha256) {
      throw new Error(t("board.cleanup.wrongArtifactList", "Список артефактов не соответствует исходному предпросмотру"));
    }
    const preview = JSON.parse(raw);
    if (preview.archive !== true) throw new Error(t("board.cleanup.notArchivePreview", "Ответ не является предпросмотром архивации"));
    return { ...capsule, preview, previewOmitted: false };
  }

  window.AgentHubTaskCleanupConfirmation = Object.freeze({
    confirm: confirmTaskCleanup,
    readArchivePreview: readArchiveCleanupPreview,
    format: taskCleanupConfirmationText,
  });

  function createAutoGrowTextarea({ textarea, getStyle = (element) => window.getComputedStyle(element) } = {}) {
    function resize() {
      if (!textarea) return 0;
      textarea.style.height = "auto";
      const style = getStyle(textarea);
      const height = Math.max(0, Math.ceil(
        (Number(textarea.scrollHeight) || 0)
        + numericCssValue(style?.borderTopWidth)
        + numericCssValue(style?.borderBottomWidth),
      ));
      textarea.style.height = `${height}px`;
      return height;
    }

    textarea?.addEventListener("input", resize);
    resize();
    return Object.freeze({ resize });
  }

  window.AgentHubTaskCardEditor = Object.freeze({ createAutoGrowTextarea });

  function createDeleteDialog({ dialog, cancelButton, confirmButton, description, errorMessage, onConfirm,
    fallbackFocus = () => null } = {}) {
    let pendingTaskId = null;
    let busy = false;
    let opener = null;

    function close({ force = false, restoreFocus = true } = {}) {
      if (busy && !force) {
        modalOverlays?.activateOverlay(dialog);
        return;
      }
      pendingTaskId = null;
      busy = false;
      if (dialog?.open) dialog.close?.();
      dialog?.removeAttribute?.("open");
      if (restoreFocus) (opener?.isConnected ? opener : fallbackFocus())?.focus?.();
    }

    function request(taskId, { title = "", returnFocus = dialog?.ownerDocument?.activeElement } = {}) {
      if (busy) return;
      pendingTaskId = taskId ?? null;
      if (pendingTaskId == null || !dialog) return;
      opener = returnFocus;
      if (description) description.textContent = t("board.cleanup.deleteDescription",
        `Карточка "${title}" и вся рабочая папка задачи с локальными файлами будут удалены без возможности восстановления. Чтобы сохранить карточку, отмените удаление и выберите t("board.task.archive", "Закрыть в архив").`, { title });
      if (errorMessage) { errorMessage.textContent = ""; errorMessage.hidden = true; }
      setBusy(false);
      dialog.showModal?.();
      if (!dialog.open) dialog.setAttribute?.("open", "");
      cancelButton?.focus?.();
    }

    function setBusy(value) {
      busy = value;
      dialog?.setAttribute?.("aria-busy", String(value));
      if (cancelButton) cancelButton.disabled = value;
      if (confirmButton) {
        confirmButton.disabled = value;
        confirmButton.textContent = value ? t("board.cleanup.deleting", "Удаляю…") : t("ui.deleteTask", "Удалить задачу");
      }
    }

    function finish({ succeeded, error = "", cancelled = false } = {}) {
      if (pendingTaskId == null) return;
      setBusy(false);
      if (succeeded) close({ restoreFocus: false });
      else {
        if (errorMessage) {
          errorMessage.textContent = cancelled ? "" : error || t("board.cleanup.deleteFailed", "Не удалось удалить задачу. Повторите попытку.");
          errorMessage.hidden = cancelled;
        }
        cancelButton?.focus?.();
      }
    }

    cancelButton?.addEventListener("click", () => close());
    confirmButton?.addEventListener("click", () => {
      const taskId = pendingTaskId;
      if (taskId == null || busy) return;
      setBusy(true);
      try { onConfirm?.(taskId); }
      catch (error) { finish({ succeeded: false, error: String(error?.message ?? error) }); }
    });
    dialog?.addEventListener("keydown", (event) => {
      if (event.key !== "Tab" || busy) return;
      if (event.shiftKey && dialog.ownerDocument?.activeElement === cancelButton) {
        event.preventDefault(); confirmButton?.focus?.();
      } else if (!event.shiftKey && dialog.ownerDocument?.activeElement === confirmButton) {
        event.preventDefault(); cancelButton?.focus?.();
      }
    });
    modalOverlays?.installDismissibleOverlay({ dialog, close: () => close(),
      returnFocus: () => opener, fallbackFocus });

    return Object.freeze({ request, close, finish });
  }

  window.AgentHubTaskDeleteDialog = Object.freeze({ create: createDeleteDialog });

  function completedAtMs(task) {
    const value = Date.parse(String(task?.completedAt ?? ""));
    return Number.isFinite(value) ? value : 0;
  }

  const TASK_WORKFLOW_STATUSES = Object.freeze([
    "new", "in_progress", "blocked", "testing", "awaiting_implementation", "done",
  ]);
  const TASK_STATUS_PRESENTATION = Object.freeze({
    en: Object.freeze({
      new: Object.freeze({ short: "New", full: "New" }),
      in_progress: Object.freeze({ short: "Progress", full: "In progress" }),
      blocked: Object.freeze({ short: "Blocked", full: "Blocked" }),
      testing: Object.freeze({ short: "Testing", full: "Testing" }),
      awaiting_implementation: Object.freeze({ short: "Awaiting", full: "Awaiting implementation" }),
      done: Object.freeze({ short: "Done", full: "Done" }),
    }),
    ru: Object.freeze({
      new: Object.freeze({ short: "Новая", full: "Новая" }),
      in_progress: Object.freeze({ short: "ВРаботе", full: "В работе" }),
      blocked: Object.freeze({ short: "Блок", full: "Заблокирована" }),
      testing: Object.freeze({ short: "Тест", full: "Тестируется" }),
      awaiting_implementation: Object.freeze({ short: "Прим", full: "К применению" }),
      done: Object.freeze({ short: "Готово", full: "Готово" }),
    }),
  });
  const TASK_STATUS_LANGUAGE_STORAGE_KEY = "agent-hub.task-status-language";

  function normalizedTaskStatusLanguage(value) {
    return value === "interface" || value === "ru" ? "interface" : "en";
  }

  function interfaceTaskStatusLocale() {
    const language = document.documentElement?.lang || "ru";
    return window.AgentHubInterfaceLocalization?.localeFor("system", language) ?? language;
  }

  function taskWorkflowStatus(task) {
    const explicit = String(task?.workflowStatus ?? "").trim().toLowerCase();
    if (TASK_WORKFLOW_STATUSES.includes(explicit)) return explicit;
    if (task?.status === "done") return "done";
    if (["starting", "started"].includes(task?.status)) return "in_progress";
    return "new";
  }

  function taskWorkflowPresentation(task, language = "en") {
    const status = taskWorkflowStatus(task);
    const locale = language === "interface" ? interfaceTaskStatusLocale() : language;
    const translator = window.AgentHubInterfaceLocalization?.forLocale(locale);
    const fallback = (TASK_STATUS_PRESENTATION[locale] ?? TASK_STATUS_PRESENTATION.en)[status];
    if (!translator) return { status, ...fallback };
    return {
      status,
      short: translator.text("board.status." + status + ".short"),
      full: translator.text("board.status." + status + ".full"),
    };
  }

  function syncTaskStatusControl(control, task, language = "en", { pending = false } = {}) {
    if (!control) return { optionsChanged: false, statusChanged: false };
    const desiredOptions = TASK_WORKFLOW_STATUSES.map((workflowStatus) => ({
      value: workflowStatus,
      text: taskWorkflowPresentation({ workflowStatus }, language).full,
    }));
    const currentOptions = Array.from(control.options ?? [], (option) => ({
      value: String(option.value ?? ""),
      text: String(option.textContent ?? option.text ?? ""),
    }));
    const optionsChanged = !sameSnapshotValue(currentOptions, desiredOptions);
    if (optionsChanged) {
      const previous = control.value;
      control.replaceChildren(...desiredOptions.map(({ value, text }) => {
        const option = control.ownerDocument.createElement("option");
        option.value = value;
        option.textContent = text;
        return option;
      }));
      if (pending && TASK_WORKFLOW_STATUSES.includes(previous)) control.value = previous;
    }
    const status = taskWorkflowStatus(task);
    const statusChanged = !pending && control.value !== status;
    if (statusChanged) control.value = status;
    if (optionsChanged || statusChanged) control.__themedSelect?.render();
    return { optionsChanged, statusChanged };
  }

  function storeTaskStatusLanguage(language) {
    try {
      window.localStorage?.setItem(TASK_STATUS_LANGUAGE_STORAGE_KEY, language);
    } catch {
      // The current page can use its choice when browser storage is unavailable.
    }
  }

  function storedTaskStatusLanguage() {
    try {
      const saved = window.localStorage?.getItem(TASK_STATUS_LANGUAGE_STORAGE_KEY);
      const language = normalizedTaskStatusLanguage(saved);
      if (saved === "ru") storeTaskStatusLanguage(language);
      return language;
    } catch {
      return "en";
    }
  }

  function tasksForMode(tasks, { completedOnly = false } = {}) {
    const source = Array.isArray(tasks) ? tasks : [];
    if (!completedOnly) return source.filter((task) => task?.status !== "done");
    return source
      .filter((task) => task?.status === "done")
      .map((task, index) => ({ task, index }))
      .sort((left, right) => completedAtMs(left.task) - completedAtMs(right.task)
        || left.index - right.index)
      .map(({ task }) => task);
  }

  function workspaceTasksForPanel(tasks, workspaceId) {
    const normalizedWorkspaceId = String(workspaceId ?? "").trim();
    if (!normalizedWorkspaceId) return [];
    return (Array.isArray(tasks) ? tasks : []).filter((task) => (
      task?.status !== "done"
      && task?.bucket === "workspace"
      && task?.workspaceId === normalizedWorkspaceId
    ));
  }

  function workspaceTaskSectionsForPanel(tasks, workspaceId, streamId, { streamCollapsed = false } = {}) {
    const workspaceTasks = workspaceTasksForPanel(tasks, workspaceId);
    const normalizedStreamId = String(streamId ?? "").trim();
    if (!normalizedStreamId || streamCollapsed) {
      return Object.freeze({
        streamTasks: [],
        workspaceTasks,
        total: workspaceTasks.length,
      });
    }
    const streamTasks = workspaceTasks.filter((task) => (
      String(task?.streamId ?? "").trim() === normalizedStreamId
    ));
    const remainingWorkspaceTasks = workspaceTasks.filter((task) => (
      String(task?.streamId ?? "").trim() !== normalizedStreamId
    ));
    return Object.freeze({
      streamTasks,
      workspaceTasks: remainingWorkspaceTasks,
      total: workspaceTasks.length,
    });
  }

  function sameSnapshotValue(left, right) {
    if (Object.is(left, right)) return true;
    try {
      return JSON.stringify(left) === JSON.stringify(right);
    } catch {
      return false;
    }
  }

  function changedBoardCards(previous, next) {
    if (previous.length !== next.length) return null;
    const changed = [];
    for (let index = 0; index < next.length; index += 1) {
      const before = previous[index];
      const task = next[index];
      if (sameSnapshotValue(before, task)) continue;
      if (!before || !task || before.id !== task.id || before.bucket !== task.bucket
        || before.workspaceId !== task.workspaceId || before.streamId !== task.streamId
        || (before.status === "done") !== (task.status === "done")
        || taskWorkflowStatus(before) !== taskWorkflowStatus(task)
        || (task.status === "done" && completedAtMs(before) !== completedAtMs(task))) return null;
      changed.push(task);
    }
    return changed;
  }

  function taskBoardSnapshotChanges(current = {}, payload = {}, { initialized = true } = {}) {
    const next = {
      tasks: Array.isArray(payload.tasks) ? payload.tasks : [],
      workspaces: Array.isArray(payload.workspaces) ? payload.workspaces : [],
      columnOrder: Array.isArray(payload.columnOrder) ? payload.columnOrder : [],
      notesComment: String(payload.notesComment ?? ""),
      workspaceNavigation: Array.isArray(payload.workspaceNavigation) ? payload.workspaceNavigation : current.workspaceNavigation ?? [],
      folderNames: Array.isArray(payload.folderNames) ? payload.folderNames : [],
      folderPlacements: Array.isArray(payload.folderPlacements) ? payload.folderPlacements : current.folderPlacements ?? [],
      selectedWorkspaceId: payload.selectedWorkspaceId ?? null,
      selectedStreamId: payload.selectedStreamId ?? null,
      provider: payload.provider === "claude" ? "claude" : "codex",
      conversations: Array.isArray(payload.conversations) ? payload.conversations : [],
      deferredInputs: Array.isArray(payload.deferredInputs) ? payload.deferredInputs : [],
    };
    const previousTasks = current.tasks ?? [];
    const cards = previousTasks === next.tasks ? [] : changedBoardCards(previousTasks, next.tasks);
    const tasksChanged = cards === null || cards.length > 0;
    const workspacesChanged = !sameSnapshotValue(current.workspaces ?? [], next.workspaces);
    const boardLayoutChanged = !initialized
      || workspacesChanged
      || !sameSnapshotValue(current.workspaceNavigation ?? [], next.workspaceNavigation)
      || !sameSnapshotValue(current.folderNames ?? [], next.folderNames)
      || !sameSnapshotValue(current.folderPlacements ?? [], next.folderPlacements)
      || !sameSnapshotValue(current.columnOrder ?? [], next.columnOrder)
      || String(current.notesComment ?? "") !== next.notesComment;
    const panelLayoutChanged = !initialized || workspacesChanged
      || (current.selectedWorkspaceId ?? null) !== next.selectedWorkspaceId
      || (current.selectedStreamId ?? null) !== next.selectedStreamId;
    return {
      next,
      boardChanged: tasksChanged || boardLayoutChanged,
      panelChanged: tasksChanged || panelLayoutChanged,
      boardCards: boardLayoutChanged ? null : cards,
      panelCards: panelLayoutChanged ? null : cards,
      openTaskChanged: !initialized || tasksChanged,
    };
  }

  function streamAvailability(stream, conversations = [], deferredInputs = []) {
    const streamId = String(stream?.id ?? "").trim();
    const threadKeys = new Set((stream?.threads ?? []).map((thread) => (
      `${String(thread?.provider ?? "").trim()}\0${String(thread?.threadId ?? "").trim()}`
    )));
    const activeRuns = (Array.isArray(conversations) ? conversations : []).filter((conversation) => (
      conversation?.running === true && String(conversation?.streamId ?? "").trim() === streamId
    ));
    const queuedInputs = (Array.isArray(deferredInputs) ? deferredInputs : []).filter((input) => (
      String(input?.streamId ?? "").trim() === streamId
      || threadKeys.has(`${String(input?.provider ?? "").trim()}\0${String(input?.threadId ?? "").trim()}`)
    ));
    return Object.freeze({
      active: activeRuns.length > 0,
      activeRunCount: activeRuns.length,
      queuedInputCount: queuedInputs.length,
      free: activeRuns.length === 0 && queuedInputs.length === 0,
    });
  }

  function taskStartActionLabels(task) {
    const reassigning = taskUsesReassignment(task);
    return Object.freeze({
      eyebrow: reassigning ? t("board.task.reassign", "Переназначить Task") : t("board.task.start", "Начать работу"),
      newStreamSubmit: reassigning ? t("board.task.createAndReassign", "Создать Stream и переназначить") : t("board.task.createAndStart", "Создать Stream и начать"),
    });
  }

  function taskUsesReassignment(task) {
    return Boolean(task?.streamId) || ["started", "done"].includes(task?.status) || task?.workflowStatus === "done";
  }

  function taskAttachmentCountLabel(attachments) {
    const count = Array.isArray(attachments) ? attachments.length : 0;
    return count ? t("board.task.attachments", "{count} вложений", { count }) : "";
  }

  function taskAttachmentFiles(files, { limit = 8, maxBytes = 20 * 1024 * 1024 } = {}) {
    const selected = [...(files ?? [])].filter((file) => file && Number(file.size) > 0);
    return {
      accepted: selected.slice(0, limit).filter((file) => Number(file.size) <= maxBytes),
      oversized: selected.slice(0, limit).filter((file) => Number(file.size) > maxBytes).length,
      truncated: Math.max(0, selected.length - limit),
    };
  }

  function taskPresentationUpdate(task, { title = "", description = "" } = {}) {
    return {
      id: String(task?.id ?? "").trim(),
      title: String(title ?? "").trim(),
      description: String(description ?? "").trim(),
    };
  }

  function createTaskReferenceOpenHandler({ getTasks, openTask } = {}) {
    return (event) => {
      const taskId = String(event?.detail?.taskId ?? "");
      const task = (getTasks?.() ?? []).find((item) => item.id === taskId);
      if (!task) return false;
      openTask?.(task);
      return true;
    };
  }

  function taskExecutorPresentation(task, workspaces = []) {
    const workspaceId = String(task?.workspaceId ?? "").trim();
    const streamId = String(task?.streamId ?? "").trim();
    const workspace = (Array.isArray(workspaces) ? workspaces : [])
      .find((candidate) => String(candidate?.id ?? "") === workspaceId);
    if (!workspace) return { label: t("board.task.notAssigned", "Не назначен"), workspace: null, stream: null };
    const workspaceName = String(workspace.name ?? workspaceId).trim() || workspaceId;
    const stream = (Array.isArray(workspace.streams) ? workspace.streams : [])
      .find((candidate) => String(candidate?.id ?? "") === streamId);
    if (!stream) return { label: t("board.task.noAssignedStream", "{workspace} — Stream не назначен", { workspace: workspaceName }), workspace, stream: null };
    const streamName = String(stream.displayName ?? stream.name ?? "").trim()
      || `Stream ${Number(stream.ordinal) || ""}`.trim();
    return { label: `${workspaceName} — ${streamName}`, workspace, stream };
  }

  function taskExecutorStreamName(task, workspaces = []) {
    const presentation = taskExecutorPresentation(task, workspaces);
    if (!presentation.stream) return t("board.task.notAssigned", "Не назначен");
    return String(presentation.stream.displayName ?? presentation.stream.name ?? "").trim()
      || `Stream ${Number(presentation.stream.ordinal) || ""}`.trim();
  }

  function taskWorkLogEntries(task) {
    return (Array.isArray(task?.workLog) ? task.workLog : []).flatMap((entry) => {
      const summary = String(entry?.summary ?? "").trim();
      const provider = String(entry?.provider ?? "").trim();
      const status = String(entry?.status ?? "").trim();
      const turnId = String(entry?.turnId ?? "").trim();
      const createdAt = String(entry?.createdAt ?? "").trim();
      if (!summary && !provider && !status && !turnId) return [];
      return [{
        summary,
        provider,
        status,
        turnId,
        createdAt,
        threadId: String(entry?.threadId ?? "").trim(),
        taskThreadId: String(entry?.taskThreadId ?? entry?.threadId ?? "").trim(),
      }];
    });
  }

  function taskChecklistProgress(task) {
    const checklist = Array.isArray(task?.checklist) ? task.checklist : [];
    return {
      completed: checklist.filter((item) => item?.completed === true).length,
      total: checklist.length,
    };
  }

  function taskWorkLogStatusLabel(status) {
    return ({
      completed: t("board.task.turnComplete", "Завершён"),
      interrupted: t("chat.status.interrupted", "Прерван"),
      failed: t("chat.status.failed", "Ошибка"),
      running: t("board.task.turnRunning", "Выполняется"),
    })[status] ?? status ?? t("board.task.turnUnknown", "Неизвестно");
  }

  function taskWorkLogTimeLabel(value) {
    const timestamp = Date.parse(String(value ?? ""));
    if (!Number.isFinite(timestamp)) return "";
    return new Date(timestamp).toLocaleString("ru-RU", {
      dateStyle: "short",
      timeStyle: "short",
    });
  }


  function orderedDashboardColumnIds(columnOrder = [], availableColumnIds = []) {
    const available = new Set(availableColumnIds);
    const result = [];
    if (available.has("backlog")) result.push("backlog");
    for (const id of columnOrder) {
      if (id === "backlog" || id === "notes" || !available.has(id) || result.includes(id)) continue;
      result.push(id);
    }
    for (const id of available) {
      if (id === "backlog" || id === "notes" || result.includes(id)) continue;
      result.push(id);
    }
    if (available.has("notes")) result.push("notes");
    return result;
  }

  function replaceBoardColumnsPreservingScroll(container, columnNodes) {
    const scrollLeft = Math.max(0, Number(container?.scrollLeft) || 0);
    container.replaceChildren(...columnNodes);
    container.scrollLeft = scrollLeft;
  }

  function replaceBoardColumnRegionsPreservingScroll(regions, orderedIds, renderedColumns) {
    const backlog = renderedColumns.get("backlog");
    const notes = renderedColumns.get("notes");
    const workspaceColumns = orderedIds
      .filter((id) => id !== "backlog" && id !== "notes")
      .map((id) => renderedColumns.get(id))
      .filter(Boolean);
    regions.backlog.replaceChildren(...(backlog ? [backlog] : []));
    replaceBoardColumnsPreservingScroll(regions.workspaces, workspaceColumns);
    regions.notes.replaceChildren(...(notes ? [notes] : []));
  }

  function taskBoardScrollSnapshot(regions) {
    const roots = [regions?.backlog, regions?.workspaces, regions?.notes].filter(Boolean);
    const columns = roots.flatMap((root) => Array.from(
      root.querySelectorAll?.("[data-board-destination]") ?? [],
    )).map((column) => ({
      id: String(column.dataset?.boardDestination ?? ""),
      scrollTop: Math.max(0, Number(
        column.querySelector?.(".task-board-column-list")?.scrollTop,
      ) || 0),
    })).filter(({ id }) => id);
    return Object.freeze({
      workspaceScrollLeft: Math.max(0, Number(regions?.workspaces?.scrollLeft) || 0),
      matrixScrollLeft: Math.max(0, Number(regions?.workspaces?.querySelector?.('[data-task-board-matrix]')?.scrollLeft) || 0),
      matrixScrollTop: Math.max(0, Number(regions?.workspaces?.querySelector?.('[data-task-board-matrix]')?.scrollTop) || 0),
      columns: Object.freeze(columns.map((entry) => Object.freeze(entry))),
    });
  }

  function restoreTaskBoardScroll(regions, snapshot) {
    const matrix = regions?.workspaces?.querySelector?.('[data-task-board-matrix]');
    if (matrix) {
      matrix.scrollLeft = Math.max(0, Number(snapshot?.matrixScrollLeft) || 0);
      matrix.scrollTop = Math.max(0, Number(snapshot?.matrixScrollTop) || 0);
    }
    if (regions?.workspaces) {
      regions.workspaces.scrollLeft = Math.max(
        0,
        Number(snapshot?.workspaceScrollLeft) || 0,
      );
    }
    const saved = new Map((snapshot?.columns ?? []).map(({ id, scrollTop }) => [id, scrollTop]));
    const roots = [regions?.backlog, regions?.workspaces, regions?.notes].filter(Boolean);
    for (const column of roots.flatMap((root) => Array.from(
      root.querySelectorAll?.("[data-board-destination]") ?? [],
    ))) {
      const scrollTop = saved.get(String(column.dataset?.boardDestination ?? ""));
      const list = column.querySelector?.(".task-board-column-list");
      if (list && scrollTop != null) list.scrollTop = Math.max(0, Number(scrollTop) || 0);
    }
  }

  const TASK_CARD = "[data-board-task-id]";
  const MOVABLE_TASK_CARD = TASK_CARD + '[data-board-task-movable="true"]';

  function adjacentTaskCard(sibling, direction) {
    while (sibling && !sibling.matches(TASK_CARD)) sibling = sibling[direction];
    return sibling;
  }

  function taskListInsertion(list, hit, clientY) {
    const card = hit.closest(TASK_CARD);
    let before;
    if (card?.parentElement === list) {
      const bounds = card.getBoundingClientRect();
      before = clientY > bounds.top + bounds.height / 2
        ? adjacentTaskCard(card.nextElementSibling, "nextElementSibling") : card;
    } else {
      before = Array.from(list.children).find((child) => child.matches(TASK_CARD)
        && child.getBoundingClientRect().top > clientY);
    }
    const previous = adjacentTaskCard(before ? before.previousElementSibling : list.lastElementChild, "previousElementSibling");
    const anchor = before ?? previous;
    if (!anchor) return { dropNode: list, markerOffset: "50%", beforeId: null };
    const bounds = anchor.getBoundingClientRect();
    const previousBottom = previous?.getBoundingClientRect().bottom ?? bounds.top;
    const position = before ? (previousBottom + bounds.top) / 2 : bounds.bottom;
    return {
      dropNode: anchor,
      markerOffset: (position - bounds.top - anchor.clientTop) + "px",
      frameSpace: before && previous ? Math.max(2.5, (bounds.top - previousBottom) / 2 + 1) : 2.5,
      frameAbove: previous ?? anchor,
      frameBelow: before ?? anchor,
      beforeId: before?.dataset.boardTaskId ?? null,
      afterId: before ? null : previous.dataset.boardTaskId,
    };
  }

  function createTaskBoardPointerDrag({
    root,
    pointTargetAt = (x, y) => root?.ownerDocument?.elementFromPoint?.(x, y),
    onMove,
    mapDropTarget = (drop) => drop,
    windowTarget = window,
    threshold = 7,
    canDrop = () => true,
    readNativeTask,
  } = {}) {
    let pointer = null;
    let nativeDragTaskId = null;
    let nativeSource = null;
    let suppressClick = false;
    let suppressClickTimer = null;
    let markedNode = null;
    let markedOffset = null;
    let markedFrameSpace = 0;
    let markedScrollArea = null;
    let indicator = null;

    function insideRoot(node) {
      return Boolean(node) && (typeof root?.contains !== "function" || root.contains(node));
    }

    function closest(node, selector) {
      const match = node?.closest?.(selector) ?? null;
      return insideRoot(match) ? match : null;
    }

    function movableCard(node) {
      return closest(node, MOVABLE_TASK_CARD);
    }

    function taskIdOf(card) {
      return String(card?.dataset?.boardTaskId ?? "").trim();
    }

    function positionDropIndicator() {
      const frame = markedNode.getBoundingClientRect();
      const center = markedOffset === "50%" ? frame.top + frame.height / 2
        : frame.top + markedNode.clientTop + Number.parseFloat(markedOffset);
      const scrollArea = markedScrollArea?.getBoundingClientRect();
      indicator.style.visibility = scrollArea && (center < scrollArea.top || center > scrollArea.bottom)
        ? "hidden" : "";
      indicator.style.top = center + "px";
      indicator.style.left = (frame.left - markedFrameSpace) + "px";
      indicator.style.width = (frame.width + 2 * markedFrameSpace) + "px";
    }

    function showDrop(next) {
      const dropNode = next?.dropNode ?? null;
      const offset = next?.markerOffset ?? null;
      const frameSpace = next?.frameSpace ?? (dropNode?.matches?.(TASK_CARD) ? 2.5 : -1);
      if (markedNode === dropNode && markedOffset === offset && markedFrameSpace === frameSpace) return;
      markedNode?.classList?.remove("is-dragover");
      if (indicator) {
        windowTarget.removeEventListener("scroll", positionDropIndicator, true);
        indicator.remove();
      }
      markedNode = dropNode;
      markedOffset = offset;
      markedFrameSpace = frameSpace;
      if (!dropNode) return;
      if (offset === null) {
        dropNode.classList?.add("is-dragover");
      } else {
        indicator ??= node("span", { class: "task-drop-indicator", "aria-hidden": "true", popover: "manual" });
        const frame = windowTarget.getComputedStyle(dropNode);
        const above = next.frameAbove && next.frameAbove !== dropNode ? windowTarget.getComputedStyle(next.frameAbove) : frame;
        const below = next.frameBelow && next.frameBelow !== dropNode ? windowTarget.getComputedStyle(next.frameBelow) : frame;
        for (const [property, value] of [
          ["--drop-corner-before", above.borderBottomLeftRadius],
          ["--drop-corner-after", below.borderTopLeftRadius],
        ]) {
          indicator.style.setProperty(property, numericCssValue(value) + "px");
        }
        indicator.style.setProperty("--drop-frame-space", Math.max(0, frameSpace) + "px");
        markedScrollArea = dropNode.closest(".workspace-task-list, .task-board-column-list");
        positionDropIndicator();
        dropNode.append(indicator);
        // Keep the full stroke visible at the edges of a scrolling task list.
        indicator.showPopover();
        windowTarget.addEventListener("scroll", positionDropIndicator, true);
      }
    }

    function armClickSuppression() {
      suppressClick = true;
      if (suppressClickTimer != null) windowTarget.clearTimeout?.(suppressClickTimer);
      suppressClickTimer = windowTarget.setTimeout?.(() => {
        suppressClick = false;
        suppressClickTimer = null;
      }, 0) ?? null;
    }

    function cleanup({ suppress = false } = {}) {
      const current = pointer;
      pointer = null;
      if (!current) return;
      showDrop(null);
      current.source?.classList?.remove("is-pointer-dragging");
      if (current.captured) {
        try {
          current.source?.releasePointerCapture?.(current.id);
        } catch {
          // Capture can already be lost during blur, cancel, or a board rerender.
        }
      }
      if (suppress && current.active) armClickSuppression();
    }

    function resolveDropTarget(hit, taskId, source, clientY, native = false) {
      const column = closest(hit, "[data-board-destination]");
      if (!column) return null;
      const destination = String(column.dataset?.boardDestination ?? "").trim();
      if (!destination || !canDrop({ taskId, target: column, destination, native })) return null;
      const card = movableCard(hit);
      const beforeId = taskIdOf(card);
      if (beforeId && beforeId === taskId) return null;
      return mapDropTarget({
        destination,
        beforeId: beforeId || null,
        dropNode: beforeId ? card : column,
      }, { source, column, card, clientY, taskId, hit });
    }

    function updateDropTarget(event) {
      const hit = pointTargetAt(event.clientX, event.clientY);
      pointer.drop = resolveDropTarget(hit, pointer.taskId, pointer.source, event.clientY);
      showDrop(pointer.drop);
    }

    function commitDrop(drop, taskId) {
      const { destination, beforeId, afterId } = drop;
      onMove?.(afterId ? { taskId, destination, beforeId, afterId } : { taskId, destination, beforeId });
    }

    function nativeDropTarget(event) {
      const taskId = readNativeTask(event);
      if (!taskId) return null;
      const source = taskId === nativeDragTaskId ? nativeSource : null;
      const drop = resolveDropTarget(event.target, taskId, source, event.clientY, true);
      return drop ? { drop, taskId } : null;
    }

    function nativeOver(event) {
      const target = nativeDropTarget(event);
      showDrop(target?.drop);
      if (target) {
        event.preventDefault();
        event.stopPropagation();
      }
    }

    function nativeLeave(event) {
      const destination = closest(markedNode, "[data-board-destination]");
      const hit = event.relatedTarget ?? pointTargetAt(event.clientX, event.clientY);
      if (!destination?.contains(hit)) showDrop(null);
    }

    function nativeDrop(event) {
      const target = nativeDropTarget(event);
      showDrop(null);
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      commitDrop(target.drop, target.taskId);
    }

    function start(event) {
      if (
        nativeDragTaskId
        || event?.isPrimary === false
        || event?.pointerType === "touch"
        || Number(event?.button ?? 0) !== 0
      ) return;
      const source = movableCard(event.target);
      const taskId = taskIdOf(source);
      if (!taskId) return;
      cleanup();
      pointer = {
        id: event.pointerId,
        taskId,
        source,
        startX: Number(event.clientX) || 0,
        startY: Number(event.clientY) || 0,
        active: false,
        captured: false,
        drop: null,
      };
    }

    function move(event) {
      if (!pointer || event.pointerId !== pointer.id) return;
      if (event.pointerType === "mouse" && Number(event.buttons) === 0) {
        cleanup({ suppress: pointer.active });
        return;
      }
      if (!pointer.active) {
        const distance = Math.hypot(
          (Number(event.clientX) || 0) - pointer.startX,
          (Number(event.clientY) || 0) - pointer.startY,
        );
        if (distance < Math.max(1, Number(threshold) || 1)) return;
        pointer.active = true;
        pointer.source?.classList?.add("is-pointer-dragging");
        try {
          pointer.source?.setPointerCapture?.(pointer.id);
          pointer.captured = true;
        } catch {
          pointer.captured = false;
        }
      }
      event.preventDefault?.();
      updateDropTarget(event);
    }

    function finish(event) {
      if (!pointer || event.pointerId !== pointer.id) return;
      const current = pointer;
      if (current.active) {
        event.preventDefault?.();
        updateDropTarget(event);
      }
      cleanup({ suppress: current.active });
      if (current.active && current.drop) commitDrop(current.drop, current.taskId);
    }

    function cancel(event) {
      if (event?.pointerId != null && pointer && event.pointerId !== pointer.id) return;
      cleanup({ suppress: Boolean(pointer?.active) });
    }

    function blur() {
      nativeDragTaskId = null;
      nativeSource = null;
      cleanup({ suppress: Boolean(pointer?.active) });
      showDrop(null);
    }

    function nativeDragStart(event) {
      const card = closest(event.target, TASK_CARD);
      const taskId = taskIdOf(card);
      if (!taskId) return;
      nativeDragTaskId = taskId;
      nativeSource = card;
      cleanup({ suppress: Boolean(pointer?.active) });
    }

    function nativeDragEnd(event) {
      const taskId = taskIdOf(closest(event.target, TASK_CARD));
      if (!taskId || taskId === nativeDragTaskId) {
        nativeDragTaskId = null;
        nativeSource = null;
      }
    }

    function blockAccidentalClick(event) {
      if (!suppressClick) return;
      suppressClick = false;
      if (suppressClickTimer != null) windowTarget.clearTimeout?.(suppressClickTimer);
      suppressClickTimer = null;
      event.preventDefault?.();
      event.stopImmediatePropagation?.();
    }

    const listeners = [
      ["pointerdown", start, false],
      ["pointermove", move, false],
      ["pointerup", finish, false],
      ["pointercancel", cancel, false],
      ["lostpointercapture", cancel, false],
      ["dragstart", nativeDragStart, true],
      ["dragend", nativeDragEnd, true],
      ["click", blockAccidentalClick, true],
    ];
    if (readNativeTask) listeners.push(["dragenter", nativeOver, false], ["dragover", nativeOver, false],
      ["dragleave", nativeLeave, false], ["drop", nativeDrop, false]);
    for (const [type, listener, capture] of listeners) root?.addEventListener?.(type, listener, capture);
    windowTarget?.addEventListener?.("blur", blur);
    if (readNativeTask) windowTarget?.addEventListener?.("dragend", blur, true);

    return Object.freeze({
      cancelForRerender(changedTasks = null) {
        if (changedTasks && !changedTasks.has(nativeDragTaskId)
          && !changedTasks.has(pointer?.taskId) && !changedTasks.has(taskIdOf(markedNode))) return;
        blur();
      },
      destroy() {
        blur();
        for (const [type, listener, capture] of listeners) {
          root?.removeEventListener?.(type, listener, capture);
        }
        windowTarget?.removeEventListener?.("blur", blur);
        if (readNativeTask) windowTarget?.removeEventListener?.("dragend", blur, true);
        if (suppressClickTimer != null) windowTarget.clearTimeout?.(suppressClickTimer);
        suppressClick = false;
        suppressClickTimer = null;
      },
    });
  }

  window.AgentHubTaskBoardInteraction = Object.freeze({
    createPointerDrag: createTaskBoardPointerDrag,
  });

  window.AgentHubTaskBoardView = Object.freeze({
    createTaskReferenceOpenHandler,
    normalizedTaskStatusLanguage,
    orderedDashboardColumnIds,
    replaceBoardColumnRegionsPreservingScroll,
    replaceBoardColumnsPreservingScroll,
    restoreTaskBoardScroll,
    taskBoardSnapshotChanges,
    taskBoardScrollSnapshot,
    taskAttachmentCountLabel,
    taskAttachmentFiles,
    taskExecutorPresentation,
    taskExecutorStreamName,
    taskPresentationUpdate,
    taskSummaryItems,
    taskWorkLogEntries,
    taskChecklistProgress,
    syncTaskStatusControl,
    taskWorkflowPresentation,
    streamAvailability,
    taskStartActionLabels,
    tasksForMode,
    workspaceTaskSectionsForPanel,
    workspaceTasksForPanel,
  });

  const board = document.querySelector("[data-task-board]");
  const columns = document.querySelector("[data-task-board-columns]");
  const scopeStrip = document.querySelector("[data-task-board-scopes]");
  const scopeTrigger = document.querySelector("[data-task-board-scope-trigger]");
  const scopePopover = document.querySelector("[data-task-board-scope-popover]");
  const scopeSidebar = document.querySelector(".task-board-sidebar");
  const statusFilter = document.querySelector("[data-task-board-status-filter]");
  const settingsToggle = document.querySelector("[data-task-board-settings-toggle]");
  const settingsPanel = document.querySelector("#task-board-settings");
  const groupingToggle = document.querySelector('[data-task-board-grouping-toggle]');
  const groupingSetting = document.querySelector('[data-task-board-grouping-setting]');
  const viewButtons = Array.from(document.querySelectorAll?.("[data-task-board-view]") ?? []);
  const openModeButtons = Array.from(document.querySelectorAll?.("[data-task-open-mode]") ?? []);
  const completedToggle = document.querySelector("[data-task-board-completed-toggle]");
  const statusLanguageButtons = Array.from(document.querySelectorAll?.("[data-task-status-language]") ?? []);
  const workspacePanel = document.querySelector("[data-workspace-task-panel]");
  const activityRail = workspacePanel?.closest("[data-activity-rail]");
  const streamTaskSection = workspacePanel?.querySelector("[data-stream-task-section]");
  const streamPanelList = document.querySelector("[data-stream-task-list]");
  const workspacePanelList = document.querySelector("[data-workspace-task-list]");
  const activityTaskHeading = document.querySelector("[data-activity-task-heading]");
  const taskCardModal = document.querySelector("[data-task-card-modal]");
  const taskCardHome = taskCardModal?.parentElement;
  const taskCardEditor = document.querySelector("[data-task-card-editor]");
  const taskCardTitle = document.querySelector("[data-task-card-title]");
  const taskCardDescription = document.querySelector("[data-task-card-description]");
  const taskTexts = ["requirements", "specification"].map(key => ({
    key,
    preview: document.querySelector("[data-task-preview-" + key + "]"),
    editor: document.querySelector("[data-task-card-" + key + "]"),
  }));
  const taskCardTitleSizer = createAutoGrowTextarea({ textarea: taskCardTitle });
  const taskCardDescriptionSizer = createAutoGrowTextarea({ textarea: taskCardDescription });
  const taskCardContent = document.querySelector(".task-card-content");
  const taskPreviewDescription = document.querySelector("[data-task-preview-description]");
  const taskPreviews = [...taskTexts, { key: "description", preview: taskPreviewDescription }]
    .map(({ key, preview }) => ({ preview, toggle: document.querySelector("[data-task-card-" + key + "-toggle]") }))
    .filter(({ preview, toggle }) => preview && toggle);
  const taskCardSaveButton = taskCardEditor?.querySelector("button[type='submit']");
  const taskCardAttachments = document.querySelector("[data-task-card-attachments]");
  const taskCardAttachmentAdd = document.querySelector("[data-task-card-attachment-add]");
  const taskCardAttachmentInput = document.querySelector("[data-task-card-attachment-input]");
  const taskCardAttachmentHint = document.querySelector("[data-task-card-attachment-hint]");
  const taskCardExecutor = document.querySelector("[data-task-card-executor]");
  const taskCardDiff = document.querySelector("[data-task-card-diff]");
  let diffGeneration = 0;
  const taskCardWorkLog = document.querySelector("[data-task-card-work-log]");
  const taskCardWorkLogEntries = document.querySelector("[data-task-card-work-log-entries]");
  const taskCardStatus = document.querySelector("[data-task-card-status]");
  const taskChecklistProgressOutput = document.querySelector("[data-task-checklist-progress]");
  const taskChecklistAddForm = document.querySelector("[data-task-checklist-add]");
  const taskChecklistAddInput = taskChecklistAddForm?.querySelector("input");
  const taskChecklistAddButton = taskChecklistAddForm?.querySelector("button[type='submit']");
  const taskChecklistItems = document.querySelector("[data-task-checklist-items]");
  const taskChecklistParent = document.querySelector("[data-task-checklist-parent]");
  const taskChecklistParentItem = document.querySelector("[data-task-checklist-parent-item]");
  const taskChecklistParentCard = document.querySelector("[data-task-checklist-parent-card]");
  const taskCardOriginal = document.querySelector("[data-task-card-original]");
  const taskCardOriginalToggle = document.querySelector("[data-task-card-original-toggle]");
  const taskCardOriginalText = document.querySelector("[data-task-card-original-text]");
  const taskCardActions = document.querySelector("[data-task-card-actions]");
  const taskCardActionButtons = document.querySelector("[data-task-card-action-buttons]");
  const taskCardOperationsToggle = document.querySelector("[data-task-card-operations-toggle]");
  const taskCardOperations = document.querySelector("[data-task-card-operations]");
  const taskDeleteModal = document.querySelector("[data-task-delete-modal]");
  const taskDeleteCancel = document.querySelector("[data-task-delete-cancel]");
  const taskDeleteConfirm = document.querySelector("[data-task-delete-confirm]");
  const startModal = document.querySelector("[data-task-start-modal]");
  const startEyebrow = document.querySelector("[data-task-start-eyebrow]");
  const startTitle = document.querySelector("[data-task-start-title]");
  const startOptions = document.querySelector("[data-task-start-options]");
  const startNewForm = document.querySelector("[data-task-start-new]");
  const startNewName = document.querySelector("[data-task-start-new-name]");
  const startProvider = document.querySelector("[data-task-start-provider]");
  const startSubmit = document.querySelector("[data-task-start-submit]");
  if (!board || !columns) return;

  const boardColumnRegions = {
    columns: node("div", {
      class: "task-board-status-columns",
      "data-task-board-status-columns": "",
    }),
  };
  columns.replaceChildren(boardColumnRegions.columns);

  const TaskReferences = window.AgentHubTaskReferences;
  const COLUMN_MIME = "application/x-agent-hub-board-column";
  const COLUMN_TEXT_PREFIX = "agent-hub-column:";
  const TASK_CARD_MODAL_BASE_WIDTH_REM = 34;
  const TASK_CARD_MODAL_EXPANDED_PREVIEW_WIDTH_REM = 44;
  const TASK_CARD_MODAL_MAX_WIDTH_REM = 64;
  const TASK_CARD_MODAL_MAX_HEIGHT_REM = 56;
  const TASK_CARD_MODAL_VIEWPORT_GAP_PX = 32;
  const TASK_CARD_CHECKLIST_PREFERRED_LINES = 3;
  let taskCardEditorSizingFrame = null;

  function storedBoardPreference(name, values, fallback) {
    try {
      const value = window.localStorage?.getItem(`agent-hub.dashboard.${name}`);
      return values.includes(value) ? value : fallback;
    } catch { return fallback; }
  }

  function saveBoardPreference(name, value) {
    try { window.localStorage?.setItem(`agent-hub.dashboard.${name}`, value); }
    catch { /* The choice still applies when browser storage is unavailable. */ }
  }

  const state = {
    tasks: [],
    workspaces: [],
    workspaceNavigation: [],
    folderNames: [],
    folderPlacements: [],
    workspaceActivityOrder: null,
    columnOrder: [],
    notesComment: "",
    selectedWorkspaceId: null,
    selectedStreamId: null,
    provider: "codex",
    conversations: [],
    deferredInputs: [],
    statusLanguage: storedTaskStatusLanguage(),
    completedOnly: false,
    statusFilter: "all",
    boardView: storedBoardPreference("view", ["statuses", "workspaces", "list"],
      window.matchMedia?.("(max-width: 959px)").matches ? "list" : "statuses"),
    groupByWorkspace: storedBoardPreference("group-workspaces", ["on", "off"], "on") === "on",
    collapsedBoardGroups: new Set(),
    taskOpenMode: storedBoardPreference("task-open", ["modal", "side", "both"], "both"),
    boardScope: "all",
    taskCardModalRequested: false,
    openTaskId: null,
    startingTask: null,
    creatingWorkspaceId: null,
    draggingColumnId: null,
    editingTaskId: null,
    editDirty: false,
    savingTaskId: null,
    savingStatusTaskId: null,
    attachingTaskId: null,
    removingTaskId: null,
    completingTaskId: null,
    pendingChecklistActions: new Map(),
    checklistLinkedActionPrompts: new Map(),
    editingChecklistItemId: null,
    snapshotInitialized: false,
  };
  const taskDeleteDialog = createDeleteDialog({
    dialog: taskDeleteModal,
    cancelButton: taskDeleteCancel,
    confirmButton: taskDeleteConfirm,
    description: document.querySelector("[data-task-delete-description]"),
    errorMessage: document.querySelector("[data-task-delete-error]"),
    fallbackFocus: () => taskCardActions.querySelector("[data-task-delete-trigger]"),
    onConfirm: (id) => {
      if (state.removingTaskId != null) return;
      rememberLifecycleFocus(id);
      state.removingTaskId = id;
      emit("remove", { id });
    },
  });

  function node(tag, attributes = {}, children = []) {
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) {
      if (name === "class") element.className = value;
      else if (name === "text") element.textContent = value;
      else if (name.startsWith("on") && typeof value === "function") {
        element.addEventListener(name.slice(2).toLowerCase(), value);
      } else if (value != null) element.setAttribute(name, String(value));
    }
    for (const child of children) element.append(child);
    return element;
  }

  function numericCssValue(value) {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function resizeTaskCardEditor() {
    taskCardEditorSizingFrame = null;
    if (!taskCardModal?.open || !taskCardContent) return;
    taskCardModal.style.removeProperty("inline-size");
    taskCardModal.style.removeProperty("block-size");
    taskCardModal.removeAttribute("data-width-expanded");
    taskCardTitleSizer.resize();
    taskCardDescriptionSizer.resize();
    const editing = taskCardModal.classList.contains("is-editing");
    const header = taskCardModal.querySelector(":scope > header");
    const expanded = editing ? [] : taskPreviews
      .map(({ preview }) => preview)
      .filter(preview => preview.classList.contains("is-expanded") && !preview.hasAttribute("data-empty"));
    function sizeExpandedPreviews(contentHeight) {
      if (!expanded.length) return;
      const bottomPadding = numericCssValue(window.getComputedStyle(taskCardContent).paddingBottom);
      for (const preview of expanded) {
        const block = preview.parentElement;
        const top = block.getBoundingClientRect().top - taskCardContent.getBoundingClientRect().top;
        const controlsHeight = block.offsetHeight - preview.offsetHeight;
        // A later field can start below the fold. Give it reading room even with earlier fields open.
        const available = Math.max(contentHeight / 2, contentHeight - top - controlsHeight - bottomPadding);
        preview.style.setProperty("--task-card-preview-room", Math.floor(available) + "px");
      }
    }
    if (taskCardIsDocked()) {
      sizeExpandedPreviews(taskCardModal.clientHeight - (header?.offsetHeight ?? 0));
      return;
    }

    const rootFontSize = numericCssValue(window.getComputedStyle(document.documentElement).fontSize) || 16;
    const viewportWidth = Math.max(1, document.documentElement.clientWidth || window.innerWidth);
    const viewportHeight = Math.max(1, document.documentElement.clientHeight || window.innerHeight);
    const availableWidth = Math.max(1, viewportWidth - TASK_CARD_MODAL_VIEWPORT_GAP_PX);
    const baseWidth = Math.min(
      TASK_CARD_MODAL_BASE_WIDTH_REM * rootFontSize,
      availableWidth,
    );
    const maxWidth = Math.max(baseWidth, Math.min(
      TASK_CARD_MODAL_MAX_WIDTH_REM * rootFontSize,
      availableWidth,
    ));
    const maxHeight = Math.max(1, Math.min(
      TASK_CARD_MODAL_MAX_HEIGHT_REM * rootFontSize,
      viewportHeight - TASK_CARD_MODAL_VIEWPORT_GAP_PX,
    ));
    const modalStyle = window.getComputedStyle(taskCardModal);
    const modalBorders = numericCssValue(modalStyle.borderTopWidth)
      + numericCssValue(modalStyle.borderBottomWidth);
    const measureHeight = (width) => {
      taskCardModal.style.setProperty("inline-size", `${width}px`);
      taskCardTitleSizer.resize();
      taskCardDescriptionSizer.resize();
      const headerHeight = (header?.offsetHeight ?? 0) + modalBorders;
      sizeExpandedPreviews(maxHeight - headerHeight);
      return headerHeight + taskCardContent.scrollHeight;
    };
    let desiredWidth = baseWidth;
    if (maxWidth > baseWidth) {
      const checklistRows = editing ? [] : Array.from(taskCardContent.querySelectorAll(".task-checklist-text"), item => {
        const style = window.getComputedStyle(item);
        const lineHeight = numericCssValue(style.lineHeight) || numericCssValue(style.fontSize) * 1.2;
        const lines = Math.max(TASK_CARD_CHECKLIST_PREFERRED_LINES, item.textContent.split("\n").length);
        return { item, preferredHeight: lineHeight * lines };
      });
      if (editing || expanded.length || checklistRows.length) {
        const minimumWidth = expanded.length
          ? Math.min(maxWidth, Math.max(baseWidth, TASK_CARD_MODAL_EXPANDED_PREVIEW_WIDTH_REM * rootFontSize))
          : baseWidth;
        desiredWidth = fitTaskCardWidth({
          baseWidth: minimumWidth,
          maxWidth,
          maxHeight,
          measureHeight(width) {
            const height = measureHeight(width);
            if (editing) return height;
            if (checklistRows.some(({ item, preferredHeight }) => item.offsetHeight > preferredHeight + 1)) {
              return maxHeight + 1;
            }
            if (!expanded.length) return 0;
            // The scroll region is already capped at this width. Include the hidden lines when fitting.
            return expanded.reduce((sum, preview) => sum + Math.max(0, preview.scrollHeight - preview.clientHeight), height);
          },
        });
      }
    }
    const desiredHeight = fitTaskCardHeight({
      contentHeight: measureHeight(desiredWidth),
      maxHeight,
    });
    taskCardModal.style.setProperty("inline-size", `${desiredWidth}px`);
    taskCardModal.style.setProperty("block-size", `${desiredHeight}px`);
    if (desiredWidth > baseWidth + 1) taskCardModal.setAttribute("data-width-expanded", "");
    taskCardTitleSizer.resize();
    taskCardDescriptionSizer.resize();
  }

  function scheduleTaskCardEditorSizing() {
    if (taskCardEditorSizingFrame != null) window.cancelAnimationFrame(taskCardEditorSizingFrame);
    taskCardEditorSizingFrame = window.requestAnimationFrame(resizeTaskCardEditor);
  }

  function taskCardIsDocked() {
    return !state.taskCardModalRequested && dashboardHasDetailPanel();
  }

  function dashboardHasDetailPanel() {
    return state.taskOpenMode !== "modal" && document.documentElement.dataset.view === "dashboard"
      && window.matchMedia?.("(min-width: 960px)")?.matches === true;
  }

  let taskCardBackdrop = null;
  let dockedScrollTop = 0;
  function taskCardScrollRegion() {
    return taskCardModal?.classList.contains("is-editing") ? taskCardContent : taskCardModal;
  }

  function syncTaskCardBackdrop() {
    taskCardBackdrop?.remove();
    taskCardBackdrop = null;
    if (!state.openTaskId || !state.taskCardModalRequested || !dashboardHasDetailPanel()) return;
    // The native modal makes the background inert. Keep its docked projection
    // visible without creating another editor or duplicate document identities.
    taskCardBackdrop = node("aside", { class: taskCardModal.className });
    for (const child of taskCardModal.childNodes) taskCardBackdrop.append(child.cloneNode(true));
    for (const control of taskCardBackdrop.querySelectorAll("input, textarea, select")) {
      const presentation = node("span", { class: control.className, text: control.value });
      if (control.tagName === "SELECT") presentation.textContent = control.selectedOptions[0]?.textContent ?? "";
      if (control.type === "checkbox") presentation.textContent = control.checked ? "☑" : "☐";
      if (control.type === "hidden") presentation.hidden = true;
      control.replaceWith(presentation);
    }
    for (const element of [taskCardBackdrop, ...taskCardBackdrop.querySelectorAll("*")]) {
      for (const attribute of [...element.attributes]) {
        if (attribute.name === "id" || attribute.name.startsWith("data-")
          || attribute.name.startsWith("aria-") || attribute.name === "for") element.removeAttribute(attribute.name);
      }
    }
    taskCardBackdrop.classList.add("task-card-backdrop");
    taskCardBackdrop.classList.remove("is-editing");
    taskCardBackdrop.removeAttribute("style");
    taskCardBackdrop.setAttribute("inert", "");
    taskCardBackdrop.setAttribute("aria-hidden", "true");
    taskCardBackdrop.setAttribute("open", "");
    board.append(taskCardBackdrop);
    taskCardBackdrop.scrollTop = dockedScrollTop;
  }

  function syncTaskCardPlacement() {
    if (!taskCardModal?.open && !state.openTaskId) return;
    const docked = taskCardIsDocked();
    const target = docked ? board : taskCardHome;
    const changed = taskCardModal.parentElement !== target
      || (taskCardModal.matches?.(":modal") === true) === docked;
    if (changed && taskCardModal.open) taskCardModal.close();
    if (docked) {
      taskCardModal.style.removeProperty("inline-size");
      taskCardModal.style.removeProperty("block-size");
      taskCardModal.removeAttribute("data-width-expanded");
    }
    if (target && taskCardModal.parentElement !== target) target.append(taskCardModal);
    board.classList.toggle("has-open-task", dashboardHasDetailPanel());
    if (!taskCardModal.open) {
      if (docked) taskCardModal.show?.();
      else taskCardModal.showModal?.();
    }
    if (!taskCardModal.open) taskCardModal.setAttribute("open", "");
    syncTaskCardBackdrop();
    for (const card of columns.querySelectorAll("[data-board-task-id]")) {
      const selected = card.dataset.boardTaskId === state.openTaskId;
      card.classList.toggle("is-selected", selected);
      card.setAttribute("aria-current", selected ? "true" : "false");
    }
  }

  function emit(type, detail = {}) {
    document.dispatchEvent(new CustomEvent("agenthub:board-action", {
      detail: { type, ...detail },
    }));
  }

  let lifecycleFocus = null;
  let taskCardOpener = null;

  function rememberLifecycleFocus(id) {
    const cards = [...columns.querySelectorAll("[data-board-task-id]")];
    const card = taskCardOpener?.isConnected && taskCardOpener.dataset.boardTaskId === id
      ? taskCardOpener : cards.find(element => element.dataset.boardTaskId === id);
    const column = card?.closest(".task-board-column");
    const panel = !column ? card?.closest(".workspace-task-list") : null;
    const siblings = [...((column ?? panel)?.querySelectorAll("[data-board-task-id]") ?? [])];
    const index = siblings.indexOf(card);
    lifecycleFocus = {
      id, opening: taskDetailsOpening, columnId: column?.dataset.boardColumnId, panel,
      next: siblings.slice(index + 1).map(element => element.dataset.boardTaskId),
      previous: siblings.slice(0, index).reverse().map(element => element.dataset.boardTaskId),
    };
  }

  function takeLifecycleFocus(id) {
    const frame = lifecycleFocus;
    if (frame?.id !== id) return null;
    lifecycleFocus = null;
    return frame;
  }

  function finishLifecycleFocus(frame) {
    if (!frame) return;
    const column = frame.panel ?? [...columns.querySelectorAll(".task-board-column")]
      .find(element => element.dataset.boardColumnId === frame.columnId);
    const cards = [...(column?.querySelectorAll("[data-board-task-id]") ?? [])];
    const target = [...frame.next, ...frame.previous]
      .map(taskId => cards.find(element => element.dataset.boardTaskId === taskId)).find(Boolean);
    const heading = column?.querySelector("h2") ?? frame.panel?.closest("section")?.querySelector("h2, h3, header strong")
      ?? board.querySelector(".task-board-matrix-head h2")
      ?? document.querySelector('[data-view="dashboard"] h1');
    if (!target && heading) heading.setAttribute("tabindex", "-1");
    (target ?? heading)?.focus({ preventScroll: true });
  }

  function announceLifecycle(text) {
    const status = document.querySelector("[data-task-lifecycle-status]");
    if (status) status.textContent = text;
  }

  function openAttachment(event, attachment, gallery, index) {
    event.preventDefault();
    event.stopPropagation();
    document.dispatchEvent(new CustomEvent("agenthub:attachment-open", {
      detail: { attachment, gallery, index, sourceEvent: event },
    }));
  }

  function attachmentStrip(attachments, { compact = false } = {}) {
    const values = Array.isArray(attachments) ? attachments : [];
    const strip = node("div", { class: `board-task-attachments${compact ? " is-compact" : ""}` });
    const gallery = values.filter((attachment) => (
      attachment?.isImage || String(attachment?.type ?? "").toLowerCase().startsWith("image/")
    ));
    for (const attachment of values) {
      const image = attachment?.isImage || String(attachment?.type ?? "").toLowerCase().startsWith("image/");
      const preview = image && attachment?.url
        ? node("img", { src: attachment.url, alt: attachment.name || t("board.task.screenshot", "Скриншот"), loading: "lazy" })
        : node("span", { text: image ? t("board.task.screenshot", "Скриншот") : (attachment?.name || t("board.task.attachment", "Вложение")) });
      strip.append(node("button", {
        type: "button",
        class: `board-task-attachment${image ? " is-image" : ""}`,
        title: attachment?.name || t("board.task.openAttachment", "Открыть вложение"),
        "aria-label": attachment?.name ? t("board.view.openItem", "Открыть {title}", { title: attachment.name }) : t("board.task.openAttachment", "Открыть вложение"),
        onclick: (event) => openAttachment(event, attachment, gallery, gallery.indexOf(attachment)),
      }, [preview]));
      const tile = strip.lastElementChild;
      if (!image) tile.__agentHubResource = { kind: "attachment", attachment };
    }
    return strip;
  }

  function workspaceById(id) {
    return state.workspaces.find((workspace) => workspace.id === id) ?? null;
  }

  function destinationValue(task) {
    if (task.bucket === "workspace") return `workspace:${task.workspaceId}`;
    return task.bucket;
  }

  const pendingBoardMoves = new Map();

  function boardTaskPending(taskId) {
    return pendingBoardMoves.has(taskId) || state.savingStatusTaskId === taskId;
  }

  function showBoardTaskPending(taskId) {
    // Keep the authoritative position until the mutation response arrives. A
    // pending command must still be visible immediately, even when its reply
    // is delayed; dropping again cannot create another move of the same Task.
    for (const card of document.querySelectorAll("[data-board-task-id]")) {
      if (card.dataset.boardTaskId !== taskId) continue;
      card.setAttribute("aria-busy", "true");
      card.setAttribute("draggable", "false");
      card.removeAttribute("data-board-task-movable");
      if (!card.querySelector("[data-board-task-pending]")) card.append(node("span", {
        class: "board-task-meta", "data-board-task-pending": "", role: "status",
        text: t("board.view.saving", "Сохраняется…"),
      }));
    }
  }
  let boardMovePromptOpen = false;

  function chooseMoveDestination(task, destination, status) {
    boardMovePromptOpen = true;
    return new Promise((resolve) => {
      const dialog = node("dialog", { class: "task-delete-modal", "data-task-move-modal": "",
        "aria-labelledby": "task-move-title" });
      const title = node("h2", { id: "task-move-title", text: destination ? t("board.task.moveConfirm", "Перенести задачу?") : t("board.task.moveDestination", "Куда перенести задачу?") });
      const section = node("section", {}, [title, node("p", { text: task.title || task.text })]);
      let select = null;
      if (destination) {
        section.append(node("p", { text: t("board.task.moveDetail", "Из «{from}» в «{to}». Привязка к потоку будет снята.", {
          from: workspaceById(task.workspaceId)?.name || t("board.view.workspaceUnavailable", "Workspace недоступен"),
          to: workspaceById(destination.slice(10))?.name || t("board.view.workspaceUnavailable", "Workspace недоступен"),
        }) }));
      } else {
        select = node("select", { class: "board-task-destination", "aria-label": t("board.task.destination", "Воркспейс назначения") });
        select.append(node("option", { value: "", text: t("board.task.chooseWorkspace", "Выберите воркспейс") }));
        const folder = state.boardScope.startsWith("folder:") ? state.boardScope.slice(7) : null;
        for (const workspace of state.workspaces) {
          if (folder != null && workspaceFolder(workspace) !== folder) continue;
          select.append(node("option", { value: `workspace:${workspace.id}`, text: workspace.name }));
        }
        section.append(select);
      }
      if (status) section.append(node("p", { text: t("board.view.statusOf", "Статус: {status}", { status: taskWorkflowPresentation({ workflowStatus: status }, state.statusLanguage).full }) }));
      const cancel = node("button", { type: "button", class: "board-task-quiet", text: t("common.cancel", "Отмена") });
      const accept = node("button", { type: "button", class: "board-task-primary", text: t("board.task.move", "Перенести"), disabled: destination ? null : "" });
      select?.addEventListener("change", () => { accept.disabled = !select.value; });
      dialog.append(section, node("footer", {}, [cancel, accept]));
      let settled = false;
      let uninstall = () => {};
      const settle = (value) => {
        if (settled) return;
        settled = true;
        uninstall();
        if (dialog.open) dialog.close();
        dialog.remove();
        boardMovePromptOpen = false;
        resolve(value);
      };
      cancel.addEventListener("click", () => settle(null));
      accept.addEventListener("click", () => { if (destination || select.value) settle(destination || select.value); });
      dialog.addEventListener("close", () => settle(null));
      uninstall = modalOverlays.installDismissibleOverlay({ dialog, close: () => settle(null) });
      document.body.append(dialog);
      dialog.showModal();
      (select || cancel).focus();
    });
  }

  async function moveTask(task, destination, beforeId = null, { append = false, afterId = null } = {}) {
    if (boardMovePromptOpen || pendingBoardMoves.has(task.id) || state.savingStatusTaskId != null) return;
    let status = null;
    if (destination.startsWith("status:")) {
      status = destination.slice(destination.lastIndexOf(":") + 1);
      if (!TASK_WORKFLOW_STATUSES.includes(status)) return;
      if (destination.startsWith("status:lane:")) {
        const group = destination.slice("status:lane:".length, destination.lastIndexOf(":"));
        destination = decodeURIComponent(group);
      } else {
        const anchor = state.tasks.find((item) => item.id === (beforeId ?? afterId));
        destination = anchor ? destinationValue(anchor)
          : task.bucket !== "backlog" ? destinationValue(task)
            : state.boardScope === "notes" || state.boardScope.startsWith("workspace:") ? state.boardScope : null;
      }
    }
    const changesWorkspace = task.bucket === "workspace" && destination?.startsWith("workspace:")
      && destination !== destinationValue(task);
    if (!destination || changesWorkspace) {
      const original = task;
      destination = await chooseMoveDestination(task, destination, status);
      if (!destination) return;
      task = state.tasks.find((item) => item.id === original.id);
      if (!task || task.status === "done" || task.revision !== original.revision
        || destinationValue(task) !== destinationValue(original) || taskWorkflowStatus(task) !== taskWorkflowStatus(original)) {
        window.AgentHub?.toast("Задача изменилась. Повторите перенос.");
        return;
      }
    }
    if (destination.startsWith("workspace:") && !workspaceById(destination.slice(10))) {
      window.AgentHub?.toast("Воркспейс назначения недоступен. Повторите перенос.");
      return;
    }
    if (destination === destinationValue(task) && status && taskWorkflowStatus(task) !== status) {
      state.savingStatusTaskId = task.id;
      renderTaskCardSaving(task.id);
      showBoardTaskPending(task.id);
      emit("status", { id: task.id, status });
      return;
    }
    if (destination === destinationValue(task) && !beforeId && !append) return;
    const params = destination.startsWith("workspace:")
      ? { bucket: "workspace", workspaceId: destination.slice(10) } : { bucket: destination };
    if (!["backlog", "notes", "workspace"].includes(params.bucket)) return;
    const trace = window.AgentHubCommandTrace;
    const requestId = trace.newId(), started = trace.now();
    pendingBoardMoves.set(task.id, { requestId, destination, status, phase: "move", started });
    trace.measure("ui-interaction", "board-move-drop", () => showBoardTaskPending(task.id), requestId);
    emit("move", { id: task.id, ...params, beforeId, requestId });
  }

  const pointerTaskDrag = createTaskBoardPointerDrag({
    root: board,
    readNativeTask: taskMoveTransferId,
    canDrop: ({ taskId, target, native }) => !scopeStrip?.contains(target)
      || (!native && Boolean(scopeTaskDropTarget(target, taskId))),
    mapDropTarget: (drop, { column, card, clientY, taskId, hit }) => {
      const list = column.querySelector(".task-board-column-list");
      if (!list) return column === card ? { ...drop, markerOffset: -card.clientTop + "px" } : drop;
      const slot = taskListInsertion(list, hit, list.contains(hit) ? clientY : Infinity);
      if (slot.dropNode === list && list.clientHeight === 0) slot.dropNode = column;
      return slot.beforeId === taskId || slot.afterId === taskId ? null : { ...drop, ...slot };
    },
    onMove: ({ taskId, destination, beforeId, afterId }) => {
      const task = state.tasks.find((item) => item.id === taskId);
      if (task && task.status !== "done") {
        // A drop after the last visible card stays adjacent to it even when filters hide its successor.
        const nextId = beforeId ?? taskAfter(afterId, taskId);
        moveTask(task, destination, nextId, { append: Boolean(afterId), afterId });
      }
    },
  });

  function taskMoveTransferId(event) {
    if (hasColumnDrag(event.dataTransfer) || !TaskReferences.hasTransfer(event.dataTransfer)) return null;
    const taskId = TaskReferences.fromTransfer(event.dataTransfer)?.taskId;
    return state.tasks.some((task) => task.id === taskId && task.status !== "done" && !boardTaskPending(taskId))
      ? taskId : null;
  }

  function taskAfter(anchorId, taskId) {
    if (!anchorId) return null;
    const anchor = state.tasks.find((task) => task.id === anchorId);
    if (!anchor) return null;
    const sameLocation = state.tasks.filter((task) => task.id !== taskId
      && task.status !== "done" && destinationValue(task) === destinationValue(anchor));
    return sameLocation[sameLocation.indexOf(anchor) + 1]?.id ?? null;
  }

  function movePanelTask({ taskId, destination, beforeId, afterId }) {
    const task = state.tasks.find((item) => item.id === taskId);
    if (task && task.status !== "done" && destination === destinationValue(task)) {
      moveTask(task, destination, beforeId ?? taskAfter(afterId, taskId), { append: true });
    }
  }

  const pointerPanelTaskDrag = createTaskBoardPointerDrag({
    root: workspacePanel,
    readNativeTask: taskMoveTransferId,
    mapDropTarget: (drop, { source, column, hit, clientY, taskId }) => {
      if (source?.parentElement !== column || (column !== streamPanelList && column !== workspacePanelList)) return null;
      const slot = taskListInsertion(column, hit, clientY);
      return slot.beforeId === taskId || slot.afterId === taskId ? null : { ...drop, ...slot };
    },
    onMove: movePanelTask,
  });

  function draggedColumnId(dataTransfer) {
    const custom = dataTransfer.getData(COLUMN_MIME);
    if (custom) return custom;
    const plain = dataTransfer.getData("text/plain");
    return plain.startsWith(COLUMN_TEXT_PREFIX) ? plain.slice(COLUMN_TEXT_PREFIX.length) : "";
  }

  function hasColumnDrag(dataTransfer) {
    return Boolean(state.draggingColumnId)
      || Array.from(dataTransfer.types).includes(COLUMN_MIME);
  }

  function destinationSelect(task) {
    const select = node("select", {
      class: "board-task-destination",
      "aria-label": t("board.view.column", "Колонка задачи"),
      onchange: (event) => moveTask(task, event.currentTarget.value),
    });
    select.append(node("option", { value: "backlog", text: t("board.view.backlog", "Бэклог") }));
    for (const workspace of state.workspaces) {
      select.append(node("option", { value: `workspace:${workspace.id}`, text: workspace.name }));
    }
    select.append(node("option", { value: "notes", text: t("board.view.notes", "Заметки") }));
    select.value = destinationValue(task);
    return select;
  }

  function taskSummaryItems(task, workspaces, language = "en") {
    const taskNumber = String(task?.taskNumber ?? "").trim();
    const executor = taskExecutorPresentation(task, workspaces);
    const status = taskWorkflowPresentation(task, language);
    return Object.freeze([
      Object.freeze({
        role: "number",
        text: taskNumber,
        title: taskNumber ? task.title || task.text : "",
        placeholder: !taskNumber,
      }),
      Object.freeze({
        role: "executor",
        text: taskExecutorStreamName(task, workspaces),
        title: executor.label,
      }),
      Object.freeze({ role: "status", ...status }),
    ]);
  }

  function taskLaunchMessageId(taskId) {
    const suffix = window.crypto?.randomUUID?.()
      ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return `board-task:${taskId}:${suffix}`;
  }

  function checklistRequestId(taskId) {
    const suffix = window.crypto?.randomUUID?.()
      ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return `task-checklist:${taskId}:${suffix}`;
  }

  function checklistLinkedActionRequestId(taskId) {
    const suffix = window.crypto?.randomUUID?.()
      ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return `task-checklist-linked:${taskId}:${suffix}`;
  }

  function openStart(task) {
    const workspace = workspaceById(task.workspaceId);
    if (!workspace) return;
    const reassigning = taskUsesReassignment(task);
    state.startingTask = { id: task.id, workspaceId: workspace.id, reassign: reassigning, expectedRevision: task.revision };
    const actionLabels = taskStartActionLabels(task);
    startEyebrow.textContent = actionLabels.eyebrow;
    startSubmit.textContent = actionLabels.newStreamSubmit;
    startTitle.textContent = task.title || task.text;
    startOptions.replaceChildren();
    for (const stream of workspace.streams ?? []) {
      if (reassigning && stream.id === task.streamId) continue;
      const availability = streamAvailability(stream, state.conversations, state.deferredInputs);
      startOptions.append(node("button", {
        type: "button",
        class: "task-start-stream",
        onclick: () => {
          closeStart();
          emit("start", {
            id: task.id,
            workspaceId: workspace.id,
            streamId: stream.id,
            provider: state.provider,
            clientUserMessageId: taskLaunchMessageId(task.id),
            reassign: reassigning,
            ...(reassigning ? { expectedRevision: task.revision } : {}),
          });
        },
      }, [
        node("strong", { text: stream.displayName || stream.name || `Stream ${stream.ordinal}` }),
        node("span", {
          text: availability.active
            ? t("board.task.activeTurn", "Идёт активный ход")
            : availability.queuedInputCount
              ? t("chat.queue.waitingCount", "В очереди: {count}", { count: availability.queuedInputCount })
              : t("board.task.available", "Свободен"),
        }),
      ]));
    }
    if (!(workspace.streams ?? []).length) {
      startOptions.append(node("p", { class: "task-start-empty", text: t("board.task.noStreams", "В Workspace пока нет Streams.") }));
    }
    startNewName.value = (task.title || task.text).slice(0, 80);
    startProvider.value = state.provider;
    startModal.showModal?.();
    if (!startModal.open) startModal.setAttribute("open", "");
  }

  function closeStart() {
    state.startingTask = null;
    startModal.close?.();
    startModal.removeAttribute("open");
  }

  function closeTaskCard() {
    taskDetailsOpening += 1;
    taskCardOpeningTrace = null;
    openTaskDetails.clear();
    pendingTaskDetails.clear();
    taskCardBackdrop?.remove();
    taskCardBackdrop = null;
    const openedTaskId = state.openTaskId;
    taskDeleteDialog.close({ force: true, restoreFocus: false });
    diffGeneration += 1;
    state.openTaskId = null;
    setTaskCardOperationsExpanded(false);
    state.taskCardModalRequested = false;
    state.editingTaskId = null;
    state.editDirty = false;
    state.editingChecklistItemId = null;
    setTaskCardOriginalExpanded(false);
    board.classList.remove("has-open-task");
    taskCardModal?.close?.();
    taskCardModal?.removeAttribute("open");
    if (taskCardHome && taskCardModal?.parentElement !== taskCardHome) taskCardHome.append(taskCardModal);
    for (const card of columns.querySelectorAll(".is-selected")) {
      card.classList.remove("is-selected");
      card.removeAttribute("aria-current");
      if (card.dataset.boardTaskId === openedTaskId) card.focus();
    }
  }

  function openTaskExecutor(task, event = null) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    const presentation = taskExecutorPresentation(task, state.workspaces);
    if (!presentation.stream) return false;
    closeTaskCard();
    window.AgentHub?.openStream?.(presentation.workspace.id, presentation.stream.id);
    return true;
  }

  function emitChecklist(task, operation, payload = {}) {
    if (state.pendingChecklistActions.has(task.id)) return;
    const { promptLinkedTaskId = null, ...commandPayload } = payload;
    const requestId = checklistRequestId(task.id);
    state.pendingChecklistActions.set(task.id, {
      taskId: task.id,
      itemId: String(payload.itemId ?? ""),
      operation,
      requestId,
      completed: payload.completed === true,
      linkedTaskId: String(promptLinkedTaskId ?? ""),
    });
    renderOpenTaskCard();
    emit("checklist", {
      id: task.id,
      operation,
      expectedRevision: task.revision,
      requestId,
      ...commandPayload,
    });
  }

  function emitChecklistLinkedTaskAction(prompt, action) {
    if (prompt.pending) return;
    prompt.pending = true;
    prompt.selectedAction ??= action;
    renderOpenTaskCard();
    emit("checklist-linked-task-action", {
      id: prompt.taskId,
      itemId: prompt.itemId,
      linkedTaskId: prompt.linkedTaskId,
      action: prompt.selectedAction,
      expectedTaskRevision: prompt.expectedTaskRevision,
      expectedLinkedTaskRevision: prompt.expectedLinkedTaskRevision,
      requestId: prompt.requestId,
    });
  }

  function checklistLinkedTaskActionPrompt(task, item) {
    const prompt = state.checklistLinkedActionPrompts.get(task.id);
    if (!prompt || prompt.itemId !== item.id) return null;
    if (
      item.manualCompleted !== true
      || item.linkedTaskId !== prompt.linkedTaskId
      || workspaceById(task.workspaceId)?.settings?.releaseWorkflowEnabled === true
    ) {
      state.checklistLinkedActionPrompts.delete(task.id);
      return null;
    }
    const choices = [
      ["none", t("board.checklist.nothing", "Ничего не делать")],
      ["awaiting_implementation", t("board.checklist.markAwaiting", "Отметить Awaiting implementation")],
      ["done", t("board.checklist.markDone", "Отметить Done")],
      ["done_and_close", t("board.checklist.markDoneClose", "Отметить Done и закрыть")],
    ];
    return node("section", {
      class: "task-checklist-linked-action",
      "aria-label": t("board.checklist.followUp", "Действие со связанной Task"),
    }, [
      node("p", { text: t("board.checklist.whatToDo", "Что сделать со связанной Task?") }),
      node("div", { class: "task-checklist-linked-action-choices" }, choices.map(([action, label]) => {
        const button = checklistAction(label, label, () => emitChecklistLinkedTaskAction(prompt, action),
          action === "none" ? "board-task-quiet" : "board-task-primary");
        button.disabled = prompt.pending || (prompt.selectedAction != null && prompt.selectedAction !== action);
        return button;
      })),
    ]);
  }

  function checklistAction(label, title, onclick, className = "board-task-quiet") {
    return node("button", { type: "button", class: className, text: label, title, onclick });
  }

  function checklistLinkSelect(task, item) {
    const select = node("select", {
      class: "task-checklist-link-select",
      "data-deferred-select-options": "",
      "aria-label": item.linkedTaskId ? t("board.checklist.replaceLinked", "Заменить связанную Task") : t("board.checklist.linkTask", "Связать с Task"),
      onchange: (event) => {
        const linkedTaskId = String(event.currentTarget.value ?? "");
        if (!linkedTaskId || linkedTaskId === item.linkedTaskId) return;
        emitChecklist(task, "link", { itemId: item.id, linkedTaskId });
      },
    });
    select.append(node("option", {
      value: "",
      text: item.linkedTaskId ? t("board.checklist.replace", "Заменить Task…") : t("board.checklist.link", "Связать Task…"),
    }));
    select.addEventListener("agenthub:themed-select-open", () => {
      // A release checklist may have dozens of rows against the same large
      // workspace. Build options only for the chooser the operator opens.
      const options = document.createDocumentFragment();
      for (const candidate of state.tasks) {
        if (candidate.id === task.id || (candidate.workspaceId ?? null) !== (task.workspaceId ?? null)) continue;
        options.append(node("option", {
          value: candidate.id,
          text: `${candidate.taskNumber || "TASK"} · ${candidate.title || candidate.text}`,
        }));
      }
      select.append(options);
    }, { once: true });
    select.disabled = state.pendingChecklistActions.has(task.id);
    return select;
  }

  function checklistItemEditor(task, item) {
    const input = node("input", {
      type: "text",
      maxlength: "1000",
      value: item.text,
      "aria-label": t("board.checklist.itemText", "Текст пункта чек-листа"),
    });
    input.value = item.text;
    const form = node("form", {
      class: "task-checklist-edit",
      onsubmit: (event) => {
        event.preventDefault();
        const text = input.value.trim();
        if (!text) return;
        state.editingChecklistItemId = null;
        emitChecklist(task, "edit", { itemId: item.id, text });
      },
    }, [
      input,
      checklistAction(t("common.save", "Сохранить"), t("board.checklist.saveItem", "Сохранить пункт"), () => form.requestSubmit(), "board-task-primary"),
      checklistAction(t("common.cancel", "Отмена"), t("board.checklist.cancelEdit", "Отменить редактирование"), () => {
        state.editingChecklistItemId = null;
        renderOpenTaskCard();
      }),
    ]);
    window.requestAnimationFrame(() => input.focus());
    return form;
  }

  function renderTaskChecklist(task) {
    if (!taskChecklistItems || !taskChecklistProgressOutput) return;
    const checklist = Array.isArray(task.checklist) ? task.checklist : [];
    const progress = taskChecklistProgress(task);
    const canExtract = Boolean(workspaceById(task.workspaceId));
    taskChecklistProgressOutput.textContent = t("board.checklist.progress", "{done} из {total}", { done: progress.completed, total: progress.total });
    taskChecklistItems.replaceChildren(...checklist.map((item, index) => {
      const busy = state.pendingChecklistActions.has(task.id);
      const linkedTask = item.linkedTaskId
        ? state.tasks.find((candidate) => candidate.id === item.linkedTaskId) ?? item.linkedTask
        : null;
      const checkbox = node("input", {
        type: "checkbox",
        "aria-label": t("board.checklist.done", "Выполнено: {text}", { text: item.text }),
        onchange: (event) => emitChecklist(task, "toggle", {
          itemId: item.id,
          completed: event.currentTarget.checked,
          promptLinkedTaskId: item.linkedTaskId,
        }),
      });
      checkbox.checked = item.completed === true;
      checkbox.disabled = busy;
      const content = state.editingChecklistItemId === item.id
        ? checklistItemEditor(task, item)
        : linkedTask
          ? taskCard(linkedTask, { compact: true, linked: true })
          : node("span", { class: "task-checklist-text", text: item.text });
      const next = checklist[index + 1];
      const afterNext = checklist[index + 2];
      const actions = node("div", { class: "task-checklist-actions" }, [
        ...(index > 0 ? [checklistAction("↑", t("board.checklist.moveUp", "Переместить выше"), () => emitChecklist(task, "move", {
          itemId: item.id,
          beforeItemId: checklist[index - 1].id,
        }))] : []),
        ...(next ? [checklistAction("↓", t("board.checklist.moveDown", "Переместить ниже"), () => emitChecklist(task, "move", {
          itemId: item.id,
          beforeItemId: afterNext?.id ?? null,
        }))] : []),
        checklistAction(t("common.edit", "Изменить"), t("board.checklist.editItem", "Редактировать текст пункта"), () => {
          state.editingChecklistItemId = item.id;
          renderOpenTaskCard();
        }),
        checklistLinkSelect(task, item),
        ...(item.linkedTaskId ? [checklistAction(t("board.checklist.unlink", "Отвязать"), t("board.checklist.keepTask", "Оставить Task без удаления"), () => (
          emitChecklist(task, "unlink", { itemId: item.id })
        ))] : canExtract ? [checklistAction(t("board.checklist.extract", "Вынести"), t("board.checklist.createTask", "Создать отдельную Task"), () => (
          emitChecklist(task, "extract", { itemId: item.id })
        ))] : []),
        checklistAction(t("common.delete", "Удалить"), t("board.checklist.remove", "Удалить пункт"), () => emitChecklist(task, "remove", {
          itemId: item.id,
        }), "board-task-remove"),
      ]);
      for (const control of actions.querySelectorAll?.("button, select") ?? []) control.disabled = busy;
      const linkedActionPrompt = checklistLinkedTaskActionPrompt(task, item);
      return node("li", {
        class: `task-checklist-item${item.completed ? " is-completed" : ""}${linkedTask ? " is-linked" : ""}`,
        "data-checklist-item-id": item.id,
      }, [checkbox, node("div", { class: "task-checklist-body" }, [
        content,
        ...(linkedActionPrompt ? [linkedActionPrompt] : []),
        actions,
      ])]);
    }));
  }

  function renderTaskChecklistParent(task) {
    if (!taskChecklistParent || !taskChecklistParentItem || !taskChecklistParentCard) return;
    const relationship = task.checklistParent;
    const parent = relationship?.task
      ? state.tasks.find((candidate) => candidate.id === relationship.task.id) ?? relationship.task
      : null;
    taskChecklistParent.hidden = !parent;
    taskChecklistParentItem.textContent = parent
      ? t("board.checklist.parentItem", "Пункт: {text}", { text: String(relationship.text ?? "").trim() || relationship.itemId })
      : "";
    taskChecklistParentCard.replaceChildren(...(parent
      ? [taskCard(parent, { compact: true, linked: true })]
      : []));
  }

  function setTaskCardOriginalExpanded(expanded) {
    const nextExpanded = Boolean(expanded && taskCardOriginalText?.textContent);
    if (taskCardOriginalToggle) {
      taskCardOriginalToggle.setAttribute("aria-expanded", String(nextExpanded));
      taskCardOriginalToggle.textContent = nextExpanded
        ? t("board.task.originalHide", "Скрыть исходный текст")
        : t("board.task.originalShow", "Показать исходный текст");
    }
    if (taskCardOriginalText) taskCardOriginalText.hidden = !nextExpanded;
  }

  function setTaskPreviewExpanded({ preview, toggle }, expanded) {
    preview.classList.toggle("is-expanded", expanded);
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.textContent = expanded ? t("chat.history.collapse", "Свернуть") : t("common.expand", "Раскрыть");
    if (!expanded) preview.style.removeProperty("--task-card-preview-room");
  }

  function renderTaskCardSaving(taskId) {
    const saving = state.savingTaskId === taskId;
    const task = state.tasks.find(item => item.id === taskId);
    const presentationPending = task?.presentationDeferred
      && !(openTaskDetails.get(taskId)?.revision === task.detailsRevision && openTaskDetails.get(taskId)?.task);
    const savingStatus = state.savingStatusTaskId === taskId;
    const attaching = state.attachingTaskId === taskId;
    const savingChecklist = state.pendingChecklistActions.has(taskId);
    if (taskCardTitle) taskCardTitle.disabled = saving || presentationPending;
    if (taskCardDescription) taskCardDescription.disabled = saving || presentationPending;
    for (const { editor } of taskTexts) if (editor) editor.disabled = saving || presentationPending;
    if (taskCardStatus) taskCardStatus.disabled = savingStatus;
    if (taskChecklistAddInput) taskChecklistAddInput.disabled = savingChecklist;
    if (taskChecklistAddButton) {
      taskChecklistAddButton.disabled = savingChecklist;
      taskChecklistAddButton.setAttribute("aria-busy", String(savingChecklist));
    }
    if (taskCardSaveButton) {
      taskCardSaveButton.disabled = saving || presentationPending;
      taskCardSaveButton.setAttribute("aria-busy", String(saving));
      taskCardSaveButton.textContent = saving ? t("board.task.savePending", "Сохраняю…") : t("common.saveChanges", "Сохранить изменения");
    }
    if (taskCardAttachmentAdd) {
      taskCardAttachmentAdd.disabled = attaching;
      taskCardAttachmentAdd.setAttribute("aria-busy", String(attaching));
    }
    if (taskCardAttachmentHint) {
      taskCardAttachmentHint.textContent = attaching
        ? t("board.task.addAttachments", "Добавляю вложения…")
        : t("board.task.chooseAttachments", "Выбери файлы или вставь их через Ctrl+V");
    }
  }

  async function readTaskAttachmentFiles(files) {
    const task = state.tasks.find((item) => item.id === state.openTaskId);
    if (!task || state.attachingTaskId != null) return;
    const selection = taskAttachmentFiles(files);
    if (!selection.accepted.length) {
      if (selection.oversized) window.AgentHub?.toast?.(t("board.task.attachmentTooLarge", "Размер одного файла не должен превышать 20 МБ."));
      return;
    }
    state.attachingTaskId = task.id;
    renderTaskCardSaving(task.id);
    let attachments;
    try {
      attachments = await Promise.all(selection.accepted.map((file) => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({
          name: file.name,
          type: file.type || "application/octet-stream",
          size: file.size,
          dataUrl: String(reader.result).replace(/^data:;base64,/u, "data:application/octet-stream;base64,"),
        });
        reader.onerror = () => reject(new Error(t("board.task.attachmentReadFailed", "Не удалось прочитать файл «{name}»", { name: file.name })));
        reader.readAsDataURL(file);
      })));
    } catch (error) {
      state.attachingTaskId = null;
      renderTaskCardSaving(task.id);
      window.AgentHub?.toast?.(error.message);
      return;
    }
    emit("attachment-add", { id: task.id, attachments });
    if (selection.truncated) window.AgentHub?.toast?.(t("board.task.attachmentCountLimit", "За один раз можно приложить не больше восьми файлов."));
    else if (selection.oversized) window.AgentHub?.toast?.(t("board.task.ignoredLargeAttachments", "Файлы больше 20 МБ пропущены."));
  }

  const openTaskDetails = new Map();
  const pendingTaskDetails = new Map();
  let taskDetailsOpening = 0;
  let taskCardOpeningTrace = null;

  function traceFirstTaskCardFrame(task) {
    const opening = taskCardOpeningTrace;
    if (!opening || opening.sent || !taskCardModal?.open
      || (task.presentationDeferred && !task.descriptionPreview)) return;
    opening.sent = true;
    const trace = window.AgentHubCommandTrace;
    trace.afterPaint("ui-render", "task-card-first-paint", opening.started, opening.id, {
      render: task.presentationDeferred ? "summary" : "full",
    }, null, () => taskCardOpeningTrace === opening && state.openTaskId === task.id
      && taskCardModal.open && taskCardModal.getClientRects().length > 0);
  }

  function requestOpenTaskDetails() {
    const task = state.tasks.find(item => item.id === state.openTaskId);
    if (!task?.detailsDeferred || openTaskDetails.get(task.id)?.revision === task.detailsRevision
      || pendingTaskDetails.get(task.id)?.revision === task.detailsRevision) return;
    const request = { revision: task.detailsRevision, opening: taskDetailsOpening };
    pendingTaskDetails.set(task.id, request);
    emit("read", { id: task.id, ...request, clientTraceId: taskCardOpeningTrace?.id });
  }

  function renderOpenTaskCard() {
    if (!taskCardModal) return;
    let task = state.tasks.find((item) => item.id === state.openTaskId);
    if (!task) {
      if (state.openTaskId && state.removingTaskId !== state.openTaskId
        && state.completingTaskId !== state.openTaskId) closeTaskCard();
      return;
    }
    const detail = openTaskDetails.get(task.id);
    if (task.detailsDeferred && detail?.revision === task.detailsRevision && detail.task) task = detail.task;
    const previewNumber = document.querySelector("[data-task-preview-number]");
    const previewTitle = document.querySelector("[data-task-preview-title]");
    if (previewNumber) {
      previewNumber.textContent = String(task.taskNumber ?? "").trim();
      previewNumber.hidden = !previewNumber.textContent;
    }
    if (previewTitle) previewTitle.textContent = task.title || task.text;
    for (const { key, preview, editor } of taskTexts) {
      const value = task[key] ?? "";
      if (preview) {
        const text = task.presentationDeferred ? "Загрузка…" : value || "—";
        if (preview.textContent !== text) {
          preview.textContent = text;
          preview.scrollTop = 0;
        }
        preview.toggleAttribute("data-empty", !value);
      }
      if (editor && (state.editingTaskId !== task.id || !state.editDirty || editor.value === editor.defaultValue)) {
        editor.defaultValue = editor.value = value;
      }
    }
    if (taskPreviewDescription) {
      const description = task.presentationDeferred
        ? task.descriptionPreview || t("board.task.descriptionLoading", "Загружаю запрос и заметки…")
        : task.description || t("board.task.noDescription", "Запрос и заметки пока не добавлены.");
      if (taskPreviewDescription.textContent !== description) taskPreviewDescription.textContent = description;
    }
    taskCardStatus.closest(".task-card-status-field").hidden = task.bucket === "backlog";
    syncTaskStatusControl(taskCardStatus, task, state.statusLanguage, {
      pending: state.savingStatusTaskId === task.id,
    });
    if (state.editingTaskId !== task.id || !state.editDirty) {
      taskCardTitle.value = task.title || task.text;
      taskCardDescription.value = String(task.description ?? "").trim();
      state.editingTaskId = task.id;
    }
    if (taskCardModal.open) scheduleTaskCardEditorSizing();
    renderTaskCardSaving(task.id);
    const originalText = String(task.rawText ?? "").trim();
    taskCardOriginal.hidden = !originalText;
    taskCardOriginalText.textContent = originalText;
    if (!originalText) setTaskCardOriginalExpanded(false);
    const attachments = Array.isArray(task.attachments) ? task.attachments : [];
    taskCardAttachments.hidden = attachments.length === 0;
    taskCardAttachments.replaceChildren(...(attachments.length ? [attachmentStrip(attachments)] : []));
    if (taskCardExecutor) {
      const executor = taskExecutorPresentation(task, state.workspaces);
      taskCardExecutor.textContent = executor.label;
      taskCardExecutor.disabled = !executor.stream;
      taskCardExecutor.title = executor.stream ? t("board.task.executorOpen", "Открыть Stream {name}", { name: executor.label }) : t("board.task.executorUnavailable", "Stream не назначен или недоступен");
    }
    renderTaskChecklist(task);
    renderTaskChecklistParent(task);
    if (taskCardWorkLog && taskCardWorkLogEntries) {
      const entries = taskWorkLogEntries(task);
      taskCardWorkLog.hidden = false;
      taskCardWorkLogEntries.replaceChildren(...(entries.length
        ? entries.map((entry) => node("article", {
          class: "task-card-work-log-entry",
          title: entry.turnId ? t("board.task.workTurn", "Ход {turn}", { turn: entry.turnId }) : null,
        }, [
          node("div", { class: "task-card-work-log-meta" }, [
            node("strong", { text: entry.provider || "agent" }),
            node("span", { text: taskWorkLogStatusLabel(entry.status) }),
            ...(taskWorkLogTimeLabel(entry.createdAt) ? [node("time", {
              datetime: entry.createdAt,
              text: taskWorkLogTimeLabel(entry.createdAt),
            })] : []),
          ]),
          node("p", {}, [entry.provider && entry.threadId && entry.taskThreadId && entry.turnId ? node("a", {
            text: entry.summary || t("board.task.noWorkSummary", "Без итогового описания."),
            href: "#/chat/" + [entry.provider, entry.taskThreadId, "turn", entry.threadId, entry.turnId]
              .map(encodeURIComponent).join("/"),
            onclick: (event) => {
              if (state.editDirty && !window.confirm(t("board.task.unsavedClose", "Закрыть без сохранения изменений?"))) { event.preventDefault(); return; }
              closeTaskCard();
            },
          }) : node("span", { text: entry.summary || t("board.task.noWorkSummary", "Без итогового описания.") })]),
        ]))
        : [node("p", { class: "task-card-detail-empty",
          text: task.detailsDeferred ? (detail?.error || t("board.task.workLogLoading", "Загружаю историю задачи…")) : t("board.task.noWorkLog", "Пока нет записей о выполненной работе.") })]));
    }
    const actions = [];
    const operations = [];
    if (task.bucket === "workspace" && task.status !== "done"
        && ["in_progress", "blocked", "testing", "awaiting_implementation"].includes(taskWorkflowStatus(task))) {
      const rebase = detail?.taskRebase;
      const button = (text, action) => node("button", { type: "button", class: "task-card-action-button", text,
        onclick(event) {
          event.currentTarget.disabled = true;
          setTaskCardOperationsExpanded(true);
          emit("rebase", { id: task.id, action, expectedRevision: action === "start" ? task.revision : rebase.taskRevision,
            ...(action !== "start" ? { operationRequestId: rebase.operationRequestId, argumentsHash: rebase.argumentsHash } : {}) });
        } });
      if (rebase?.status === "running") operations.push(node("li", { role: "status", text: t("board.operation.rebasing", "Перебазирую на main…") }));
      else if (["conflict", "worktree_dirty", "prepared", "pending"].includes(rebase?.status)) {
        const status = rebase.status === "conflict" ? t("board.operation.rebaseConflict", "Разреши конфликт и добавь файлы в индекс выданной копии.")
          : rebase.status === "worktree_dirty" ? t("board.operation.rebaseDirty", "Результат готов. В рабочей папке задачи есть локальные изменения.")
            : t("board.operation.rebaseWaiting", "Перебазирование ждёт продолжения.");
        const info = [node("p", { role: "status", text: status })];
        if (rebase.blockingPath) info.push(node("code", { text: rebase.blockingPath }));
        if (rebase.conflictRoot) info.push(node("code", { text: rebase.conflictRoot }),
          node("ul", {}, rebase.conflicts.map(file => node("li", { text: file }))));
        operations.push(node("li", {}, info));
        if (rebase.taskRevision === task.revision) actions.push(button(t("board.operation.rebaseContinue", "Продолжить ребейз"), "continue"));
        actions.push(button(t("board.operation.rebaseCancel", "Отменить ребейз"), "cancel"));
      } else {
        actions.push(button(t("board.operation.rebaseStart", "Перебазировать на main"), "start"));
        if (rebase?.status === "succeeded") operations.push(node("li", { role: "status",
          text: t("board.operation.rebaseDone", "Новый HEAD {head}, база main {base}", { head: rebase.headCommit, base: rebase.baseCommit }) }));
        if (rebase?.status === "cancelled") operations.push(node("li", { role: "status", text: t("board.operation.rebaseCancelled", "Ребейз отменён.") }));
      }
    }
    for (const operation of detail?.taskOperations ?? []) {
      const stopped = operation.cancellation?.phase === "stopped";
      const label = operation.toolName === "hub_task_claim" ? t("board.operation.prepare", "Подготовка задачи")
        : operation.toolName === "hub_task_status_update"
          ? t("board.operation.transition", "Переход в {status}", { status: taskWorkflowPresentation({ workflowStatus: operation.targetStatus }, state.statusLanguage).full })
          : ({ hub_task_create: t("board.operation.create", "Создание задачи"), hub_task_update: t("board.operation.update", "Изменение задачи"),
            hub_task_complete: t("board.operation.complete", "Закрытие задачи"), hub_task_delete: t("board.operation.delete", "Удаление задачи") })[operation.toolName] ?? t("board.operation.generic", "Операция задачи");
      const phase = operation.cancellation ? t("board.operation.cancellationRequested", "остановка запрошена")
        : operation.status === "unknown" ? t("board.operation.unknown", "результат неизвестен") : t("board.operation.runningOrWaiting", "выполняется или ожидает");
      const stage = ({ workflow: t("board.operation.stageWorkflow", "подготовка"), "lock-native-acquire": t("board.operation.stageNativeLock", "получение блокировки"),
        "lock-local-acquire": t("board.operation.stageLocalLock", "ожидание ресурса"), "release:await-owned": t("board.operation.stageRelease", "операция с составом выпуска"),
        "native:promotion-authority": t("board.operation.stagePromotion", "проверка состава выпуска"), "prepare-task": t("board.operation.stageTask", "рабочая копия"),
        "prepare-dev": t("board.operation.stageGit", "проверка Git"), "sparse-worktree": t("board.operation.stageSparse", "состав рабочей копии"),
        "dependency-project": t("board.operation.stageDependencies", "зависимости проекта"), "dependency-inventory": t("board.operation.stageInventory", "проверка файлов зависимостей"),
        "dependency-full-proof": t("board.operation.stageInstallProof", "полная проверка установки"), "dependency-installed-lock-proof": t("board.operation.stageLockfile", "проверка lockfile"),
        "dependency-npm": t("board.operation.stageInstall", "установка зависимостей"), "task-binding": t("board.operation.stageAssignee", "назначение исполнителя"),
        "mcp:receipt": t("board.operation.stageReceipt", "сохранение результата") })[operation.progress?.stage];
      const diagnostic = stage ? `; ${operation.progress.live
        ? t("board.operation.stage", "этап: {name}", { name: stage })
        : t("board.operation.lastStage", "последний известный этап: {name}", { name: stage })}` : "";
      const entry = [node("span", { role: "status", text: stopped
        ? t("board.operation.interrupted", "Операция прервана. Уже выполненные действия сохранены.")
        : `${label}: ${phase}${diagnostic}` })];
      if (!stopped && operation.canCancel !== false) entry.push(node("button", { type: "button", class: "task-card-action-button",
        text: operation.cancellation ? t("board.operation.checkStop", "Проверить остановку") : t("board.operation.stop", "Прервать операцию"),
        onclick: () => emit("operation-cancel", { id: task.id,
          operationRequestId: operation.requestId, argumentsHash: operation.argumentsHash,
          expectedRevision: task.revision, requestId: window.AgentHubCommandTrace.newId() }),
      }));
      operations.push(node("li", {}, entry));
    }
    if (task.bucket === "workspace") {
      if (task.assignedStartPending && task.streamId && task.status !== "done" && task.workflowStatus !== "done") {
        actions.push(node("button", {
          type: "button", class: "task-card-action-button", text: t("board.task.startAssigned", "Запустить в назначенном Stream"),
          onclick: () => {
            closeTaskCard();
            emit("start", {
              id: task.id,
              workspaceId: task.workspaceId,
              streamId: task.streamId,
              provider: state.provider,
              expectedRevision: task.revision,
              clientUserMessageId: task.startRequestId ?? `board-task:${task.id}:assigned:${task.revision}`,
            });
          },
        }));
      }
      actions.push(node("button", {
        type: "button",
        class: "task-card-action-button",
        text: taskUsesReassignment(task) ? t("board.task.reassignAction", "Переназначить…") : t("board.task.start", "Начать работу"),
        onclick: () => { closeTaskCard(); openStart(task); },
      }));
    }
    if (task.status !== "done") actions.push(destinationSelect(task));
    const lifecycleBusy = state.removingTaskId === task.id || state.completingTaskId === task.id;
    if (task.status !== "done" && workspaceById(task.workspaceId)?.settings?.releaseWorkflowEnabled === true
        && ["in_progress", "testing", "awaiting_implementation"].includes(task.releaseWorkflowStatus ?? taskWorkflowStatus(task))
        && task.gitReferences?.length) {
      actions.push(node("button", {
        type: "button", class: "task-card-action-button", text: "Defer",
        title: t("board.task.removeDevHint", "Убрать результат задачи из dev и перевести задачу в Blocked"),
        disabled: lifecycleBusy || state.savingStatusTaskId != null ? "" : null,
        onclick: () => {
          if (state.savingStatusTaskId != null) return;
          state.savingStatusTaskId = task.id;
          renderOpenTaskCard();
          emit("status", { id: task.id, status: "blocked", statusMode: "workflow",
            expectedRevision: task.revision, expectedWorkflowStatus: task.releaseWorkflowStatus ?? taskWorkflowStatus(task) });
        },
      }));
    }
    if (task.status !== "done") actions.push(node("button", {
      type: "button", class: "task-card-action-button", "data-task-archive-trigger": "",
      text: state.completingTaskId === task.id ? t("board.cleanup.closing", "Закрываю…") : t("board.task.archive", "Закрыть в архив"),
      title: t("board.task.archiveHint", "Карточка сохранится в архиве и исчезнет с активной доски."),
      disabled: lifecycleBusy ? "" : null,
      onclick: () => {
        if (state.completingTaskId || state.removingTaskId) return;
        rememberLifecycleFocus(task.id);
        state.completingTaskId = task.id;
        renderOpenTaskCard();
        emit("complete", { id: task.id });
      },
    }));
    actions.push(node("button", {
      type: "button", class: "task-card-action-button is-danger", "data-task-delete-trigger": "",
      text: t("ui.deleteTask", "Удалить задачу"), title: t("board.task.deleteHint", "Карточка будет удалена без возможности восстановления."),
      disabled: lifecycleBusy ? "" : null,
      onclick: event => taskDeleteDialog.request(task.id, {
        title: task.title || task.text, returnFocus: event.currentTarget,
      }),
    }));
    taskCardActionButtons?.replaceChildren(...actions);
    taskCardOperations?.replaceChildren(...(operations.length ? operations : [node("li", { text: t("board.operation.none", "Нет операций.") })]));
    syncTaskCardBackdrop();
    traceFirstTaskCardFrame(task);
  }

  function openTaskCard(task, { modal = false, sourceEvent } = {}) {
    taskCardOpener = document.activeElement?.closest?.("[data-board-task-id]") ?? null;
    taskDetailsOpening += 1;
    const trace = window.AgentHubCommandTrace;
    const interaction = sourceEvent && trace.interactionFor(sourceEvent);
    taskCardOpeningTrace = {
      id: interaction?.commandId || trace.currentId() || trace.newId(),
      started: interaction?.started ?? trace.now(),
    };
    // Full history belongs only to the open card, never to every card visited.
    pendingTaskDetails.clear();
    openTaskDetails.clear();
    modal = state.taskOpenMode === "modal" || (modal && state.taskOpenMode === "both");
    if (modal && taskCardIsDocked()) dockedScrollTop = taskCardScrollRegion()?.scrollTop ?? 0;
    state.taskCardModalRequested = modal;
    diffGeneration += 1;
    if (taskCardDiff) { taskCardDiff.hidden = true; taskCardDiff.replaceChildren(); }
    if (state.openTaskId !== task.id) {
      for (const field of taskPreviews) {
        setTaskPreviewExpanded(field, false);
        field.preview.scrollTop = 0;
      }
      setTaskCardOperationsExpanded(false);
    }
    state.openTaskId = task.id;
    state.editingTaskId = null;
    state.editDirty = false;
    taskCardModal?.classList.remove("is-editing");
    setTaskCardOriginalExpanded(false);
    renderOpenTaskCard();
    syncTaskCardPlacement();
    traceFirstTaskCardFrame(task);
    const scrollRegion = taskCardScrollRegion();
    if (scrollRegion) scrollRegion.scrollTop = 0;
    scheduleTaskCardEditorSizing();
    requestOpenTaskDetails();
  }

  let firstBoardClick = null;

  function continuesBoardClick(event) {
    return event.detail === 2 && event.button === 0 && firstBoardClick
      && firstBoardClick.card.isConnected
      && firstBoardClick.card.dataset.boardTaskId === firstBoardClick.id
      && state.openTaskId === firstBoardClick.id
      && Math.abs(event.clientX - firstBoardClick.x) <= 4
      && Math.abs(event.clientY - firstBoardClick.y) <= 4;
  }

  function continuesBoardDoubleClick(event) {
    return state.taskOpenMode === "both" && taskCardIsDocked() && continuesBoardClick(event);
  }

  // Docking shifts columns after the first click. Preserve the original connected
  // row for the browser's native double-click sequence, without delaying preview.
  document.addEventListener("mousedown", (event) => {
    if (event.detail === 1) firstBoardClick = null;
  }, true);
  document.addEventListener("click", (event) => {
    if (!continuesBoardDoubleClick(event)
      && !(state.taskOpenMode === "modal" && continuesBoardClick(event))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  document.addEventListener("dblclick", (event) => {
    if (!continuesBoardDoubleClick(event)) return;
    const task = state.tasks.find((candidate) => candidate.id === firstBoardClick.id);
    firstBoardClick = null;
    if (!task) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    openTaskCard(task, { modal: true });
  }, true);

  function setTaskDragImage(event, card) {
    // A bitmap cannot capture adjacent composited grid lanes like Chromium's
    // automatic DOM drag image can. It has no duplicate interactive DOM nodes.
    const canvas = document.createElement("canvas");
    canvas.width = 360;
    canvas.height = 110;
    const context = canvas.getContext("2d");
    const style = getComputedStyle(card);
    const titleStyle = getComputedStyle(card.querySelector(".board-task-title"));
    const metadata = [".board-task-number", ".board-task-workspace", ".board-task-executor"]
      .map((selector) => card.querySelector(selector)?.textContent?.trim()).filter(Boolean).join(" · ");
    const fit = (text, width) => {
      const characters = Array.from(text);
      if (context.measureText(text).width <= width) return text;
      let low = 0;
      let high = characters.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (context.measureText(characters.slice(0, middle).join("") + "…").width <= width) low = middle;
        else high = middle - 1;
      }
      return characters.slice(0, low).join("") + "…";
    };
    context.beginPath();
    context.roundRect(0.5, 0.5, 359, 109, 6);
    context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
    context.fill();
    context.fillStyle = style.backgroundColor;
    context.fill();
    context.strokeStyle = style.borderColor;
    context.stroke();
    context.textBaseline = "top";
    context.fillStyle = getComputedStyle(card.querySelector(".board-task-number")).color;
    context.font = `11px ${titleStyle.fontFamily}`;
    context.fillText(fit(metadata, 332), 14, 12);
    context.fillStyle = titleStyle.color;
    context.font = `500 15px ${titleStyle.fontFamily}`;
    const words = card.querySelector(".board-task-title").textContent.trim().split(/\s+/u);
    for (let line = 0; line < 3 && words.length; line += 1) {
      let text = words.shift();
      while (words.length && context.measureText(text + " " + words[0]).width <= 332) text += " " + words.shift();
      if (line === 2 && words.length) text += " " + words.join(" ");
      context.fillText(fit(text, 332), 14, 34 + line * 22);
    }
    event.dataTransfer.setDragImage(canvas, 18, 18);
  }

  function taskCard(task, { compact = false, linked = false, movable = !compact, boardRow = false, panel = false, listRow = false } = {}) {
    const completed = task.status === "done";
    const pending = boardTaskPending(task.id);
    const movableCard = (movable || panel) && !completed && !pending;
    const attachable = !linked && !completed && !pending;
    const card = node("article", {
      class: `board-task-card${task.status === "started" ? " is-started" : ""}${completed ? " is-completed" : ""}${compact ? " is-compact" : ""}`,
      draggable: attachable ? "true" : null,
      role: "button",
      tabindex: "0",
      "aria-label": t("board.view.openTask", "Открыть задачу {title}", { title: task.title || task.text }),
      "data-board-task-id": task.id,
      "data-board-task-movable": movableCard ? "true" : null,
      "data-board-destination": listRow && movableCard ? destinationValue(task) : null,
      "aria-busy": pending ? "true" : null,
      onclick: (event) => {
        event?.stopPropagation?.();
        if (boardRow && event.detail === 1) firstBoardClick = {
          card, id: task.id, x: event.clientX, y: event.clientY,
        };
        openTaskCard(state.tasks.find((candidate) => candidate.id === task.id) ?? task, { sourceEvent: event });
      },
      onkeydown: (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        openTaskCard(task, { modal: boardRow && event.shiftKey, sourceEvent: event });
      },
      ondragstart: attachable ? (event) => {
        window.AgentHubCommandTrace.measure("ui-interaction", "task-drag-start", () => {
          TaskReferences.beginDrag(event.dataTransfer, task);
          setTaskDragImage(event, card);
        });
      } : null,
      ondragend: attachable ? () => {
        TaskReferences.endDrag();
      } : null,
    });
    if (pending) card.append(node("span", {
      class: "board-task-meta", "data-board-task-pending": "", role: "status",
      text: t("board.view.saving", "Сохраняется…"),
    }));
    const [numberSummary, executorSummary, statusSummary] = taskSummaryItems(
      task,
      state.workspaces,
      state.statusLanguage,
    );
    const linkedExecutor = linked ? taskExecutorPresentation(task, state.workspaces) : null;
    card.append(node("div", { class: "board-task-summary" }, [
      node("span", {
        class: `board-task-number${numberSummary.placeholder ? " is-placeholder" : ""}`,
        text: numberSummary.text,
        title: numberSummary.title || null,
        "aria-hidden": numberSummary.placeholder ? "true" : null,
      }),
      linked && String(task.streamId ?? "").trim()
        ? node("button", {
          type: "button",
          class: "board-task-executor is-link",
          text: linkedExecutor?.stream ? executorSummary.text : t("board.view.streamUnavailable", "Stream недоступен"),
          title: linkedExecutor?.stream ? t("board.view.openItem", "Открыть {title}", { title: executorSummary.title }) : t("board.view.streamUnavailable", "Stream недоступен"),
          disabled: !linkedExecutor?.stream,
          onclick: linkedExecutor?.stream ? (event) => openTaskExecutor(task, event) : null,
        })
        : node("span", {
          class: "board-task-executor",
          text: executorSummary.text,
          title: executorSummary.title,
        }),
      node("span", {
        class: "board-task-status",
        hidden: task.bucket === "backlog" ? "" : null,
        "data-workflow-status": statusSummary.status,
        text: statusSummary.short,
        title: statusSummary.full,
        "aria-label": t("board.view.statusOf", "Статус: {status}", { status: statusSummary.full }),
      }),
    ]));
    card.append(node("h3", { class: "board-task-title", text: task.title || task.text }));
    if (taskWorkflowStatus(task) === "blocked" && task.blockedBy?.taskId) {
      card.append(node("p", { class: "board-task-blocked-reason",
        text: t("board.view.waitingForRelease", "Ожидает релиза {task}", { task: task.blockedBy.taskNumber || task.blockedBy.taskId }) }));
    }
    if (boardRow) {
      const workspaceName = task.bucket === "notes" ? t("board.view.notes", "Заметки")
        : task.bucket === "backlog" ? t("board.view.backlog", "Бэклог")
          : workspaceById(task.workspaceId)?.name || t("board.view.workspaceUnavailable", "Workspace недоступен");
      card.querySelector(".board-task-summary").append(node("span", {
        class: "board-task-workspace", text: showsWorkspaceContext() ? workspaceName : "",
        title: showsWorkspaceContext() ? workspaceName : null,
      }));
    }
    const attachmentCountLabel = taskAttachmentCountLabel(task.attachments);
    if (attachmentCountLabel) {
      card.append(node("div", { class: "board-task-attachments is-compact" }, [
        node("span", { class: "board-task-attachment-count", text: attachmentCountLabel }),
      ]));
    }
    return card;
  }

  function renderCreateForm(workspace) {
    const input = node("textarea", {
      rows: "3",
      placeholder: t("board.view.whatToDo", "Что нужно сделать?"),
      "aria-label": t("board.view.newIn", "Новая задача в {name}", { name: workspace.name }),
    });
    const form = node("form", {
      class: "task-board-inline-create",
      onsubmit: (event) => {
        event.preventDefault();
        const text = input.value.trim();
        if (!text) return;
        state.creatingWorkspaceId = null;
        emit("create", { text, workspaceId: workspace.id });
        renderBoard();
      },
    }, [
      input,
      node("div", { class: "task-board-inline-actions" }, [
        node("button", { type: "submit", class: "board-task-primary", text: t("board.view.add", "Добавить") }),
        node("button", {
          type: "button",
          class: "board-task-quiet",
          text: t("common.cancel", "Отмена"),
          onclick: () => { state.creatingWorkspaceId = null; renderBoard(); },
        }),
      ]),
    ]);
    window.requestAnimationFrame(() => input.focus());
    return form;
  }

  function renderColumn({
    id, title, subtitle, tasks, accent = "", workspace = null, movable = false,
    acceptsTaskDrops = movable, emptyText = t("board.view.none", "Нет задач"), laneCell = false,
  }) {
    const column = node("section", {
      class: `task-board-column ${accent}${workspace ? " is-workspace" : ""}${laneCell ? " task-board-lane-cell" : ""}`,
      "aria-label": laneCell ? title : null,
      "data-board-destination": acceptsTaskDrops ? id : null,
      "data-board-workspace-id": workspace?.id,
      "data-board-column-id": id,
    });
    column.addEventListener("dragover", (event) => {
      if (!acceptsTaskDrops || !movable || !hasColumnDrag(event.dataTransfer)) return;
      event.preventDefault();
      column.classList.add("is-dragover");
    });
    column.addEventListener("dragleave", () => column.classList.remove("is-dragover"));
    column.addEventListener("drop", (event) => {
      column.classList.remove("is-dragover");
      if (!acceptsTaskDrops || !movable) return;
      const movedColumnId = draggedColumnId(event.dataTransfer);
      if (movedColumnId && movedColumnId !== id) {
        event.preventDefault();
        emit("move-column", { columnId: movedColumnId, beforeColumnId: id });
      }
    });
    const controls = node("div", { class: "task-board-column-controls" }, [
      ...(workspace && !state.completedOnly ? [node("button", {
        type: "button",
        class: "task-board-create-button",
        text: t("board.view.create", "Создать"),
        onclick: () => { state.creatingWorkspaceId = workspace.id; renderBoard(); },
      })] : []),
      node("span", { class: "task-board-count", text: String(tasks.length) }),
      ...(movable ? [node("button", {
        type: "button",
        class: "task-board-workspace-handle",
        draggable: "true",
        title: t("board.view.dragColumn", "Перетащить колонку"),
        "aria-label": t("board.view.dragNamedColumn", "Перетащить колонку {title}", { title }),
        text: "↔",
        ondragstart: (event) => {
          state.draggingColumnId = id;
          event.dataTransfer.setData(COLUMN_MIME, id);
          event.dataTransfer.setData("text/plain", `${COLUMN_TEXT_PREFIX}${id}`);
          event.dataTransfer.effectAllowed = "move";
        },
        ondragend: () => { state.draggingColumnId = null; },
      })] : []),
    ]);
    const heading = node("div", {}, [node("h2", { text: title })]);
    if (String(subtitle ?? "").trim()) heading.append(node("p", { text: subtitle }));
    if (workspace) {
      heading.append(node("span", {
        class: "task-board-stream-count",
        text: t("board.task.streams", "{count} Streams", { count: (workspace.streams ?? []).length }),
      }));
    }
    column.append(node("header", { class: "task-board-column-head" }, [
      heading,
      controls,
    ]));
    column.append(node("div", { class: "task-board-row-head", "aria-hidden": "true" }, [
      node("span", { text: "ID" }),
      node("span", { text: state.boardView === "workspaces" ? t("board.view.stream", "Поток") : showsWorkspaceContext() ? t("navigation.workspace", "Workspace") : "" }),
      node("span", { text: state.boardView === "workspaces" ? id !== "backlog" ? t("board.view.status", "Статус") : "" : t("board.view.stream", "Поток") }),
    ]));
    const list = node("div", { class: "task-board-column-list" });
    if (workspace && state.creatingWorkspaceId === workspace.id) list.append(renderCreateForm(workspace));
    if (!tasks.length && state.creatingWorkspaceId !== workspace?.id) {
      list.append(node("p", { class: "task-board-empty", text: emptyText }));
    } else {
      for (const task of tasks) list.append(taskCard(task, { boardRow: true, listRow: id === "task-list" }));
    }
    column.append(list);
    if (laneCell) {
      column.querySelector('.task-board-column-head').remove();
      column.querySelector('.task-board-row-head').remove();
      if (!tasks.length) list.querySelector('.task-board-empty')?.remove();
    }
    return column;
  }

  function renderStatusMatrix(tasks, statuses, emptyText) {
    const matrix = node('div', { class: 'task-board-matrix', 'data-task-board-matrix': '' });
    const content = node('div', { class: 'task-board-matrix-content' });
    content.style.setProperty('--task-status-count', statuses.length);
    const headers = node('div', { class: 'task-board-matrix-head' });
    for (const status of statuses) {
      const title = taskWorkflowPresentation({ workflowStatus: status }, state.statusLanguage).full;
      const header = renderColumn({
        id: `status:${state.boardScope}:${status}`, title,
        tasks: [], accent: `is-status-${status}`, acceptsTaskDrops: !state.completedOnly,
      });
      header.classList.add('task-board-status-heading');
      header.querySelector('.task-board-count').textContent = String(tasks.filter((task) => taskWorkflowStatus(task) === status).length);
      header.querySelector('.task-board-row-head').remove();
      header.querySelector('.task-board-column-list').remove();
      headers.append(header);
    }
    content.append(headers);
    const groups = new Map();
    for (const task of tasks) {
      const id = destinationValue(task);
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(task);
    }
    // Keep an explicitly selected empty Workspace available for task creation.
    if (state.boardScope.startsWith('workspace:') && !groups.has(state.boardScope)) groups.set(state.boardScope, []);
    const order = orderedDashboardColumnIds(state.columnOrder, groups.keys());
    for (const id of order) {
      const groupTasks = groups.get(id);
      const workspace = id.startsWith('workspace:') ? workspaceById(id.slice(10)) : null;
      const title = id === 'backlog' ? t("board.view.backlog", "Бэклог") : id === 'notes' ? t("board.view.notes", "Заметки") : workspace?.name || t("board.view.workspaceUnavailable", "Workspace недоступен");
      const lane = node('details', {
        class: 'task-board-lane', 'data-task-board-group': id,
        open: state.collapsedBoardGroups.has(id) ? null : '',
      });
      lane.addEventListener('toggle', () => {
        if (!lane.isConnected) return;
        if (lane.open) state.collapsedBoardGroups.delete(id);
        else state.collapsedBoardGroups.add(id);
      });
      const summary = node('summary', { class: 'task-board-lane-heading' }, [
        node('span', { text: title }),
        node('span', { class: 'task-board-count', text: String(groupTasks.length) }),
      ]);
      summary.addEventListener('click', () => {
        // The native `toggle` event is queued. Keep the durable collapse state in
        // sync immediately so an intervening board snapshot cannot undo the click.
        if (lane.open) state.collapsedBoardGroups.add(id);
        else state.collapsedBoardGroups.delete(id);
      });
      lane.append(summary);
      const cells = node('div', { class: 'task-board-lane-cells' });
      for (const status of statuses) {
        const cell = renderColumn({
          id: `status:lane:${encodeURIComponent(id)}:${status}`,
          title: `${title}: ${taskWorkflowPresentation({ workflowStatus: status }, state.statusLanguage).full}`,
          tasks: groupTasks.filter((task) => taskWorkflowStatus(task) === status),
          accent: `is-status-${status}`, acceptsTaskDrops: !state.completedOnly,
          workspace: status === 'new' ? workspace : null, laneCell: true, emptyText,
        });
        if (workspace && status === 'new' && !state.completedOnly && state.creatingWorkspaceId !== workspace.id) {
          cell.querySelector('.task-board-column-list').append(node('button', {
            type: 'button', class: 'task-board-create-button task-board-lane-create', text: t("board.view.create", "Создать"),
            'aria-label': t("board.view.createIn", "Создать задачу в {name}", { name: title }),
            onclick: () => { state.creatingWorkspaceId = workspace.id; renderBoard(); },
          }));
        }
        cells.append(cell);
      }
      lane.append(cells);
      content.append(lane);
    }
    if (!groups.size) content.append(node('p', { class: 'task-board-empty', text: emptyText }));
    matrix.append(content);
    return matrix;
  }

  function selectedScopeTasks(tasks) {
    if (state.boardScope === "backlog") return tasks.filter((task) => task.bucket === "backlog");
    if (state.boardScope === "notes") return tasks.filter((task) => task.bucket === "notes");
    if (state.boardScope.startsWith("folder:")) {
      const folder = state.boardScope.slice(7);
      const ids = new Set(state.workspaces.filter((workspace) => workspaceFolder(workspace) === folder).map((workspace) => workspace.id));
      return tasks.filter((task) => task.bucket === "workspace" && ids.has(task.workspaceId));
    }
    if (state.boardScope.startsWith("workspace:")) {
      const workspaceId = state.boardScope.slice(10);
      return tasks.filter((task) => task.bucket === "workspace" && task.workspaceId === workspaceId);
    }
    return tasks.filter((task) => task.bucket === "workspace" || task.bucket === "notes");
  }

  function showsWorkspaceContext() {
    return state.boardView === "statuses"
      && (state.boardScope === "all" || state.boardScope.startsWith("folder:"));
  }

  function workspaceFolder(workspace) {
    return window.AgentHubStreamTabs?.normalizeWorkspaceFolderName(workspace?.settings?.catalogFolder) || "";
  }

  function boardFolderToggleLabel(expanded, name) {
    return expanded ? t("board.view.collapseFolder", "Свернуть папку {name}", { name })
      : t("board.view.expandFolder", "Раскрыть папку {name}", { name });
  }

  const expandedBoardFolders = new Map();

  const boardScopes = new Map();

  function taskCountLabel(count) {
    const remainder = count % 100;
    const ending = remainder >= 11 && remainder <= 14 ? "задач"
      : count % 10 === 1 ? "задача" : count % 10 >= 2 && count % 10 <= 4 ? "задачи" : "задач";
    const mode = state.completedOnly ? (ending === "задача" ? "закрытая" : ending === "задачи" ? "закрытые" : "закрытых")
      : (ending === "задача" ? "текущая" : ending === "задачи" ? "текущие" : "текущих");
    return t(state.completedOnly ? "board.view.closedTasks" : "board.view.openTasks", `${count} ${mode} ${ending}`, { count });
  }

  function clearScopeTaskDrop() {
    for (const row of scopeStrip?.querySelectorAll(".is-dragover") ?? []) row.classList.remove("is-dragover");
  }

  function scopeDestinationExists(destination) {
    return destination === "notes"
      || Boolean(destination?.startsWith("workspace:") && workspaceById(destination.slice(10)));
  }

  function scopeDropRow(target) {
    const row = target?.closest?.("[data-board-scope][data-board-destination]");
    return scopeStrip?.contains(row) && row.checkVisibility()
      && scopeDestinationExists(row.dataset.boardDestination) ? row : null;
  }

  function scopeTaskDropTarget(target, taskId) {
    const row = scopeDropRow(target);
    if (!row) return null;
    const destination = row.dataset.boardDestination;
    const task = state.tasks.find(item => item.id === taskId);
    if (!task || task.status === "done" || boardTaskPending(task.id) || destinationValue(task) === destination) return null;
    return { row, task, destination };
  }

  function syncScopeTaskDropTargets() {
    clearScopeTaskDrop();
    const enabled = !state.completedOnly && !window.matchMedia("(max-width: 959px)").matches;
    for (const row of scopeStrip?.querySelectorAll("[data-board-scope]") ?? []) {
      const destination = row.dataset.boardScope;
      if (enabled && scopeDestinationExists(destination)) {
        row.setAttribute("data-board-destination", destination);
        row.setAttribute("draggable", "true");
      } else {
        row.removeAttribute("data-board-destination");
        row.removeAttribute("draggable");
      }
    }
  }

  function scopeTaskDrop(event) {
    if (hasColumnDrag(event.dataTransfer) || !TaskReferences.hasTransfer(event.dataTransfer)) return null;
    return scopeTaskDropTarget(event.target, TaskReferences.fromTransfer(event.dataTransfer)?.taskId);
  }

  for (const type of ["dragenter", "dragover"]) scopeStrip?.addEventListener(type, event => {
    const row = hasColumnDrag(event.dataTransfer)
      ? scopeDropRow(event.target)
      : scopeTaskDrop(event)?.row;
    clearScopeTaskDrop();
    if (!row) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    row.classList.add("is-dragover");
  });
  scopeStrip?.addEventListener("dragleave", event => {
    const row = event.target?.closest?.("[data-board-scope]");
    if (!row?.contains(event.relatedTarget)) row?.classList.remove("is-dragover");
  });
  scopeStrip?.addEventListener("drop", event => {
    clearScopeTaskDrop();
    if (hasColumnDrag(event.dataTransfer)) {
      const row = scopeDropRow(event.target);
      const columnId = draggedColumnId(event.dataTransfer);
      const beforeColumnId = row?.dataset.boardDestination;
      if (!beforeColumnId || !scopeDestinationExists(columnId) || columnId === beforeColumnId) return;
      event.preventDefault();
      event.stopPropagation();
      emit("move-column", { columnId, beforeColumnId });
      return;
    }
    const target = scopeTaskDrop(event);
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    moveTask(target.task, target.destination);
  });
  window.addEventListener("dragend", clearScopeTaskDrop);
  window.addEventListener("blur", clearScopeTaskDrop);
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    clearScopeTaskDrop();
    pointerTaskDrag.cancelForRerender();
    pointerPanelTaskDrag.cancelForRerender();
  });

  function scopeButton(scope, { folder = false } = {}) {
    return node("button", {
      type: "button", class: `task-board-scope ${folder ? "task-board-folder-navigation" : "task-workspace-item"}`,
      "aria-current": state.boardScope === scope.id ? "page" : null,
      "aria-label": `${scope.label}, ${taskCountLabel(scope.count)}`,
      "data-board-scope": scope.id,
      "data-selected": state.boardScope === scope.id ? "" : null,
      title: scope.label,
      ondragstart: event => {
        if (!event.currentTarget.dataset.boardDestination) return;
        state.draggingColumnId = scope.id;
        event.dataTransfer.setData(COLUMN_MIME, scope.id);
        event.dataTransfer.effectAllowed = "move";
      },
      ondragend: () => { state.draggingColumnId = null; },
      onclick: () => {
        state.boardScope = scope.id;
        state.creatingWorkspaceId = null;
        renderBoard();
        closeScopePopover();
      },
    }, [node("span", { class: folder ? "task-workspace-folder-name" : "task-workspace-name", text: scope.label }),
      node("span", { class: "task-workspace-folder-count", "aria-hidden": "true", text: String(scope.count) })]);
  }

  function renderScopeStrip() {
    if (!scopeStrip) return;
    clearScopeTaskDrop();
    const focused = scopeStrip.contains(document.activeElement) ? document.activeElement : null;
    const focusScope = focused?.dataset.boardScope;
    const focusFolder = focused?.dataset.boardFolderToggle;
    const focusParentScope = focused?.closest("[data-board-folder]")?.dataset.boardFolder;
    const previousFocusOrder = [...(focused?.closest("ul") ?? scopeStrip).querySelectorAll("[data-board-scope]")].map(n => n.dataset.boardScope);
    const previousFocusIndex = previousFocusOrder.indexOf(focusScope);
    const oldScroll = scopeStrip.scrollTop;
    const workspaceCount = document.querySelector("[data-task-board-workspace-count]");
    if (workspaceCount) workspaceCount.textContent = String(state.workspaces.length);
    const modeTasks = tasksForMode(state.tasks, { completedOnly: state.completedOnly });
    const counts = new Map();
    for (const task of modeTasks) if (task.bucket === "workspace") counts.set(task.workspaceId, (counts.get(task.workspaceId) ?? 0) + 1);
    const globals = [
      { id: "all", label: t("board.view.all", "Все задачи"), count: modeTasks.length },
      { id: "backlog", label: t("board.view.backlog", "Бэклог"), count: modeTasks.filter(t => t.bucket === "backlog").length },
      { id: "notes", label: t("board.view.notes", "Заметки"), count: modeTasks.filter(t => t.bucket === "notes").length },
    ];
    const workspaceIds = new Set(state.workspaces.map(workspace => workspace.id));
    const navigation = state.workspaceNavigation.filter(task => workspaceIds.has(task.workspaceId));
    const groups = window.AgentHubStreamTabs.workspaceCatalogGroups(state.workspaces, navigation);
    const sections = window.AgentHubStreamTabs.workspaceSections(groups, {
      folderNames: state.folderNames, standaloneByRelevance: true,
    });
    const entries = window.AgentHubStreamTabs.workspaceCatalogRows(sections, state.folderPlacements, state.workspaceActivityOrder);
    boardScopes.clear();
    for (const scope of globals) boardScopes.set(scope.id, scope);
    const workspaceScope = group => {
      const scope = { id: `workspace:${group.id}`, label: group.name, count: counts.get(group.id) ?? 0 };
      boardScopes.set(scope.id, scope);
      return node("li", {}, [scopeButton(scope)]);
    };
    const items = [];
    for (const entry of entries) {
      if (entry.type === "workspace") { items.push(workspaceScope(entry.group)); continue; }
      const scope = { id: entry.key, label: entry.name, count: entry.items.reduce((sum, group) => sum + (counts.get(group.id) ?? 0), 0) };
      boardScopes.set(scope.id, scope);
      const memberNodes = entry.items.map(workspaceScope);
      const selectedId = state.boardScope.startsWith("workspace:") ? state.boardScope.slice(10) : "";
      const collapsed = [...expandedBoardFolders].filter(([, expanded]) => !expanded).map(([key]) => key);
      // The canonical owner auto-opens the selected ancestor. Counts alone do not.
      const expanded = window.AgentHubStreamTabs.workspaceFolderOpen({ ...entry, items: entry.items.map(group => ({ ...group, tasks: [] })) }, collapsed, selectedId);
      const listId = `board-folder-${encodeURIComponent(entry.name)}`;
      const members = node("ul", { id: listId, class: "task-workspace-folder-list", hidden: expanded ? null : "" }, memberNodes.length ? memberNodes
        : [node("li", { class: "task-workspace-folder-empty", text: t("chat.streamList.emptyFolder", "Папка пуста") })]);
      const icons = window.AgentHubStreamTabs.workspaceFolderSummaryIcons(document);
      const toggle = node("button", { type: "button", class: "task-board-folder-toggle",
        "data-board-folder-toggle": entry.key, "aria-expanded": String(expanded), "aria-controls": listId,
        "aria-label": boardFolderToggleLabel(expanded, entry.name),
        onclick: () => {
          const open = members.hidden;
          members.hidden = !open;
          expandedBoardFolders.set(entry.key, open);
          row.dataset.expanded = String(open);
          toggle.setAttribute("aria-expanded", String(open));
          toggle.setAttribute("aria-label", boardFolderToggleLabel(open, entry.name));
        },
      }, [icons[0]]);
      const navigation = scopeButton(scope, { folder: true });
      navigation.prepend(icons[1]);
      const row = node("div", { class: "task-workspace-folder-summary task-board-folder-heading", "data-expanded": String(expanded) }, [toggle, navigation]);
      items.push(node("li", { class: "task-workspace-folder task-board-folder", "data-board-folder": entry.key, "data-selected": entry.items.some(group => group.id === selectedId) ? "" : null }, [
        node("div", { class: "task-workspace-folder-details" }, [row, members]),
      ]));
    }
    scopeStrip.replaceChildren(node("ul", { class: "task-board-global-scopes" }, globals.map(scope => node("li", {}, [scopeButton(scope)]))),
      node("ul", { class: "task-board-workspace-catalog", "aria-label": t("board.view.catalog", "Каталог воркспейсов") }, items));
    syncScopeTaskDropTargets();
    if (scopeTrigger) {
      const scope = boardScopes.get(state.boardScope) ?? globals[0];
      scopeTrigger.replaceChildren(node("span", { text: scope.label }), node("span", { class: "task-workspace-folder-count", "aria-hidden": "true", text: String(scope.count) }),
        window.AgentHubStreamTabs.workspaceFolderSummaryIcons(document)[0]);
      scopeTrigger.setAttribute("aria-label", t("board.view.section", "Раздел Dashboard: {label}, {tasks}", { label: scope.label, tasks: taskCountLabel(scope.count) }));
    }
    if (focused) {
      const controls = [...scopeStrip.querySelectorAll("button")].filter(n => n.checkVisibility());
      const replacement = controls.find(n => focusScope ? n.dataset.boardScope === focusScope : n.dataset.boardFolderToggle === focusFolder)
        ?? controls.find(n => n.dataset.boardScope && n.dataset.boardScope === previousFocusOrder[previousFocusIndex + 1])
        ?? controls.find(n => n.dataset.boardScope && n.dataset.boardScope === previousFocusOrder[previousFocusIndex - 1])
        ?? controls.find(n => n.dataset.boardScope && n.dataset.boardScope === focusParentScope)
        ?? controls[0];
      replacement?.focus({ preventScroll: true });
    }
    scopeStrip.scrollTop = oldScroll;
  }

  function renderBoard() {
    invalidateProjection(boardProjection);
    syncVisibleProjection();
  }

  const boardProjection = { rebuild: true, cards: new Map() };
  const panelProjection = { rebuild: true, cards: new Map(), streamCollapsed: false };
  let boardScopeStripDirty = false;
  let panelHeadingDirty = true;
  let boardPaintGeneration = 0;
  let boardWasVisible = false;

  function invalidateProjection(projection, cards = null) {
    if (cards === null) {
      projection.rebuild = true;
      projection.cards.clear();
    } else if (!projection.rebuild) {
      for (const task of cards) projection.cards.set(task.id, task);
    }
  }

  function updateProjectedCards(container, cards, options = {}) {
    for (const task of cards.values()) {
      const previous = container.querySelector(`[data-board-task-id="${CSS.escape(task.id)}"]`);
      if (!previous) continue;
      const replacement = taskCard(task, options);
      if (options.boardRow && state.openTaskId) {
        replacement.classList.toggle("is-selected", task.id === state.openTaskId);
        replacement.setAttribute("aria-current", String(task.id === state.openTaskId));
      }
      const focused = previous === document.activeElement;
      previous.replaceWith(replacement);
      if (taskCardOpener === previous) taskCardOpener = replacement;
      if (focused) replacement.focus({ preventScroll: true });
    }
  }

  function flushBoardProjection() {
    if (boardScopeStripDirty) {
      boardScopeStripDirty = false;
      if (!boardProjection.rebuild) {
        window.AgentHubCommandTrace.measure("ui-render", "task-board-scopes", renderScopeStrip);
      }
    }
    if (!boardProjection.rebuild && !boardProjection.cards.size) return;
    const trace = window.AgentHubCommandTrace;
    const commandId = trace.currentId() || trace.newId();
    const started = trace.now();
    const generation = ++boardPaintGeneration;
    if (boardProjection.rebuild) {
      trace.measure("ui-render", "task-board", renderBoardContent, commandId);
    } else {
      trace.measure("ui-render", "task-board-card-update", () => {
        clearScopeTaskDrop();
        pointerTaskDrag.cancelForRerender(boardProjection.cards);
        updateProjectedCards(boardColumnRegions.columns, boardProjection.cards, { boardRow: true, listRow: state.boardView === "list" });
      }, commandId);
    }
    boardProjection.rebuild = false;
    boardProjection.cards.clear();
    trace.afterPaint("ui-render", "task-board-painted", started, commandId, { trigger: "next-paint" },
      null, () => boardWasVisible && boardPaintGeneration === generation);
  }

  function syncVisibleProjection() {
    if (!state.snapshotInitialized) return;
    const { view, surface } = document.documentElement.dataset;
    const boardVisible = view === "dashboard";
    if (boardWasVisible !== boardVisible) {
      boardWasVisible = boardVisible;
      boardPaintGeneration += 1;
    }
    if (boardVisible) flushBoardProjection();
    if (view !== "chat" || surface === "mobile") return;
    syncWorkspacePanelHeading();
    // The rail layout owns collapse independently of the panel's HTML hidden flag.
    if (workspacePanel.hidden || activityRail?.hasAttribute("data-task-column-collapsed")) return;
    const streamCollapsed = streamTaskSection?.hasAttribute("data-section-collapsed") ?? false;
    if (panelProjection.rebuild || panelProjection.streamCollapsed !== streamCollapsed) {
      window.AgentHubCommandTrace.measure("ui-render", "task-board-rail", () => renderWorkspacePanelContent(streamCollapsed));
      panelProjection.streamCollapsed = streamCollapsed;
    } else if (panelProjection.cards.size) {
      window.AgentHubCommandTrace.measure("ui-render", "task-board-rail-card-update", () => {
        pointerPanelTaskDrag.cancelForRerender(panelProjection.cards);
        updateProjectedCards(workspacePanel, panelProjection.cards, { compact: true, panel: true });
      });
    }
    panelProjection.rebuild = false;
    panelProjection.cards.clear();
  }

  function renderBoardContent() {
    const trace = window.AgentHubCommandTrace;
    const scrollRegions = { workspaces: boardColumnRegions.columns };
    const scrollSnapshot = scrollRegions.workspaces.childElementCount
      ? trace.measure("ui-render", "task-board-scroll-capture", () => taskBoardScrollSnapshot(scrollRegions))
      : null;
    pointerTaskDrag.cancelForRerender();
    const visibleTasks = tasksForMode(state.tasks, { completedOnly: state.completedOnly })
      .filter((task) => state.statusFilter === "all" || taskWorkflowStatus(task) === state.statusFilter);
    const emptyText = state.completedOnly ? t("board.view.noneClosed", "Нет закрытых задач") : t("board.view.none", "Нет задач");
    if ((state.boardScope.startsWith("workspace:") && !workspaceById(state.boardScope.slice(10)))
      || (state.boardScope.startsWith("folder:") && !state.folderNames.includes(state.boardScope.slice(7)) && !state.workspaces.some((workspace) => workspaceFolder(workspace) === state.boardScope.slice(7)))) {
      state.boardScope = "all";
    }
    board.classList.toggle("has-workspace-context", showsWorkspaceContext());
    board.classList.toggle("is-workspace-view", state.boardView === "workspaces");
    board.classList.toggle('is-status-view', state.boardView === 'statuses');
    board.classList.toggle('is-list-view', state.boardView === 'list');
    const singleStatusView = state.boardView === 'statuses' && state.statusFilter !== 'all';
    board.classList.toggle('has-status-filter', singleStatusView);
    const grouped = state.boardView === 'statuses' && state.groupByWorkspace && state.boardScope !== "backlog";
    board.classList.toggle('is-grouped-view', grouped);
    if (groupingToggle) groupingToggle.checked = state.groupByWorkspace;
    if (groupingSetting) groupingSetting.hidden = state.boardView !== 'statuses';
    for (const button of viewButtons) button.setAttribute("aria-pressed", String(button.dataset.taskBoardView === state.boardView));
    for (const button of openModeButtons) button.setAttribute("aria-pressed", String(button.dataset.taskOpenMode === state.taskOpenMode));
    const completedCount = state.tasks.filter((task) => task.status === "done").length;
    const openCount = state.tasks.length - completedCount;
    renderStatusLanguageChoices();
    if (completedToggle) {
      completedToggle.textContent = state.completedOnly
        ? t("board.view.openCount", "Текущие · {count}", { count: openCount })
        : t("board.view.closedCount", "Закрытые · {count}", { count: completedCount });
      completedToggle.setAttribute("aria-pressed", String(state.completedOnly));
      completedToggle.setAttribute(
        "aria-label",
        state.completedOnly ? t("board.view.showOpen", "Показать текущие задачи") : t("board.view.showClosed", "Показать только закрытые задачи"),
      );
    }
    board.classList.toggle("is-completed-only", state.completedOnly);
    if (statusFilter) {
      statusFilter.replaceChildren(node("option", { value: "all", text: t("board.view.allStatuses", "Все статусы") }),
        ...TASK_WORKFLOW_STATUSES.map((status) => node("option", {
          value: status, text: taskWorkflowPresentation({ workflowStatus: status }, state.statusLanguage).full,
        })));
      statusFilter.value = state.statusFilter;
    }
    renderScopeStrip();
    const rendered = singleStatusView || state.boardView === "list" ? [] : [renderColumn({
      id: "backlog", title: t("board.view.backlog", "Бэклог"), subtitle: t("board.view.untriaged", "Неразобранные входящие"),
      tasks: visibleTasks.filter((task) => task.bucket === "backlog"), accent: "is-backlog", emptyText,
      acceptsTaskDrops: !state.completedOnly,
    })];
    const scopedTasks = singleStatusView && state.boardScope === "all"
      ? visibleTasks : selectedScopeTasks(visibleTasks);
    const statuses = singleStatusView ? [state.statusFilter] : state.boardScope === "backlog" ? []
      : TASK_WORKFLOW_STATUSES.filter(status => state.completedOnly
        ? (status === "done" && !scopedTasks.length) || scopedTasks.some(task => taskWorkflowStatus(task) === status)
        : status !== "done" || scopedTasks.some(task => taskWorkflowStatus(task) === status));
    if (grouped) rendered.push(renderStatusMatrix(scopedTasks, statuses, emptyText));
    for (const status of state.boardView === "statuses" && !grouped ? statuses : []) {
      const presentation = taskWorkflowPresentation({ workflowStatus: status }, state.statusLanguage);
      rendered.push(renderColumn({
        id: `status:${state.boardScope}:${status}`,
        title: presentation.full,
        subtitle: state.boardScope === "notes" ? state.notesComment : "",
        tasks: scopedTasks.filter((task) => taskWorkflowStatus(task) === status),
        accent: `is-status-${status}`,
        acceptsTaskDrops: !state.completedOnly,
        workspace: status === "new" && state.boardScope.startsWith("workspace:")
          ? workspaceById(state.boardScope.slice(10)) : null,
        emptyText,
      }));
    }
    if (state.boardView === "workspaces") {
      const workspaceColumns = new Map(rendered[0] ? [["backlog", rendered[0]]] : []);
      for (const workspace of state.workspaces) {
        if (state.boardScope !== "all" && !selectedScopeTasks([{ bucket: "workspace", workspaceId: workspace.id }]).length) continue;
        const id = `workspace:${workspace.id}`;
        workspaceColumns.set(id, renderColumn({
          id, title: workspace.name, subtitle: workspace.comment ?? "",
          tasks: visibleTasks.filter((task) => task.bucket === "workspace" && task.workspaceId === workspace.id),
          workspace, movable: !state.completedOnly, emptyText,
        }));
      }
      if (["all", "notes"].includes(state.boardScope)) workspaceColumns.set("notes", renderColumn({
        id: "notes", title: t("board.view.notes", "Заметки"), subtitle: state.notesComment,
        tasks: visibleTasks.filter((task) => task.bucket === "notes"),
        accent: "is-notes", movable: !state.completedOnly, emptyText,
      }));
      rendered.splice(0, rendered.length, ...orderedDashboardColumnIds(state.columnOrder, workspaceColumns.keys())
        .map((id) => workspaceColumns.get(id)));
    }
    if (state.boardView === "list") {
      const listTasks = state.boardScope === "all" ? visibleTasks : scopedTasks;
      rendered.splice(0, rendered.length, renderColumn({
        id: "task-list", title: boardScopes.get(state.boardScope)?.label || t("board.tasks", "Задачи"),
        tasks: listTasks, acceptsTaskDrops: false, emptyText,
        workspace: state.boardScope.startsWith("workspace:") ? workspaceById(state.boardScope.slice(10)) : null,
      }));
    }
    scrollRegions.workspaces.replaceChildren(...rendered);
    if (scrollSnapshot && (scrollSnapshot.workspaceScrollLeft || scrollSnapshot.matrixScrollLeft
      || scrollSnapshot.matrixScrollTop || scrollSnapshot.columns.some((column) => column.scrollTop))) {
      trace.measure("ui-render", "task-board-scroll-restore", () => restoreTaskBoardScroll(scrollRegions, scrollSnapshot));
    }
    if (state.openTaskId) syncTaskCardPlacement();
  }

  function renderWorkspacePanel() {
    invalidateWorkspacePanel();
    syncVisibleProjection();
  }

  function invalidateWorkspacePanel(cards = null) {
    if (cards === null) panelHeadingDirty = true;
    invalidateProjection(panelProjection, cards);
  }

  function syncWorkspacePanelHeading() {
    if (!panelHeadingDirty) return;
    const workspace = workspaceById(state.selectedWorkspaceId);
    if (workspacePanel.hidden !== !workspace) workspacePanel.hidden = !workspace;
    window.AgentHubActivityRailLayout.setTaskWorkspace(workspace?.id ?? null);
    if (activityTaskHeading) {
      const total = workspaceTasksForPanel(state.tasks, workspace?.id).length;
      const heading = window.AgentHubActivityRailLayout.countedActivityHeading(t("board.tasks", "Задачи"), total);
      if (activityTaskHeading.textContent !== heading) activityTaskHeading.textContent = heading;
    }
    panelHeadingDirty = false;
  }

  function renderWorkspacePanelContent(streamCollapsed) {
    const sections = workspaceTaskSectionsForPanel(state.tasks, state.selectedWorkspaceId, state.selectedStreamId, {
      streamCollapsed,
    });
    const destination = `workspace:${state.selectedWorkspaceId}`;
    pointerPanelTaskDrag.cancelForRerender();
    for (const list of [streamPanelList, workspacePanelList]) {
      list.dataset.boardDestination = destination;
      list.replaceChildren();
    }
    if (!sections.streamTasks.length) {
      streamPanelList.append(node("p", { class: "workspace-task-empty", text: t("board.view.noStreamTasks", "Нет задач потока") }));
    } else {
      for (const task of sections.streamTasks) streamPanelList.append(taskCard(task, { compact: true, panel: true }));
    }
    if (!sections.workspaceTasks.length) {
      workspacePanelList.append(node("p", { class: "workspace-task-empty", text: t("board.view.noWorkspaceTasks", "Нет задач Workspace") }));
    } else {
      for (const task of sections.workspaceTasks) workspacePanelList.append(taskCard(task, { compact: true, panel: true }));
    }
  }

  document.querySelector("[data-task-start-close]")?.addEventListener("click", closeStart);
  completedToggle?.addEventListener("click", () => {
    closeTaskCard();
    state.completedOnly = !state.completedOnly;
    state.statusFilter = "all";
    renderBoard();
  });
  function closeScopePopover() {
    clearScopeTaskDrop();
    if (scopePopover?.matches(":popover-open")) {
      scopePopover.hidePopover();
      scopeTrigger?.focus({ preventScroll: true });
    }
  }
  function positionScopePopover() {
    if (!scopePopover?.matches(":popover-open")) return;
    const rect = scopeTrigger.getBoundingClientRect();
    scopePopover.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - scopePopover.offsetWidth - 8))}px`;
    scopePopover.style.top = `${Math.max(8, Math.min(rect.bottom + 4, innerHeight - scopePopover.offsetHeight - 8))}px`;
  }
  scopePopover?.addEventListener("toggle", event => {
    scopeTrigger.setAttribute("aria-expanded", String(event.newState === "open"));
    if (event.newState === "open") {
      positionScopePopover();
      const selected = scopeStrip.querySelector('[aria-current="page"]');
      const target = selected?.checkVisibility() ? selected : scopeStrip.querySelector("[data-board-scope]");
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
    } else if (scopeTrigger.checkVisibility()) scopeTrigger.focus({ preventScroll: true });
  });
  function syncScopePresentation() {
    const narrow = window.matchMedia("(max-width: 959px)").matches;
    const parent = narrow ? scopePopover : scopeSidebar;
    if (scopeStrip?.parentElement !== parent) {
      closeScopePopover();
      parent?.append(scopeStrip);
    }
    syncScopeTaskDropTargets();
    positionScopePopover();
  }
  window.addEventListener("resize", syncScopePresentation, { passive: true });
  syncScopePresentation();
  statusFilter?.addEventListener("change", () => {
    state.statusFilter = statusFilter.value;
    renderBoard();
  });
  function positionBoardSettings() {
    if (!settingsPanel?.matches(":popover-open")) return;
    const rect = settingsToggle.getBoundingClientRect();
    const width = settingsPanel.getBoundingClientRect().width;
    settingsPanel.style.left = `${Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))}px`;
    settingsPanel.style.top = `${rect.bottom + 6}px`;
    settingsPanel.style.maxHeight = `${Math.max(80, window.innerHeight - rect.bottom - 22)}px`;
  }
  settingsPanel?.addEventListener("toggle", positionBoardSettings);
  groupingToggle?.addEventListener('change', () => {
    state.groupByWorkspace = groupingToggle.checked;
    state.creatingWorkspaceId = null;
    saveBoardPreference('group-workspaces', state.groupByWorkspace ? 'on' : 'off');
    settingsPanel.hidePopover();
    renderBoard();
  });
  for (const button of viewButtons) button.addEventListener("click", () => {
    state.boardView = button.dataset.taskBoardView;
    state.creatingWorkspaceId = null;
    saveBoardPreference("view", state.boardView);
    settingsPanel.hidePopover();
    renderBoard();
  });
  for (const button of openModeButtons) button.addEventListener("click", () => {
    state.taskOpenMode = button.dataset.taskOpenMode;
    saveBoardPreference("task-open", state.taskOpenMode);
    state.taskCardModalRequested = state.taskOpenMode === "modal";
    settingsPanel.hidePopover();
    renderBoard();
    scheduleTaskCardEditorSizing();
  });
  function renderStatusLanguageChoices() {
    const language = interfaceTaskStatusLocale();
    for (const button of statusLanguageButtons) {
      const follow = button.dataset.taskStatusLanguage === "interface";
      const label = follow ? language === "en" ? "en · Hub" : language : "en";
      if (button.textContent !== label) button.textContent = label;
      button.setAttribute("aria-pressed", String(button.dataset.taskStatusLanguage === state.statusLanguage));
      button.setAttribute("aria-label", follow
        ? t("board.status.followHub", "Статусы на языке Hub ({language})", { language })
        : t("board.status.fixedEnglish", "Статусы на английском"));
    }
  }

  window.addEventListener("agenthub:interface-language-confirmed", () => {
    renderStatusLanguageChoices();
    renderBoard();
    renderWorkspacePanel();
    if (!state.editingChecklistItemId) renderOpenTaskCard();
  });

  for (const button of statusLanguageButtons) {
    button.addEventListener("click", () => {
      state.statusLanguage = normalizedTaskStatusLanguage(button.dataset.taskStatusLanguage);
      storeTaskStatusLanguage(state.statusLanguage);
      renderBoard();
      renderWorkspacePanel();
      renderOpenTaskCard();
    });
  }
  window.addEventListener("resize", () => {
    positionBoardSettings();
    syncTaskCardPlacement();
    scheduleTaskCardEditorSizing();
  }, { passive: true });
  if (typeof MutationObserver === "function") {
    const visibilityObserver = new MutationObserver((records) => {
      syncVisibleProjection();
      if (records.some((record) => record.attributeName === "data-view")) {
        clearScopeTaskDrop();
        syncTaskCardPlacement();
        scheduleTaskCardEditorSizing();
      }
    });
    visibilityObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-view", "data-surface"] });
    if (activityRail) visibilityObserver.observe(activityRail, { attributes: true, attributeFilter: ["data-task-column-collapsed"] });
    if (streamTaskSection) visibilityObserver.observe(streamTaskSection, { attributes: true, attributeFilter: ["data-section-collapsed"] });
  }
  taskCardModal?.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.defaultPrevented && taskCardIsDocked()) {
      event.preventDefault();
      dismissTaskCard();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.defaultPrevented && taskCardIsDocked()
      && !document.querySelector("dialog:modal")) {
      event.preventDefault();
      dismissTaskCard();
    }
  });
  function dismissTaskCard() {
    if (state.taskCardModalRequested && dashboardHasDetailPanel()) {
      state.taskCardModalRequested = false;
      syncTaskCardPlacement();
      const scrollRegion = taskCardScrollRegion();
      if (scrollRegion) scrollRegion.scrollTop = dockedScrollTop;
      scheduleTaskCardEditorSizing();
      taskCardModal.querySelector("[data-task-card-close]")?.focus();
    } else closeTaskCard();
  }
  document.querySelector("[data-task-card-close]")?.addEventListener("click", dismissTaskCard);
  function setTaskCardOperationsExpanded(expanded) {
    if (!taskCardOperationsToggle || !taskCardOperations) return;
    taskCardOperationsToggle.setAttribute("aria-expanded", String(expanded));
    taskCardOperations.hidden = !expanded;
    const backdropOperations = taskCardBackdrop?.querySelector(".task-card-operations");
    if (backdropOperations) backdropOperations.hidden = taskCardOperations.hidden;
    if (taskCardModal.open) scheduleTaskCardEditorSizing();
  }
  taskCardOperationsToggle?.addEventListener("click", () => {
    if (!state.openTaskId) return;
    const expanded = taskCardOperations.hidden;
    setTaskCardOperationsExpanded(expanded);
    if (expanded) emit("operation-read", { id: state.openTaskId });
  });
  document.querySelector("[data-task-card-edit-toggle]")?.addEventListener("click", () => {
    taskCardModal.classList.add("is-editing");
    scheduleTaskCardEditorSizing();
    taskCardTitle.focus();
  });
  for (const field of taskPreviews) {
    field.toggle.addEventListener("click", () => {
      setTaskPreviewExpanded(field, field.toggle.getAttribute("aria-expanded") !== "true");
      scheduleTaskCardEditorSizing();
      window.requestAnimationFrame(() => field.preview.parentElement.scrollIntoView({ block: "nearest" }));
    });
  }
  taskCardOriginalToggle?.addEventListener("click", () => {
    setTaskCardOriginalExpanded(taskCardOriginalToggle.getAttribute("aria-expanded") !== "true");
    scheduleTaskCardEditorSizing();
  });
  taskCardEditor?.addEventListener("input", (event) => {
    if (event.target !== taskCardTitle && event.target !== taskCardDescription &&
      !taskTexts.some(field => field.editor === event.target)) return;
    state.editDirty = true;
    scheduleTaskCardEditorSizing();
  });
  taskCardStatus?.addEventListener("change", () => {
    const task = state.tasks.find((item) => item.id === state.openTaskId);
    if (!task || state.savingStatusTaskId != null) return;
    state.savingStatusTaskId = task.id;
    renderTaskCardSaving(task.id);
    emit("status", { id: task.id, status: taskCardStatus.value });
  });
  document.querySelector("[data-task-card-diff-open]")?.addEventListener("click", () => {
    const taskId = state.openTaskId;
    if (!taskId || !taskCardDiff) return;
    const generation = ++diffGeneration;
    taskCardDiff.hidden = false;
    taskCardDiff.textContent = t("board.task.loadingDiff", "Читаю Git diff…");
    emit("diff", { id: taskId, generation });
  });
  taskCardExecutor?.addEventListener("click", (event) => {
    const task = state.tasks.find((item) => item.id === state.openTaskId);
    if (task) openTaskExecutor(task, event);
  });
  taskChecklistAddForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    const task = state.tasks.find((item) => item.id === state.openTaskId);
    const text = taskChecklistAddInput?.value.trim();
    if (!task || !text) return;
    emitChecklist(task, "add", { text });
  });
  taskCardAttachmentAdd?.addEventListener("click", () => taskCardAttachmentInput?.click());
  taskCardAttachmentInput?.addEventListener("change", () => {
    void readTaskAttachmentFiles(taskCardAttachmentInput.files);
    taskCardAttachmentInput.value = "";
  });
  taskCardModal?.addEventListener("paste", (event) => {
    const files = [...(event.clipboardData?.items ?? [])]
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (!files.length) return;
    event.preventDefault();
    void readTaskAttachmentFiles(files);
  });
  taskCardTitle?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    taskCardEditor.requestSubmit?.();
  });
  taskCardEditor?.addEventListener("submit", (event) => {
    event.preventDefault();
    const task = state.tasks.find((item) => item.id === state.openTaskId);
    if (task?.presentationDeferred
      && !(openTaskDetails.get(task.id)?.revision === task.detailsRevision && openTaskDetails.get(task.id)?.task)) return;
    const title = taskCardTitle.value.trim();
    if (!task || !title) {
      taskCardTitle.reportValidity?.();
      return;
    }
    if (state.savingTaskId === task.id) return;
    state.savingTaskId = task.id;
    renderTaskCardSaving(task.id);
    const update = taskPresentationUpdate(task, {
      title,
      description: taskCardDescription.value,
    });
    for (const { key, editor } of taskTexts) {
      if (editor && editor.value !== editor.defaultValue) update[key] = editor.value;
    }
    emit("update", update);
  });
  modalOverlays?.installDismissibleOverlay({
    dialog: taskCardModal,
    close: dismissTaskCard,
  });
  modalOverlays?.installDismissibleOverlay({
    dialog: startModal,
    close: closeStart,
  });
  startNewForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const task = state.startingTask;
    if (!task) return;
    const streamName = startNewName.value.trim();
    if (!streamName) return;
    closeStart();
    emit("start", {
      id: task.id,
      workspaceId: task.workspaceId,
      streamName,
      provider: startProvider.value,
      clientUserMessageId: taskLaunchMessageId(task.id),
      reassign: task.reassign,
      ...(task.reassign ? { expectedRevision: task.expectedRevision } : {}),
    });
  });
  document.querySelector("[data-workspace-task-dashboard]")?.addEventListener("click", () => {
    document.querySelector("[data-view-button='dashboard']")?.click();
  });

  window.AgentHubTaskBoard = Object.freeze({
    syncVisibleProjection,
    showOperations({ id, result }) {
      if (state.openTaskId !== id || result?.task?.id !== id) return;
      const task = state.tasks.find(item => item.id === id);
      const prior = openTaskDetails.get(id);
      if (task && result.task.revision === task.revision) {
        openTaskDetails.set(id, { ...(prior ?? {}), revision: task.detailsRevision,
          task: result.task, taskOperations: result.taskOperations ?? [], taskRebase: result.taskRebase });
        renderOpenTaskCard();
      }
    },
    showDetails({ id, revision, opening, result, error }) {
      const pending = pendingTaskDetails.get(id);
      if (!pending || pending.revision !== revision || pending.opening !== opening) return;
      pendingTaskDetails.delete(id);
      const task = state.tasks.find(item => item.id === id);
      if (state.openTaskId !== id || taskDetailsOpening !== opening || task?.detailsRevision !== revision) return;
      if (error) {
        openTaskDetails.set(id, { revision, error });
      } else if (result?.task?.id === id && result.task.detailsRevision === revision) {
        openTaskDetails.set(id, { revision, task: result.task, taskOperations: result.taskOperations ?? [], taskRebase: result.taskRebase });
      } else {
        // A newer server result waits for the normal canonical board snapshot.
        // Do not overwrite newer metadata, edits or another opening with it.
        return;
      }
      const trace = window.AgentHubCommandTrace;
      const commandId = trace?.objectId(result);
      const started = trace?.now();
      renderOpenTaskCard();
      if (commandId) trace.afterPaint("ui-render", "task-card-details", started, commandId,
        { count: result.task?.workLog?.length || 0 }, null,
        () => taskDetailsOpening === opening && state.openTaskId === id);
    },
    showDiff({ id, generation, result, error }) {
      if (id !== state.openTaskId || generation !== diffGeneration || !taskCardDiff) return;
      taskCardDiff.replaceChildren();
      if (error) { taskCardDiff.textContent = error; return; }
      for (const repository of result?.repositories ?? []) {
        taskCardDiff.append(node("strong", { class: "task-card-project-root",
          text: repository.branch + " · " + repository.projectRoot }));
        taskCardDiff.append(node("pre", { class: "task-diff-code", tabIndex: 0,
          text: repository.text || t("board.task.noDiff", "Изменений нет.") }));
      }
      if (result?.truncated) taskCardDiff.append(node("p", {
        text: t("board.task.partialDiff", "Показана часть diff: превышен размер предпросмотра."),
      }));
    },

    setSelectedContext({ workspaceId, streamId } = {}) {
      const nextWorkspaceId = String(workspaceId ?? "").trim() || null;
      const nextStreamId = String(streamId ?? "").trim() || null;
      if (
        state.selectedWorkspaceId === nextWorkspaceId
        && state.selectedStreamId === nextStreamId
      ) return;
      state.selectedWorkspaceId = nextWorkspaceId;
      state.selectedStreamId = nextStreamId;
      renderWorkspacePanel();
    },
    setSelectedWorkspace(workspaceId) {
      const nextWorkspaceId = String(workspaceId ?? "").trim() || null;
      if (state.selectedWorkspaceId === nextWorkspaceId) return;
      state.selectedWorkspaceId = nextWorkspaceId;
      renderWorkspacePanel();
    },
    setWorkspaceActivityOrder(order, tasks) {
      const navigation = tasks.map(task => ({
        workspaceId: task.workspaceId,
        workspaceName: task.workspaceName,
        workspaceKind: task.workspaceKind,
        workspaceSettings: { catalogFolder: task.workspaceSettings?.catalogFolder },
        title: task.title,
        lastActivity: task.lastActivity,
        running: task.running,
      }));
      if (sameSnapshotValue(state.workspaceActivityOrder, order) &&
          sameSnapshotValue(state.workspaceNavigation, navigation)) return;
      state.workspaceActivityOrder = order;
      state.workspaceNavigation = navigation;
      boardScopeStripDirty = true;
      syncVisibleProjection();
    },
    setWorkspaceFolderCatalog(folderNames, folderPlacements = state.folderPlacements) {
      const next = window.AgentHubStreamTabs.workspaceFolderNames([], folderNames);
      const namesChanged = !sameSnapshotValue(state.folderNames, next);
      if (!namesChanged && sameSnapshotValue(state.folderPlacements, folderPlacements)) return;
      state.folderNames = next;
      state.folderPlacements = folderPlacements;
      if (namesChanged) renderBoard();
      else {
        boardScopeStripDirty = true;
        syncVisibleProjection();
      }
    },
    setSnapshot(payload = {}) {
      const changes = taskBoardSnapshotChanges(state, payload, {
        initialized: state.snapshotInitialized,
      });
      Object.assign(state, changes.next, { snapshotInitialized: true });
      if (changes.boardChanged) invalidateProjection(boardProjection, changes.boardCards);
      if (changes.panelChanged) invalidateWorkspacePanel(changes.panelCards);
      syncVisibleProjection();
      if (changes.openTaskChanged) {
        renderOpenTaskCard();
        requestOpenTaskDetails();
      }
    },
    finishAction({ type, id, succeeded, error = "", cancelled = false,
      requestId = null, operation = null, itemId = null } = {}) {
      const pendingMove = pendingBoardMoves.get(id);
      if (type === "status" && pendingMove?.phase === "status" && pendingMove.requestId !== requestId) return;
      if (pendingMove?.requestId === requestId && pendingMove.phase === type) {
        pendingBoardMoves.delete(id);
        const task = state.tasks.find((item) => item.id === id);
        if (type === "move" && succeeded && pendingMove.status) {
          if (task && task.status !== "done" && destinationValue(task) === pendingMove.destination
            && taskWorkflowStatus(task) !== pendingMove.status) {
            if (state.savingStatusTaskId == null) {
              pendingBoardMoves.set(id, { ...pendingMove, phase: "status" });
              state.savingStatusTaskId = id;
              renderTaskCardSaving(id);
              emit("status", { id, status: pendingMove.status, requestId });
            } else {
              window.AgentHub?.toast("Задача перенесена. Дождитесь текущей операции и выберите статус.");
            }
          }
        }
        if (type === "status" && !succeeded) {
          window.AgentHub?.toast("Задача перенесена, но изменить статус не удалось. Текущий статус сохранён.");
        }
        if (type === "status" && state.savingStatusTaskId === id) {
          state.savingStatusTaskId = null;
          renderOpenTaskCard();
        }
        const trace = window.AgentHubCommandTrace;
        trace.measure("ui-render", "board-move-pending-dom", () => {
          if (!task) return;
          invalidateProjection(boardProjection, [task]);
          invalidateWorkspacePanel([task]);
          syncVisibleProjection();
        }, requestId);
        if (!pendingBoardMoves.has(id)) trace.afterPaint("ui-render", "board-move-settled-paint", pendingMove.started,
          requestId, { render: succeeded ? "confirmed" : "rejected" }, () => {
            const cards = document.querySelectorAll(`[data-board-task-id="${CSS.escape(id)}"]`);
            const visible = [...cards].filter(card => card.checkVisibility());
            if (!visible.length) return { outcome: "cancelled", metadata: { decision: "card-not-visible" } };
            const pending = visible.some(card => card.querySelector("[data-board-task-pending]"));
            return { outcome: pending ? "failed" : "succeeded" };
          }, () => !boardTaskPending(id));
      }
      if (type === "update" && state.savingTaskId === id) {
        state.savingTaskId = null;
        if (succeeded) {
          state.editDirty = false;
          renderOpenTaskCard();
          dismissTaskCard();
          return;
        }
        renderOpenTaskCard();
        return;
      }
      if (type === "remove" && state.removingTaskId === id) {
        state.removingTaskId = null;
        taskDeleteDialog.finish({ succeeded, error, cancelled });
        if (succeeded) {
          closeTaskCard();
          finishLifecycleFocus(takeLifecycleFocus(id));
          announceLifecycle(t("board.task.deleted", "Задача удалена."));
        }
      }
      if (type === "complete" && state.completingTaskId === id) {
        state.completingTaskId = null;
        const frame = takeLifecycleFocus(id);
        const sameOpening = state.openTaskId === id && frame?.opening === taskDetailsOpening;
        if (succeeded) {
          if (sameOpening) {
            closeTaskCard();
            finishLifecycleFocus(frame);
          }
          announceLifecycle(t("board.task.archived", "Задача закрыта и сохранена в архиве."));
        } else if (state.openTaskId === id) {
          renderOpenTaskCard();
          if (sameOpening) taskCardActions.querySelector("[data-task-archive-trigger]")?.focus();
        }
      }
      if (type === "status" && state.savingStatusTaskId === id) {
        state.savingStatusTaskId = null;
        renderBoard();
        renderWorkspacePanel();
        renderOpenTaskCard();
        return;
      }
      if (type === "attachment-add" && state.attachingTaskId === id) {
        state.attachingTaskId = null;
        renderOpenTaskCard();
      }
      if (type === "checklist") {
        const pending = state.pendingChecklistActions.get(id);
        if (
          !pending
          || pending.requestId !== String(requestId ?? "")
          || pending.operation !== String(operation ?? "")
          || pending.itemId !== String(itemId ?? "")
        ) return;
        state.pendingChecklistActions.delete(id);
        if (succeeded && pending.operation === "add" && state.openTaskId === id && taskChecklistAddInput) {
          taskChecklistAddInput.value = "";
        }
        if (succeeded && pending.operation === "toggle" && pending.completed && pending.linkedTaskId) {
          const task = state.tasks.find((candidate) => candidate.id === id);
          const item = task?.checklist?.find((candidate) => candidate.id === pending.itemId);
          const linkedTask = state.tasks.find((candidate) => candidate.id === pending.linkedTaskId)
            ?? item?.linkedTask;
          const workspace = workspaceById(task?.workspaceId);
          if (
            task && item?.manualCompleted === true
            && item.linkedTaskId === pending.linkedTaskId
            && linkedTask?.revision
            && workspace?.settings?.releaseWorkflowEnabled !== true
          ) {
            state.checklistLinkedActionPrompts.set(id, {
              taskId: id,
              itemId: pending.itemId,
              linkedTaskId: pending.linkedTaskId,
              expectedTaskRevision: task.revision,
              expectedLinkedTaskRevision: linkedTask.revision,
              requestId: checklistLinkedActionRequestId(id),
              selectedAction: null,
              pending: false,
            });
          }
        }
        if (state.openTaskId === id) renderOpenTaskCard();
      }
      if (type === "checklist-linked-task-action") {
        const prompt = state.checklistLinkedActionPrompts.get(id);
        if (!prompt || prompt.requestId !== String(requestId ?? "")) return;
        if (succeeded) state.checklistLinkedActionPrompts.delete(id);
        else prompt.pending = false;
        if (state.openTaskId === id) renderOpenTaskCard();
      }
    },
  });
  document.addEventListener("agenthub:task-reference-open", createTaskReferenceOpenHandler({
    getTasks: () => state.tasks,
    openTask: openTaskCard,
  }));
})();
