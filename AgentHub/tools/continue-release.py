"""Build and install one reviewed candidate, then queue its result in Hub."""

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import uuid
import zipfile


DESKTOP = r'''
import path from "node:path";
import { pathToFileURL } from "node:url";
const action = process.argv[1];
let input = "";
for await (const chunk of process.stdin) input += chunk;
const { releaseRoot, runtimeRoot, commandId, params } = JSON.parse(input);
try {
  const { callDesktopControl } = await import(pathToFileURL(path.join(releaseRoot, "desktop-control.mjs")));
  console.log(JSON.stringify({ result: await callDesktopControl(action, params, { runtimeRoot, commandId }) }));
} catch (error) {
  console.log(JSON.stringify({ error: error.message, retry:
    error.desktopControlRequestMayHaveReachedServer === true ||
    ["ENOENT", "ECONNREFUSED", "EPIPE", "ECONNRESET", "EBUSY", "ETIMEDOUT"].includes(error.code) ||
    error.message === "Desktop control request timed out" }));
}
'''


def read(path):
    return json.loads(path.read_bytes())


def save(path, value):
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    with temporary.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(path)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def git(candidate, *args):
    return subprocess.check_output(["git", "-C", str(candidate), *args])


def assert_candidate(candidate, commit):
    if (git(candidate, "rev-parse", "HEAD").decode().strip() != commit
            or git(candidate, "status", "--porcelain=v1")):
        raise RuntimeError("Reviewed candidate checkout changed")


def load_installer(path):
    spec = importlib.util.spec_from_file_location("release_installer", path)
    installer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(installer)
    return installer


def current_release(root):
    release_id = read(root / "current.json")["current"]
    if not release_id or release_id in (".", "..") or Path(release_id).name != release_id or Path(release_id).drive:
        raise RuntimeError("Invalid installed release identity")
    return release_id


def desktop(job, action, params=None, command_id=None):
    root = Path(job["runtime_root"])
    try:
        release_root = root / "releases" / current_release(root)
    except FileNotFoundError:
        return None
    reply = subprocess.run([job["node"], "--input-type=module", "-e", DESKTOP, action],
                           input=json.dumps(dict(releaseRoot=str(release_root), runtimeRoot=str(root),
                                                 commandId=command_id, params=params or {})),
                           capture_output=True, encoding="utf-8", check=True)
    envelope = json.loads(reply.stdout)
    if envelope.get("retry"):
        return None
    if "error" in envelope:
        raise RuntimeError(envelope["error"])
    return envelope["result"]


def ready(job):
    health = desktop(job, "runtime-health")
    if (health and health.get("live") and health.get("ready") and not health.get("degraded")
            and not (health.get("installerCutover") or {}).get("admissionClosed")):
        return health["process"]
    return None


def deliver(job, directory, report):
    receipt_path = directory / "QUEUE-RECEIPT.json"
    if receipt_path.exists():
        return
    command_id = job["operation_id"] + ":continue"
    params = dict(streamId=job["stream"], text=report["message"], followUpMode="queue",
                  clientProjectionIntent="queue", clientUserMessageId=command_id)
    delay = 2
    while True:
        if ready(job):
            receipt = desktop(job, "send-message", params, command_id)
            if receipt is not None:
                if (receipt.get("streamId") != job["stream"]
                        or receipt.get("clientUserMessageId") != command_id
                        or not (receipt.get("queued") or receipt.get("providerAccepted"))):
                    raise RuntimeError("Hub did not confirm queue admission for the original message")
                save(receipt_path, receipt)
                return
        time.sleep(delay)
        delay = min(delay * 2, 15)


def package(job, directory, installer, run, candidate):
    tools = Path(job["tools_root"])
    cli = tools / "bin/release.mjs"
    identity = json.loads(run("tool", [job["node"], cli, "identity"]))
    if identity["sha256"] != job["tools_sha256"]:
        raise RuntimeError("ReleaseTools pin differs")
    app = candidate / "AgentHub"
    run("checks", [job["node"], app / "test-suite.mjs", "--selection=" + json.dumps(job["selection"])])
    built = json.loads(run("build", [job["node"], cli, "build", "--candidate", candidate,
        "--commit", job["commit"], "--runtime-root", directory / "build", "--release-id", job["release_id"],
        "--artifact-version", job["artifact_version"]]))["result"]
    if built["candidate"]["commit"] != job["commit"]:
        raise RuntimeError("Build receipt names a different source")
    recipient = directory / "recipient"
    recipient.mkdir()
    for name in ("install-prepared.mjs", "config.example.json"):
        shutil.copyfile(tools / "recipient" / name, recipient / name)
    shutil.copyfile(installer, recipient / "install_release.py")
    archive = directory / "AgentHub-win32-x64.zip"
    run("package", [sys.executable, "-X", "utf8", "-B", tools / "python/build_package.py",
        "--prepared-runtime", built["prepared"]["releaseRoot"], "--source-commit", job["commit"],
        "--license", candidate / "LICENSE", "--notices", app / "THIRD_PARTY_NOTICES.md",
        "--recipient-root", recipient, "--output", archive])
    with zipfile.ZipFile(archive) as bundle:
        raw = bundle.read("runtime/runtime-manifest.json")
    manifest = json.loads(raw)
    if (manifest["releaseId"] != job["release_id"] or manifest["releaseVersion"] != job["artifact_version"]
            or manifest["publicationRevision"] != job["commit"]
            or manifest["distributionSource"]["commit"] != job["commit"]):
        raise RuntimeError("Archive identity differs from the reviewed candidate")
    return archive, dict(sha256=digest(archive), manifestSha256=hashlib.sha256(raw).hexdigest())


def installer_result(job, directory, installer, archive, pins, run):
    root = Path(job["runtime_root"])
    scratch = directory / "installer-scratch"
    command = [sys.executable, "-X", "utf8", "-B", installer, "--archive", archive,
               "--sha256", pins["sha256"], "--runtime-root", root, "--scratch-root", scratch,
               "--operation-id", job["operation_id"], "--mode", "wait"]
    dispatch = json.loads(run("install-dispatch", command))
    if dispatch["operationId"] != job["operation_id"] or dispatch["status"] != "dispatched":
        raise RuntimeError("Installer did not confirm dispatch of the original operation")
    result_file = Path(dispatch["resultFile"])
    while True:
        if result_file.is_file():
            try:
                return read(result_file)
            except json.JSONDecodeError:
                # The installer publishes the terminal file exclusively. A
                # concurrent reader can see it before the writer closes it.
                time.sleep(1)
                return read(result_file)
        failure = result_file.with_name("failure.json")
        if failure.is_file():
            # Wait/retirement failures may have a canonical outcome even if the
            # worker could only write its own failure file before exiting.
            original = json.loads(run("install-readback", [*command, "--update-status"]))
            return {**original, "workerFailure": read(failure)}
        time.sleep(2)


def verified_result(job, receipt, pins):
    if receipt["operationId"] != job["operation_id"]:
        raise RuntimeError("Installer result names a different operation")
    root = Path(job["runtime_root"])
    status, phase, outcome = (receipt.get(field) for field in ("status", "phase", "outcome"))
    if (status, phase, outcome) == ("succeeded", "ready", "succeeded"):
        expected = job["release_id"]
        binding = receipt["metadata"]["autonomousInstaller"]
        if (binding["releaseId"] != expected or binding["archiveSha256"] != pins["sha256"]
                or digest(root / "releases" / expected / "runtime-manifest.json") != pins["manifestSha256"]):
            raise RuntimeError("Installed manifest or installer binding differs")
        state, summary = "succeeded", f"Установлена сборка {job['artifact_version']}, Hub в Ready."
    elif (status, phase, outcome) == ("failed", "previous-ready", "rolled-back"):
        expected = job["previous_release"]
        state, summary = "rolled-back", f"Установка не удалась. Установщик вернул {expected}, Hub в Ready."
    else:
        if status == "succeeded":
            raise RuntimeError("Installer success has no Ready proof")
        state = "failed" if status in ("failed", "cancelled") else "unconfirmed"
        summary = f"Установка: {status or state}, этап {phase or 'не подтверждён'}, исход {outcome or state}."
        return state, summary
    while (process := ready(job)) is None:
        time.sleep(2)
    if current_release(root) != expected or process.get("releaseId") != expected:
        raise RuntimeError("Ready Hub belongs to a different release")
    return state, summary


def finish(job, directory, report, state, stage, summary):
    report_path = directory / "REPORT.json"
    report.update(operationId=job["operation_id"], source=job["commit"], streamId=job["stream"],
                  status=state, stage=stage,
                  message=f"Продолжай выпуск. {summary}\n[REPORT.json](<{report_path.as_posix()}>)\n"
                          "Перечитай актуальные правила релизного процесса перед продолжением.")
    save(report_path, report)
    try:
        deliver(job, directory, report)
    except (KeyError, OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        save(directory / "QUEUE-ERROR.json", {"operationId": job["operation_id"], "error": str(error)})
        raise


def worker(directory):
    job = read(directory / "INPUT.json")
    stage = "candidate"
    installer = directory / "install_release.py"
    candidate = Path(job["candidate"])
    env = {**os.environ, "AGENT_HUB_RELEASE_TOOLS_ROOT": job["tools_root"],
           "AGENT_HUB_RELEASE_TOOLS_SHA256": job["tools_sha256"]}

    def run(name, args):
        nonlocal stage
        stage = name
        with (directory / f"{name}.stdout").open("xb") as out, (directory / f"{name}.stderr").open("xb") as err:
            process = subprocess.run([str(item) for item in args], cwd=candidate, env=env, stdout=out, stderr=err)
        if process.returncode:
            raise RuntimeError(f"Команда завершилась с кодом {process.returncode}")
        return (directory / f"{name}.stdout").read_text(encoding="utf-8")

    report = {}
    try:
        assert_candidate(candidate, job["commit"])
        archive, pins = package(job, directory, installer, run, candidate)
        report.update(archive=str(archive), **pins)
        stage = "install-input"
        assert_candidate(candidate, job["commit"])
        if current_release(Path(job["runtime_root"])) != job["previous_release"]:
            raise RuntimeError("Installed Hub changed before dispatch")
        receipt = installer_result(job, directory, installer, archive, pins, run)
        report["installer"] = receipt
        stage = "verify-installation"
        state, summary = verified_result(job, receipt, pins)
    except (KeyError, OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        state = "unconfirmed" if stage in ("install-dispatch", "install-readback", "verify-installation") else "failed"
        report["error"] = str(error)
        summary = f"Этап {stage}: {error}."
    finish(job, directory, report, state, stage, summary)


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--worker":
        worker(Path(sys.argv[2]).resolve())
        return
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    start = sub.add_parser("start", help="Launch an independent worker and return its dispatch receipt")
    for argument in ("candidate", "commit", "tools-root", "tools-sha256", "runtime-root", "directory",
                     "release-id", "artifact-version", "stream"):
        start.add_argument("--" + argument, required=True)
    start.add_argument("--selection", required=True, type=json.loads, help="Existing test-suite selection JSON")
    sub.add_parser("resume-delivery", help="Retry just the existing notification").add_argument("directory", type=Path)
    args = parser.parse_args()
    directory = Path(args.directory).resolve()
    if args.action == "resume-delivery":
        deliver(read(directory / "INPUT.json"), directory, read(directory / "REPORT.json"))
        return
    if not args.stream.strip():
        parser.error("Provide the target Hub Stream ID")

    job = vars(args).copy()
    for key in ("candidate", "runtime_root", "tools_root"):
        job[key] = str(Path(job[key]).resolve(strict=True))
    candidate, root = Path(job["candidate"]), Path(job["runtime_root"])
    if directory.is_relative_to(root) or directory.is_relative_to(candidate):
        parser.error("Choose a working directory outside the candidate and installed Hub")
    assert_candidate(candidate, job["commit"])
    job.update(directory=str(directory), operation_id="install-" + uuid.uuid4().hex,
               previous_release=current_release(root), node=shutil.which("node"))
    if not job["node"]:
        raise RuntimeError("Node.js is not available")
    directory.mkdir()
    installer_path = directory / "install_release.py"
    installer_path.write_bytes(git(candidate, "show", f"{job['commit']}:AgentHub/distribution/install_release.py"))
    script = directory / Path(__file__).name
    shutil.copyfile(__file__, script)
    save(directory / "INPUT.json", job)
    installer = load_installer(installer_path)
    _, _, kernel = installer.native_api()
    python = installer.process_identity(kernel.GetCurrentProcess())["image"]
    try:
        dispatch = installer.independent_worker([python, "-X", "utf8", "-B", str(script), "--worker", str(directory)],
                                               directory, installer.clean_installer_environment())
    except installer.WorkerDispatchError as error:
        if error.checks.get("resumeAttempted") is False:
            finish(job, directory, {"error": str(error), "dispatchChecks": error.checks}, "failed", "worker-dispatch",
                   f"Этап worker-dispatch: {error}.")
        raise
    save(directory / "DISPATCH.json", dispatch)
    print(json.dumps(dict(operationId=job["operation_id"], worker=dispatch, report=str(directory / "REPORT.json"))))


if __name__ == "__main__":
    main()
