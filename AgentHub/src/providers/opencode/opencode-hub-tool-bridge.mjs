import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicAccountFile } from "../../infrastructure/filesystem/github-account-vault.mjs";

const MAX_REQUEST_BYTES = 1024 * 1024;

function nativeToolDefinition({ name, description, inputSchema }) {
  // The Hub derives this one argument from the verified native invocation.
  const { context_token: _context, ...properties } = inputSchema.properties;
  const required = inputSchema.required.filter(key => key !== "context_token");
  return { name, description, inputSchema: { ...inputSchema, properties, required } };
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

export async function startOpenCodeHubToolBridge(definitions, invoke, catalogPath, mayUseClaimedWorktree) {
  const catalog = definitions.map(nativeToolDefinition);
  await atomicAccountFile(catalogPath, JSON.stringify(catalog));
  const toolByName = new Map(catalog.map(tool => [tool.name, tool]));
  const capability = randomBytes(32).toString("base64url");
  const authorization = Buffer.from(`Bearer ${capability}`);
  const server = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, (request, response) => {
    void (async () => {
      const provided = Buffer.from(request.headers.authorization ?? "");
      if (provided.length !== authorization.length || !timingSafeEqual(authorization, provided)) {
        return send(response, 403, {});
      }
      if (request.method !== "POST") return send(response, 404, {});
      if (request.url === "/claim-worktree" && mayUseClaimedWorktree) {
        const payload = await decode(request);
        if (!/^ses_[\w-]{1,120}$/u.test(payload?.sessionID ?? "")
          || !Array.isArray(payload?.resources) || !payload.resources.every(resource => typeof resource === "string")) {
          return send(response, 400, {});
        }
        return send(response, 200, { allowed: mayUseClaimedWorktree(payload.sessionID, payload.resources) });
      }
      if (request.url !== "/tools") return send(response, 404, {});
      const payload = await decode(request);
      const definition = toolByName.get(payload?.tool);
      const args = payload?.arguments;
      if (!definition || !args || typeof args !== "object" || Array.isArray(args)
        || Object.keys(args).some(key => !Object.hasOwn(definition.inputSchema.properties, key))
        || definition.inputSchema.required.some(key => !Object.hasOwn(args, key))
        || !/^ses_[\w-]{1,120}$/u.test(payload?.sessionID ?? "")
        || !/^msg_[\w-]{1,120}$/u.test(payload?.messageID ?? "")) return send(response, 400, {});
      const { tool, sessionID, messageID, callID } = payload;
      if (typeof callID !== "string" || !callID || callID.length > 200) {
        return send(response, 400, {});
      }
      const result = await invoke({ tool, arguments: args, sessionID, messageID, callID });
      return result == null ? send(response, 403, {}) : send(response, 200, result);
    })().catch(() => {
      if (!response.headersSent && !response.destroyed) send(response, 400, {});
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    options: { endpoint: `http://127.0.0.1:${server.address().port}/tools`, capability, catalogPath,
      ...(mayUseClaimedWorktree && { scopedWorktree: true }) },
    names: [...toolByName.keys()],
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
