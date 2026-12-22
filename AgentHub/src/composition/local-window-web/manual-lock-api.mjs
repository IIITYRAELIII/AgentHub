import { randomUUID } from "node:crypto";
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
export function createManualLockRoutes({
  runtimeRoot, origin, token, trace, control = new ManualLockControl({ runtimeRoot, trace }),
}) {
  return async (request, response) => {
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
      if (request.method === "GET") {
        const commandId = randomUUID();
        response.setHeader("X-Agent-Hub-Command-Id", commandId);
        const result = await control.inventory({ commandId });
        const span = trace?.startBestEffortSpan({ commandId, stage: "manual-lock-panel-response",
          transport: "native-local-window" });
        json(response, 200, result);
        span?.finish({ outcome: "succeeded", metadata: { lockCount: result.locks.length } });
      } else json(response, 200, await control.command(await readAction(request)));
    } catch (error) {
      const invalid = error instanceof TypeError || error instanceof SyntaxError || error instanceof RangeError;
      json(response, invalid ? 400 : 503, { state: "unknown", error: error.message });
    }
    return true;
  };
}
