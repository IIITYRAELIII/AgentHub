import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export async function readOpenCodeHostIntegrations({
  home = os.homedir(),
  localAppData = process.env.LOCALAPPDATA,
} = {}) {
  const skills = path.join(home, ".agents", "skills");
  if (!localAppData) return { skills };
  let broker;
  try {
    broker = JSON.parse(await readFile(path.join(localAppData, "Tyrael", "McpLazyShared", "config.json"), "utf8"));
  } catch {
    return { skills };
  }
  if (broker?.host !== "127.0.0.1" || !Number.isInteger(broker.port) || broker.port < 1 || broker.port > 65535
      || typeof broker.token !== "string" || !/^[!-~]+$/u.test(broker.token)
      || !Array.isArray(broker.facades) || !broker.facades.some(facade => facade?.id === "1c-mcp")) {
    return { skills };
  }
  return {
    skills,
    oneC: {
      type: "remote",
      url: `http://127.0.0.1:${broker.port}/mcp/1c-mcp`,
      headers: { Authorization: `Bearer ${broker.token}` },
      oauth: false,
      codemode: false,
    },
  };
}
