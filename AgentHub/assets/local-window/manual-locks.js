(() => {
  const token = document.querySelector('meta[name="panel-token"]').content;
  const parent = document.querySelector("main");
  const labels = {
    retire: "Освободить блокировку",
    "cancel-installer-wait": "Отменить ожидание установщика",
    "cancel-task": "Остановить операцию задачи",
    "cancel-offline-task": "Освободить остановленную операцию задачи",
    "recover-git-guard": "Восстановить блокировку Git",
    "recheck-git-index": "Проверить блокировку индекса Git",
    "cancel-start": "Отменить подготовленный Start",
    "cancel-dependency-wait": "Отменить ожидание зависимости",
    "cancel-input": "Отменить сообщение в очереди",
    "cancel-run": "Остановить ход",
    "cancel-context": "Отменить подготовку контекста",
  };
  const kindLabels = {
    "task-operation": "Операция задачи",
    "task-dependency": "Зависимость задачи",
    "task-start": "Запуск задачи",
    "stream-run": "Ход потока",
    "deferred-input": "Сообщение в очереди",
    "context-maintenance": "Подготовка контекста",
  };
  function element(tag, text) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }
  const section = element("section");
  const heading = element("h2", "Блокировки");
  heading.id = "manual-lock-heading";
  section.setAttribute("aria-labelledby", heading.id);
  const refresh = element("button", "Обновить блокировки");
  const state = element("p");
  state.setAttribute("role", "status");
  const result = element("p");
  result.setAttribute("role", "status");
  const checks = element("div");
  const storageKey = "agent-hub-pending-lock-actions";
  const pending = new Map();
  try {
    for (const [key, command] of JSON.parse(sessionStorage.getItem(storageKey) ?? "[]")) pending.set(key, command);
  } catch { /* The browser may restrict storage in an embedded panel. */ }
  const active = new Set();
  const list = element("ul");
  const confirmation = element("dialog");
  confirmation.setAttribute("aria-label", "Подтверждение команды");
  const description = element("p");
  const cancel = element("button", "Отмена");
  cancel.autofocus = true;
  const confirm = element("button", "Подтвердить");
  cancel.addEventListener("click", () => confirmation.close("cancel"));
  confirm.addEventListener("click", () => confirmation.close("confirm"));
  confirmation.append(description, cancel, confirm);
  section.append(heading, refresh, state, result, checks, list, confirmation);
  parent.append(section);

  async function fetchLocks(command) {
    const headers = { "x-panel-token": token };
    const response = await fetch("/api/locks", command ? {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(command),
    } : { headers });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error);
    return value;
  }

  function actionFor(row) {
    if (row.actions?.length) return row.actions[0];
    if (row.kind === "task-operation" && row.canCancel) return "cancel-task";
    if (row.kind === "stream-run" && row.id && row.threadId) return "cancel-run";
    if (row.kind === "deferred-input" && row.clientUserMessageId && !row.dispatchingAt) return "cancel-input";
    return null;
  }

  function showResult(value) {
    if (value.disposition === "original-retired") {
      return value.lock?.status === "held" ? "Исходная блокировка снята. Теперь ресурс занят другим владельцем."
        : "Исходная блокировка снята.";
    }
    if (value.cancellation) return `Операция задачи: ${value.cancellation.phase}.`;
    if (value.cancelledLaunch) return "Подготовленный Start отменён.";
    if (value.cancelled) return "Сообщение удалено из очереди.";
    if (value.state === "git-guard-released") {
      return value.retirement === "windows-owned-job-retired-without-result"
        ? `Блокировка Git ${value.guardId} снята. Результат Git неизвестен.`
        : `Блокировка Git ${value.guardId} снята.`;
    }
    if (value.message) return value.message;
    return String(value.state ?? value.disposition ?? "Результат неизвестен.");
  }

  function renderChecks() {
    try { sessionStorage.setItem(storageKey, JSON.stringify([...pending])); }
    catch { /* The live panel still keeps the original request in memory. */ }
    checks.replaceChildren(...[...pending].map(([key, command]) => {
      const identifier = command.original.operationId ?? command.original.requestId
        ?? command.original.lockPath ?? command.original.id ?? "";
      const button = element("button", `Проверить результат · ${labels[command.action]} · ${identifier}`);
      button.disabled = active.has(key);
      button.addEventListener("click", () => { void submit(key, command); });
      return button;
    }));
  }

  async function submit(key, command) {
    if (active.has(key)) return;
    active.add(key);
    pending.set(key, command);
    renderChecks();
    result.textContent = "Проверяем исходного владельца…";
    try {
      const value = await fetchLocks(command);
      result.textContent = showResult(value);
      const incomplete = value.cancellation?.phase === "requested" || value.disposition === "unknown";
      if (!incomplete) pending.delete(key);
    } catch (error) {
      result.textContent = `Результат неизвестен. Проверьте исходную операцию. ${error.message}`;
    } finally {
      active.delete(key);
      renderChecks();
    }
    await update();
  }

  function render(rows) {
    list.replaceChildren(...rows.map(row => {
      const item = element("li");
      const label = row.name ?? kindLabels[row.kind] ?? row.kind;
      const resource = row.lockPath ?? row.taskNumber ?? row.streamId ?? row.threadId ?? "";
      const original = row.owner?.operationId ?? row.requestId ?? row.operationId ?? row.guardId
        ?? row.reservationId ?? row.turnId ?? row.clientUserMessageId;
      const details = [label, resource, row.operation, row.status ?? row.state, row.reason,
        row.blocker?.taskNumber ?? row.blocker?.taskId,
        row.owner?.pid ? `PID ${row.owner.pid}` : null, original].filter(Boolean).join(" · ");
      item.append(element("p", details));
      const action = actionFor(row);
      if (action) {
        const button = element("button", labels[action]);
        button.addEventListener("click", async () => {
          if (confirmation.open) return;
          description.textContent = `${labels[action]}? ${details}`;
          confirmation.returnValue = "";
          const decision = new Promise(resolve => confirmation.addEventListener("close",
            () => resolve(confirmation.returnValue), { once: true }));
          confirmation.showModal();
          if (await decision !== "confirm") return;
          const key = `${action}:${row.resourceId ?? row.taskId ?? row.streamId ?? row.id ?? original}:${row.selection ?? original}`;
          const command = pending.get(key) ?? { requestId: crypto.randomUUID(), action, original: row };
          button.disabled = true;
          try { await submit(key, command); }
          finally { button.disabled = false; }
        });
        item.append(button);
      }
      return item;
    }));
  }

  async function update() {
    refresh.disabled = true;
    try {
      const value = await fetchLocks();
      const unavailable = value.desktopStatus !== "observed";
      render(value.locks);
      state.textContent = unavailable ? "Управление Hub недоступно. Показаны локальные данные."
        : value.locks.length ? "" : "Активных блокировок не обнаружено.";
    } catch (error) {
      state.textContent = error.message || "Не удалось получить список блокировок.";
    } finally { refresh.disabled = false; }
  }
  refresh.addEventListener("click", update);
  renderChecks();
  void update();
})();
