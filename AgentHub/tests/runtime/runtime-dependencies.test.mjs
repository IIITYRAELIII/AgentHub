import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { verifyRuntimeImportClosure } from "../../src/infrastructure/filesystem/runtime-manifest-verifier.mjs";
import { prepareRequiredRuntimeDependencies, requiredPythonDependencyModule } from "../../src/runtime/required-python-dependencies.mjs";

test("the prepared preview implementation requires its pinned Python manifest and script", async () => {
  const moduleFiles = [requiredPythonDependencyModule, "src/infrastructure/media/attachment-thumbnail-service.mjs"];
  const options = { readModule: async () => "" };
  await assert.rejects(verifyRuntimeImportClosure(".", [...moduleFiles, "attachment_thumbnail.py"], options), /requirements\.txt/u);
  await assert.rejects(verifyRuntimeImportClosure(".", [...moduleFiles, "requirements.txt"], options), /attachment_thumbnail\.py/u);
  await verifyRuntimeImportClosure(".", [...moduleFiles, "requirements.txt", "attachment_thumbnail.py"], options);
});

test("preparing a historical package does not touch the runtime or demand a Python pin", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hub-dependencies-legacy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await prepareRequiredRuntimeDependencies({
    runtimeRoot: root, releaseRoot: path.join(root, "legacy-release"),
    manifest: { files: [{ path: "attachment_thumbnail.py" }] },
  });
  assert.deepEqual(await readdir(root), []);
});
