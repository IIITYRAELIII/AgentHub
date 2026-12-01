import { spawn } from "node:child_process";
import path from "node:path";
import { RECIPE_TEST_IDS, RECIPE_PYTHON_CHECKS } from "./agent-hub/src/infrastructure/filesystem/release-test-inventory.mjs";

const ids = JSON.parse(process.argv[2] ?? "null");
if (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.some(id => !RECIPE_TEST_IDS.includes(id))) {
  throw new Error("Recipe checks require exact known selected identities");
}
if (!path.isAbsolute(process.env.AGENT_HUB_RECIPE_TEST_SOURCE ?? "")) throw new Error("Recipe checks require explicit project source data");
const root = path.resolve(import.meta.dirname, "..");
async function run(command, args) {
  const child = spawn(command, args, { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", body => process.stdout.write(body));
  child.stderr.on("data", body => process.stderr.write(body));
  return new Promise((resolve, reject) => {
    let failure;
    child.once("error", error => { failure = error; });
    child.once("close", (code, signal) => {
      if (failure) reject(failure);
      else if (code !== 0 || signal) reject(Object.assign(new Error(`Recipe checks child failed (${signal ?? code})`), { code }));
      else resolve();
    });
  });
}
try {
  const node = ids.filter(id => !RECIPE_PYTHON_CHECKS.includes(id.slice("recipe:".length)));
  if (node.length) await run(process.execPath, ["--test", ...node.map(id => `tests/${id.slice("recipe:".length)}`)]);
  const python = process.platform === "win32" ? "python.exe" : "python3";
  for (const name of RECIPE_PYTHON_CHECKS) if (ids.includes(`recipe:${name}`)) {
    const [directory, pattern] = name === "python-recipient" ? ["tests/recipient", "*_test.py"]
      : ["tests", name === "python-package-builder" ? "test_build_release.py" : "test_vscode_extension.py"];
    await run(python, ["-X", "utf8", "-B", "-m", "unittest", "discover", "-s", directory, "-p", pattern, "-v"]);
  }
} catch (error) {
  console.error(error?.stack ?? error);
  process.exitCode = Number.isInteger(error.code) && error.code > 0 && error.code < 256 ? error.code : 1;
}
