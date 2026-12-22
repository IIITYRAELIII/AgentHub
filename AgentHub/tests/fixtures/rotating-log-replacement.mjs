import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { Server } from "node:net";
import path from "node:path";
import { SingleInstanceGuard } from "../../src/infrastructure/process/instance-lock.mjs";
import { appendRotatingLog, drainRotatingLogs } from "../../src/infrastructure/persistence/rotating-log.mjs";

const [directory, role] = process.argv.slice(2);
const log = path.join(directory, "agent-hub.log");
const guard = new SingleInstanceGuard({ dataDir: directory });
const append = fs.appendFile;
let resumeAppend;
const appendGate = new Promise(resolve => { resumeAppend = resolve; });
fs.appendFile = async (file, ...args) => {
  if (file === log) {
    process.send({ phase: "append-start" });
    if (role === "retiring") await appendGate;
  }
  return append(file, ...args);
};
syncBuiltinESMExports();

// Observe a real kernel contention event before letting the old append finish.
if (role === "replacement") {
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (...args) {
    this.once("error", error => {
      if (error.code === "EADDRINUSE") process.send({ phase: "shared-writer-busy" });
    });
    return listen.apply(this, args);
  };
}

await guard.acquire();
await guard.markReady();
let ownsInstance = true;
process.send({ phase: "ready" });
process.on("message", async action => {
  try {
    if (action === "handoff") {
      await guard.release();
      ownsInstance = false;
      process.send({ phase: "released" });
    } else if (action === "resume-append") {
      resumeAppend();
    } else if (action === "write") {
      await appendRotatingLog(log, `${role === "retiring" ? "older" : "newer"}\n`, { maxBytes: 12, maxFiles: 1 });
      process.send({ phase: "written" });
    } else if (action === "finish") {
      await drainRotatingLogs();
      if (ownsInstance) await guard.release();
      process.disconnect();
    }
  } catch (error) {
    process.send({ phase: "error", message: error.message });
  }
});
