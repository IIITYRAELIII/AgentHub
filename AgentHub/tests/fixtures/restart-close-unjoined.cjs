const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");
const path = require("node:path");

if (process.env.AGENT_HUB_ISOLATED_ACCEPTANCE !== "1") throw new Error("Isolated runtime required");
const fault = process.env.AGENT_HUB_TEST_RESTART_CLOSE_FAULT;
const spawn = childProcess.spawn;
let provider;
childProcess.spawn = (file, args, options) => {
  if (fault === "live-provider" && path.basename(file).toLowerCase() === "taskkill.exe" && args[0] === "/PID"
    && provider?.pid === Number(args[1]) && provider.exitCode === null && provider.signalCode === null) {
    // The helper acknowledges its request while the owned provider is still live.
    const helper = new EventEmitter();
    queueMicrotask(() => helper.emit("exit", 0));
    return helper;
  }
  const child = spawn(file, args, options);
  if (args?.some(arg => typeof arg === "string" && path.basename(arg) === "fake-codex-app-server.mjs")) {
    provider = child;
    if (fault === "open-stdio") {
      // Preserve the genuine process exit and hold publication of the stdio join.
      const emit = child.emit;
      child.emit = (event, ...values) => event === "close" ? false : emit.call(child, event, ...values);
    }
  }
  return child;
};
syncBuiltinESMExports();

const setTimeoutReal = global.setTimeout;
global.setTimeout = (callback, ms, ...args) => setTimeoutReal(callback,
  ms > 40_000 && ms <= 45_000 && new Error().stack.includes("lifecycle-coordinator.mjs") ? 3_000 : ms,
  ...args);
