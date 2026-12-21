import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const present = value => typeof value === "string" && Boolean(value.trim());

async function readLoginFile(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    // Do not propagate parser errors containing bytes from a credential file.
    throw new Error("Cannot read saved provider login");
  }
}

export async function hasSavedCodexLogin(environment = process.env, home = homedir()) {
  const directory = environment.CODEX_HOME || path.join(home, ".codex");
  const auth = await readLoginFile(path.join(directory, "auth.json"));
  if (!auth) return false;
  if (auth.auth_mode === "apikey" || !auth.auth_mode && present(auth.OPENAI_API_KEY)) {
    return present(auth.OPENAI_API_KEY);
  }
  return (!auth.auth_mode || auth.auth_mode === "chatgpt")
    && present(auth.tokens?.access_token) && present(auth.tokens?.refresh_token);
}

export async function hasSavedClaudeLogin(environment = process.env, home = homedir()) {
  if (present(environment.CLAUDE_CODE_OAUTH_TOKEN) || present(environment.ANTHROPIC_API_KEY)) return true;
  const directory = environment.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const auth = await readLoginFile(path.join(directory, ".credentials.json"));
  return present(auth?.claudeAiOauth?.accessToken) && present(auth.claudeAiOauth.refreshToken);
}
