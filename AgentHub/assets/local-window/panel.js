const byId = id => document.getElementById(id);
const parentOrigin = document.querySelector('meta[name="panel-parent"]')?.content;
if (!parentOrigin) window.name = "agent-hub-emergency-panel";
const token = document.querySelector('meta[name="panel-token"]').content;
const localization = window.AgentHubInterfaceLocalization;
let translator = localization.forLocale(document.documentElement.lang);
const t = key => translator.text(`localWindow.${key}`);
const commandErrorKeys = new Map([
  ["Выбери точную ветку подключённого репозитория", "chooseExactBranch"],
  ["Ветка изменилась. Обнови список и проверь коммит.", "branchChanged"],
  ["Существующая сборка не соответствует выбранному коммиту", "branchBuildMismatch"],
  ["Исходные файлы ветки изменились во время сборки", "branchSourceChanged"],
  ["Сборка относится к другому коммиту", "branchBuildOtherCommit"],
  ["Исходная установка изменилась", "installationChanged"],
  ["Точный экземпляр Hub не подтверждён", "instanceUnconfirmed"],
  ["Ожидание ходов прервано до остановки Hub.", "waitInterrupted"],
  ["Выбранная сборка завершилась до Ready", "exitedBeforeReady"],
  ["Выбранная сборка завершилась до Ready. Подробности в журнале запуска.", "exitedBeforeReadyDetails"],
  ["Готовность запущенной сборки ещё не подтверждена", "readinessUnconfirmed"],
]);
const commandErrorText = message => commandErrorKeys.has(message) ? t(commandErrorKeys.get(message)) : message;
const labels = { ready: "ready", running: "running", stopped: "stopped", unknown: "unknownState" };
const phases = new Set(["submitting", "checking", "building", "prepared", "waiting", "stopping", "installing",
  "starting", "ready", "stopped", "failed", "superseded", "interrupted"]);
const actions = { "restart-now": "restart", "stop-now": "stop", "launch-branch": "launchBranch",
  "launch-branch-after-turns": "launchAfterAction", reconcile: "reconcileAction" };
const branchOrder = ["origin/main", "main", "dev"];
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
    throw new Error(t("unavailable"));
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error ?? t(response.status === 403 ? "reopen" : "unavailable"));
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
  const phase = operation?.phase === "unknown" ? t("unknownResult")
    : phases.has(operation?.phase) ? t(operation.phase) : operation?.phase;
  const progress = operation ? `${t(actions[operation.action] ?? "command")} · ${phase}${count}` : "";
  const error = commandErrorText(operation?.error || "");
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
    messages[group] = commandErrorText(failure.message);
  }
  if (requestError && !(failure && sameCommand(requestError, failure))) {
    const group = commandGroup(requestError);
    messages[group] = [messages[group], commandErrorText(requestError.message)].filter(Boolean).join(" ");
  }
  showMessage("runtime-error", commandErrorText(status.error || ""));
  showMessage("runtime-command-error", messages.runtime);
  showMessage("branch-command-error", messages.branch);
}

function render() {
  const operation = status.active ?? status.operation;
  const unsettled = Boolean(operation && !settled.has(operation.phase));
  const canLaunch = !pending && !status.active && (!unsettled || status.state === "ready" || status.state === "running")
    && status.state !== "unknown" && !!status.release;
  const chosen = selectedBranch();
  byId("state").textContent = t(labels[status.state] ?? labels.unknown);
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
  showMessage("branch-warning", commandErrorText(branchWarning));
  byId("branches").disabled = loadingBranches;
  branchList.disabled = loadingBranches || !branches.length;
}

async function refresh() {
  if (reading) return;
  reading = true;
  try {
    status = await call("/api/status");
    if (status.language !== translator.language) localizePanel(status.language);
  }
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
    branchList.replaceChildren(new Option(t(options.length ? "chooseBranch" : "branchListEmpty"), ""), ...options);
    const match = previous ? branches.findIndex(branch => branch.kind === previous.kind && branch.ref === previous.ref
      && branch.repository === previous.repository && branch.commit === previous.commit) : -1;
    if (match >= 0) branchList.value = String(match);
  } catch (error) {
    branches = [];
    branchList.replaceChildren(new Option(t("branchListUnavailable"), ""));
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
function localizePanel(language) {
  translator = localization.forLocale(language);
  document.documentElement.lang = translator.language;
  for (const element of document.querySelectorAll("[data-panel-i18n]")) {
    element.textContent = t(element.dataset.panelI18n);
  }
  const placeholder = branchList.options[0];
  if (placeholder?.value === "") {
    placeholder.textContent = t(loadingBranches ? "loadingBranches" : branches.length ? "chooseBranch"
      : branchWarning ? "branchListUnavailable" : "branchListEmpty");
  }
}

localizePanel(document.documentElement.lang);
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
