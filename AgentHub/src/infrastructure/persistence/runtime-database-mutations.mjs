import { realpathSync } from "node:fs";
import path from "node:path";

import { AsyncSqliteMutationQueue } from "./async-sqlite-mutation-queue.mjs";

const queues = new Map();

export function runtimeDatabaseMutations(dataDir) {
  let directory = path.resolve(dataDir);
  try { directory = realpathSync.native(directory); }
  catch (error) {
    // Bootstrap may request its queue before creating the data directory.
    if (error.code !== "ENOENT") throw error;
  }
  const key = process.platform === "win32" ? directory.toLowerCase() : directory;
  let queue = queues.get(key);
  if (!queue) {
    queue = new AsyncSqliteMutationQueue();
    queues.set(key, queue);
  }
  return queue;
}
