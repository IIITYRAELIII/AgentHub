import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicAccountFile } from "../../infrastructure/filesystem/github-account-vault.mjs";

export const OPEN_CODE_HUB_READ_TOOLS = ["hub_context_get", "hub_task_get"];
const MAX_REQUEST_BYTES = 4096;

export function openCodeHubReadArguments(name, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  if (name === "hub_context_get" && Object.keys(args).length === 0) return {};
  if (name === "hub_task_get" && Object.keys(args).length === 1
    && typeof args.task_id === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(args.task_id)) {
    return { task_id: args.task_id };
  }
  return null;
}

function send(response, status, value) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

async function decode(request) {
  const size = Number(request.headers["content-length"]);
  if (!Number.isSafeInteger(size) || size < 2 || size > MAX_REQUEST_BYTES) return null;
  const bytes = [];
  let read = 0;
  for await (const chunk of request) {
    read += chunk.length;
    if (read > size) return null;
    bytes.push(chunk);
  }
  if (read !== size) return null;
  return JSON.parse(Buffer.concat(bytes).toString("utf8"));
}

export async function startOpenCodeHubToolBridge(invoke) {
  const capability = randomBytes(32).toString("base64url");
  const authorization = Buffer.from(`Bearer ${capability}`);
  const server = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, (request, response) => {
    void (async () => {
      const provided = Buffer.from(request.headers.authorization ?? "");
      if (request.method !== "POST" || request.url !== "/hub-read"
        || provided.length !== authorization.length || !timingSafeEqual(authorization, provided)) {
        return send(response, 403, {});
      }
      const payload = await decode(request);
      const args = openCodeHubReadArguments(payload?.tool, payload?.arguments);
      if (!args || !/^ses_[\w-]{1,120}$/u.test(payload?.sessionID ?? "")
        || !/^msg_[\w-]{1,120}$/u.test(payload?.messageID ?? "")) return send(response, 400, {});
      const { tool, sessionID, messageID, callID } = payload;
      if (callID !== undefined && (typeof callID !== "string" || !callID || callID.length > 200)) {
        return send(response, 400, {});
      }
      const result = await invoke({ tool, arguments: args, sessionID, messageID,
        ...(callID === undefined ? {} : { callID }) });
      return result == null ? send(response, 403, {}) : send(response, 200, result);
    })().catch(() => {
      if (!response.headersSent && !response.destroyed) send(response, 400, {});
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    options: { endpoint: `http://127.0.0.1:${server.address().port}/hub-read`, capability },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

export async function prepareOpenCodeHubPluginConfig(configHome) {
  const directory = path.join(configHome, "opencode");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // OpenCode 1.17.13 waits for its profile npm task when any plugin is present.
  // The Hub plugin loads its schema from the release, so this private npm task
  // can finish offline even on a fresh machine. Provider package caches are separate.
  const packageFile = path.join(directory, "package.json");
  await readFile(packageFile).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return atomicAccountFile(packageFile, '{"name":"agent-hub-opencode-profile","private":true}\n');
  });
  const npmConfig = path.join(directory, ".npmrc");
  const current = await readFile(npmConfig, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  if (current !== "offline=true\n") await atomicAccountFile(npmConfig, "offline=true\n");
}
