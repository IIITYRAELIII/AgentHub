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
let localError = "";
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
  const count = operation?.phase === "waiting" && operation.activeCount > 0 ? ` (${operation.activeCount})` : "";
  byId("operation").textContent = operation ? `${actions[operation.action] ?? "Команда"} · ${phases[operation.phase] ?? operation.phase}${count}` : "Операций пока нет.";
  const message = localError || status.error || operation?.error || branchWarning;
  byId("error").textContent = message;
  byId("error").hidden = !message;
  byId("restart").disabled = !canLaunch;
  byId("stop").disabled = !canLaunch || status.state === "stopped";
  byId("launch").disabled = !canLaunch || !chosen;
  byId("launch-after-turns").disabled = !canLaunch || !chosen || status.state === "running";
  byId("selection").textContent = chosen ? chosen.commit : "";
  const notice = byId("prerelease-notice");
  let preparedMessage = "";
  if (chosen?.kind === "manual-pre-release" && chosen.preparedCommit !== chosen.commit) {
    preparedMessage = chosen.preparedCommit
      ? "Подготовленный канал указывает на " + chosen.preparedCommit.slice(0, 12) + ". Будет запущен выбранный коммит, указанный выше."
      : "Для этого коммита нет подготовленной контрольной точки. Будет запущен коммит, указанный выше.";
  }
  if (notice.textContent !== preparedMessage) notice.textContent = preparedMessage;
  notice.hidden = !preparedMessage;
  byId("reconcile").hidden = !unsettled || !!status.active;
  byId("reconcile").disabled = pending;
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
  localError = "";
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
    localError = error.message;
  } finally { loadingBranches = false; render(); }
}

async function submit(action) {
  if (pending) return;
  const id = action === "reconcile" ? status.operation?.id : crypto.randomUUID();
  const branchLaunch = action === "launch-branch" || action === "launch-branch-after-turns";
  const branch = branchLaunch ? selectedBranch() : undefined;
  if (!id || (branchLaunch && !branch)) return;
  localError = "";
  pending = true;
  render();
  try {
    await call("/api/command", { method: "POST", headers: { "Content-Type": "application/json", "X-Panel-Token": token }, body: JSON.stringify({ action, id, branch }) });
  } catch (error) { localError = error.message; }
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
if (parentOrigin) window.parent.postMessage("agent-hub-panel-ready", parentOrigin);
