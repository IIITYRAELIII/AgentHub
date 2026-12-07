import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { taskRepositoryKey } from "../domain/task-git-reference.mjs";
import { assertReleaseCloneForPublication } from "../infrastructure/filesystem/task-integration-git.mjs";
import { runtimeLayout, runtimeReleaseDirectory } from "../infrastructure/filesystem/runtime-layout.mjs";
import { readRuntimeManifest } from "../infrastructure/filesystem/runtime-installation-custody.mjs";
import { readReleaseToolPackage } from "../infrastructure/process/release-tool-package.mjs";
import { materializeTaskPackageVersions, taskSourceVersionOwner } from "../infrastructure/filesystem/task-source-projection.mjs";
import { verifyRuntimeManifest } from "../infrastructure/filesystem/runtime-manifest-verifier.mjs";
import { prepareRequiredRuntimeDependencies } from "./required-python-dependencies.mjs";

const execute = promisify(execFile);
const exactCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const allowedRef = /^refs\/(?:heads|remotes)\/[^ \x00-\x20]+$/u;
const upstreamMain = "refs/remotes/origin/main";
const preReleaseRef = "refs/heads/PreRelease";
const gitEnvironment = () => Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^GIT_/iu.test(key) || key === "GIT_EXEC_PATH"));

function git(root, ...args) {
  return gitCommand(root, args);
}

async function gitCommand(root, args, { input, rawOutput = false, env = {} } = {}) {
  const invocation = execute("git", ["-C", root, "--no-replace-objects", ...args], {
    env: { ...gitEnvironment(), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...env },
    encoding: rawOutput ? "buffer" : "utf8",
    timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
  });
  if (input != null) invocation.child.stdin.end(input);
  const { stdout } = await invocation;
  return rawOutput ? stdout : stdout.trim();
}

async function localSources(runtimeRoot) {
  const layout = runtimeLayout(runtimeRoot);
  const config = JSON.parse(await readFile(layout.configFile, "utf8"));
  const candidates = [config.localWindow?.repository, config.projectRoot,
    ...Object.values(config.projects ?? {}).map(project => project?.path)];
  const database = await stat(path.join(layout.dataDir, "journal.sqlite")).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (database?.isFile()) {
    const handle = new DatabaseSync(path.join(layout.dataDir, "journal.sqlite"), { readOnly: true });
    try {
      if (handle.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'hub_workspaces'").get()) {
        for (const row of handle.prepare("SELECT settings_json FROM hub_workspaces WHERE archived_at_ms IS NULL").all()) {
          const settings = JSON.parse(row.settings_json);
          candidates.push(settings.git?.repositoryRoot, settings.projectRoot);
        }
      }
    } finally { handle.close(); }
  }
  return { config, candidates: [...new Set(candidates.filter(item => typeof item === "string" && path.isAbsolute(item)))] };
}

export async function listLocalBranches(runtimeRoot) {
  const { config, candidates } = await localSources(runtimeRoot);
  const repositories = new Set();
  for (const candidate of candidates) {
    const root = await git(candidate, "rev-parse", "--show-toplevel").then(realpath, () => null);
    if (root) repositories.add(root);
  }
  const branches = (await Promise.all([...repositories].map(async repository => {
    const [contents, upstream] = await Promise.all([
      git(repository, "for-each-ref", "--format=%(objectname)%09%(refname)%09%(symref)", "refs/heads", "refs/remotes"),
      git(repository, "ls-remote", "--exit-code", "origin", "refs/heads/main").catch(() => ""),
    ]);
    const choices = [];
    const [oid, remoteRef] = upstream.split("\t");
    if (exactCommit.test(oid) && remoteRef === "refs/heads/main") {
      choices.push({ repository, ref: upstreamMain, commit: oid });
    }
    for (const row of contents.split(/\r?\n/u)) {
      const [commit, ref, symbolic] = row.split("\t");
      if (!symbolic && ref !== upstreamMain && allowedRef.test(ref) && exactCommit.test(commit)) {
        choices.push({ repository, ref, commit });
      }
    }
    return choices;
  }))).flat();
  const primary = config.localWindow?.repository ?? config.projectRoot;
  if (typeof primary === "string" && path.isAbsolute(primary)) {
    const root = await git(primary, "rev-parse", "--show-toplevel").then(realpath, () => null);
    if (root) {
      const releaseSlot = path.join(runtimeLayout(runtimeRoot).dataDir, "release-repositories", taskRepositoryKey(root));
      const managed = path.join(releaseSlot, "repository");
      const marker = await assertReleaseCloneForPublication({ repositoryRoot: managed }).catch(() => null);
      if (marker && samePath(marker.primaryRoot, root) && samePath(marker.releaseRoot, managed)) {
        const commit = await git(managed, "--no-replace-objects", "rev-parse", "--verify", preReleaseRef + "^{commit}").catch(() => "");
        if (exactCommit.test(commit)) {
          // Checkpoint status is explanatory. The selected Git ref still owns
          // the local build and does not inherit prepared release authority.
          const checkpoint = await readFile(path.join(releaseSlot, "checkpoint.json"), "utf8")
            .then(JSON.parse).catch(() => null);
          const preparedCommit = ["prepared", "frozen"].includes(checkpoint?.phase)
            && exactCommit.test(checkpoint?.preReleaseHead) ? checkpoint.preReleaseHead : null;
          return sortBranches([...branches.filter(branch => branch.ref !== preReleaseRef),
            { repository: managed, ref: preReleaseRef, commit, kind: "manual-pre-release", preparedCommit }]);
        }
      }
    }
  }
  return sortBranches(branches);
}

const samePath = (left, right) => path.relative(left, right) === "";
const names = ["origin/main", "main", "PreRelease", "dev"];
const collator = new Intl.Collator("en", { numeric: true });
export const branchName = branch => branch.ref.replace(/^refs\/(?:heads|remotes)\//u, "");
function launchBranchFor(subject) {
  const name = branchName(subject);
  if (name === "main" || name === "origin/main") return "Main";
  if (name === "dev") return "Dev";
  return name;
}

const launchSourceFile = "assets/local-window/launch-source.json";
function sortBranches(branches) {
  const rank = name => names.includes(name) ? names.indexOf(name) : names.length + (/^HUB-\d+$/u.test(name) ? 0 : 1);
  return branches.sort((left, right) => {
    const a = branchName(left), b = branchName(right);
    return rank(a) - rank(b) || collator.compare(a, b);
  });
}

export async function prepareLocalBranch(runtimeRoot, subject, operationId) {
  if (!allowedRef.test(subject?.ref) || !exactCommit.test(subject?.commit) || !path.isAbsolute(subject?.repository ?? "")) {
    throw new Error("Выбери точную ветку подключённого репозитория");
  }
  const choices = await listLocalBranches(runtimeRoot);
  if (!choices.some(item => item.repository === subject.repository && item.ref === subject.ref
      && item.commit === subject.commit && item.kind === subject.kind)) {
    throw new Error("Ветка изменилась. Обнови список и проверь коммит.");
  }
  const sourceGit = (args, options) => gitCommand(subject.repository, args, options);
  // The upstream publisher selects a versioned main. Its advertised commit
  // can be absent locally until the remote build checkout fetches it.
  const base = subject.ref === "refs/remotes/origin/main"
    ? null : await taskSourceVersionOwner(sourceGit, subject.commit);
  const ownerPackage = base ? JSON.parse(await sourceGit(["show", base + ":AgentHub/package.json"])) : null;
  const assertVersionOwner = manifest => {
    if (ownerPackage && manifest.version !== ownerPackage.version) {
      throw new Error("Prepared source-only runtime version differs from its agreed main");
    }
  };
  const { config } = await localSources(runtimeRoot);
  const tool = await readReleaseToolPackage({
    root: config.localWindow?.releaseToolsRoot,
    expectedSha256: config.localWindow?.releaseToolsSha256,
  });
  const { prepareRuntime } = await tool.module("src/runtime-build.mjs");
  const launchBranch = launchBranchFor(subject);
  const sourceProof = { schema: 1, commit: subject.commit, launchBranch };
  const branchKey = createHash("sha256").update(launchBranch).digest("hex").slice(0, 16);
  const releaseId = "local-branch-" + subject.commit + "-" + branchKey;
  const releaseRoot = runtimeReleaseDirectory(runtimeRoot, releaseId);
  const previous = await readRuntimeManifest(releaseRoot).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (previous?.manifest.publicationRevision === subject.commit) {
    assertVersionOwner(previous.manifest);
    await verifyRuntimeManifest(releaseRoot, releaseId);
    await assertLaunchSource(releaseRoot);
    await prepareRequiredRuntimeDependencies({ runtimeRoot, releaseRoot, manifest: previous.manifest });
    return { releaseId, commit: subject.commit };
  }
  if (previous) throw new Error("Существующая сборка не соответствует выбранному коммиту");
  const scratch = path.join(runtimeRoot, "local-window-builds", operationId);
  await mkdir(path.dirname(scratch), { recursive: true });
  // Remote main can be ahead of all local refs. Fetch it into the build
  // checkout. Local branches use the objects in their existing repository.
  if (subject.ref === upstreamMain) {
    const configured = await git(subject.repository, "remote", "get-url", "origin");
    const remote = path.isAbsolute(configured) || /^[^:/\\]+:/u.test(configured)
      ? configured : path.resolve(subject.repository, configured);
    await mkdir(scratch);
    await git(scratch, "init", "--quiet", "--object-format=" + (subject.commit.length === 64 ? "sha256" : "sha1"));
    await git(scratch, "-c", "protocol.file.allow=always", "fetch", "--depth=1", "--no-tags",
      "--no-auto-gc", "--", remote, "refs/heads/main");
    if (await git(scratch, "rev-parse", "FETCH_HEAD^{commit}") !== subject.commit) {
      throw new Error("Ветка изменилась. Обнови список и проверь коммит.");
    }
    await git(scratch, "-c", "core.hooksPath=NUL", "checkout", "--detach", subject.commit);
  } else {
    await git(subject.repository, "--no-replace-objects", "-c", "core.hooksPath=NUL",
      "worktree", "add", "--detach", scratch, subject.commit);
  }
  const assertSource = async () => {
    if (await git(scratch, "rev-parse", "HEAD") !== subject.commit
        || await git(scratch, "status", "--porcelain=v1", "--untracked-files=all")) {
      throw new Error("Исходные файлы ветки изменились во время сборки");
    }
  };
  await assertSource();
  const nested = await readFile(path.join(scratch, "AgentHub", "package.json"), "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const sourceRoot = nested ? path.join(scratch, "AgentHub") : scratch;
  const build = () => prepareRuntime({ sourceRoot, runtimeRoot, releaseId, publicationRevision: subject.commit,
    beforeManifest: async ({ stagingRoot }) => {
      const target = path.join(stagingRoot, launchSourceFile);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, JSON.stringify(sourceProof) + "\n", { encoding: "utf8", flag: "wx" });
    },
  });
  if (base) {
    // Materialize the exact agreed-main version in the existing private build
    // checkout. The selected Task and its recorded publicationRevision remain
    // source-only, and the checkout is restored before the source recheck.
    const lockPath = path.join(sourceRoot, "package-lock.json"), packagePath = path.join(sourceRoot, "package.json");
    const lock = await readFile(lockPath, "utf8");
    const mainLock = JSON.parse(await sourceGit(["show", base + ":AgentHub/package-lock.json"]));
    const overlay = materializeTaskPackageVersions(JSON.parse(nested), JSON.parse(lock), ownerPackage, mainLock);
    try {
      await writeFile(packagePath, JSON.stringify(overlay.manifest, null, 2) + "\n", "utf8");
      await writeFile(lockPath, JSON.stringify(overlay.lock, null, 2) + "\n", "utf8");
      await build();
    } finally {
      await Promise.all([writeFile(packagePath, nested, "utf8"), writeFile(lockPath, lock, "utf8")]);
    }
  } else {
    await build();
  }
  await tool.assertUnchanged();
  await assertSource();
  const actual = await readRuntimeManifest(releaseRoot);
  if (actual.manifest.publicationRevision !== subject.commit) throw new Error("Сборка относится к другому коммиту");
  assertVersionOwner(actual.manifest);
  await verifyRuntimeManifest(releaseRoot, releaseId);
  await assertLaunchSource(releaseRoot);
  await prepareRequiredRuntimeDependencies({ runtimeRoot, releaseRoot, manifest: actual.manifest });
  return { releaseId, commit: subject.commit };

  async function assertLaunchSource(directory) {
    const expected = JSON.stringify(sourceProof) + "\n";
    const manifest = (await readRuntimeManifest(directory)).manifest;
    if (manifest.files.find(file => file.path === launchSourceFile)?.sha256 !== createHash("sha256").update(expected).digest("hex")
        || await readFile(path.join(directory, launchSourceFile), "utf8") !== expected) {
      throw new Error("The runtime manifest does not prove the selected branch.");
    }
  }
}
