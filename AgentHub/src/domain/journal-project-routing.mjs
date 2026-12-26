import path from "node:path";
import { taskRepositoryKey } from "./task-git-reference.mjs";

const project = directory => ({ path: directory, name: path.basename(directory) || directory });

export function journalProjectFromWorkingDirectory(directory, {
  managedCheckoutRoot, configuredProject, workspaceDirectory, registeredDirectories,
}) {
  if (typeof directory !== "string" || !path.isAbsolute(directory)) return null;
  const relative = path.relative(managedCheckoutRoot, directory);
  if (relative && !path.isAbsolute(relative) && !relative.split(path.sep)[0].startsWith("..")) {
    const [, key] = relative.split(path.sep);
    if (!/^[a-f0-9]{12}$/u.test(key ?? "")) return null;
    const matches = new Map(registeredDirectories()
      .filter(root => typeof root === "string" && path.isAbsolute(root) && taskRepositoryKey(root) === key)
      .map(root => [process.platform === "win32" ? path.resolve(root).toLowerCase() : path.resolve(root), path.resolve(root)]));
    return matches.size === 1 ? project(matches.values().next().value) : null;
  }
  if (typeof workspaceDirectory === "string" && path.isAbsolute(workspaceDirectory)) {
    return project(path.resolve(workspaceDirectory));
  }
  return configuredProject(directory);
}
