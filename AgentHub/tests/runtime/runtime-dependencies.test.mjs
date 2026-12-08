import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { verifyRuntimeImportClosure } from "../../src/infrastructure/filesystem/runtime-manifest-verifier.mjs";
import { preparedThumbnailPython, prepareRequiredRuntimeDependencies, requiredPythonDependencyModule } from "../../src/runtime/required-python-dependencies.mjs";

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

test("Windows dependency owner records and repairs the actual Unicode interpreter without replacing its environment",
  { skip: process.platform !== "win32" }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "Катя Hub-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const releaseRoot = path.join(root, "Новый релиз");
    const runtimeRoot = path.join(root, "Установка");
    const dependencies = path.join(runtimeRoot, "python-dependencies");
    const version = "91.92.93";
    const environment = path.join(dependencies, `pillow-${version}-ABC123`);
    const parts = path.join(environment, "Lib", "site-packages", "PIL");
    const python = path.join(environment, "Scripts", "python.exe");
    const receipt = path.join(dependencies, `pillow-${version}.json`);
    await mkdir(releaseRoot);
    await mkdir(dependencies, { recursive: true });
    await writeFile(path.join(releaseRoot, "requirements.txt"), `Pillow==${version}\n`);
    await promisify(execFile)("python", ["-I", "-B", "-m", "venv", "--without-pip", environment], {
      windowsHide: true, timeout: 30_000,
    });
    // The dependency owner's real Python subprocess runs a local stand-in for
    // the pinned Pillow import and encoder. Tests need no network or wheel.
    await mkdir(parts, { recursive: true });
    await writeFile(path.join(parts, "__init__.py"), `__version__ = "${version}"\n`);
    await writeFile(path.join(parts, "Image.py"), "class Image:\n    def save(self, *a, **k): pass\ndef new(*args): return Image()\n");
    await writeFile(path.join(parts, "ImageOps.py"), "def exif_transpose(image): return image\n");
    await prepareRequiredRuntimeDependencies({
      runtimeRoot, releaseRoot,
      manifest: { files: [{ path: requiredPythonDependencyModule }, { path: "attachment_thumbnail.py" }] },
    });
    assert.equal(JSON.parse(await readFile(receipt, "utf8")).executable, python);

    const healthy = JSON.stringify({ executable: python, keep: "preserve receipt bytes" });
    await writeFile(receipt, healthy);
    assert.equal(await preparedThumbnailPython(runtimeRoot, releaseRoot), python);
    assert.equal(await readFile(receipt, "utf8"), healthy);

    await writeFile(receipt, JSON.stringify({ executable: python.replace("Катя", "����") }));
    assert.deepEqual(await Promise.all([
      preparedThumbnailPython(runtimeRoot, releaseRoot), preparedThumbnailPython(runtimeRoot, releaseRoot),
    ]), [python, python]);
    assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), { executable: python });
    assert.deepEqual((await readdir(dependencies)).sort(), [path.basename(receipt), path.basename(environment)].sort());
  });
