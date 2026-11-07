import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startTestContour, TEST_CONTOUR_FAKE_MODEL } from "../../src/runtime/test-contour-manager.mjs";
import { readRuntimePointer } from "../../src/infrastructure/filesystem/runtime-installation-custody.mjs";

test("ready contour activations carry real current/rollback custody and retire the displaced known package", async t => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "contour-pointer-custody-"));
  const root = path.join(parent, "contour"), sourceRoot = path.join(parent, "source");
  await mkdir(sourceRoot); await mkdir(root);
  t.after(async () => {
    assert.equal((await lstat(parent)).isSymbolicLink(), false);
    await rm(parent, { recursive: true });
  });
  for (let n = 1; n <= 3; n++) {
    const headCommit = `head-${n}`;
    let beforeReady;
    const result = await startTestContour({ root, sourceRoot, entryFile: "unused", refresh: true,
      model: TEST_CONTOUR_FAKE_MODEL,
      prepareSource: async () => ({ sourceRoot, branch: "dev", headCommit }),
      prepareCandidate: async ({ source }) => {
        const releaseId = `release-${n}`, releaseRoot = path.join(root, "releases", releaseId);
        await mkdir(releaseRoot, { recursive: true });
        await writeFile(path.join(releaseRoot, "runtime-manifest.json"), JSON.stringify({ releaseId, sourceRoot, files: [] }));
        return { releaseId, releaseRoot, ...source };
      }, stopRuntime: async () => {},
      launchCandidate: async ({ candidate, operation, port, model }) => {
        beforeReady = await readRuntimePointer(root);
        return { releaseId: candidate.releaseId, operationId: operation.operationId, source: { headCommit },
          contourId: operation.target.contourId, port, model, runtimePid: process.pid, managerPid: process.pid };
      },
    });
    assert.equal(beforeReady.current ?? null, n === 1 ? null : `release-${n - 1}`, "candidate cannot publish before readiness");
    const pointer = await readRuntimePointer(root);
    assert.equal(result.refreshOutcome, "refreshed");
    assert.equal(pointer.runtimeRetention?.current?.releaseId, `release-${n}`);
    const manifest = await readFile(path.join(root, "releases", `release-${n}`, "runtime-manifest.json"));
    assert.equal(pointer.runtimeRetention.current.manifestSha256, createHash("sha256").update(manifest).digest("hex"));
    assert.equal(pointer.runtimeRetention.previous?.releaseId ?? null, n === 1 ? null : `release-${n - 1}`);
    assert.deepEqual(pointer.runtimeRetention.retired.map(x => x.releaseId), n === 3 ? ["release-1"] : []);
  }
});
