import { readFile } from "node:fs/promises";

import { ManualLockControl } from "../../runtime/manual-lock-control.mjs";

async function readAction(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 8192) throw new RangeError("Lock action exceeds the size limit.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

// Mounted on the existing independent localhost panel. It does not own HTTP
// listen(), authentication secrets, runtime restart or a second dispatch lane.
export function createManualLockRoutes({ runtimeRoot, origin, token, control = new ManualLockControl({ runtimeRoot }) }) {
  return async (request, response) => {
    if (request.method === "GET" && request.url === "/manual-locks.js") {
      const source = await readFile(new URL("../../../assets/local-window/manual-locks.js", import.meta.url));
      response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
      response.end(source);
      return true;
    }
    if (request.url !== "/api/locks" || !["GET", "POST"].includes(request.method)) return false;
    const requestOrigin = request.headers.origin;
    if (request.headers["x-panel-token"] !== token
      || (requestOrigin != null && requestOrigin !== origin)
      || (request.method === "POST" && (requestOrigin !== origin
        || String(request.headers["content-type"] ?? "").split(";", 1)[0] !== "application/json"))) {
      json(response, 403, { error: "Reload the local panel." });
      return true;
    }
    try {
      if (request.method === "GET") json(response, 200, await control.inventory());
      else json(response, 200, await control.command(await readAction(request)));
    } catch (error) {
      const invalid = error instanceof TypeError || error instanceof SyntaxError || error instanceof RangeError;
      json(response, invalid ? 400 : 503, { state: "unknown", error: error.message });
    }
    return true;
  };
}
