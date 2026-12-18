import { parentPort, workerData } from "node:worker_threads";
import { analyzeVariableSources } from "./integration-variable-analysis.mjs";

const result = analyzeVariableSources(workerData.files, {
  ...workerData.limits,
  onProgress: result => parentPort.postMessage({ type: "progress", result }),
});
parentPort.postMessage({ type: "complete", result });
