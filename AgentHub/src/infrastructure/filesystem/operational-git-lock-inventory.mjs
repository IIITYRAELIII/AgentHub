import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { repositoryGitGuardOwner } from "../../domain/task-git-reference.mjs";

export function isRepositoryGitGuardSelection(row) {
  return row?.taskId == null && Boolean(
    (row?.guardVersion === 2 || (row?.guardVersion === 1 && row.operationId == null))
    && /^[a-f0-9]{64}$/u.test(row.selection ?? "")
    && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(row.guardId ?? "")
    && repositoryGitGuardOwner(row.guardOwner, row.repositoryRoot),
  );
}

async function children(directory) {
  try {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || path.relative(directory, await realpath(directory)) !== "") return [];
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function evidence(directory) {
  const rows = [];
  for (const entry of await children(directory)) {
    if (!entry.isFile() || !/^[a-f0-9]{12,64}\.json$/u.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    const body = await readFile(file).catch(() => null);
    let record = null;
    try { if (body) record = JSON.parse(body); } catch { /* An incomplete owner record stays unknown. */ }
    rows.push({ file, record, selection: body ? createHash("sha256").update(body).digest("hex") : null });
  }
  return rows;
}

export async function inspectOperationalGitLocks(dataDir, { repositoryOnly = false } = {}) {
  const rows = [];
  const guards = path.join(dataDir, "task-process-tree-guards");
  for (const entry of await children(guards)) {
    if (!entry.isDirectory() || !/^[a-zA-Z0-9-]+$/u.test(entry.name)
      || (repositoryOnly && !entry.name.startsWith("repository-"))) continue;
    for (const { file, record, selection } of await evidence(path.join(guards, entry.name))) {
      const exact = record?.taskId === entry.name && typeof record?.guardId === "string";
      rows.push({
        kind: "git-process-guard", name: "Git process guard", lockPath: file,
        status: exact ? "retained-guard" : "unknown",
        operationId: exact ? record.operationId ?? null : null,
        taskId: exact ? record.operationTaskId ?? null : null,
        guardId: exact ? record.guardId : null,
        guardOwner: exact ? record.taskId : null,
        repositoryRoot: exact ? record.repositoryRoot ?? null : null,
        guardVersion: exact ? record.version : null,
        scope: exact ? record.scope : null,
        selection: exact ? selection : null,
      });
    }
  }
  if (repositoryOnly) return rows;
  for (const { file, record, selection } of await evidence(path.join(dataDir, "integration-blocks"))) {
    rows.push({
      kind: "git-integration-block", name: "Git integration block", lockPath: file,
      status: record ? "recorded-block" : "unknown", operationId: record?.operationId ?? null,
      repositoryRoot: record?.repositoryRoot ?? null,
      reason: record?.reason ?? null,
      selection,
      actions: record?.reason === "index.lock exists" && record.repositoryRoot ? ["recheck-git-index"] : [],
    });
  }
  return rows;
}
