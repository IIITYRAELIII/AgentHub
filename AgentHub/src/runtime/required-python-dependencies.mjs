import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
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
`;
const probeVenv = `
import ensurepip, sys, venv
if sys.version_info < (3, 10):
    raise SystemExit(1)
`;
// The pipe is an ASCII subset of UTF-8 even under Python -I and a legacy ACP.
const reportExecutable = `
import json, sys
sys.stdout.buffer.write(json.dumps(sys.executable, ensure_ascii=True).encode("ascii"))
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
  const contents = await readFile(file, "utf8");
  try {
    return { executable: JSON.parse(contents)?.executable };
  } catch (error) {
    if (error instanceof SyntaxError) return {};
    throw error;
  }
}

export async function preparedThumbnailPython(runtimeRoot, releaseRoot) {
  const version = await pillowPin(releaseRoot);
  const receipt = await readReceipt(receiptFile(runtimeRoot, version));
  if (!receipt) return null;
  if (await availableExecutable(receipt.executable)) return receipt.executable;
  return preparePillow(runtimeRoot, version);
}

async function availableExecutable(executable) {
  if (typeof executable !== "string" || executable.includes("\0") || !path.isAbsolute(executable)) return false;
  try {
    if (!(await stat(executable)).isFile()) return false;
    await access(executable, constants.X_OK);
    return true;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) return false;
    throw error;
  }
}

async function probePython(executable, program, args) {
  let resolved;
  try {
    const { stdout } = await execute(executable, ["-I", "-B", "-X", "utf8", "-c", program + reportExecutable, ...args], {
      windowsHide: true, encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024,
    });
    resolved = JSON.parse(stdout);
  } catch {
    return null;
  }
  return await availableExecutable(resolved) ? resolved : null;
}

function compatiblePython(executable, version) {
  return probePython(executable, probePillow, [version]);
}

export async function prepareRequiredRuntimeDependencies({ runtimeRoot, releaseRoot, manifest }) {
  const files = new Set(manifest.files.map(file => file.path));
  if (!files.has(requiredPythonDependencyModule) || !files.has("attachment_thumbnail.py")) return;
  await preparePillow(runtimeRoot, await pillowPin(releaseRoot));
}

async function preparePillow(runtimeRoot, version) {
  const file = receiptFile(runtimeRoot, version);
  const directory = path.dirname(file);
  const required = `Required runtime dependency Pillow==${version}`;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe dependency directory");
    const verify = async () => {
      const { executable } = await readReceipt(file) ?? {};
      return await availableExecutable(executable) ? compatiblePython(executable, version) : null;
    };
    const prepared = await verify();
    if (prepared) return prepared;
    return await withInterprocessLocks([file], async lease => {
      const prepared = await verify();
      if (prepared) return prepared;
      await protectRuntimeDirectory(directory);
      const layout = runtimeLayout(runtimeRoot);
      const config = await readFile(layout.configFile, "utf8").then(JSON.parse, error => {
        if (error.code === "ENOENT") return {};
        throw error;
      });
      const configured = process.env.WHISPER_PYTHON ?? config.pythonExe;
      const bootstrap = process.env.AGENT_HUB_RUNTIME_DEPENDENCY_PYTHON || process.env.PYTHON;
      const ownedEnvironments = (await readdir(directory, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && entry.name.startsWith(`pillow-${version}-`))
        .map(entry => pythonIn(path.join(directory, entry.name)));
      const candidates = [...new Set([configured && path.resolve(layout.root, configured),
        pythonIn(path.join(layout.root, "voice-venv")), ...ownedEnvironments, bootstrap,
        ...(process.platform === "win32" ? ["python", "py"] : ["python3", "python"]),
      ].filter(Boolean))];
      const publish = async executable => {
        await lease.assertOwned();
        await writeTextAtomic(file, JSON.stringify({ executable }) + "\n");
        return executable;
      };
      for (const candidate of candidates) {
        const existing = await compatiblePython(candidate, version);
        if (existing) return publish(existing);
      }
      const base = await findVenvPython(candidates);
      if (!base) throw new Error("Python 3.10+ with venv is required");
      const owned = await mkdtemp(path.join(directory, `pillow-${version}-`));
      try {
        await execute(base, ["-I", "-B", "-X", "utf8", "-m", "venv", owned], {
          windowsHide: true, timeout: 90_000, maxBuffer: 64 * 1024,
        });
        const python = pythonIn(owned);
        await execute(python, ["-I", "-B", "-X", "utf8", "-m", "pip", "install", "--no-input",
          "--disable-pip-version-check", "--only-binary=:all:", "--no-deps", `Pillow==${version}`], {
          windowsHide: true, timeout: 120_000, maxBuffer: 128 * 1024,
        });
        const installed = await compatiblePython(python, version);
        if (!installed) throw new Error("Installed Pillow cannot encode WebP");
        return await publish(installed);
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
    const resolved = await probePython(candidate, probeVenv, []);
    if (resolved) return resolved;
  }
  return null;
}
