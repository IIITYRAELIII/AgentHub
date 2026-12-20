import { parentPort, workerData } from "node:worker_threads";
import { ProviderTurnTerminalStore } from "./provider-turn-terminal-store.mjs";

try {
  const page = await ProviderTurnTerminalStore.readRecoveryPage(workerData);
  parentPort.postMessage({ page });
} catch (error) {
  parentPort.postMessage({ error: { message: error.message, code: error.code } });
}
