import { createServer } from "node:http";
import path from "node:path";
import { loadConfig } from "../../infrastructure/filesystem/config.mjs";

async function openProbe(host, port, read) {
  const server = createServer((request, response) => {
    const resource = request.url?.split("?", 1)[0];
    const head = request.method === "HEAD";
    const health = resource === "/health" && (request.method === "GET" || head);
    const body = JSON.stringify(health ? read() : { starting: true });
    response.writeHead(health ? 200 : 503, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(body),
      "X-Content-Type-Options": "nosniff",
    });
    response.end(head ? undefined : body);
  });
  return new Promise(resolve => {
    server.once("error", () => resolve(null));
    server.listen(port, host, () => resolve(server));
  });
}

// The existing backup owner calls this after retiring the old cohort. Serve
// the same read-only health projection at the configured loopback address while
// copying. Closing the listeners is joined before apply or replacement launch.
export async function withBackupProgressProbe({ runtimeRoot, operationId, createdAt, onTiming }, copy) {
  const startedAtMs = Date.parse(createdAt) || Date.now();
  const restart = { operationId, startedAtMs, status: "running", phase: "backup" };
  let backup = { state: "preparing" };
  let copyStarted = false, copyEnded = false;
  const report = next => {
    backup = next;
    try {
      if (!copyStarted && next.startedAtMs) {
        copyStarted = true;
        onTiming?.({ stage: "backup-copy-start", atMs: next.startedAtMs });
      }
      const copyEnd = next.copyCompletedAtMs || next.completedAtMs;
      if (copyStarted && !copyEnded && copyEnd) {
        copyEnded = true;
        onTiming?.({ stage: "backup-copy-end", atMs: copyEnd,
          elapsedMs: copyEnd - next.startedAtMs, outcome: next.state === "failed" ? "failed" : "succeeded" });
      }
    } catch { /* Timing is observational. */ }
  };
  const config = await loadConfig({ configFile: path.join(runtimeRoot, "config.json") }).catch(() => null);
  const ports = config?.miniApp.enabled ? [config.miniApp.port] : [];
  if (config?.miniApp.enabled && config.miniApp.quickTunnel.enabled) ports.push(config.miniApp.quickTunnel.publicPort);
  const servers = await Promise.all([...new Set(ports)].map(port => openProbe(config.miniApp.host, port,
    () => ({ ok: true, live: false, ready: false, status: "starting",
      diagnostics: { restart: { ...restart, backup } } }))));
  try {
    return await copy(report);
  } finally {
    await Promise.all(servers.filter(Boolean).map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })));
  }
}
