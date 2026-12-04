const byId = id => document.getElementById(id);
const parentOrigin = document.querySelector('meta[name="panel-parent"]')?.content;
if (!parentOrigin) window.name = "agent-hub-emergency-panel";
const token = document.querySelector('meta[name="panel-token"]').content;
const labels = { ready: "Hub готов", running: "Hub запущен, ждём готовности", stopped: "Hub остановлен", unknown: "Состояние Hub неизвестно" };
const phases = {
  submitting: "Отправляем команду", checking: "Проверяем сборку", building: "Собираем ветку", prepared: "Сборка проверена",
  waiting: "Ждём завершения ходов",
  stopping: "Останавливаем Hub", installing: "Устанавливаем сборку", starting: "Запускаем Hub",
  ready: "Hub готов", stopped: "Hub остановлен", unknown: "Ждём результата", failed: "Ошибка",
  superseded: "Другой экземпляр Hub готов",
  interrupted: "Предыдущий запуск прерван",
};
const actions = { "restart-now": "Перезапуск", "stop-now": "Остановка Hub", "launch-branch": "Запуск ветки",
  "launch-branch-after-turns": "Запуск ветки после ходов", reconcile: "Проверка результата" };
const branchOrder = ["origin/main", "main", "PreRelease", "dev"];
const branchCollator = new Intl.Collator("en", { numeric: true });
const settled = new Set(["ready", "stopped", "failed", "superseded", "interrupted"]);
const branchList = byId("branch");
let branches = [];
let status = { state: "unknown" };
let pending = false;
let reading = false;
let loadingBranches = false;
let requestError = null;
let submittedCommand = null;
let branchWarning = "";

async function call(url, options) {
  const response = await fetch(url, options).catch(() => {
    throw new Error("Локальная панель недоступна.");
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error ?? (response.status === 403 ? "Откройте панель заново." : "Локальная панель недоступна."));
  return data;
}

function branchName(branch) {
  return branch.ref.replace(/^refs\/(heads|remotes)\//u, "");
}

function branchRank(name) {
  const priority = branchOrder.indexOf(name);
  if (priority >= 0) return priority;
  return branchOrder.length + (/^HUB-\d+$/u.test(name) ? 0 : 1);
}

function selectedBranch() {
  return branchList.value === "" ? null : branches[Number(branchList.value)];
}

function showMessage(id, message) {
  const element = byId(id);
  if (element.textContent !== message) element.textContent = message;
  element.hidden = !message;
}

function isBranchLaunch(action) {
  return action === "launch-branch" || action === "launch-branch-after-turns";
}

function commandGroup(command) {
  const action = command.action === "reconcile"
    ? command.originalAction ?? (status.operation?.id === command.id ? status.operation.action : null)
    : command.action;
  return isBranchLaunch(action) ? "branch" : "runtime";
}

function renderOperation(operation, unsettled) {
  const target = byId(`${operation ? commandGroup(operation) : "runtime"}-feedback`);
  const feedback = byId("command-feedback");
  if (feedback.parentElement !== target) target.append(feedback);
  const count = operation?.phase === "waiting" && operation.activeCount > 0 ? ` (${operation.activeCount})` : "";
  const progress = operation ? `${actions[operation.action] ?? "Команда"} · ${phases[operation.phase] ?? operation.phase}${count}` : "";
  const error = operation?.error || "";
  const reconcile = byId("reconcile");
  feedback.hidden = !progress && !error;
  showMessage("operation", progress);
  showMessage("operation-error", error);
  reconcile.hidden = !unsettled || !!status.active;
  reconcile.disabled = pending;
}

function sameCommand(left, right) {
  return left != null && left.id === right.id && left.action === right.action;
}

function renderCommandErrors() {
  const messages = { runtime: "", branch: "" };
  const failure = status.commandError;
  if (failure) {
    const originalAction = sameCommand(submittedCommand, failure)
      ? submittedCommand.originalAction : null;
    const group = commandGroup({ ...failure, originalAction: failure.originalAction ?? originalAction });
    messages[group] = failure.message;
  }
  if (requestError && !(failure && sameCommand(requestError, failure))) {
    const group = commandGroup(requestError);
    messages[group] = [messages[group], requestError.message].filter(Boolean).join(" ");
  }
  showMessage("runtime-error", status.error || "");
  showMessage("runtime-command-error", messages.runtime);
  showMessage("branch-command-error", messages.branch);
}

function render() {
  const operation = status.active ?? status.operation;
  const unsettled = Boolean(operation && !settled.has(operation.phase));
  const canLaunch = !pending && !status.active && (!unsettled || status.state === "ready" || status.state === "running")
    && status.state !== "unknown" && !!status.release;
  const chosen = selectedBranch();
  byId("state").textContent = labels[status.state] ?? labels.unknown;
  byId("state").dataset.state = status.state;
  byId("release").textContent = status.release ?? "—";
  byId("commit").textContent = status.commit ?? "—";
  renderOperation(operation, unsettled);
  renderCommandErrors();
  byId("restart").disabled = !canLaunch;
  byId("stop").disabled = !canLaunch || status.state === "stopped";
  byId("launch").disabled = !canLaunch || !chosen;
  byId("launch-after-turns").disabled = !canLaunch || !chosen || status.state === "running";
  byId("selection").textContent = chosen ? chosen.commit : "";
  let preparedMessage = "";
  if (chosen?.kind === "manual-pre-release" && chosen.preparedCommit !== chosen.commit) {
    preparedMessage = chosen.preparedCommit
      ? "Подготовленный канал указывает на " + chosen.preparedCommit.slice(0, 12) + ". Будет запущен выбранный коммит, указанный выше."
      : "Для этого коммита нет подготовленной контрольной точки. Будет запущен коммит, указанный выше.";
  }
  showMessage("prerelease-notice", preparedMessage);
  showMessage("branch-warning", branchWarning);
  byId("branches").disabled = loadingBranches;
  branchList.disabled = loadingBranches || !branches.length;
}

async function refresh() {
  if (reading) return;
  reading = true;
  try { status = await call("/api/status"); }
  catch (error) { status = { state: "unknown", error: error.message }; }
  finally { reading = false; render(); }
}

async function loadBranches() {
  if (loadingBranches) return;
  const previous = selectedBranch();
  loadingBranches = true;
  branchWarning = "";
  render();
  try {
    const result = await call("/api/branches");
    branches = result.branches.sort((left, right) => {
      const a = branchName(left), b = branchName(right);
      return branchRank(a) - branchRank(b) || branchCollator.compare(a, b);
    });
    branchWarning = result.warning ?? "";
    const options = branches.map((branch, index) => new Option(branchName(branch), index));
    branchList.replaceChildren(new Option(options.length ? "Выберите ветку" : "Ветки не найдены", ""), ...options);
    const match = previous ? branches.findIndex(branch => branch.kind === previous.kind && branch.ref === previous.ref
      && branch.repository === previous.repository && branch.commit === previous.commit) : -1;
    if (match >= 0) branchList.value = String(match);
  } catch (error) {
    branches = [];
    branchList.replaceChildren(new Option("Список веток недоступен", ""));
    branchWarning = error.message;
  } finally { loadingBranches = false; render(); }
}

async function submit(action) {
  if (pending) return;
  const id = action === "reconcile" ? status.operation?.id : crypto.randomUUID();
  const branchLaunch = isBranchLaunch(action);
  const branch = branchLaunch ? selectedBranch() : undefined;
  if (!id || (branchLaunch && !branch)) return;
  const command = { id, action, originalAction: action === "reconcile" ? status.operation.action : null };
  submittedCommand = command;
  requestError = null;
  pending = true;
  render();
  try {
    await call("/api/command", { method: "POST", headers: { "Content-Type": "application/json", "X-Panel-Token": token }, body: JSON.stringify({ action, id, branch }) });
  } catch (error) { requestError = { ...command, message: error.message }; }
  finally { await refresh(); pending = false; render(); }
}

byId("restart").addEventListener("click", () => submit("restart-now"));
byId("stop").addEventListener("click", () => submit("stop-now"));
byId("launch").addEventListener("click", () => submit("launch-branch"));
byId("launch-after-turns").addEventListener("click", () => submit("launch-branch-after-turns"));
byId("reconcile").addEventListener("click", () => submit("reconcile"));
byId("branches").addEventListener("click", loadBranches);
branchList.addEventListener("change", render);
void refresh();
void loadBranches();
setInterval(refresh, 2500);
if (parentOrigin) {
  let lastHeight = 0;
  const observer = new ResizeObserver(() => {
    const height = Math.ceil(document.body.getBoundingClientRect().height);
    if (!height || height === lastHeight) return;
    lastHeight = height;
    window.parent.postMessage({ type: "agent-hub-panel-height", height }, parentOrigin);
  });
  observer.observe(document.body);
  window.parent.postMessage("agent-hub-panel-ready", parentOrigin);
}
