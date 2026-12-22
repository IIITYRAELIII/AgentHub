import { parentPort, workerData } from "node:worker_threads";
import { RE2JS } from "re2js";
import { TaskBoardStore } from "../infrastructure/persistence/task-board-store.mjs";
import { LocalTaskSyncStore } from "../infrastructure/persistence/task-sync-store.mjs";

function compileRegex(pattern) {
  let compiled;
  try {
    compiled = RE2JS.compile(pattern, RE2JS.CASE_INSENSITIVE);
  } catch {
    // Parser diagnostics can contain the original pattern.
    throw new Error("Invalid or unsupported RE2 search pattern");
  }
  return {
    test: value => Number(compiled.test(String(value ?? ""))),
    excerpt(value) {
      const text = String(value ?? "");
      const matcher = compiled.matcher(text);
      const at = matcher.find() ? matcher.start() : 0;
      const start = Math.max(0, Math.min(at - 70, text.length - 220));
      const end = start + 220;
      return `${start ? ":" : ""}${text.slice(start, end).trim()}${end < text.length ? ":" : ""}`;
    },
  };
}

function searchTasks(databaseFile, options, regex) {
  const store = new TaskBoardStore({ databaseFile, readOnly: true });
  try {
    return store.searchText(options, regex).map(({ description, ...row }) => {
      const fields = { number: row.taskNumber, title: row.title, description };
      const matchedField = options.field ?? Object.keys(fields).find(key => regex.test(fields[key]));
      return { ...row, matchedField, snippet: regex.excerpt(fields[matchedField]) };
    });
  } finally {
    store.close();
  }
}

try {
  const { kind, databaseFile, options } = workerData;
  const regex = compileRegex(options.query);
  const started = performance.now();
  const result = kind === "tasks"
    ? searchTasks(databaseFile, options, regex)
    : LocalTaskSyncStore.searchRegexMessages(databaseFile, options, regex);
  parentPort.postMessage({ result, queryMs: performance.now() - started });
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
