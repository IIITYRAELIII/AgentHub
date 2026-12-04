(() => {
  const token = document.querySelector('meta[name="panel-token"]').content;
  const parent = document.querySelector("main");
  const labels = {
    retire: "Release stopped lock",
    "cancel-installer-wait": "Cancel installer wait",
    "cancel-task": "Stop Task operation",
    "cancel-offline-task": "Release stopped Task operation",
    "recover-git-guard": "Recover Git guard",
    "recheck-git-index": "Recheck Git index lock",
    "cancel-start": "Cancel prepared Start",
    "cancel-dependency-wait": "Cancel dependency wait",
    "cancel-input": "Cancel queued input",
    "cancel-run": "Stop this turn",
    "cancel-context": "Cancel context preparation",
  };
  const kindLabels = {
    "task-operation": "Task operation",
    "task-dependency": "Task dependency",
    "task-start": "Task Start",
    "stream-run": "Stream turn",
    "deferred-input": "Queued input",
    "context-maintenance": "Context maintenance",
  };
  function element(tag, text) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }
  const section = element("section");
  const heading = element("h2", "Locks");
  heading.id = "manual-lock-heading";
  section.setAttribute("aria-labelledby", heading.id);
  const refresh = element("button", "Refresh Locks");
  const state = element("p");
  state.setAttribute("role", "status");
  const result = element("p");
  result.setAttribute("role", "status");
  const checks = element("div");
  const storageKey = "agent-hub-pending-lock-actions";
  const pending = new Map(JSON.parse(sessionStorage.getItem(storageKey) ?? "[]"));
  const active = new Set();
  const list = element("ul");
  section.append(heading, refresh, state, result, checks, list);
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
      return value.lock?.status === "held" ? "The original lock was released. Another owner now holds this resource."
        : "The original lock was released.";
    }
    if (value.cancellation) return `Task operation: ${value.cancellation.phase}.`;
    if (value.cancelledLaunch) return "Prepared Start cancelled.";
    if (value.cancelled) return "Queued input cancelled.";
    if (value.state === "git-guard-released") {
      return value.retirement === "windows-owned-job-retired-without-result"
        ? `Git guard ${value.guardId} released. Git result unknown.`
        : `Git guard ${value.guardId} released.`;
    }
    if (value.message) return value.message;
    return String(value.state ?? value.disposition ?? "Outcome unknown.");
  }

  function renderChecks() {
    sessionStorage.setItem(storageKey, JSON.stringify([...pending]));
    checks.replaceChildren(...[...pending].map(([key, command]) => {
      const identifier = command.original.operationId ?? command.original.requestId
        ?? command.original.lockPath ?? command.original.id ?? "";
      const button = element("button", `Check ${labels[command.action]} · ${identifier}`);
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
    result.textContent = "Checking the original owner…";
    try {
      const value = await fetchLocks(command);
      result.textContent = showResult(value);
      const incomplete = value.cancellation?.phase === "requested" || value.disposition === "unknown";
      if (!incomplete) pending.delete(key);
    } catch (error) {
      result.textContent = `Outcome unknown. Check the original action again. ${error.message}`;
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
          if (!window.confirm(`${labels[action]}?\n${details}`)) return;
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
      state.textContent = unavailable ? "Hub control is unavailable. Showing local evidence."
        : value.locks.length ? "" : "No blocking owners observed.";
    } catch (error) {
      state.textContent = error.message || "Could not read the lock inventory.";
    } finally { refresh.disabled = false; }
  }
  refresh.addEventListener("click", update);
  renderChecks();
  void update();
})();
