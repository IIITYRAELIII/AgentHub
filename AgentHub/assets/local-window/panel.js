const byId = id => document.getElementById(id);
window.name = "agent-hub-emergency-panel";
const token = document.querySelector('meta[name="panel-token"]').content;
const labels = { ready: "Hub is ready", running: "Hub is running. Readiness is pending.", stopped: "Hub is stopped", unknown: "Hub status is unknown" };
const phases = {
  submitting: "Sending command", checking: "Checking build", building: "Building branch", prepared: "Build verified",
  stopping: "Stopping Hub", installing: "Installing build", starting: "Starting Hub",
  ready: "Hub is ready", stopped: "Hub is stopped", unknown: "Result pending", failed: "Failed",
  superseded: "Another Hub instance reached Ready",
  interrupted: "Previous launch stopped",
};
const actions = { "restart-now": "Restart", "stop-now": "Stop Hub", "launch-branch": "Branch launch", reconcile: "Result check" };
const branchOrder = ["origin/main", "main", "PreRelease", "dev"];
const branchCollator = new Intl.Collator("en", { numeric: true });
// The installed runtime and old operation receipts can still return Russian diagnostics.
const runtimeErrors = new Map([
  ["Выбери точную ветку подключённого репозитория", "Select an exact branch from a connected repository."],
  ["Ветка изменилась. Обнови список и проверь коммит.", "The branch changed. Refresh the list and check the commit."],
  ["Существующая сборка не соответствует выбранному коммиту", "The existing build belongs to a different commit."],
  ["Исходные файлы ветки изменились во время сборки", "The branch source changed during the build."],
  ["Сборка относится к другому коммиту", "The build belongs to a different commit."],
  ["Исходная установка изменилась", "The original installation changed."],
  ["Некорректная локальная команда", "Invalid local command."],
  ["Изменились параметры исходной команды", "The original command has different parameters."],
  ["Выбранная сборка завершилась до Ready", "The selected build exited before it was ready."],
  ["Исходная команда не найдена", "The original command was not found."],
  ["Точный экземпляр Hub не подтверждён", "Could not verify the Hub instance."],
  ["Уточни исход предыдущей команды", "Check the previous command's result first."],
  ["Во время подготовки изменился исходный экземпляр Hub", "The original Hub instance changed during preparation."],
  ["Выбранная сборка завершилась до Ready. Подробности в журнале запуска.", "The selected build exited before it was ready. See the startup log."],
  ["Готовность запущенной сборки ещё не подтверждена", "The selected build has yet to report readiness."],
]);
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
    throw new Error("The local panel is unavailable.");
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error ?? (response.status === 403 ? "Reload the panel." : "The local panel is unavailable."));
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
  byId("operation").textContent = operation ? `${actions[operation.action] ?? "Command"} · ${phases[operation.phase] ?? operation.phase}` : "No operations yet.";
  const message = localError || status.error || operation?.error || branchWarning;
  byId("error").textContent = runtimeErrors.get(message) ?? message;
  byId("error").hidden = !message;
  byId("restart").disabled = !canLaunch;
  byId("stop").disabled = !canLaunch || status.state === "stopped";
  byId("launch").disabled = !canLaunch || !chosen;
  byId("selection").textContent = chosen ? chosen.commit : "";
  const notice = byId("prerelease-notice");
  let preparedMessage = "";
  if (chosen?.kind === "manual-pre-release" && chosen.preparedCommit !== chosen.commit) {
    preparedMessage = chosen.preparedCommit
      ? "The prepared channel still points to " + chosen.preparedCommit.slice(0, 12) + ". It does not cover this commit. Launch Branch uses the commit shown above."
      : "This commit has no prepared checkpoint. Launch Branch uses the commit shown above.";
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
    branchList.replaceChildren(new Option(options.length ? "Select a branch" : "No branches found", ""), ...options);
    const match = previous ? branches.findIndex(branch => branch.kind === previous.kind && branch.ref === previous.ref
      && branch.repository === previous.repository && branch.commit === previous.commit) : -1;
    if (match >= 0) branchList.value = String(match);
  } catch (error) {
    branches = [];
    branchList.replaceChildren(new Option("Branch list unavailable", ""));
    localError = error.message;
  } finally { loadingBranches = false; render(); }
}

async function submit(action) {
  if (pending) return;
  const id = action === "reconcile" ? status.operation?.id : crypto.randomUUID();
  const branch = action === "launch-branch" ? selectedBranch() : undefined;
  if (!id || action === "launch-branch" && !branch) return;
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
byId("reconcile").addEventListener("click", () => submit("reconcile"));
byId("branches").addEventListener("click", loadBranches);
branchList.addEventListener("change", render);
void refresh();
void loadBranches();
setInterval(refresh, 2500);
