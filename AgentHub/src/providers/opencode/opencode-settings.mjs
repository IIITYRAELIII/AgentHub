import path from "node:path";
import { usesManagedOpenCode } from "./opencode-release.mjs";

export function openCodeSettings(value, configDirectory) {
  if (value?.enabled !== true) return null;
  if (typeof value.executable !== "string" || !value.executable.trim()) {
    throw new Error("OpenCode requires an executable");
  }
  const managed = usesManagedOpenCode(value);
  return {
    ...(managed && { managedDirectory: configDirectory }),
    ...(!managed && { recoveryDirectory: configDirectory }),
    executable: path.resolve(configDirectory, value.executable),
    allowTools: value.allowTools === true,
  };
}
