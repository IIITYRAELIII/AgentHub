import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { runtimeLayout } from "../infrastructure/filesystem/runtime-layout.mjs";
import { protectRuntimeDirectory } from "../infrastructure/filesystem/runtime-security.mjs";
import { writeTextAtomic } from "../infrastructure/persistence/state-store.mjs";
import { withInterprocessLocks } from "../infrastructure/process/interprocess-lock.mjs";

export const requiredPythonDependencyModule = "src/runtime/required-python-dependencies.mjs";
const execute = promisify(execFile);
const pythonIn = directory => path.join(directory, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const probePillow = `
import io, sys
import PIL
from PIL import Image, ImageOps
if PIL.__version__ != sys.argv[1]:
    raise SystemExit(1)
with io.BytesIO() as preview:
    ImageOps.exif_transpose(Image.new("RGB", (1, 1))).save(preview, format="WEBP")
print(sys.executable)
`;

async function pillowPin(releaseRoot) {
  const requirements = await readFile(path.join(releaseRoot, "requirements.txt"), "utf8");
  const pins = [...requirements.matchAll(/^Pillow==(\d+\.\d+\.\d+)[ \t]*\r?$/gmu)];
  if (pins.length !== 1) throw new Error("Required runtime dependency Pillow has no exact package pin");
  return pins[0][1];
}

function receiptFile(runtimeRoot, version) {
  return path.join(runtimeRoot, "python-dependencies", `pillow-${version}.json`);
}

async function readReceipt(file) {
  const info = await lstat(file).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("Unsafe runtime dependency receipt");
  const { executable } = JSON.parse(await readFile(file, "utf8"));
  if (!path.isAbsolute(executable ?? "")) throw new Error("Invalid runtime dependency interpreter");
  return executable;
}

export async function preparedThumbnailPython(runtimeRoot, releaseRoot) {
  return readReceipt(receiptFile(runtimeRoot, await pillowPin(releaseRoot)));
}

async function compatiblePython(executable, version) {
  const result = await execute(executable, ["-I", "-B", "-c", probePillow, version], {
    windowsHide: true, encoding: "utf8", timeout: 10_000,
  }).catch(() => null);
  const resolved = result?.stdout.trim();
  return path.isAbsolute(resolved ?? "") ? resolved : null;
}

export async function prepareRequiredRuntimeDependencies({ runtimeRoot, releaseRoot, manifest }) {
  const files = new Set(manifest.files.map(file => file.path));
  if (!files.has(requiredPythonDependencyModule) || !files.has("attachment_thumbnail.py")) return;
  const version = await pillowPin(releaseRoot);
  const file = receiptFile(runtimeRoot, version);
  const directory = path.dirname(file);
  const required = `Required runtime dependency Pillow==${version}`;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe dependency directory");
    const verify = async () => {
      const saved = await readReceipt(file);
      return saved && compatiblePython(saved, version);
    };
    if (await verify()) return;
    await withInterprocessLocks([file], async lease => {
      if (await verify()) return;
      await protectRuntimeDirectory(directory);
      const layout = runtimeLayout(runtimeRoot);
      const config = await readFile(layout.configFile, "utf8").then(JSON.parse, error => {
        if (error.code === "ENOENT") return {};
        throw error;
      });
      const configured = process.env.WHISPER_PYTHON ?? config.pythonExe;
      const bootstrap = process.env.AGENT_HUB_RUNTIME_DEPENDENCY_PYTHON || process.env.PYTHON;
      const candidates = [...new Set([configured && path.resolve(layout.root, configured),
        pythonIn(path.join(layout.root, "voice-venv")), bootstrap,
        ...(process.platform === "win32" ? ["python", "py"] : ["python3", "python"]),
      ].filter(Boolean))];
      const publish = async executable => {
        await lease.assertOwned();
        await writeTextAtomic(file, JSON.stringify({ executable }) + "\n");
      };
      for (const candidate of candidates) {
        const existing = await compatiblePython(candidate, version);
        if (existing) return publish(existing);
      }
      const base = await findVenvPython(candidates);
      if (!base) throw new Error("Python 3.10+ with venv is required");
      const owned = await mkdtemp(path.join(directory, `pillow-${version}-`));
      try {
        await execute(base, ["-I", "-B", "-m", "venv", owned], {
          windowsHide: true, timeout: 90_000, maxBuffer: 64 * 1024,
        });
        const python = pythonIn(owned);
        await execute(python, ["-I", "-B", "-m", "pip", "install", "--no-input",
          "--disable-pip-version-check", "--only-binary=:all:", "--no-deps", `Pillow==${version}`], {
          windowsHide: true, timeout: 120_000, maxBuffer: 128 * 1024,
        });
        const installed = await compatiblePython(python, version);
        if (!installed) throw new Error("Installed Pillow cannot encode WebP");
        await publish(installed);
      } catch (error) {
        await rm(owned, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    }, { timeoutMs: 240_000 });
  } catch (error) {
    // Pip/venv stderr may contain machine paths or package-index credentials.
    const detail = error.message === "Python 3.10+ with venv is required"
      ? error.message : "cannot prepare or verify the pinned WebP runtime";
    throw new Error(`${required}: ${detail}`);
  }
}

async function findVenvPython(candidates) {
  for (const candidate of candidates) {
    const result = await execute(candidate, ["-I", "-B", "-c",
      "import ensurepip, sys, venv; print(sys.executable) if sys.version_info >= (3, 10) else sys.exit(1)"], {
      windowsHide: true, encoding: "utf8", timeout: 10_000,
    }).catch(() => null);
    const resolved = result?.stdout.trim();
    if (path.isAbsolute(resolved ?? "")) return resolved;
  }
  return null;
}
