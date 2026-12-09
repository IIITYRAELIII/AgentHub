import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, "../..");
const binary = (name) => process.env.JAVA_HOME
  ? path.join(process.env.JAVA_HOME, "bin", `${name}${process.platform === "win32" ? ".exe" : ""}`) : name;

test("Android install queue teardown and permission recovery execute on the JDK", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-hub-android-recovery-"));
  try {
    const production = path.join(root, "AndroidApp/app/src/main/java/app/agenthub/mobile");
    const compiled = await exec(binary("javac"), ["-encoding", "UTF-8", "-d", directory,
      path.join(production, "UpdateInstallState.java"), path.join(production, "UpdateInstallWork.java"),
      path.join(root, "AndroidApp/tests/app/agenthub/mobile/UpdateInstallRecoveryTest.java")]);
    assert.equal(compiled.stderr, "");
    for (const scenario of ["permission", "queued-teardown", "active-teardown", "worker-rejected"]) {
      await t.test(scenario, async () => {
        const result = await exec(binary("java"), ["-cp", directory, "app.agenthub.mobile.UpdateInstallRecoveryTest", scenario]);
        assert.equal(result.stderr, "");
        assert.match(result.stdout, /PASS assertions=[1-9]/u);
      });
    }
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("agent-hub-android-recovery-"));
    await rm(directory, { recursive: true, force: true });
  }
});
