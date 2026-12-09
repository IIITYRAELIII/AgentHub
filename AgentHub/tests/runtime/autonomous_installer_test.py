"""Recipient installer checks. Run: python -m unittest discover -s tests/runtime -p autonomous_installer_test.py"""
import importlib.util
import hashlib
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, ExitStack, redirect_stderr, redirect_stdout
from copy import deepcopy
import io
import json
import os
from pathlib import Path
import sqlite3
import shutil
import subprocess
import sys
import tempfile
from threading import Event
import time
import unittest
from unittest.mock import Mock, patch

SOURCE = Path(__file__).resolve().parents[2] / "distribution/install_release.py"
spec = importlib.util.spec_from_file_location("installer", SOURCE)
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


def fixture_extract(_archive, _checksum, package, *, release_id="candidate", **_options):
    (package/"runtime").mkdir(parents=True)
    descriptor = {"releaseId": release_id}
    (package/"package-manifest.json").write_text(json.dumps(descriptor), encoding="utf-8")
    return descriptor


def foreign_layout(root, entries):
    root.mkdir(parents=True,exist_ok=True); (root/'data').mkdir(exist_ok=True)
    release=root/'releases/fixture'; release.mkdir(parents=True,exist_ok=True)
    (root/'AgentHub.RuntimeHost.exe').write_bytes(b'isolated native identity fixture')
    files=[dict(path='AgentHub.RuntimeHost.exe',sha256=installer.file_hash(root/'AgentHub.RuntimeHost.exe'))]
    for entry in entries:
        files.append(dict(path=entry.name,sha256=installer.file_hash(entry)))
    (root/'current.json').write_text(json.dumps(dict(current='fixture')))
    (release/'runtime-manifest.json').write_text(json.dumps(dict(releaseId='fixture',files=files)))


@unittest.skipUnless(os.name == "nt", "Windows recipient installer")
class AutonomousInstallerTests(unittest.TestCase):
    def test_package_owner_reuses_only_exact_immutable_inputs(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "input-package-preflight.json"
            previous = {"releaseId": "previous", "manifestSha256": "1" * 64}
            installer._write_package_owner_input(path, previous)
            before = path.stat()
            original = path.read_bytes()
            installer._write_package_owner_input(path, previous)
            self.assertEqual(path.read_bytes(), original)
            self.assertEqual((path.stat().st_ino, path.stat().st_mtime_ns), (before.st_ino, before.st_mtime_ns))
            with self.assertRaisesRegex(RuntimeError, "Retained installer package input changed"):
                installer._write_package_owner_input(path, {**previous, "manifestSha256": "2" * 64})
            self.assertEqual(path.read_bytes(), original)
            no_previous = path.with_name("first-install-input.json")
            installer._write_package_owner_input(no_previous, None)
            installer._write_package_owner_input(no_previous, None)
            self.assertEqual(no_previous.read_bytes(), b"null")
            package_input = path.with_name("input-package-install.json")
            package = {"releaseId": "new", "manifestSha256": "3" * 64}
            admitted = {"previous": previous, "package": package}
            installer._write_record(package_input, admitted)
            sealed = package_input.stat()
            installer._write_package_owner_input(package_input, admitted)
            self.assertEqual((package_input.stat().st_ino, package_input.stat().st_mtime_ns),
                             (sealed.st_ino, sealed.st_mtime_ns))
            with self.assertRaisesRegex(RuntimeError, "Retained installer package input changed"):
                installer._write_package_owner_input(package_input, {**admitted, "package": previous})
            self.assertEqual(installer._read_record(package_input), admitted)

    def test_explicit_offline_install_uses_stopped_owner_without_worker(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp).resolve()
            root = base / "hub"
            root.mkdir()
            archive = base / "package.zip"
            archive.write_bytes(b"verified-input fixture")
            options = [str(SOURCE), "--offline", "--runtime-root", str(root), "--scratch-root", str(base / "scratch"),
                       "--archive", str(archive), "--sha256", installer.file_hash(archive)]
            with patch.object(sys, "argv", options), patch.object(installer, "stop_selected") as stopped, \
                    patch.object(installer, "extract_verified", side_effect=fixture_extract) as extract, \
                    patch.object(installer.shutil, "which", return_value="node"), \
                    patch.object(installer.subprocess, "run", side_effect=[
                        None, subprocess.CompletedProcess([], 0, "{}"), subprocess.CompletedProcess([], 0, "{}")]) as run, \
                    patch.object(installer, "independent_worker", side_effect=AssertionError("offline dispatched a worker")):
                stopped.side_effect = RuntimeError("Hub still running")
                with self.assertRaisesRegex(RuntimeError, "Hub still running"):
                    installer.autonomous_main()
                extract.assert_not_called()
                run.assert_not_called()
                stopped.side_effect = None
                installer.autonomous_main()
                stopped.assert_called_with(root, inspect_only=True)
                extract.assert_called_once()
                self.assertEqual([call.args[0][5] for call in run.call_args_list[1:]], ["package-preflight", "package-install"])
                self.assertEqual(run.call_args.args[0][3:5], [str(root), "offline-install"])
            for conflict in [["--mode", "force"], ["--update-status"], ["--operation-id", "old-attempt"]]:
                with patch.object(sys, "argv", options + conflict), redirect_stderr(io.StringIO()), \
                        self.assertRaises(SystemExit):
                    installer.autonomous_main()

    def test_joined_worker_job_refusal_advertises_separate_stopped_install(self):
        selection = {"operationId": "same-update", "installerSha256": "a" * 64}
        checks = {"stage": "worker-job-check", "workerOutsideAllJobs": False, "workerJoined": True,
                  "resumeAttempted": False}
        for joined in (True, False):
            output = io.StringIO()
            with redirect_stderr(output), self.assertRaises(SystemExit):
                installer.report_worker_dispatch_failure(selection, {**checks, "workerJoined": joined}, True)
            report = json.loads(output.getvalue())
            self.assertEqual(report["reason"], "worker-in-job")
            self.assertEqual(report.get("stoppedInstallAvailable", False), joined)

    def test_offline_uses_autonomous_runtime_mutex_for_check_fetch_and_install(self):
        with tempfile.TemporaryDirectory() as temp, ThreadPoolExecutor(max_workers=1) as pool:
            base = Path(temp).resolve()
            root = base / "hub"
            root.mkdir()
            scratch = base / "scratch"
            args = [str(SOURCE), "--offline", "--release", "2.1.14",
                    "--runtime-root", str(root), "--scratch-root", str(scratch)]
            acquired, release = Event(), Event()

            def hold_autonomous_mutex():
                with installer.installer_runtime_mutex(root):
                    acquired.set()
                    if not release.wait(10):
                        raise TimeoutError("Test did not release the installer mutex")

            def verify_other_owner_excluded():
                with self.assertRaisesRegex(RuntimeError, "Another installer owns this runtime"):
                    pool.submit(hold_autonomous_mutex).result(timeout=5)

            def fetch(*_):
                verify_other_owner_excluded()
                return base / "package.zip", "2.1.14", {"releaseId": "candidate", "sha256": "a" * 64}

            def run(command, **_):
                if command[1] != "-e":
                    verify_other_owner_excluded()
                    self.assertIn(command[5],["package-preflight","package-install"])
                    self.assertEqual(command[3],str(root))
                return subprocess.CompletedProcess(command, 0, "{}")

            with patch.object(sys, "argv", args), patch.object(installer, "stop_selected") as stopped, \
                    patch.object(installer, "fetch_release", side_effect=fetch) as fetch_spy, \
                    patch.object(installer, "extract_verified", side_effect=fixture_extract), \
                    patch.object(installer, "verify_release_descriptor"), patch.object(installer.shutil, "which", return_value="node"), \
                    patch.object(installer.subprocess, "run", side_effect=run) as node, \
                    patch.object(installer, "independent_worker", side_effect=AssertionError("offline dispatched a worker")):
                busy = pool.submit(hold_autonomous_mutex)
                try:
                    self.assertTrue(acquired.wait(5))
                    with self.assertRaisesRegex(RuntimeError, "Another installer owns this runtime"):
                        installer.autonomous_main()
                    stopped.assert_not_called()
                    fetch_spy.assert_not_called()
                    node.assert_not_called()
                    self.assertFalse(scratch.exists())
                finally:
                    release.set()
                busy.result(timeout=5)
                installer.autonomous_main()
                fetch_spy.assert_called_once()
                self.assertEqual(node.call_count, 3)
                self.assertEqual([call.args[0][5] for call in node.call_args_list[1:]], ["package-preflight", "package-install"])
                pool.submit(hold_autonomous_mutex).result(timeout=5)

    @unittest.skipUnless(shutil.which("node"), "Windows junction fixture")
    def test_offline_refuses_retargeted_junction_or_replaced_physical_root(self):
        node_path = shutil.which("node")
        command = ["-e", "require('fs').symlinkSync(process.argv[1],process.argv[2],'junction')"]
        for change in ("junction", "root"):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as temp:
                base = Path(temp).resolve()
                root, other, link = (base / name for name in ("original", "other", "selected"))
                root.mkdir()
                other.mkdir()
                subprocess.run([node_path, *command, str(root), str(link)], check=True, capture_output=True)
                native_run = subprocess.run

                def retarget(*_, **_options):
                    if change == "junction":
                        link.rmdir()
                        native_run([node_path, *command, str(other), str(link)], check=True, capture_output=True)
                    else:
                        root.rename(base / "previous")
                        root.mkdir()
                    return {"releaseId": "candidate"}

                args = [str(SOURCE), "--offline", "--release", "2.1.14",
                        "--runtime-root", str(link), "--scratch-root", str(base / "scratch")]
                with patch.object(sys, "argv", args), patch.object(installer, "stop_selected") as stopped, \
                        patch.object(installer, "fetch_release",
                                     return_value=(base / "package.zip", "2.1.14", {"releaseId": "candidate", "sha256": "a" * 64})), \
                        patch.object(installer, "extract_verified", side_effect=retarget), \
                        patch.object(installer, "verify_release_descriptor"), patch.object(installer.subprocess, "run") as run:
                    with self.assertRaisesRegex(RuntimeError, "Selected offline runtime root changed"):
                        installer.autonomous_main()
                    stopped.assert_called_once_with(root, inspect_only=True)
                    self.assertEqual(run.call_count, 1)
                    self.assertEqual(run.call_args.args[0][1], "-e")

    def test_explicit_modes_and_cancel_never_default_to_force(self):
        for mode in ['wait','force']:
            self.assertEqual(installer.choose_install_mode(mode),mode)
            self.assertEqual(installer.choose_install_mode(None,lambda: mode),mode)
        for invalid in [None,'unknown','']:
            with self.assertRaises(ValueError): installer.choose_install_mode(None,lambda: invalid)
        with patch.object(sys.stdin,'isatty',return_value=False):
            with self.assertRaisesRegex(ValueError,'--mode'): installer.choose_install_mode(None)

    def test_wait_current_observes_drain_and_refuses_unknown_or_changed_owner(self):
        process=dict(pid=123,instanceId='original-instance',releaseId='old')
        def health(count=0,pending=False,**delta):
            state=dict(protocol=1,waitAdmissionProtocol=2,maintenanceAdmissionProtocol=1,
                       operationId='same-update',revision=1,mode='wait',admissionClosed=True,
                       activeCount=count,unknownCount=0,pendingAdmission=pending)
            state.update(delta)
            return dict(live=True,ready=True,process=process,installerCutover=state)
        samples=iter([health(2),health(0,True),health()]); observed=[]; waits=[]
        no_claim=lambda: self.fail('closed admission needs no claim')
        result=installer.wait_for_current_turns(lambda:next(samples),'same-update',process,observed.append,waits.append,claim=no_claim)
        self.assertEqual(result['activeCount'],0); self.assertEqual(len(observed),3); self.assertEqual(waits,[1,1])
        negatives=[health(unknownCount=1),health(protocol=0),health(operationId='foreign'),health(mode='force'),
                   health(maintenanceAdmissionProtocol=True),health(maintenanceAdmissionProtocol=None),
                   health(activeCount=None),health(pendingAdmission=None),
                   dict(health(),process=dict(process,pid=999)),dict(health(),live=False),dict(health(),ready=False)]
        for sample in negatives:
            with self.subTest(sample=sample):
                with self.assertRaises(RuntimeError):
                    installer.wait_for_current_turns(lambda:sample,'same-update',process,
                        delay=lambda _:self.fail('must refuse'),claim=no_claim)
        with self.assertRaises(OSError):
            installer.wait_for_current_turns(lambda: (_ for _ in []).throw(OSError('endpoint unavailable')),
                                             'same-update',process,claim=no_claim)

    def test_open_wait_uses_atomic_claim_and_rechecks_a_concurrent_admission(self):
        process = dict(pid=123, instanceId="original-instance", releaseId="old")

        def health(*, closed=False, pending=False, count=0, protocol=2):
            return dict(live=True, ready=True, process=process, installerCutover=dict(
                protocol=1, waitAdmissionProtocol=protocol, maintenanceAdmissionProtocol=1, operationId="same-update",
                revision=2 if closed else 1, mode="wait", admissionClosed=closed,
                activeCount=count, unknownCount=0, pendingAdmission=pending))

        samples = iter([health(count=1), health(), health()])
        claims = iter([health(pending=True), health(closed=True)])
        observed, waits = [], []
        result = installer.wait_for_current_turns(lambda: next(samples), "same-update", process,
            record=observed.append, delay=waits.append, claim=lambda: next(claims))
        self.assertEqual(waits, [1, 1])
        self.assertEqual(result["revision"], 2)
        self.assertEqual([row["admissionClosed"] for row in observed], [False, False, False, False, True])
        with self.assertRaisesRegex(RuntimeError, "identity/admission"):
            installer.wait_for_current_turns(health, "same-update", process,
                claim=lambda: health(closed=True, protocol=1), delay=lambda _: self.fail("must refuse"))

    def test_actual_entrypoint_retains_each_selected_mode_before_independent_dispatch(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp); root=base/'hub'; (root/'data').mkdir(parents=True); scratch=base/'scratch'
            archive=base/'package.zip'; archive.write_bytes(b'Not executed: transport selection fixture')
            dispatched=[]
            _, _, kernel = installer.native_api()
            native_python = installer.process_identity(kernel.GetCurrentProcess())["image"]
            def dispatch(arguments,cache,environment,*,runtime_root):
                request=installer._read_record(cache/'request.json')
                self.assertEqual(runtime_root, root.resolve())
                self.assertEqual(arguments[0], native_python)
                self.assertEqual(installer.file_hash(cache/'install_release.py'),installer.file_hash(SOURCE))
                self.assertEqual(arguments[-1],str(cache/'request.json'))
                dispatched.append(request)
                return dict(pid=123,outsideAllJobs=True)
            for mode in ['wait','force']:
                args=[str(SOURCE),'--archive',str(archive),'--sha256',installer.file_hash(archive),
                      '--runtime-root',str(root),'--scratch-root',str(scratch),'--mode',mode]
                with patch.object(sys,'argv',args), patch.object(sys,'executable',str(base/'venv/python.exe')), \
                        patch.object(installer,'independent_worker',side_effect=dispatch):
                    installer.autonomous_main()
                self.assertEqual(dispatched[-1]['mode'],mode)
            self.assertNotEqual(dispatched[0]['operationId'],dispatched[1]['operationId'])
            # Same original/readback never dispatches a second worker.
            with patch.object(sys,'argv',args), patch.object(installer,'independent_worker',side_effect=AssertionError('replay')):
                installer.autonomous_main()

    def test_wait_cli_reuses_refusal_until_given_a_new_operation_id(self):
        for storage in ("sqlite", "pre-admission"):
            with self.subTest(storage=storage), tempfile.TemporaryDirectory() as temp:
                root, args = self.dispatch_cli_args(Path(temp))
                args = [*args[:-3], "wait"]
                dispatched = []

                def dispatch(_arguments, cache, _environment, *, runtime_root):
                    request = installer._read_record(cache/"request.json")
                    dispatched.append(request["operationId"])
                    if len(dispatched) == 1:
                        diagnostic = ("Confirmation input is unavailable. " if storage == "sqlite" else
                                      "This Hub cannot confirm wait-current mode. ") + installer.MANUAL_WAIT_INPUT_GUIDANCE
                        if storage == "sqlite":
                            original = dict(operationId=request["operationId"], kind="restart", status="failed",
                                phase="installer-wait-refused", outcome="wait-refused",
                                metadata=dict(autonomousInstaller=dict(legacyManualStop=True),
                                              autonomousWaitError=dict(diagnostic=diagnostic)))
                            with closing(sqlite3.connect(runtime_root/"data/runtime.sqlite")) as db, db:
                                db.execute("CREATE TABLE maintenance_operations (operation_id TEXT PRIMARY KEY, operation_json TEXT)")
                                db.execute("INSERT INTO maintenance_operations VALUES (?, ?)",
                                           (request["operationId"], json.dumps(original)))
                        else:
                            installer._write_record(cache/"result.json", dict(operationId=request["operationId"],
                                status="failed", phase="installer-refused-before-admission", outcome="refused",
                                diagnostic=diagnostic, effectsAdmitted=False, effectsReplayed=False,
                                requestSha256=installer.file_hash(cache/"request.json")))
                    return dict(pid=123, outsideAllJobs=True)

                def invoke(arguments):
                    output = io.StringIO()
                    with patch.object(sys, "argv", arguments), redirect_stdout(output):
                        installer.autonomous_main()
                    return [json.loads(line) for line in output.getvalue().splitlines()]

                stdin = Mock()
                stdin.isatty.return_value = False
                with patch.object(sys, "stdin", stdin), patch.object(installer, "independent_worker", side_effect=dispatch), \
                        patch.object(installer, "follow_wait_console") as follow_console:
                    old_id = invoke(args)[0]["operationId"]
                    stdin.isatty.return_value = True
                    retry = invoke(args)[0]
                    receipt = retry.get("result", retry)
                    self.assertEqual(receipt["operationId"], old_id)
                    self.assertEqual(receipt["status"], "failed")
                    self.assertIn("new --operation-id", receipt["diagnostic"])
                    self.assertEqual(dispatched, [old_id])
                    follow_console.assert_not_called()
                    status_args = [*args[:-2], "--operation-id", old_id, "--update-status"]
                    self.assertEqual(invoke(status_args), [receipt])

                    fresh = invoke([*args, "--operation-id", "interactive-retry"])[0]
                    self.assertEqual((fresh["operationId"], fresh["status"]), ("interactive-retry", "dispatched"))
                    self.assertEqual(dispatched, [old_id, "interactive-retry"])
                    follow_console.assert_called_once()
                    self.assertEqual(invoke(status_args), [receipt])

    @unittest.skipUnless(shutil.which("node"), "Real installer owner and maintenance SQLite")
    def test_manual_wait_worker_reconciles_lost_owner_replies(self):
        run = subprocess.run
        for checkpoint, loss in (("create", "before"), ("create", "after"),
                                 ("manual-stop-complete", "before"), ("manual-stop-complete", "after"),
                                 ("manual-stop-complete", "none")):
            with self.subTest(checkpoint=checkpoint, loss=loss), tempfile.TemporaryDirectory() as temp:
                base = Path(temp)
                root, scratch = base/"hub", base/"scratch"
                operation_id = "same-original"
                cache = installer.autonomous_cache(scratch, root, operation_id)
                cache.mkdir(parents=True)
                release = root/"releases/legacy"
                release.mkdir(parents=True)
                (root/"data").mkdir()
                manifest = release/"runtime-manifest.json"
                installer._write_record(manifest, dict(releaseId="legacy", files=[]))
                installer._write_record(root/"current.json", dict(current="legacy"))
                previous = dict(releaseId="legacy", manifestSha256=installer.file_hash(manifest))
                archive = base/"package.zip"
                archive.touch()
                request_path = cache/"request.json"
                request = dict(operationId=operation_id, runtimeRoot=str(root),
                    runtimeIdentity=installer._directory_identity(root), mode="wait", archive=str(archive),
                    sha256=installer.file_hash(archive), installerSha256=installer.file_hash(SOURCE))
                installer._write_record(request_path, request)
                worker = dict(pid=os.getpid(), created="worker-birth", image=sys.executable)
                installer._write_record(cache/"wait-console.json", dict(
                    process=dict(pid=100), requestSha256=installer.file_hash(request_path)))
                process = dict(pid=102, releaseId="legacy", instanceId="installed-instance")
                cohort = [dict(pid=101), dict(pid=102)]
                calls = []
                stopped = []
                launches = []

                def owner(args, **options):
                    if args[1] == "-e":
                        return subprocess.CompletedProcess(args, 0, "", "")
                    action = args[5]
                    calls.append(action)
                    self.assertEqual(args[4], operation_id)
                    if action == "previous":
                        module = "src/infrastructure/persistence/maintenance-operation-store.mjs"
                        target = Path(args[2])/"runtime"/module
                        target.parent.mkdir(parents=True)
                        target.write_text("export * from " + json.dumps((SOURCE.parents[1]/module).as_uri()),
                                          encoding="utf-8")
                    if action == checkpoint and loss == "before":
                        return subprocess.CompletedProcess(args, 1, "", "owner died before CAS")
                    if action in ("create", "manual-stop-complete", "apply-begin", "wait-failed"):
                        reply = run(args, **options)
                        self.assertEqual(reply.returncode, 0, reply.stderr)
                        if action == checkpoint and loss == "after":
                            return subprocess.CompletedProcess(args, 0, "{", "")
                        return reply
                    if action == "package-install":
                        saved = installer.read_update_original(root, operation_id)
                        self.assertEqual((saved["phase"], saved["revision"]), ("installer-applying", 3))
                        self.assertEqual(saved["metadata"]["autonomousManualStop"]["decision"], "stopped")
                    if action == "ready":
                        self.assertEqual(launches, [str(root/"AgentHub.RuntimeHost.exe")])
                    result = {
                        "previous": previous, "package-preflight": previous,
                        "wait-probe": dict(live=True, ready=True, process=process),
                        "wait-wake": {}, "codex-preflight": dict(status="eligible"),
                        "package-install": dict(installed="candidate"),
                        "ready": dict(operationId=operation_id, phase="ready", status="succeeded"),
                    }[action]
                    return subprocess.CompletedProcess(args, 0, json.dumps(result), "")

                def extract(file, checksum, package, **options):
                    package.mkdir()
                    (package/"package-manifest.json").touch()
                    return dict(releaseId="candidate")

                def confirm(actual_root, actual_cache, actual_request, original, console, handles):
                    self.assertEqual((actual_root, actual_cache, actual_request), (root, cache, request))
                    self.assertEqual(installer.read_update_original(root, operation_id), original)
                    installer._write_record(cache/"manual-stop-decision.json",
                                            installer.manual_wait_decision(request, original, "stopped"))
                    return wait_for_stop(root, cache, request, original, console, handles,
                        exited=lambda handle: handle in (101, 102))

                def inspect(selected, *, inspect_only):
                    self.assertTrue(inspect_only, "Manual wait must never retire a process")
                    self.assertEqual(selected, root)
                    stopped.append("inspect")

                popen = subprocess.Popen

                def launch(args, *options, **kwargs):
                    if args[0] == str(root/"AgentHub.RuntimeHost.exe"):
                        launches.append(args[0])
                        return Mock(pid=200, _handle=200)
                    return popen(args, *options, **kwargs)

                wait_for_stop = installer.wait_for_user_stop
                with ExitStack() as mocks:
                    for name, options in (
                        ("extract_verified", dict(side_effect=extract)),
                        ("verified_worker_scope", dict(return_value=worker)),
                        ("ready_process_proof", dict(return_value=(cohort, (root, root)))),
                        ("open_live_identity", dict(side_effect=lambda identity, _stack: identity["pid"])),
                        ("process_exited", dict(return_value=False)),
                        ("wait_for_user_stop", dict(side_effect=confirm)),
                        ("stop_selected", dict(side_effect=inspect)),
                        ("root_process_identity", dict(return_value=dict(created="new-host"))),
                    ):
                        mocks.enter_context(patch.object(installer, name, **options))
                    mocks.enter_context(patch.object(installer.subprocess, "run", side_effect=owner))
                    mocks.enter_context(patch.object(installer.subprocess, "Popen", side_effect=launch))
                    if loss == "before":
                        with self.assertRaises((RuntimeError, ValueError)):
                            installer.autonomous_worker(request_path)
                    else:
                        installer.autonomous_worker(request_path)
                        self.assertEqual(installer._read_record(cache/"result.json")["phase"], "ready")
                self.assertEqual(calls.count(checkpoint), 1)
                self.assertNotIn("native-stop-begin", calls)
                self.assertNotIn("force-begin", calls)
                self.assertEqual(calls.count("apply-begin"), int(loss != "before"))
                saved = installer.read_update_original(root, operation_id)
                if loss != "before":
                    self.assertEqual(stopped, ["inspect", "inspect"])
                elif checkpoint == "create":
                    self.assertIsNone(saved)
                    self.assertEqual(installer.console_wait_result(root, cache, request)["state"], "unknown")
                else:
                    self.assertEqual((saved["status"], saved["phase"], saved["revision"]),
                                     ("failed", "installer-wait-refused", 2))
                    self.assertEqual(stopped, ["inspect"])
                if loss == "before":
                    self.assertEqual(launches, [])

    def test_manual_wait_does_not_accept_a_different_checkpoint_on_readback(self):
        request = dict(operationId="same-original")
        binding = dict(legacyManualStop=True, storageScope=dict(requestSha256="a"*64))
        original = dict(operationId=request["operationId"], kind="restart", streamId="agent-hub-installer",
                        status="running", outcome=None, phase=installer.MANUAL_STOP_PHASE, revision=1,
                        createdAt="same-creation", metadata=dict(autonomousInstaller=binding))
        decision = installer.manual_wait_decision(request, original, "stopped")
        saved = {**original, "revision": 2, "phase": "installer-retiring",
                 "metadata": {"autonomousInstaller": binding, "autonomousManualStop": decision}}
        for row in (original, {**saved, "createdAt": "other-creation"}, {**saved, "operationId": "foreign"},
                    {**saved, "metadata": {**saved["metadata"], "autonomousManualStop": {**decision, "revision": 3}}},
                    {**saved, "metadata": {**saved["metadata"], "autonomousInstaller": {**binding, "workerPid": 99}}}):
            with self.subTest(row=row):
                owner = Mock(side_effect=RuntimeError("missing acknowledgement"))
                with self.assertRaisesRegex(RuntimeError, "could not be confirmed"):
                    installer.manual_wait_checkpoint(owner, lambda: row, "manual-stop-complete", {"decision": decision},
                        operation_id=request["operationId"], binding=binding, original=original)
                owner.assert_called_once_with("manual-stop-complete", {"decision": decision})

    def test_manual_wait_console_checks_worker_and_rereads_after_exit(self):
        for scenario, liveness in (("dead-before-open", []), ("dead-before-prompt", [False, True]),
                                   ("dead-after-input", [False, False, True]), ("orphan", [False, True]),
                                   ("foreign-worker", [False])):
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as temp:
                root, cache = Path(temp)/"hub", Path(temp)/"cache"
                cache.mkdir()
                operation_id = "same-original"
                request = dict(operationId=operation_id, runtimeRoot=str(root))
                installer._write_record(cache/"request.json", request)
                worker = dict(pid=42, created="birth", image="worker.exe")
                binding = dict(legacyManualStop=True, mode="wait", workerPid=worker["pid"],
                    storageScope=dict(worker=worker if scenario != "foreign-worker" else {**worker, "created": "old"},
                                      requestSha256=installer.file_hash(cache/"request.json")))
                running = dict(operationId=operation_id, status="running", phase=installer.MANUAL_STOP_PHASE,
                    streamId="agent-hub-installer", revision=1, createdAt="creation",
                    metadata=dict(autonomousInstaller=binding))
                failed = dict(**{**running, "status": "failed", "phase": "installer-wait-refused", "revision": 2},
                              outcome="wait-refused")
                retained = running if scenario == "orphan" else failed
                reads = [retained] if not liveness else [running, retained]
                out, err = io.StringIO(), io.StringIO()
                stdin = Mock()
                stdin.readline.return_value = "\n"
                error = RuntimeError("exited") if not liveness else None
                with patch.object(installer, "read_update_original", side_effect=reads) as read, \
                        patch.object(installer, "open_live_identity", side_effect=error, return_value=77), \
                        patch.object(installer, "process_exited", side_effect=liveness), \
                        patch.object(sys, "stdin", stdin), redirect_stdout(out), redirect_stderr(err):
                    installer.follow_wait_console(root, cache, request, worker)
                result = json.loads(out.getvalue())
                self.assertEqual(result["operationId"], operation_id)
                self.assertEqual(read.call_args.kwargs, {"timeout": 2})
                self.assertEqual(stdin.readline.call_count, int(scenario == "dead-after-input"))
                self.assertEqual(bool(err.getvalue()), scenario == "dead-after-input")
                self.assertFalse((cache/"manual-stop-decision.json").exists())
                if scenario == "orphan":
                    self.assertEqual((result["state"], result["phase"]), ("unknown", installer.MANUAL_STOP_PHASE))
                else:
                    self.assertEqual((result["status"], result["phase"]), ("failed", "installer-wait-refused"))

    def test_manual_wait_console_distinguishes_enter_cancel_and_unavailable_input(self):
        for answer, expected in (("", "input-unavailable"), (None, "input-unavailable"),
                                 (OSError("bad handle"), "input-unavailable"),
                                 (ValueError("closed stream"), "input-unavailable"),
                                 ("cancel\n", "cancel"), ("\n", "stopped"), ("\r\n", "stopped")):
            with self.subTest(answer=answer), tempfile.TemporaryDirectory() as temp:
                root = cache = Path(temp)
                request = dict(operationId="same-original", runtimeRoot=str(root))
                installer._write_record(cache/"request.json", request)
                worker = dict(pid=42, created="birth", image="worker.exe")
                binding = dict(legacyManualStop=True, mode="wait", workerPid=worker["pid"],
                    storageScope=dict(worker=worker, requestSha256=installer.file_hash(cache/"request.json")))
                original = dict(operationId=request["operationId"], status="running",
                    phase=installer.MANUAL_STOP_PHASE, streamId="agent-hub-installer", revision=1,
                    metadata=dict(autonomousInstaller=binding))
                stdin = None if answer is None else Mock()
                if isinstance(answer, Exception):
                    stdin.readline.side_effect = answer
                elif stdin is not None:
                    stdin.readline.return_value = answer
                with patch.object(installer, "read_update_original", return_value=original), \
                        patch.object(installer, "open_live_identity", return_value=77), \
                        patch.object(installer, "process_exited", side_effect=[False, False, False, True]), \
                        patch.object(installer.time, "sleep"), patch.object(sys, "stdin", stdin), \
                        redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                    installer.follow_wait_console(root, cache, request, worker)
                expected_record = installer.manual_wait_decision(request, original, expected)
                self.assertEqual(installer._read_record(cache/"manual-stop-decision.json"), expected_record)

                inspect = Mock()
                def wait_for_stop():
                    return installer.wait_for_user_stop(root, cache, request, original,
                        "console", ["host", "node"], exited=lambda _: True, inspect=inspect)

                if expected == "stopped":
                    self.assertEqual(wait_for_stop(), dict(revision=1, decision=expected_record))
                    inspect.assert_called_once_with()
                else:
                    error = ("interactive Windows terminal.*press Enter" if expected == "input-unavailable"
                             else "operator cancelled")
                    with self.assertRaisesRegex(RuntimeError, error):
                        wait_for_stop()
                    inspect.assert_not_called()

    def test_wait_treats_missing_or_closed_stdin_as_noninteractive(self):
        stream = io.StringIO()
        stream.close()
        for stdin in (None, stream, io.StringIO()):
            with self.subTest(stdin=stdin), patch.object(sys, "stdin", stdin):
                self.assertFalse(installer.has_interactive_input())
                with self.assertRaisesRegex(ValueError, "Choose --mode"):
                    installer.choose_install_mode(None)
                self.assertEqual(installer.choose_install_mode("wait"), "wait")

    def test_legacy_wait_requires_exact_confirmation_and_all_owned_exits(self):
        request = dict(operationId="same-original")
        original = dict(revision=3, metadata={
            "autonomousInstaller": {"storageScope": {"requestSha256": "a"*64}}})
        confirm = installer.manual_wait_decision(request, original, "stopped")
        for scenario, decision, alive, error in (
            ("foreign revision", {**confirm, "revision": 4}, set(), "differs from the original"),
            ("foreign request", {**confirm, "requestSha256": "b"*64}, set(), "differs from the original"),
            ("old Host alive", confirm, {"host"}, "still running"),
            ("old Node alive", confirm, {"node"}, "still running"),
            ("operator cancelled", {**confirm, "decision": "cancel"}, set(), "operator cancelled"),
            ("console gone", None, set(), "console closed"),
            ("foreign writer", confirm, set(), "foreign writer"),
            ("stopped", confirm, set(), None),
        ):
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as temp:
                cache = Path(temp)
                checks = []
                if decision is not None:
                    installer._write_record(cache/"manual-stop-decision.json", decision)

                def inspect():
                    checks.append("assert-stopped")
                    if scenario == "foreign writer":
                        raise RuntimeError("foreign writer")

                def wait_for_stop():
                    return installer.wait_for_user_stop(cache, cache, request, original,
                        "console", ["host", "node"], exited=lambda handle: handle not in alive,
                        delay=lambda _: self.fail("unexpected retry"), inspect=inspect)

                if error:
                    with self.assertRaisesRegex(RuntimeError, error):
                        wait_for_stop()
                else:
                    self.assertEqual(wait_for_stop(), dict(revision=3, decision=confirm))
                self.assertEqual(checks, ["assert-stopped"] if scenario in ("foreign writer", "stopped") else [])

    @unittest.skipUnless(shutil.which('node'), 'Real authenticated IPC/SQLite/native old-layout fixture')
    def test_unfenced_runtime_refuses_wait_before_creating_an_original(self):
        self._wait_original_authenticated_drain_then_native_stop(atomic_wait=False)

    @unittest.skipUnless(shutil.which('node'), 'Windows junction fixture')
    def test_open_wait_claims_idle_on_the_authenticated_runtime_before_native_stop(self):
        self._wait_original_authenticated_drain_then_native_stop(atomic_wait=True)

    def _wait_original_authenticated_drain_then_native_stop(self, *, atomic_wait):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp); root=base/'old-hub'; (root/'data').mkdir(parents=True)
            (root/'data/history-marker').write_text('retained history and input',encoding='utf-8')
            (root/'config.json').write_text(json.dumps(dict(dataDir='data')),encoding='utf-8')
            alias=base/'old-hub-alias'
            source=SOURCE.parents[1]; package=base/'package'; package.mkdir()
            junction="require('fs').symlinkSync(process.argv[1],process.argv[2],'junction')"
            for target, link in [(source,package/'runtime'),(root,alias)]:
                subprocess.run(['node','-e',junction,str(target),str(link)],
                               check=True,capture_output=True,creationflags=0x08000000)
            imports={name:(source/name).as_uri() for name in [
                'src/infrastructure/process/desktop-control.mjs','src/infrastructure/persistence/maintenance-operation-store.mjs',
                'src/application/installer-cutover.mjs','src/application/run-coordinator.mjs',
                'src/application/stream-maintenance-registry.mjs','src/application/stream-context-maintenance-service.mjs']}
            code="""import fs from 'node:fs';
const root=process.argv[2]; const urls=JSON.parse(process.argv[3]);
const guarded=JSON.parse(process.argv[4]);
const {DesktopControlServer}=await import(urls['src/infrastructure/process/desktop-control.mjs']);
const {MaintenanceOperationStore}=await import(urls['src/infrastructure/persistence/maintenance-operation-store.mjs']);
const {claimInstallerWaitCutover,installerAdmissionClosed,installerCutoverOperation,installerCutoverSnapshot}=await import(urls['src/application/installer-cutover.mjs']);
const {RunCoordinator}=await import(urls['src/application/run-coordinator.mjs']);
const {StreamMaintenanceRegistry}=await import(urls['src/application/stream-maintenance-registry.mjs']);
const {StreamContextMaintenanceService}=await import(urls['src/application/stream-context-maintenance-service.mjs']);
const store=new MaintenanceOperationStore({dataDir:root+'/data'});
store.create({operationId:'fixture-schema',kind:'restart',streamId:'fixture',threadId:'fixture',status:'succeeded'});
const run={id:'actual-current',provider:'codex',threadId:'original-thread',turnId:'original-turn',status:'running'};
let launches=0, maintenanceCalls=0, finishMaintenance;
const registry=new StreamMaintenanceRegistry({installerAdmissionClosed:guarded ?
 ()=>installerAdmissionClosed(installerCutoverOperation(store,root+'/data')) : null});
const maintenance=new StreamContextMaintenanceService({registry,provider:{
 start(){throw Error('wrong provider start');},
 startManual:async()=>{maintenanceCalls++;return {accepted:true,compactionId:'manual'};},
 rotate:async()=>{maintenanceCalls++;throw Error('late rotation escaped');},
 rotateCompacted(){throw Error('late rotation escaped');},
 compactions:{waitForSettlement:()=>new Promise(resolve=>{finishMaintenance=resolve;})},
 },latestContextUsage:()=>null,deferredInputs:{values:()=>[]}});
const coordinator=new RunCoordinator({taskRuns:{forTask:()=>run},providers:{call:async()=>{run.status='completed';}},
 externalActivity:async()=>({state:'inactive'}),repositoryConflict:async()=>null,
 beginRun:async()=>{launches++;throw Error('new provider execution');},rollbackAdmission:async()=>{},launchTurn:async()=>{launches++;},
 isRuntimeStopping:()=>installerAdmissionClosed(installerCutoverOperation(store,root+'/data')),
 deferInput:async()=>({id:'same-queued',item:{id:'same-queued'}})});
const observe=()=>({live:true,ready:true,process:{pid:process.pid,instanceId:'fixture-native',releaseId:'legacy'},
 installerCutover:installerCutoverSnapshot({operation:installerCutoverOperation(store,root+'/data'),runs:[run],
 pendingAdmission:coordinator.hasPendingAdmission(()=>true),maintenanceCount:registry.activeCount(),
 maintenanceAdmissionProtected:registry.installerAdmissionProtected}),launches,maintenanceCalls});
const server=new DesktopControlServer({runtimeRoot:root,protectSecret:async()=>{},handler:async request=>{
 if(request.action==='fixture-complete'){
   if(run.status==='running')await coordinator.completeManaged(run,{});
   else finishMaintenance({status:'cancelled'});
   return {completed:true};
 }
 if(request.action==='fixture-compact')return maintenance.compact(run);
 if(request.action==='fixture-late-maintenance'){
   const settled=await Promise.allSettled([maintenance.compact(run),maintenance.rotate(run)]);
   return settled.map(result=>result.status==='rejected' ? result.reason.message : 'escaped');
 }
 if(request.action==='fixture-input')return coordinator.submitClientInput({input:'retained input',target:run,clientUserMessageId:'same-input'});
 if(request.action==='runtime-health')return observe();
 if(request.action==='installer-wait-cutover' && request.context.source==='desktop-control')
   return claimInstallerWaitCutover({store,dataDir:root+'/data',observe,isStopping:()=>false},request.params);
 throw Error('fixture action');
}});
await server.start();fs.writeFileSync(root+'/fixture-ready','ready');
"""
            entry=root/'bot.mjs'; entry.write_text(code,encoding='utf-8')
            child=subprocess.Popen(['node',str(alias/entry.name),str(alias),json.dumps(imports),json.dumps(atomic_wait)],stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,encoding='utf-8',creationflags=0x08000000)
            try:
                deadline=time.monotonic()+10
                while not (root/'fixture-ready').exists():
                    if child.poll() is not None: self.fail(child.communicate()[1])
                    if time.monotonic()>deadline:self.fail('Fixture IPC startup timeout')
                    time.sleep(.02)
                owner=base/'owner.mjs'; owner.write_text(installer.OWNER_MODULE,encoding='utf-8')
                value=base/'value.json'
                def call(action,payload=None):
                    args=['node',str(owner),str(package),str(root),'same-install',action]
                    if payload is not None:
                        value.write_text(json.dumps(payload),encoding='utf-8'); args.append(str(value))
                    result=subprocess.run(args,capture_output=True,encoding='utf-8',timeout=10,creationflags=0x08000000)
                    self.assertEqual(result.returncode,0,result.stderr); return json.loads(result.stdout)
                initial=call('wait-probe'); self.assertEqual(initial['process']['pid'],child.pid)
                observed_process=next(row for row in installer.process_snapshot() if row['ProcessId']==child.pid)
                _,admission_root=installer.previous_runtime_roots(root,'legacy',installer.node_entrypoint(observed_process))
                self.assertEqual(admission_root,alias)
                manifest=root/'releases/legacy/runtime-manifest.json'
                manifest.parent.mkdir(parents=True)
                installer._write_record(manifest,dict(releaseVersion='test-predecessor'))
                previous=dict(releaseId='legacy',manifestSha256=installer.file_hash(manifest))
                if not atomic_wait:
                    with self.assertRaisesRegex(RuntimeError,'maintenance admission is unproved'):
                        installer.select_wait_admission_protocol(initial,root,previous)
                    self.assertIsNone(installer.read_update_original(root,'same-install'))
                    self.assertIsNone(child.poll())
                    return
                self.assertEqual(installer.select_wait_admission_protocol(initial,root,previous),2)
                binding=dict(runtimeRoot=str(admission_root),physicalRuntimeRoot=str(root),mode='wait',
                    waitAdmissionProtocol=2,maintenanceAdmissionProtocol=1,nativeStopFence=1,workerPid=os.getpid())
                original=call('create',binding)
                self.assertEqual(original['phase'],'installer-waiting')
                def control(action):
                    script='import{callDesktopControl}from '+json.dumps(imports['src/infrastructure/process/desktop-control.mjs'])+";console.log(JSON.stringify(await callDesktopControl(process.argv[1],{},{runtimeRoot:process.argv[2]})));"
                    result=subprocess.run(['node','--input-type=module','-e',script,action,str(root)],
                        capture_output=True,encoding='utf-8',timeout=10,creationflags=0x08000000)
                    self.assertEqual(result.returncode,0,result.stderr); return json.loads(result.stdout)
                states=[]
                close=lambda:call('wait-close',dict(process=initial['process'],oldProcesses=[{},dict(pid=child.pid)]))
                self.assertTrue(control('fixture-compact')['accepted'])
                busy=close()['installerCutover']
                self.assertEqual(busy['activeCount'],2)
                self.assertFalse(busy['admissionClosed'])
                settled=installer.wait_for_current_turns(lambda:call('wait-probe'),'same-install',initial['process'],
                    record=states.append,delay=lambda _:control('fixture-complete'),claim=close)
                self.assertEqual([s['activeCount'] for s in states],[2,1,0,0])
                self.assertIsNone(child.poll())
                self.assertEqual(call('wait-probe')['launches'],0)
                self.assertEqual(close()['installerCutover']['revision'],settled['revision'])
                self.assertTrue(control('fixture-input')['queued'])
                # This command arrives after the authenticated zero snapshot
                # has been taken, before the actual retirement CAS.
                blocked=control('fixture-late-maintenance')
                self.assertEqual(blocked,["Agent Hub обновляется. Повтори после перезапуска."]*2)
                health=call('wait-probe')
                self.assertEqual(health['maintenanceCalls'],1)
                self.assertEqual(health['installerCutover']['activeCount'],0)
                self.assertEqual(health['installerCutover']['revision'],settled['revision'])
                def observe_retirement():
                    self.assertEqual(call("native-stop-begin")["phase"], "installer-retiring")
                    self.assertTrue(call("wait-probe")["installerCutover"]["admissionClosed"])
                stopped=installer.stop_selected(root,before_effect=observe_retirement); child.wait(timeout=10)
                self.assertIn(child.pid,[p['pid'] for p in stopped])
                self.assertEqual((root/'data/history-marker').read_text(encoding='utf-8'),'retained history and input')
            finally:
                if child.poll() is None:child.kill(); child.wait(timeout=10)
                child.stdout.close(); child.stderr.close()

    @unittest.skipUnless(shutil.which('node'), 'Windows junction fixture')
    def test_wait_rechecks_after_timeout_without_forcing_a_stop(self):
        process = dict(pid=101, instanceId="old", releaseId="previous")
        def health(closed):
            return dict(live=True, ready=True, process=process, installerCutover=dict(
                protocol=1, waitAdmissionProtocol=2, maintenanceAdmissionProtocol=1, operationId="same", revision=2 if closed else 1, mode="wait",
                admissionClosed=closed, activeCount=0, unknownCount=0, pendingAdmission=False))
        probe = Mock(side_effect=[None, health(False), health(True)])
        claim = Mock(return_value=None)
        delay = Mock()
        settled = installer.wait_for_current_turns(probe, "same", process, claim=claim, delay=delay)
        self.assertTrue(settled["admissionClosed"])
        self.assertEqual(probe.call_count, 3)
        claim.assert_called_once_with()
        self.assertEqual(delay.call_count, 2)

    def test_previous_runtime_launch_and_admission_use_their_own_lexical_roots(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp); root=base/'hub'; foreign=base/'foreign'
            release=root/'releases/revision'; release.mkdir(parents=True)
            (root/'data').mkdir(); foreign.mkdir()
            (release/'agent-hub-main.mjs').write_text('',encoding='utf-8')
            (root/'config.json').write_text('{}',encoding='utf-8')
            alias=base/'alias'
            subprocess.run(['node','-e',"require('fs').symlinkSync(process.argv[1],process.argv[2],'junction')",
                           str(root),str(alias)],check=True,capture_output=True,creationflags=0x08000000)
            entry=alias/'releases/revision/agent-hub-main.mjs'
            self.assertEqual(installer.previous_runtime_roots(root,'revision',entry),(alias,alias))
            (root/'config.json').write_text(json.dumps(dict(dataDir=str(root/'data'))),encoding='utf-8')
            self.assertEqual(installer.previous_runtime_roots(root,'revision',entry),(alias,root))
            (root/'config.json').write_text(json.dumps(dict(dataDir=str(foreign))),encoding='utf-8')
            with self.assertRaisesRegex(RuntimeError,'data root has different physical ownership'):
                installer.previous_runtime_roots(root,'revision',entry)
            with self.assertRaisesRegex(RuntimeError,'different physical ownership'):
                installer.previous_runtime_roots(root,'revision',foreign/'bot.mjs')

    @unittest.skipUnless(shutil.which('node'), 'Real SQLite owner contention fixture')
    def test_ready_checkpoint_waits_for_real_writer_without_replaying_launch_and_keeps_cas(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp); root=base/'hub'; (root/'data').mkdir(parents=True)
            runtime=base/'package/runtime'
            def module(name,body):
                file=runtime/name; file.parent.mkdir(parents=True,exist_ok=True); file.write_text(body,encoding='utf-8')
            actual=(SOURCE.parents[1]/'src/infrastructure/persistence/maintenance-operation-store.mjs').as_uri()
            module('src/infrastructure/persistence/maintenance-operation-store.mjs',
                'export {MaintenanceOperationStore} from '+json.dumps(actual)+';')
            module('src/runtime/publication-readiness.mjs',"export async function waitForRuntimeReplacement(){}")
            module('src/infrastructure/process/process-liveness.mjs',"export const processIsAlive=()=>true;")
            module('src/infrastructure/process/desktop-control.mjs',
                "export async function callDesktopControl(){return {live:true,ready:true,process:{releaseId:'new',pid:123},capabilities:[{name:'mini_app',state:'disabled'}]}}")
            owner=base/'owner.mjs'; owner.write_text(installer.OWNER_MODULE,encoding='utf-8')
            assertion=base/'assert.py'; assertion.write_text(
                "import pathlib,sys,time\np=pathlib.Path(sys.argv[2]); (p/'verified').write_text('verified')\n"
                "with (p/'assertions').open('a') as f:f.write('one\\n')\n"
                "end=time.monotonic()+10\nwhile not (p/'locked').exists():\n"
                " if time.monotonic()>end:raise TimeoutError('No fixture writer')\n time.sleep(.01)\n",encoding='utf-8')
            (root/'data/bot.lock').write_text('{"pid":123}',encoding='utf-8')
            value=base/'input.json'; value.write_text(json.dumps(dict(releaseId='new',hostPid=456,hostCreated='789',
                python=sys.executable,installer=str(assertion))),encoding='utf-8')
            create="import{MaintenanceOperationStore}from "+json.dumps(actual)+";const s=new MaintenanceOperationStore({dataDir:process.argv[1]});console.log(JSON.stringify(s.create({operationId:process.argv[2],kind:'restart',streamId:'agent-hub-installer',threadId:process.argv[3],status:'running',phase:'installer-backed-up'})));"
            for changed in [False,True]:
                with self.subTest(casChanged=changed):
                    ident='ready-cas' if changed else 'ready-original'
                    initial=subprocess.run(['node','--input-type=module','-e',create,str(root/'data'),ident,str(root)],
                        capture_output=True,encoding='utf-8',check=True,creationflags=0x08000000)
                    original=json.loads(initial.stdout)
                    for name in ['verified','locked','assertions']:(root/name).unlink(missing_ok=True)
                    process=subprocess.Popen(['node',str(owner),str(base/'package'),str(root),ident,'ready',str(value)],
                        stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,encoding='utf-8',creationflags=0x08000000)
                    try:
                        deadline=time.monotonic()+10
                        while not (root/'verified').exists():
                            if process.poll() is not None or time.monotonic()>deadline:
                                out,err=process.communicate(timeout=3); self.fail(out+err)
                            time.sleep(.01)
                        with closing(sqlite3.connect(root/'data/runtime.sqlite',timeout=0)) as writer:
                            writer.execute('BEGIN IMMEDIATE')
                            if changed:
                                altered={**original,'revision':original['revision']+1,'phase':'foreign-progress'}
                                writer.execute('UPDATE maintenance_operations SET revision=?,operation_json=? WHERE operation_id=?',
                                    (altered['revision'],json.dumps(altered),ident))
                            (root/'locked').touch()
                            time.sleep(.35 if changed else 2.25)
                            if process.poll() is not None:
                                out,err=process.communicate(timeout=3)
                                self.fail('Owner did not await the SAME contended persistence: '+out+err)
                            writer.commit()
                        out,err=process.communicate(timeout=10)
                        with closing(sqlite3.connect(root/'data/runtime.sqlite')) as db:
                            current=json.loads(db.execute('SELECT operation_json FROM maintenance_operations WHERE operation_id=?',(ident,)).fetchone()[0])
                        self.assertEqual((root/'assertions').read_text().splitlines(),['one'])
                        if changed:
                            self.assertNotEqual(process.returncode,0); self.assertEqual(current,altered)
                            self.assertIn('Original Ready checkpoint refused',err)
                        else:
                            self.assertEqual(process.returncode,0,err); self.assertEqual(current['status'],'succeeded')
                            self.assertEqual(current['operationId'],ident); self.assertEqual(current['revision'],original['revision']+1)
                        records=[json.loads(line) for line in (base/'stop-timing.jsonl').read_text().splitlines()]
                        self.assertTrue(any(row['operationId']==ident and row['stage']=='owner-ready-persistence'
                                            and row['retries']>0 for row in records))
                    finally:
                        if process.poll() is None:process.kill(); process.wait(timeout=5)
                        process.stdout.close(); process.stderr.close()

    @unittest.skipUnless(shutil.which('node'), 'Node SQLite process fixture')
    def test_owner_applies_stopped_runtime_without_a_backup_and_keeps_sqlite(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp); root=base/'Hub'; (root/'data').mkdir(parents=True)
            cache=base/'owned'; cache.mkdir()
            config=root/'config.json'
            config.write_text('{"marker":"durable-user-data"}',encoding='utf-8')
            database=root/'data/sample.sqlite'
            with closing(sqlite3.connect(database)) as db:
                db.execute('CREATE TABLE sample(value)'); db.execute('INSERT INTO sample VALUES(71)'); db.commit()
            original=database.stat()
            pkg=base/'library'; pkg.mkdir()
            subprocess.run([shutil.which('node'),'-e',"require('fs').symlinkSync(process.argv[1],process.argv[2],'junction')",
                str(SOURCE.parents[1]),str(pkg/'runtime')],check=True,capture_output=True,creationflags=0x08000000)
            owner=cache/'installer-owner.mjs'; owner.write_text(installer.OWNER_MODULE,encoding='utf-8')
            def run(action, value=None):
                args=[shutil.which('node'),str(owner),str(pkg),str(root),'original',action]
                if value is not None:
                    input_file=cache/('input-'+action+'.json')
                    installer._write_record(input_file,value)
                    args.append(str(input_file))
                return subprocess.run(args,capture_output=True,encoding='utf-8',timeout=30,creationflags=0x08000000)

            binding=dict(runtimeRoot=str(root),releaseId='new',workerPid=os.getpid(),installerSha256='b'*64,
                         archiveSha256='a'*64,packageManifestSha256='c'*64)
            for action,value in [('create',binding),('force-begin',None),('apply-begin',None)]:
                result=run(action,value)
                self.assertEqual(result.returncode,0,result.stderr)
            receipt=installer.read_update_original(root,'original')
            self.assertEqual(receipt['phase'],'installer-applying')
            self.assertNotIn('autonomousBackup',receipt['metadata'])
            self.assertFalse((cache/'backup').exists())
            self.assertNotEqual(run('backup').returncode,0)
            self.assertEqual(installer.read_update_original(root,'original'),receipt)
            self.assertEqual((database.stat().st_dev,database.stat().st_ino),(original.st_dev,original.st_ino))
            with closing(sqlite3.connect(database)) as db:
                self.assertEqual(db.execute('SELECT value FROM sample').fetchall(),[(71,)])
            self.assertEqual(json.loads(config.read_text(encoding='utf-8')),{"marker":"durable-user-data"})

    def test_flat_continuation_avoids_real_sqlite_backup_path_failure(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp); root=base/'hub'; root.mkdir()
            flat=installer.continuation_cache(base,root,'same-original','a'*64)
            self.assertEqual(flat.parent,base)
            self.assertEqual(flat,installer.continuation_cache(base,root,'same-original','a'*64))
            self.assertNotEqual(flat,installer.continuation_cache(base,root,'another-original','a'*64))
            self.assertNotEqual(flat,installer.continuation_cache(base,root,'same-original','b'*64))
            filename='journal.sqlite.before-release-status-repair-1786625258183'
            old=base/('x'*(252-len(str(base))-len('/backup/data/'+filename)-1))/'backup'
            flat=flat/'backup'; old.parent.mkdir(); flat.parent.mkdir()
            code="""
import {DatabaseSync} from 'node:sqlite';import fs from 'node:fs/promises';import path from 'node:path';
import {pathToFileURL} from 'node:url';
const [modulePath,root,old,flat,name]=process.argv.slice(1);
const {backupStoppedRuntime}=await import(pathToFileURL(modulePath).href);
await fs.mkdir(path.join(root,'data'));await fs.writeFile(path.join(root,'config.json'),'{}');
const db=new DatabaseSync(path.join(root,'data',name));db.exec('CREATE TABLE data(value);INSERT INTO data VALUES(42)');db.close();
let refused=false;
try{await backupStoppedRuntime({runtimeRoot:root,destination:old,assertStopped:async()=>{}})}
catch(error){if(error.code!=='ERR_SQLITE_ERROR')throw error;refused=true}
if(!refused)throw Error('Expected actual historical path-length counterexample');
const proof=await backupStoppedRuntime({runtimeRoot:root,destination:flat,assertStopped:async()=>{}});
const saved=new DatabaseSync(path.join(flat,'data',name),{readOnly:true});
if(saved.prepare('SELECT value FROM data').get().value!==42)throw Error('Backup content lost');saved.close();
if(proof.files.find(item=>item.path===path.join('data',name)).integrity!=='ok')throw Error('Missing integrity proof');
console.log(JSON.stringify({oldTargetLength:path.join(old,'data',name).length,flatTargetLength:path.join(flat,'data',name).length,passed:true}));
"""
            result=subprocess.run([shutil.which('node'),'--input-type=module','-e',code,
                str(SOURCE.parents[1]/'src/infrastructure/persistence/runtime-maintenance-backup.mjs'),str(root),str(old),str(flat),filename],
                capture_output=True,encoding='utf-8',creationflags=0x08000000,timeout=30)
            self.assertEqual(result.returncode,0,result.stderr)
            proof=json.loads(result.stdout); self.assertEqual(proof['oldTargetLength'],252)
            self.assertLess(proof['flatTargetLength'],252); self.assertTrue(proof['passed'])

    def test_real_job_close_signals_original_handles_and_live_access_denied_refuses(self):
        c,w,k=installer.native_api()
        k.CreateJobObjectW.argtypes=[c.c_void_p,w.LPCWSTR]; k.CreateJobObjectW.restype=w.HANDLE
        k.AssignProcessToJobObject.argtypes=[w.HANDLE,w.HANDLE]
        k.SetInformationJobObject.argtypes=[w.HANDLE,c.c_int,c.c_void_p,w.DWORD]
        class Basic(c.Structure):
            _fields_=[('processTime',c.c_longlong),('jobTime',c.c_longlong),('flags',w.DWORD),
                ('minimum',c.c_size_t),('maximum',c.c_size_t),('active',w.DWORD),('affinity',c.c_size_t),
                ('priority',w.DWORD),('scheduling',w.DWORD)]
        class Limits(c.Structure):
            _fields_=[('basic',Basic),('io',c.c_ulonglong*6),('processMemory',c.c_size_t),
                ('jobMemory',c.c_size_t),('peakProcess',c.c_size_t),('peakJob',c.c_size_t)]
        job=k.CreateJobObjectW(None,None); limits=Limits(); limits.basic.flags=0x2000
        self.assertTrue(job)
        self.assertTrue(k.SetInformationJobObject(job,9,c.byref(limits),c.sizeof(limits)))
        children=[]; identities=[]
        try:
            for _ in range(2):
                process=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)'],creationflags=0x08000000)
                children.append(process)
                self.assertTrue(k.AssignProcessToJobObject(job,int(process._handle)))
                identities.append(installer.process_identity(int(process._handle)))
            # The handle is live at admission, but closing the real Job between
            # identity read and TerminateProcess signals it before termination.
            original_identity=installer.process_identity
            def raced_identity(handle):
                nonlocal job
                identity=original_identity(handle)
                k.CloseHandle(job); job=None
                self.assertEqual(k.WaitForSingleObject(handle,10000),0)
                return identity
            with patch.object(installer,'process_identity',side_effect=raced_identity):
                result=installer.terminate_retained(children[0].pid,int(children[0]._handle),identities[0])
            self.assertTrue(result['alreadyExited'])
            for process,identity in zip(children,identities):
                self.assertEqual(k.WaitForSingleObject(int(process._handle),10000),0)
                self.assertFalse(k.TerminateProcess(int(process._handle),1))
                self.assertEqual(c.get_last_error(),5)
                result=installer.terminate_retained(process.pid,int(process._handle),identity)
                self.assertTrue(result['alreadyExited'])
                process.wait(timeout=10)
        finally:
            if job: k.CloseHandle(job)
            for process in children:
                if process.poll() is None: process.kill(); process.wait()
        live=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)'],creationflags=0x08000000)
        handle=k.OpenProcess(0x1000|0x100000,False,live.pid)
        try:
            self.assertTrue(handle)
            with self.assertRaises(PermissionError) as refused:
                installer.terminate_retained(live.pid,handle,installer.process_identity(handle))
            self.assertEqual(refused.exception.winerror,5)
            self.assertIsNone(live.poll())
        finally:
            k.CloseHandle(handle); live.kill(); live.wait()

    def test_batch_capture_137_descendants_and_budget_before_first_kill(self):
        c,w,_=installer.native_api(); root=Path(tempfile.gettempdir())/'selected-batch'
        # Windows can reuse the Host's former parent's PID for its own child.
        parent=dict(ProcessId=101,ParentProcessId=102,ExecutablePath=str(root/'AgentHub.RuntimeHost.exe'),Created='20000',CommandLine='host')
        rows=[parent]+[dict(ProcessId=pid,ParentProcessId=101,ExecutablePath=sys.executable,
                Created=str(30000+pid),CommandLine='python worker') for pid in range(102,239)]
        class Kernel:
            def __init__(self): self.live={r['ProcessId'] for r in rows}; self.killed=[]
            def OpenProcess(self,a,b,pid): return pid
            def CloseHandle(self,h): return True
            def WaitForSingleObject(self,h,t): return 258 if h in self.live else 0
            def TerminateProcess(self,h,code): self.live.remove(h); self.killed.append(h); return True
        def identity(pid):
            row=next(r for r in rows if r['ProcessId']==pid)
            return dict(created=row['Created'],image=str(Path(row['ExecutablePath']).resolve()))
        kernel=Kernel(); calls=[]; clock=[0.0]; timings=[]
        def snapshot():
            calls.append(True)
            return [r for r in rows if r['ProcessId'] in kernel.live]
        with patch.object(installer.os, "getpid", return_value=100), patch.object(installer,'native_api',return_value=(c,w,kernel)),patch.object(installer,'process_identity',side_effect=identity),patch.object(installer,'process_birth',side_effect=lambda pid:identity(pid)['created']),patch.object(installer,'process_parent',side_effect=lambda pid:next(r['ParentProcessId'] for r in rows if r['ProcessId']==pid)),patch.object(installer,'process_snapshot',side_effect=snapshot):
            result=installer.stop_selected(root,trace=timings.append)
        self.assertEqual(len(result),138); self.assertEqual(len(calls),3)
        self.assertEqual(kernel.killed[-1],101)
        self.assertIn(102,kernel.killed[:-1])
        self.assertEqual(timings[-1]['snapshotCalls'],3)
        kernel=Kernel(); calls=[]
        def slow_snapshot():
            calls.append(True)
            if len(calls)==2: clock[0]=46.0
            return rows
        with patch.object(installer.os, "getpid", return_value=100), patch.object(installer,'native_api',return_value=(c,w,kernel)),patch.object(installer,'process_identity',side_effect=identity),patch.object(installer,'process_birth',side_effect=lambda pid:identity(pid)['created']),patch.object(installer,'process_parent',return_value=101),patch.object(installer,'process_snapshot',side_effect=slow_snapshot),patch.object(installer.time,'monotonic',side_effect=lambda:clock[0]):
            with self.assertRaisesRegex(RuntimeError,'did not converge'):
                installer.stop_selected(root,trace=timings.append)
        self.assertEqual(kernel.killed,[])
        self.assertEqual(timings[-1]['outcome'],'failed')

    def test_displaced_panel_with_separately_installed_host(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            displaced = root/".stable-runtime-replaced-fcc410be-8293-41ad-96d2-dc79b328d678.exe"
            displaced.write_bytes(b"launcher from a different installed release")
            panel = root/"releases"/"older-panel"
            entry = panel/installer.PANEL_NODE_ENTRY
            entry.parent.mkdir(parents=True)
            entry.write_bytes(b"independent panel")
            host = root/"releases"/"installed-launcher"
            host.mkdir()
            host_record = {"path": "AgentHub.RuntimeHost.exe", "sha256": installer.file_hash(displaced)}
            host_manifest = host/"runtime-manifest.json"
            host_manifest.write_text(json.dumps({"releaseId": host.name, "files": [host_record]})
                                     + " "*installer.MAX_METADATA_BYTES, encoding="utf-8")
            (panel/"runtime-manifest.json").write_text(json.dumps({"releaseId": panel.name, "files": [
                {"path": host_record["path"], "sha256": "0"*64},
                {"path": installer.PANEL_NODE_ENTRY.as_posix(), "sha256": installer.file_hash(entry)},
            ]}), encoding="utf-8")
            relative = entry.relative_to(root/"releases")
            self.assertFalse(installer.displaced_panel_image_matches(root, displaced, relative))
            receipt = {"releaseId": host.name, "manifestSha256": installer.file_hash(host_manifest)}
            (root/"current.json").write_text(json.dumps({"runtimeRetention": {"version": 1, "retired": [receipt]}}), encoding="utf-8")
            self.assertTrue(installer.displaced_panel_image_matches(root, displaced, relative))
            host_manifest.write_bytes(host_manifest.read_bytes()+b" ")
            self.assertFalse(installer.displaced_panel_image_matches(root, displaced, relative))
            host_manifest.write_bytes(host_manifest.read_bytes()[:-1])
            entry.write_bytes(b"changed independent panel")
            self.assertFalse(installer.displaced_panel_image_matches(root, displaced, relative))

    def test_retirement_keeps_only_the_proved_independent_panel(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        host_image = root/"AgentHub.RuntimeHost.exe"
        node_image = root/"node.exe"
        panel_release = root/"releases"/"older-panel"
        panel_entry = panel_release/installer.PANEL_NODE_ENTRY
        panel_entry.parent.mkdir(parents=True)
        panel_entry.write_bytes(b"verified panel entry")
        displaced = root/".stable-runtime-replaced-fcc410be-8293-41ad-96d2-dc79b328d678.exe"
        displaced.write_bytes(b"verified displaced host")
        tampered = root/".stable-runtime-replaced-8ac55584-d182-4df2-9e2d-0953b9b48958.exe"
        tampered.write_bytes(b"wrong displaced host")
        (panel_release/"runtime-manifest.json").write_text(json.dumps({
            "releaseId": panel_release.name,
            "files": [
                {"path": host_image.name, "sha256": installer.file_hash(displaced)},
                {"path": installer.PANEL_NODE_ENTRY.as_posix(), "sha256": installer.file_hash(panel_entry)},
            ],
        }), encoding="utf-8")

        def row(pid, parent, image, *arguments):
            return dict(ProcessId=pid, ParentProcessId=parent, ExecutablePath=str(image),
                        Created=str(pid*100), CommandLine=subprocess.list2cmdline([str(image), *map(str, arguments)]))

        for scenario in ("panel", "displaced-image", "displaced-enumerated", "tampered-image",
                         "legacy-panel-switch", "second-hub", "extra-argument", "foreign-entry",
                         "missing-child", "lost-evidence", "unreadable-owner", "changed-birth", "wrong-parent",
                         "in-job", "separate-panel-job", "panel-in-hub-job", "unproved-hub-job",
                         "reused-selected-pid", "missing-panel-fresh", "missing-image-fresh",
                         "new-panel-child-fresh", "closed-panel-fresh", "closed-panel-stale-row",
                         "closed-panel-reused-pid"):
            with self.subTest(scenario=scenario):
                hub = row(101, 0, host_image)
                hub_node = row(102, 101, node_image, root/"agent-hub-main.mjs")
                args = ["--local-window"] if scenario == "legacy-panel-switch" else ["--local-window-web"]
                if scenario == "extra-argument":
                    args.append("--extra")
                observed_image = displaced if scenario == "displaced-enumerated" else host_image
                panel = row(103, 101, observed_image, *args)
                entry = root.parent/"foreign"/panel_entry.relative_to(root) if scenario == "foreign-entry" else panel_entry
                child = row(104, 103, node_image, entry)
                descendant = row(105, 104, Path(sys.executable), "panel-child")
                rows = {r["ProcessId"]: r for r in (hub, hub_node, panel, child, descendant)}
                if scenario == "second-hub":
                    rows[106] = row(106, 0, host_image)
                if scenario == "unreadable-owner":
                    panel["CommandLine"] = None
                if scenario == "missing-child":
                    del rows[104]
                expected = dict(pid=101, created=hub["Created"])
                if scenario == "reused-selected-pid":
                    expected = dict(pid=103, created="50")
                live = set(rows)
                killed, traces, effects = [], [], []
                snapshot_count = 0

                def snapshot():
                    nonlocal snapshot_count
                    snapshot_count += 1
                    if snapshot_count == 2:
                        if scenario.startswith("closed-panel"):
                            live.difference_update({103, 104, 105})
                        if scenario == "new-panel-child-fresh":
                            rows[107] = row(107, 103, node_image, entry)
                            live.remove(104)
                            live.add(107)
                    observed = {pid: rows[pid] for pid in live}
                    if scenario == "closed-panel-stale-row" and snapshot_count in (2, 3):
                        observed[103] = panel
                    if scenario == "closed-panel-reused-pid" and snapshot_count == 2:
                        observed[103] = dict(row(103, 0, host_image), Created="40000")
                    if snapshot_count > 1:
                        if scenario == "lost-evidence":
                            observed.pop(104, None)
                        elif scenario == "missing-panel-fresh":
                            observed.pop(103, None)
                        elif scenario == "missing-image-fresh":
                            observed[103] = dict(panel, ExecutablePath=None)
                    return list(observed.values())

                def identity(pid):
                    observed = rows[pid]
                    created = "13" if scenario == "changed-birth" and pid == 104 else observed["Created"]
                    image = observed["ExecutablePath"]
                    if pid == 103 and scenario in ("displaced-image", "displaced-enumerated", "tampered-image"):
                        image = str(tampered if scenario == "tampered-image" else displaced)
                    return dict(created=created, image=image)

                def terminate(handle, _code):
                    killed.append(handle)
                    live.remove(handle)
                    return True

                ctypes, wintypes, _ = installer.native_api()
                kernel = Mock()
                kernel.OpenProcess.side_effect = lambda _access, _inherit, pid: pid
                kernel.OpenJobObjectW.return_value = None if scenario == "unproved-hub-job" else 200
                kernel.WaitForSingleObject.side_effect = lambda handle, _timeout: 258 if handle in live else 0
                kernel.TerminateProcess.side_effect = terminate
                def outside(pid, job=None):
                    if job is not None:
                        return pid != 101 and (pid != 104 or scenario != "panel-in-hub-job")
                    return not ((pid == 103 and scenario == "in-job") or
                                (pid == 104 and scenario in ("separate-panel-job", "panel-in-hub-job", "unproved-hub-job")))
                with patch.object(installer, "native_api", return_value=(ctypes, wintypes, kernel)), \
                        patch.object(installer.os, "getpid", return_value=100), \
                        patch.object(installer, "process_snapshot", side_effect=snapshot), \
                        patch.object(installer, "process_identity", side_effect=identity), \
                        patch.object(installer, "process_birth", side_effect=lambda pid: identity(pid)["created"]), \
                        patch.object(installer, "process_parent", side_effect=lambda pid: (
                            101 if scenario == "wrong-parent" and pid == 104 else rows[pid]["ParentProcessId"])), \
                        patch.object(installer, "outside_jobs", side_effect=outside):
                    before_effect = lambda: effects.append(True)
                    if scenario in ("panel", "displaced-image", "displaced-enumerated", "separate-panel-job",
                                    "legacy-panel-switch", "closed-panel-fresh", "closed-panel-stale-row"):
                        retired = installer.stop_selected(root, expected_host=expected, trace=traces.append,
                                                          before_effect=before_effect)
                        self.assertEqual([item["pid"] for item in retired], [102, 101])
                        self.assertEqual(live, set() if scenario.startswith("closed-panel") else {103, 104, 105})
                        self.assertEqual(effects, [True])
                        self.assertEqual(installer.stop_selected(root, inspect_only=True), [])
                    else:
                        with self.assertRaises(installer.RetirementScopeChanged):
                            installer.stop_selected(root, expected_host=expected, trace=traces.append,
                                                    before_effect=before_effect)
                        self.assertEqual(killed, [])
                        self.assertEqual(effects, [])
                        self.assertFalse(traces[-1]["nativeStopAttempted"])

    def test_legacy_panel_handoff_requires_new_pin_and_joins_the_exact_displaced_owner(self):
        root = Path(tempfile.gettempdir()).resolve()/"panel-handoff"
        image = root/"AgentHub.RuntimeHost.exe"
        displaced = root/".stable-runtime-replaced-fcc410be-8293-41ad-96d2-dc79b328d678.exe"
        legacy_pin, new_pin = "legacy", "local-branch-new"
        entry = root/"releases"/legacy_pin/installer.PANEL_NODE_ENTRY
        node = root/"node.exe"
        def row(pid, parent, executable, argument):
            return dict(ProcessId=pid, ParentProcessId=parent, ExecutablePath=str(executable),
                        Created=str(pid*100), CommandLine=subprocess.list2cmdline([str(executable), str(argument)]))

        for scenario in ("moved-owner", "old-pin", "foreign-owner", "changed-node-birth"):
            with self.subTest(scenario=scenario):
                host_image = root.parent/"AgentHub.RuntimeHost.exe" if scenario == "foreign-owner" else image
                host, child = row(103, 1, host_image, "--local-window-web"), row(104, 103, node, entry)
                rows = {103: host, 104: child}
                kernel = Mock()
                kernel.OpenProcess.side_effect = lambda access, _, pid: (access, pid)
                signaled = set()
                kernel.WaitForSingleObject.side_effect = lambda handle, _: 0 if handle[1] in signaled else 258
                kernel.TerminateProcess.side_effect = lambda _handle, _code: signaled.update((103, 104)) or True
                c, w, _ = installer.native_api()

                def identity(handle):
                    access, pid = handle
                    birth = "1234" if scenario == "changed-node-birth" and pid == 104 and access & 1 else rows[pid]["Created"]
                    return dict(image=rows[pid]["ExecutablePath"], created=birth)

                pointer = dict(current=legacy_pin, localWindowRelease=legacy_pin)
                with patch.object(installer, "_read_record", return_value=pointer), \
                        patch.object(installer, "native_api", return_value=(c, w, kernel)), \
                        patch.object(installer, "process_snapshot", return_value=list(rows.values())), \
                        patch.object(installer, "process_identity", side_effect=identity), \
                        patch.object(installer, "process_birth", side_effect=lambda handle: identity(handle)["created"]), \
                        patch.object(installer, "process_parent", return_value=103), \
                        patch.object(installer, "outside_jobs", return_value=True):
                    if scenario == "foreign-owner":
                        with self.assertRaises(RuntimeError):
                            installer.capture_legacy_panel(root, legacy_pin)
                        kernel.TerminateProcess.assert_not_called()
                        continue
                    binding = installer.capture_legacy_panel(root, legacy_pin)
                    if scenario != "old-pin":
                        pointer.update(current=new_pin, localWindowRelease=new_pin)
                    host["ExecutablePath"] = str(displaced)
                    if scenario == "moved-owner":
                        installer.retire_legacy_panel(root, binding, new_pin)
                        self.assertEqual(signaled, {103, 104})
                        self.assertEqual(kernel.TerminateProcess.call_args.args[0][1], 104)
                    else:
                        with self.assertRaises(RuntimeError):
                            installer.retire_legacy_panel(root, binding, new_pin)
                        kernel.TerminateProcess.assert_not_called()

    def test_partial_stop_resume_rejects_different_original_before_io(self):
        root=Path(tempfile.gettempdir())/'selected'
        original=dict(kind='restart',streamId='agent-hub-installer',threadId=str(root),status='reconciling',
            phase='installer-stopping',outcome='unknown',revision=3,metadata={})
        for delta in [dict(revision=4),dict(status='succeeded'),dict(kind='context-compaction'),
                dict(phase='installer-backed-up'),dict(threadId=str(root.parent/'foreign'))]:
            with self.assertRaises(RuntimeError):
                installer.verify_partial_stop_resume(root,root/'missing',{**original,**delta})

    def test_pre_stop_resume_rejects_other_scope_and_later_effects_before_io(self):
        root=Path(tempfile.gettempdir())/'selected'
        original=dict(kind='restart',streamId='agent-hub-installer',threadId=str(root),status='reconciling',
            phase='installer-recovery-required',outcome='unknown',revision=2,metadata={})
        for patch_fields in [dict(kind='context-compaction'),dict(threadId=str(root.parent/'other')),
                             dict(revision=3),dict(phase='installer-backed-up'),dict(status='succeeded'),
                             dict(metadata={'autonomousBackup':{}})]:
            with self.assertRaises(RuntimeError):
                installer.verify_pre_stop_resume(root,root/'absent-retained',{**original,**patch_fields})

    @unittest.skipUnless(shutil.which("node"), "Node process fixture")
    def test_real_node_hub_path_as_data_does_not_grant_stop_authority(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)/"selected"; root.mkdir()
            unrelated=Path(temp)/"unrelated-node.mjs"
            unrelated.write_text("console.log('started');setInterval(()=>{},1000)",encoding="utf-8")
            (root/"agent-hub-main.mjs").write_text("throw Error('must not execute')",encoding="utf-8")
            for program in [[str(unrelated)], ["--eval=console.log('started');setInterval(()=>{},1000)"]]:
                process=subprocess.Popen([shutil.which("node"),*program,str(root/"agent-hub-main.mjs")],
                    stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,creationflags=0x08000000)
                try:
                    self.assertEqual(process.stdout.readline().strip(),b"started")
                    row=next(r for r in installer.process_snapshot() if int(r["ProcessId"])==process.pid)
                    self.assertFalse(installer.selected_process(row,root))
                    self.assertEqual(installer.stop_selected(root),[])
                    self.assertIsNone(process.poll())
                finally:
                    process.kill(); process.wait(); process.stdout.close()

    @unittest.skipUnless(shutil.which("node"), "Node process fixture")
    def test_real_import_equals_preserves_actual_script_ownership(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp); entry=root/"agent-hub-main.mjs"; preload=root/"preload.mjs"
            preload.write_text("export{}",encoding="utf-8")
            entry.write_text("console.log('actual entry');setInterval(()=>{},1000)",encoding="utf-8")
            process=subprocess.Popen([shutil.which("node"),"--import="+preload.as_uri(),str(entry)],
                stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,creationflags=0x08000000)
            try:
                self.assertEqual(process.stdout.readline().strip(),b"actual entry")
                row=next(r for r in installer.process_snapshot() if int(r["ProcessId"])==process.pid)
                self.assertTrue(installer.selected_process(row,root))
                installer.stop_selected(root); process.wait(timeout=10)
            finally:
                if process.poll() is None: process.kill(); process.wait()
                process.stdout.close()

    def test_node_entry_program_position_and_option_values(self):
        node=str(Path(sys.executable).parent/"node.exe"); root=Path(tempfile.gettempdir())/"selected"
        entry=str(root/"agent-hub-main.mjs"); unrelated=str(root.parent/"unrelated-node.mjs")
        for args, expected in [([entry,unrelated],True),([unrelated,entry],False),
            (["--require",entry,unrelated],False),(["--import",unrelated,entry],True),
            (["--no-warnings","--",entry],True),(["--eval",entry],False),
            (["--eval=code",entry],False),(["--print=code",entry],False),
            (["--check=code",entry],False),(["--run=task",entry],False),(["--test=filter",entry],False),
            (["--import="+unrelated,entry],True),
            (["--require="+unrelated,entry],True),
            (["--unknown-mode=value",entry],False),(["--prof-process=logfile",entry],False),
            (["--unknown-value-option",entry,unrelated],False)]:
            row=dict(ExecutablePath=node,CommandLine=subprocess.list2cmdline([node,*args]))
            self.assertEqual(installer.selected_process(row,root),expected,args)

    def test_actual_stop_algorithm_rejects_reused_ppid_and_all_foreign_legacy_entries(self):
        c,w,_=installer.native_api(); temp=tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        root=Path(temp.name)/"selected"; foreign=Path(temp.name)/'foreign'; foreign.mkdir()
        entries=[]
        for name in installer.HUB_NODE_ENTRIES:
            f=foreign/name; f.write_text('setInterval(()=>{},1000)'); entries.append(f)
        foreign_layout(foreign,entries)
        parent=dict(ProcessId=101,ParentProcessId=0,ExecutablePath=str(root/"AgentHub.RuntimeHost.exe"),CommandLine="host",Created="20000")
        class Kernel:
            def __init__(self,rows): self.rows=rows; self.live={r['ProcessId'] for r in rows}; self.killed=[]
            def OpenProcess(self,access,inherit,pid): return pid
            def CloseHandle(self,h): return True
            def WaitForSingleObject(self,h,timeout): return 258 if h in self.live else 0
            def TerminateProcess(self,h,code): self.live.remove(h); self.killed.append(h); return True
        def run(child):
            kernel=Kernel([parent,child])
            def identity(pid):
                row=next(r for r in kernel.rows if r['ProcessId']==pid)
                return dict(created=row['Created'],image=str(Path(row['ExecutablePath']).resolve()))
            with patch.object(installer,'native_api',return_value=(c,w,kernel)),patch.object(installer,'process_identity',side_effect=identity),patch.object(installer,'process_birth',side_effect=lambda pid:identity(pid)['created']),patch.object(installer,'process_parent',side_effect=lambda pid:next(r['ParentProcessId'] for r in kernel.rows if r['ProcessId']==pid)),patch.object(installer,'process_snapshot',side_effect=lambda:[r for r in kernel.rows if r['ProcessId'] in kernel.live]):
                installer.stop_selected(root)
            return kernel
        child=dict(ProcessId=102,ParentProcessId=101,ExecutablePath=sys.executable,CommandLine="python worker",Created="10000")
        self.assertEqual(run(child).killed,[101])
        self.assertCountEqual(run({**child,'Created':'30000'}).killed,[101,102])
        node=str(Path(sys.executable).parent/'node.exe')
        for name in installer.HUB_NODE_ENTRIES:
            child={**child,'Created':'30000','ExecutablePath':node,'CommandLine':subprocess.list2cmdline([node,str(root.parent/'foreign'/name)])}
            kernel=Kernel([parent,child])
            with patch.object(installer,'native_api',return_value=(c,w,kernel)),patch.object(installer,'process_snapshot',return_value=[parent,child]):
                with self.assertRaisesRegex(RuntimeError,'Another Hub installation'):
                    installer.stop_selected(root)
            self.assertEqual(kernel.killed,[])

    def test_disappeared_uncaptured_child_does_not_require_absent_parent(self):
        c,w,_=installer.native_api(); root=Path(tempfile.gettempdir())/'selected-exited'
        rows=[dict(ProcessId=pid,ParentProcessId=parent,Created=str(pid*1000),
                   ExecutablePath=str(root/'AgentHub.RuntimeHost.exe') if pid==101 else sys.executable,
                   CommandLine='fixture') for pid,parent in [(101,0),(102,101),(103,102)]]
        class Kernel:
            def __init__(self): self.live={101}; self.killed=[]
            def OpenProcess(self,a,b,pid):
                if pid in self.live: return pid
                c.set_last_error(87); return 0
            def CloseHandle(self,h): return True
            def WaitForSingleObject(self,h,t): return 258 if h in self.live else 0
            def TerminateProcess(self,h,code): self.live.remove(h); self.killed.append(h); return True
        kernel=Kernel(); snapshots=iter([rows,[rows[0]],[]])
        identity=dict(created=rows[0]['Created'],image=str((root/'AgentHub.RuntimeHost.exe').resolve()))
        with patch.object(installer,'native_api',return_value=(c,w,kernel)),patch.object(installer,'process_birth',return_value=identity['created']),patch.object(installer,'process_identity',return_value=identity),patch.object(installer,'process_snapshot',side_effect=lambda:next(snapshots)):
            result=installer.stop_selected(root)
        self.assertEqual([r['pid'] for r in result],[101]); self.assertEqual(kernel.killed,[101])

    def test_native_denial_requires_same_handle_signal_after_parent_retirement(self):
        c,w,_=installer.native_api(); root=Path(tempfile.gettempdir())/'selected-rundown'
        rows=[dict(ProcessId=pid,ParentProcessId=parent,Created=str(pid*1000),
                   ExecutablePath=str(root/'AgentHub.RuntimeHost.exe') if pid==101 else sys.executable,
                   CommandLine='fixture') for pid,parent in [(101,0),(102,101)]]
        class Kernel:
            def __init__(self,join): self.live={101,102}; self.join=join
            def OpenProcess(self,a,b,pid): return pid
            def CloseHandle(self,h): return True
            def WaitForSingleObject(self,h,t): return 258 if h in self.live else 0
            def TerminateProcess(self,h,code):
                if h==102: c.set_last_error(5); return False
                self.live.remove(h)
                if self.join: self.live.discard(102)
                return True
        for join in [True,False]:
            kernel=Kernel(join); traces=[]
            def identity(pid):
                row=next(r for r in rows if r['ProcessId']==pid)
                return dict(created=row['Created'],image=str(Path(row['ExecutablePath']).resolve()))
            with ExitStack() as stack:
                stack.enter_context(patch.object(installer,'native_api',return_value=(c,w,kernel)))
                stack.enter_context(patch.object(installer,'process_birth',side_effect=lambda pid:identity(pid)['created']))
                stack.enter_context(patch.object(installer,'process_parent',return_value=101))
                stack.enter_context(patch.object(installer,'process_identity',side_effect=identity))
                stack.enter_context(patch.object(installer,'process_snapshot',side_effect=lambda:[r for r in rows if r['ProcessId'] in kernel.live]))
                if join:
                    result=installer.stop_selected(root,trace=traces.append)
                    self.assertTrue(next(r for r in result if r['pid']==102)['alreadyExited'])
                else:
                    with self.assertRaises(PermissionError): installer.stop_selected(root,trace=traces.append)
                    self.assertIn(102,kernel.live)
            self.assertTrue(any(r.get('nativeOperation')=='TerminateProcess' and r['winerror']==5 for r in traces))

    def test_configured_tcp_listener_must_belong_to_verified_node(self):
        child=subprocess.Popen([sys.executable,'-u','-c',
            "import socket,time; s=socket.socket(); s.bind(('127.0.0.1',0)); s.listen(); print(s.getsockname()[1],flush=True); time.sleep(60)"],
            stdout=subprocess.PIPE,creationflags=0x08000000)
        try:
            port=int(child.stdout.readline())
            installer.assert_listener_owner(child.pid,'127.0.0.1',port)
            with self.assertRaisesRegex(RuntimeError,'not owned'):
                installer.assert_listener_owner(os.getpid(),'127.0.0.1',port)
        finally:
            child.kill(); child.wait(); child.stdout.close()

    def test_partial_retry_preserves_whole_original_and_refuses_changed_boundaries(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp)/'hub'; root.mkdir(); prior=Path(temp)/'prior'; prior.mkdir()
            retained=prior/('resume-partial-'+installer.PARTIAL_RETRY_INSTALLER_SHA[:16]); retained.mkdir()
            archive=Path(temp)/'package.zip'; archive.write_bytes(b'package')
            (prior/'request.json').write_text('{}'); (retained/'install_release.py').write_bytes(b'pinned historical installer')
            binding=dict(archiveSha256=installer.file_hash(archive),previous=dict(releaseId='previous'))
            old=dict(revision=3,metadata=dict(autonomousInstaller=binding,autonomousResume=dict(history='unchanged')))
            proof=dict(priorCache=str(prior),priorRequestSha256=installer.file_hash(prior/'request.json'),
                       expectedOriginal=old,installerSha256=installer.PARTIAL_RETRY_INSTALLER_SHA)
            request=dict(installerSha256=installer.PARTIAL_RETRY_INSTALLER_SHA,operationId='same-original',
                         runtimeRoot=str(root),runtimeIdentity=installer._directory_identity(root),
                         resumePartial=dict(cache=str(prior),original=old),sha256=binding['archiveSha256'],archive=str(archive))
            error=dict(code='RuntimeError',diagnostic='Selected descendant parent identity changed')
            original=dict(kind='restart',streamId='agent-hub-installer',threadId=str(root),status='reconciling',
                          phase='installer-recovery-required',outcome='unknown',revision=5,operationId='same-original',
                          metadata=dict(autonomousInstaller=binding,autonomousResume=old['metadata']['autonomousResume'],
                                        autonomousPartialResume={**proof,'workerPid':123},autonomousError=error))
            for name,value in [('request.json',request),('input-resume-partialstop.json',proof),('failure.json',{**error,'effectsAdmitted':True})]:
                installer._write_record(retained/name,value)
            real_hash=installer.file_hash
            def historical_hash(path):
                return installer.PARTIAL_RETRY_INSTALLER_SHA if Path(path)==retained/'install_release.py' else real_hash(path)
            def prior_verify(r,p,o):
                self.assertEqual((r,p,o),(root,prior,old)); return dict(oldProcesses=[dict(pid=1),dict(pid=2)])
            # Prior revision3/native proof is a separate existing boundary. This
            # test executes the new revision5 verifier and all its file bindings.
            with patch.object(installer,'file_hash',side_effect=historical_hash),patch.object(installer,'verify_partial_stop_resume',side_effect=prior_verify),patch.object(installer,'verify_retired_worker',return_value=dict(pid=123)) as retired:
                result=installer.verify_partial_retry_resume(root,retained,original)
                self.assertEqual(result['expectedOriginal'],original); self.assertEqual(result['priorCache'],str(retained))
                for delta in [dict(revision=6),dict(status='succeeded'),dict(operationId='other'),dict(threadId=str(prior))]:
                    with self.assertRaises(RuntimeError): installer.verify_partial_retry_resume(root,retained,{**original,**delta})
                changed=deepcopy(original); changed['metadata']['autonomousPartialResume']['expectedOriginal']['revision']=4
                with self.assertRaises(RuntimeError): installer.verify_partial_retry_resume(root,retained,changed)
                for name in ['backup','retired.json','install.stdout','launch-intent.json','recovery-launch-intent.json','result.json']:
                    (retained/name).touch()
                    with self.assertRaises(RuntimeError): installer.verify_partial_retry_resume(root,retained,original)
                    (retained/name).unlink()
                with patch.object(installer,'verify_retired_worker',side_effect=RuntimeError('worker still live')):
                    with self.assertRaisesRegex(RuntimeError,'still live'): installer.verify_partial_retry_resume(root,retained,original)
                archive.write_bytes(b'changed')
                with self.assertRaises(RuntimeError): installer.verify_partial_retry_resume(root,retained,original)

    def test_owner_ready_uses_existing_observer_and_refuses_failed_web(self):
        # Execute the shipped owner, actual Ready observer and SQLite-shaped CAS
        # port. Native assertion is separately exercised with real TCP ownership.
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp); root=base/'hub'; root.mkdir(); pkg=base/'package'; runtime=pkg/'runtime'
            def module(name,body):
                path=runtime/name; path.parent.mkdir(parents=True,exist_ok=True); path.write_text(body,encoding='utf-8')
            module('src/infrastructure/persistence/maintenance-operation-store.mjs',
                "import fs from 'node:fs';import path from 'node:path';export class MaintenanceOperationStore {"
                "constructor({dataDir}){this.file=path.join(dataDir,'operation.json')}get(){return JSON.parse(fs.readFileSync(this.file))}getReadonly(){return this.get()}"
                "async runMaintenanceMutation(fn){return fn()}"
                "transition(id,delta,{expectedRevision}){let op=this.get();if(op.revision!==expectedRevision)return {applied:false};"
                "const metadata={...op.metadata,...delta.metadata};op={...op,...delta,metadata,revision:op.revision+1};"
                "fs.writeFileSync(this.file,JSON.stringify(op));return {applied:true,operation:op}}}")
            module('src/infrastructure/process/desktop-control.mjs',
                "import fs from 'node:fs';import path from 'node:path';let calls=0;"
                "export async function readDesktopControlEndpoint(){return {endpointId:'same-endpoint'}}"
                "export async function callDesktopControl(a,b,{runtimeRoot}){let health=JSON.parse(fs.readFileSync(path.join(runtimeRoot,'health.json')));"
                "calls++;Date.now=()=>calls*200000;health.ready=calls>health.startingProbes;return health}")
            module('src/infrastructure/filesystem/runtime-layout.mjs',"export const defaultRuntimeRoot=()=>'';")
            module('src/infrastructure/process/process-liveness.mjs',"export const processIsAlive=()=>true;")
            module('src/infrastructure/filesystem/config.mjs',"export const miniAppSettings=value=>value;")
            module('src/runtime/runtime-manager.mjs',
                "import fs from 'node:fs';import path from 'node:path';"
                "export async function runtimeStatus({runtimeRoot}){const id=JSON.parse(fs.readFileSync(path.join(runtimeRoot,'health.json'))).process.releaseId;"
                "return {current:id,runningRelease:id,running:true,ready:true,pid:123}}")
            bundle_module = SOURCE.parents[1] / 'src/infrastructure/process/codex-executable-bundle.mjs'
            module('src/infrastructure/process/codex-executable-bundle.mjs',
                   "export * from " + json.dumps(bundle_module.as_uri()))
            executable_module = SOURCE.parents[1] / 'src/infrastructure/process/codex-executable.mjs'
            module('src/infrastructure/process/codex-executable.mjs',
                   "export * from " + json.dumps(executable_module.as_uri()))
            rejection = ("Codex bundle member signature is not trusted (member=helper.dll, status=Valid, "
                         "reason=publisher-not-openai, version=0.151.0)")
            module('src/runtime/publication-readiness.mjs',(SOURCE.parents[1]/'src/runtime/publication-readiness.mjs').read_text(encoding='utf-8'))
            owner=base/'owner.mjs'; owner.write_text(installer.OWNER_MODULE,encoding='utf-8')
            assertion=base/'assert.py'; assertion.write_text(
                "import sys,json,pathlib; pathlib.Path(sys.argv[2],'asserted.json').write_text(json.dumps(sys.argv[1:]))",encoding='utf-8')
            (root/'data').mkdir(); (root/'data/bot.lock').write_text('{"pid":123}')
            (root/'config.json').write_text('{"miniApp":{"host":"127.0.0.1","port":8787}}')
            value=dict(releaseId='new',hostPid=456,hostCreated='789',python=sys.executable,installer=str(assertion))
            preflight=dict(status='eligible', rejection='Codex executable signature is not trusted (NotSigned)')
            value['codexPreflight']=preflight
            input_path=base/'input.json'; installer._write_record(input_path,value)
            for state in ['ready','failed','disabled']:
                with self.subTest(state=state):
                    original=dict(operationId='same-original',revision=6,status='reconciling',outcome='unknown')
                    (root/'data/operation.json').write_text(json.dumps(original),encoding='utf-8')
                    (root/'health.json').write_text(json.dumps(dict(live=True,ready=False,startingProbes=3,
                        process=dict(releaseId='new',pid=123),capabilities=[dict(name='mini_app',state=state)],
                        diagnostics=dict(codexExecutableUpdate=dict(recordedSignatureRejection=rejection)))),encoding='utf-8')
                    result=subprocess.run([shutil.which('node'),str(owner),str(pkg),str(root),'same-original','ready',str(input_path)],
                        capture_output=True,encoding='utf-8',timeout=15,creationflags=0x08000000)
                    op=installer._read_record(root/'data/operation.json')
                    self.assertEqual(op['metadata']['autonomousCodexStartupRejection'], rejection)
                    if state=='failed':
                        self.assertNotEqual(result.returncode,0)
                        self.assertEqual(op['status'], original['status'])
                        (root/'health.json').write_text(json.dumps(dict(live=True,ready=False,startingProbes=1,
                            process=dict(releaseId='old',pid=123),
                            capabilities=[dict(name='mini_app',state='disabled')])),encoding='utf-8')
                        recovery_path=base/'recovery-input.json'
                        installer._write_record(recovery_path,dict(value,releaseId='old'))
                        rolled_back=subprocess.run([shutil.which('node'),str(owner),str(pkg),str(root),
                            'same-original','recovered',str(recovery_path)],capture_output=True,
                            encoding='utf-8',timeout=15,creationflags=0x08000000)
                        self.assertEqual(rolled_back.returncode,0,rolled_back.stderr)
                        op=installer._read_record(root/'data/operation.json')
                        self.assertEqual(op['outcome'],'rolled-back')
                        self.assertEqual(installer.original_status('same-original',op).get('codexPreflight'),preflight)
                        self.assertEqual(op['metadata']['autonomousCodexStartupRejection'],rejection)
                    else:
                        self.assertEqual(result.returncode,0,result.stderr); self.assertEqual(op['status'],'succeeded')
                        self.assertEqual(installer.original_status('same-original',op).get('codexPreflight'),preflight)
                        asserted=json.loads((root/'asserted.json').read_text(encoding='utf-8'))
                        self.assertEqual(asserted[:4],['--assert-launch',str(root),'456','789'])
                        self.assertEqual(len(asserted),4 if state=='disabled' else 5)
                        if state=='ready': self.assertEqual(json.loads(asserted[4]),dict(pid=123,host='127.0.0.1',port=8787))

            module('src/infrastructure/persistence/runtime-maintenance-checkpoint.mjs', """
                import assert from 'node:assert/strict';
                import fs from 'node:fs';
                import path from 'node:path';
                export async function externalRuntimeMaintenanceCheckpoint(store,root,request,{readyOwner}) {
                  assert.deepEqual(readyOwner,{pid:123,releaseId:'new',ready:true,instanceToken:'fixture-owner',runtimeWriterProtocol:1});
                  const mode=fs.readFileSync(path.join(root,'reply-mode'),'utf8');
                  fs.appendFileSync(path.join(root,'checkpoint-calls'),'1');
                  const count=fs.readFileSync(path.join(root,'checkpoint-calls'),'utf8').length;
                  if(mode==='committed' || (mode==='recoverable' && count===2)) {
                    const result=store.transition(request.operationId,request.changes,{expectedRevision:request.revision});
                    if(mode==='recoverable') return result;
                  }
                  throw Object.assign(Error('lost reply'),{code:'HUB_READY_CHECKPOINT_UNCONFIRMED'});
                }
            """)
            module('src/infrastructure/process/process-liveness.mjs', """
                import fs from 'node:fs';
                import path from 'node:path';
                const root=process.argv[3];
                export function processIsAlive(){
                  return fs.readFileSync(path.join(root,'reply-mode'),'utf8')!=='owner-exited'
                    || fs.readFileSync(path.join(root,'checkpoint-calls'),'utf8')==='';
                }
            """)
            lock=dict(pid=123,releaseId='new',ready=True,instanceToken='fixture-owner',runtimeWriterProtocol=1)
            (root/'data/bot.lock').write_text(json.dumps(lock),encoding='utf-8')
            for mode in ['committed','recoverable','owner-exited']:
                with self.subTest(replyLost=mode):
                    original=dict(operationId='same-original',revision=6,status='running',phase='installer-applying')
                    (root/'data/operation.json').write_text(json.dumps(original),encoding='utf-8')
                    (root/'reply-mode').write_text(mode,encoding='utf-8')
                    (root/'checkpoint-calls').write_text('',encoding='utf-8')
                    result=subprocess.run([shutil.which('node'),str(owner),str(pkg),str(root),'same-original','ready',str(input_path)],
                        capture_output=True,encoding='utf-8',timeout=15,creationflags=0x08000000)
                    self.assertEqual(result.returncode,0,result.stderr)
                    self.assertEqual((root/'checkpoint-calls').read_text(encoding='utf-8'),
                                     '11' if mode=='recoverable' else '1')
                    op=installer._read_record(root/'data/operation.json')
                    if mode!='owner-exited':
                        self.assertEqual(json.loads(result.stdout),op)
                        self.assertEqual((op['status'],op['phase'],op['revision']),('succeeded','ready',7))
                    else:
                        self.assertEqual(op,original)
                        self.assertEqual(json.loads(result.stdout),dict(operationId='same-original',state='unknown',
                            readyCheckpointUnconfirmed=True,effectsReplayed=False))

    @unittest.skipUnless(shutil.which("node"), "Node process fixture")
    def test_real_foreign_peer_survives_and_nested_installation_refuses_before_stop(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp); root=base/"selected"; foreign=base/"foreign"
            root.mkdir(); foreign.mkdir()
            entry=root/"agent-hub-main.mjs"; other=foreign/"agent-hub-main.mjs"
            other.write_text("setInterval(()=>{},1000)",encoding="utf-8")
            foreign_layout(foreign,[other])
            entry.write_text("import {spawn} from 'node:child_process'; const p=process.argv[2]?spawn(process.execPath,[process.argv[2]],{windowsHide:true,stdio:'ignore'}):null; console.log(JSON.stringify({child:p?.pid})); setInterval(()=>{},1000);",encoding="utf-8")
            peer=subprocess.Popen([shutil.which("node"),str(other)],stdin=subprocess.DEVNULL,creationflags=0x08000000)
            selected=subprocess.Popen([shutil.which("node"),str(entry)],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,creationflags=0x08000000)
            try:
                json.loads(selected.stdout.readline())
                installer.stop_selected(root)
                selected.wait(timeout=10)
                self.assertIsNone(peer.poll())
            finally:
                if selected.poll() is None: selected.kill(); selected.wait()
                selected.stdout.close(); peer.kill(); peer.wait()
            nested=subprocess.Popen([shutil.which("node"),str(entry),str(other)],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,creationflags=0x08000000)
            child=None
            try:
                pid=json.loads(nested.stdout.readline())["child"]
                c,w,k=installer.native_api(); child=k.OpenProcess(0x1000|0x100000|1,False,pid)
                self.assertTrue(child)
                with self.assertRaisesRegex(RuntimeError,"Another Hub installation"):
                    installer.stop_selected(root)
                self.assertIsNone(nested.poll()); self.assertEqual(k.WaitForSingleObject(child,0),258)
            finally:
                if child:
                    k.TerminateProcess(child,1); k.WaitForSingleObject(child,10000); k.CloseHandle(child)
                if nested.poll() is None: nested.kill(); nested.wait()
                nested.stdout.close()

    @unittest.skipUnless(shutil.which('node'), 'Node process fixture')
    def test_owned_mcp_server_child_is_retired_without_foreign_installation_markers(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp); root=base/'selected'; root.mkdir()
            mcp=base/'codex-security/mcp/server.mjs'; mcp.parent.mkdir(parents=True)
            mcp.write_text('setInterval(()=>{},1000)')
            entry=root/'agent-hub-main.mjs'
            entry.write_text("import {spawn} from 'node:child_process';let p=spawn(process.execPath,[process.argv[2],'--stdio'],{windowsHide:true,stdio:'ignore'});console.log(p.pid);setInterval(()=>{},1000)")
            parent=subprocess.Popen([shutil.which('node'),str(entry),str(mcp)],stdout=subprocess.PIPE,stdin=subprocess.DEVNULL,creationflags=0x08000000)
            c,w,k=installer.native_api(); child=None
            try:
                pid=int(parent.stdout.readline()); child=k.OpenProcess(0x1000|0x100000|1,False,pid)
                row=next(x for x in installer.process_snapshot() if x['ProcessId']==pid)
                self.assertFalse(installer.foreign_hub_installation(row,root))
                records=installer.stop_selected(root); parent.wait(timeout=10)
                self.assertIn(pid,[x['pid'] for x in records]); self.assertEqual(k.WaitForSingleObject(child,10000),0)
            finally:
                if child:
                    if k.WaitForSingleObject(child,0)==258: k.TerminateProcess(child,1); k.WaitForSingleObject(child,10000)
                    k.CloseHandle(child)
                if parent.poll() is None: parent.kill(); parent.wait()
                parent.stdout.close()

    def test_missing_legacy_database_and_table_are_read_only_absence(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp); (root / "data").mkdir()
            self.assertIsNone(installer.read_update_original(root, "original"))
            self.assertFalse((root / "data/runtime.sqlite").exists())
            with closing(sqlite3.connect(root / "data/runtime.sqlite")) as db:
                db.execute("CREATE TABLE historical(value TEXT)")
                db.commit()
            self.assertIsNone(installer.read_update_original(root, "original"))
            with closing(sqlite3.connect(root / "data/runtime.sqlite")) as db:
                self.assertEqual(db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall(), [("historical",)])

    def test_selected_installation_and_foreign_node_have_distinct_ownership(self):
        root = Path(tempfile.gettempdir()) / "installer-selected"
        row = {"ExecutablePath": sys.executable, "CommandLine": "python anything"}
        self.assertFalse(installer.selected_process(row, root))
        node = str(Path(sys.executable).parent / "node.exe")
        for script, expected in [(root / "agent-hub-main.mjs", True),
                                 (root / "releases/old/agent-hub-main.mjs", True),
                                 (root / "data/task-worktrees/source/agent-hub-main.mjs", False),
                                 (root.parent / "foreign/agent-hub-main.mjs", False)]:
            self.assertEqual(installer.selected_process({"ExecutablePath": node,
                "CommandLine": subprocess.list2cmdline([node, str(script)])}, root), expected)

    def test_worker_is_outside_all_jobs_without_inheriting_hub_environment(self):
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "native.json"
            probe = """import json, runpy, sys
api = runpy.run_path(sys.argv[1])
_, _, kernel = api["native_api"]()
print(json.dumps(sorted(api["process_enabled_privileges"](kernel.GetCurrentProcess()))))
"""
            code = """import json, os, pathlib, runpy, subprocess, sys
source, output, probe = sys.argv[1:]
api = runpy.run_path(source)
_, _, kernel = api["native_api"]()
child = subprocess.check_output([sys.executable, "-c", probe, source], text=True)
pathlib.Path(output).write_text(json.dumps({
    "hub": [key for key in os.environ if key.startswith("AGENT_HUB_")],
    "privileges": sorted(api["process_enabled_privileges"](kernel.GetCurrentProcess())),
    "childPrivileges": json.loads(child),
}))
"""
            with patch.dict(os.environ, {"AGENT_HUB_RUNTIME_DEPENDENCY_PYTHON": "untrusted.exe"}):
                environment = installer.clean_installer_environment()
            proof = installer.independent_worker(
                [sys.executable, "-c", code, str(SOURCE), str(output), probe], Path(temp), environment)
            c, w, k = installer.native_api()
            handle = k.OpenProcess(0x1000 | 0x100000, False, proof["pid"])
            if handle:
                try:
                    self.assertTrue(installer.outside_jobs(handle))
                    self.assertEqual(k.WaitForSingleObject(handle, 10000), 0)
                finally: k.CloseHandle(handle)
            result = json.loads(output.read_text())
            expected = [list(value) for value in sorted(installer.process_enabled_privileges(k.GetCurrentProcess()))]
            self.assertEqual(result["hub"], [])
            self.assertEqual(result["privileges"], expected)
            self.assertEqual(result["childPrivileges"], expected)
            self.assertTrue(proof["outsideAllJobs"])
            for action in ("package-preflight", "package-install"):
                package_environment = installer.package_step_environment(action, environment)
                self.assertEqual(package_environment["AGENT_HUB_RUNTIME_DEPENDENCY_PYTHON"], sys.executable)
            for action in ("wait-probe", "restore", "ready"):
                self.assertNotIn("AGENT_HUB_RUNTIME_DEPENDENCY_PYTHON",
                                 installer.package_step_environment(action, environment))
            self.assertNotIn("AGENT_HUB_RUNTIME_DEPENDENCY_PYTHON", environment)

    @unittest.skipUnless(shutil.which("node"), "Node process fixture")
    def test_detached_worker_preserves_codex_home_for_replacement(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            home = root / "custom codex home"
            home.mkdir()
            (home / "saved-thread.jsonl").write_text("existing thread", encoding="utf-8")
            output = root / "replacement.txt"
            node_script = (
                "const fs = require('node:fs'); const path = require('node:path');"
                "if (process.env.AGENT_HUB_RUNTIME_ROOT || process.env.OPENAI_API_KEY) process.exit(1);"
                "const home = process.env.CODEX_HOME;"
                "fs.writeFileSync(process.argv[1], fs.readFileSync(path.join(home, 'saved-thread.jsonl')));"
            )
            worker = root / "worker.py"
            worker.write_text(
                "import runpy, subprocess\n"
                f"installer = runpy.run_path({str(SOURCE)!r})\n"
                f"subprocess.run({[shutil.which('node'), '-e', node_script, str(output)]!r}, "
                "env=installer['clean_installer_environment'](), check=True)\n",
                encoding="utf-8",
            )
            with patch.dict(os.environ, {"CODEX_HOME": str(home), "AGENT_HUB_RUNTIME_ROOT": "excluded",
                                         "OPENAI_API_KEY": "excluded"}):
                environment = installer.clean_installer_environment()
            proof = installer.independent_worker([sys.executable, str(worker)], root, environment)
            c, w, kernel = installer.native_api()
            kernel.GetExitCodeProcess.argtypes = [w.HANDLE, c.POINTER(w.DWORD)]
            kernel.GetExitCodeProcess.restype = w.BOOL
            handle = kernel.OpenProcess(0x1000 | 0x100000, False, proof["pid"])
            if handle:
                try:
                    self.assertEqual(kernel.WaitForSingleObject(handle, 10000), 0)
                    exit_code = w.DWORD()
                    self.assertTrue(kernel.GetExitCodeProcess(handle, c.byref(exit_code)))
                    self.assertEqual(exit_code.value, 0)
                finally:
                    kernel.CloseHandle(handle)
            self.assertEqual(output.read_text(encoding="utf-8"), "existing thread")

    def test_worker_without_logon_environment_protects_backup_with_its_native_account(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            backup = root / "backup"
            backup.mkdir()
            module = (SOURCE.parents[1] / "src/infrastructure/filesystem/runtime-security.mjs").as_uri()
            node_script = (
                f"import {{protectRuntimeDirectory,hasRuntimeDirectoryProtection}} from {json.dumps(module)};"
                "await protectRuntimeDirectory(process.argv[1]);"
                "if(!await hasRuntimeDirectoryProtection(process.argv[1]))throw Error('Backup ACL did not bind the account');"
            )
            script = root / "verify_worker.py"
            script.write_text(
                "import runpy, os, subprocess, sys\n"
                "assert not any(os.environ.get(key) for key in ('USERNAME', 'USERDOMAIN', 'USER'))\n"
                f"installer = runpy.run_path({str(SOURCE)!r})\n"
                "env = installer['clean_installer_environment']()\n"
                f"subprocess.run([{shutil.which('node')!r}, '--input-type=module', '-e', {node_script!r}, {str(backup)!r}], env=env, check=True)\n"
                f"open({str(root/'verified')!r}, 'w').close()\n",
                encoding="utf-8",
            )
            environment = {key: value for key, value in installer.clean_installer_environment().items()
                           if key.upper() not in ("USERNAME", "USERDOMAIN", "USER")}
            proof = installer.independent_worker([sys.executable, str(script)], root, environment)
            c, _, k = installer.native_api()
            handle = k.OpenProcess(0x1000 | 0x100000, False, proof["pid"])
            if handle:
                try:
                    self.assertEqual(k.WaitForSingleObject(handle, 20000), 0)
                finally:
                    k.CloseHandle(handle)
            self.assertTrue((root / "verified").is_file())

    def test_real_kill_job_caller_exit_does_not_kill_verified_worker(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp); output=base/'proof.json'; finish=base/'finish'
            worker=base/'worker.py'
            worker.write_text("import pathlib,time\np=pathlib.Path("+repr(str(finish))+")\n"
                              "while not p.exists(): time.sleep(.05)\n",encoding='utf-8')
            caller=base/'caller.py'
            caller.write_text("import importlib.util,pathlib,json,sys,time\n"
                "s=importlib.util.spec_from_file_location('installer',"+repr(str(SOURCE))+");m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\n"
                "proof=m.independent_worker([sys.executable,str(pathlib.Path("+repr(str(worker))+"))],pathlib.Path("+repr(str(base))+"),m.clean_installer_environment())\n"
                "pathlib.Path("+repr(str(output))+").write_text(json.dumps(proof))\n"
                "time.sleep(60)\n",encoding='utf-8')
            c,w,k=installer.native_api()
            k.CreateJobObjectW.argtypes=[c.c_void_p,w.LPCWSTR];k.CreateJobObjectW.restype=w.HANDLE
            k.AssignProcessToJobObject.argtypes=[w.HANDLE,w.HANDLE]
            k.TerminateJobObject.argtypes=[w.HANDLE,w.UINT]
            job=k.CreateJobObjectW(None,None); self.assertTrue(job)
            caller_process=subprocess.Popen([sys.executable,str(caller)],creationflags=4|0x08000000,
                                             stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
            handle=None
            try:
                self.assertTrue(k.AssignProcessToJobObject(job,int(caller_process._handle)))
                thread=installer.suspended_worker_thread(caller_process.pid)
                try:
                    k.ResumeThread.argtypes=[w.HANDLE];k.ResumeThread.restype=w.DWORD
                    self.assertEqual(k.ResumeThread(thread),1)
                finally:k.CloseHandle(thread)
                until=time.monotonic()+20
                while not output.exists() and caller_process.poll() is None and time.monotonic()<until:time.sleep(.05)
                self.assertTrue(output.exists(), 'caller did not publish its native dispatch proof')
                proof=json.loads(output.read_text()); handle=k.OpenProcess(0x1000|0x100000|1,False,proof['pid'])
                self.assertTrue(handle);self.assertEqual(installer.process_identity(handle)['created'],proof['created'])
                self.assertTrue(installer.outside_jobs(handle))
                member=w.BOOL();self.assertTrue(k.IsProcessInJob(handle,job,c.byref(member)));self.assertFalse(member.value)
                self.assertTrue(k.TerminateJobObject(job,1));caller_process.wait(timeout=10)
                self.assertEqual(k.WaitForSingleObject(handle,0),258)
                finish.write_text('finish');self.assertEqual(k.WaitForSingleObject(handle,10000),0)
            finally:
                finish.touch(exist_ok=True)
                if handle:
                    if k.WaitForSingleObject(handle,10000)!=0:k.TerminateProcess(handle,1);k.WaitForSingleObject(handle,10000)
                    k.CloseHandle(handle)
                k.TerminateJobObject(job,1);k.CloseHandle(job)
                caller_process.communicate(timeout=10)

    def test_real_job_reassignment_refuses_before_worker_payload_and_joins(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp); marker=base/'must-not-run'
            c,w,k=installer.native_api()
            k.CreateJobObjectW.argtypes=[c.c_void_p,w.LPCWSTR];k.CreateJobObjectW.restype=w.HANDLE
            k.AssignProcessToJobObject.argtypes=[w.HANDLE,w.HANDLE]
            job=k.CreateJobObjectW(None,None);self.assertTrue(job)
            real=installer.outside_jobs; retained=[]
            def foreign_assignment(handle):
                if handle!=k.GetCurrentProcess():
                    # Retain an independent handle to prove the same process exit.
                    pid=json.loads((base/'worker-create-result.json').read_text())['pid']
                    probe=k.OpenProcess(0x1000|0x100000|0x0100|1,False,pid)
                    self.assertTrue(probe);self.assertEqual(installer.process_identity(probe),installer.process_identity(handle))
                    retained.append(probe)
                    self.assertTrue(k.AssignProcessToJobObject(job,probe))
                return real(handle)
            try:
                with patch.object(installer,'outside_jobs',side_effect=foreign_assignment):
                    with self.assertRaisesRegex(RuntimeError,'independence unproved'):
                        installer.independent_worker([sys.executable,'-c',"from pathlib import Path;Path("+repr(str(marker))+").touch()"],base,installer.clean_installer_environment())
                self.assertEqual(len(retained),1);self.assertEqual(k.WaitForSingleObject(retained[0],0),0)
                self.assertFalse(marker.exists())
                record = installer._read_record(base/'worker-dispatch-failure.json')
                checks = record["checks"]
                self.assertEqual(checks["stage"], "worker-job-check")
                self.assertEqual(checks["callerOutsideAllJobs"], real(k.GetCurrentProcess()))
                self.assertEqual(checks["providerReturnValue"], 0)
                self.assertIs(checks["workerIdentityVerified"], True)
                self.assertIs(checks["workerOutsideAllJobs"], False)
                self.assertIs(checks["resumeAttempted"], False)
                self.assertIs(checks["workerJoined"], True)
            finally:
                for handle in retained:k.CloseHandle(handle)
                k.CloseHandle(job)

    def test_scoped_job_is_bound_to_live_host_and_node_before_worker_can_proceed(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory).resolve()
            release = base/"releases/old"
            release.mkdir(parents=True)
            installer._write_record(base/"current.json",dict(current="old"))
            installer._write_record(release/"runtime-manifest.json",dict(releaseId="old"))
            child_args = [sys.executable, "-c", "import time; time.sleep(30)"]
            host_args = [sys.executable, "-c",
                         "import subprocess,time; child=subprocess.Popen("+repr(child_args)+"); "
                         "print(child.pid,flush=True); child.wait()"]
            c, w, k = installer.native_api()
            k.CreateJobObjectW.argtypes = [c.c_void_p, w.LPCWSTR]
            k.CreateJobObjectW.restype = w.HANDLE
            k.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
            k.TerminateJobObject.argtypes = [w.HANDLE, w.UINT]
            k.ResumeThread.argtypes = [w.HANDLE]
            k.ResumeThread.restype = w.DWORD
            with subprocess.Popen(host_args, stdout=subprocess.PIPE, text=True, creationflags=4|0x08000000) as host:
                job = k.CreateJobObjectW(None, f"Local\\IIITYRAELIII.AgentHub.{host.pid}")
                self.assertTrue(job)
                with ExitStack() as cleanup:
                    cleanup.callback(k.CloseHandle, job)
                    cleanup.callback(k.TerminateJobObject, job, 1)
                    self.assertTrue(k.AssignProcessToJobObject(job, int(host._handle)))
                    thread = installer.suspended_worker_thread(host.pid)
                    cleanup.callback(k.CloseHandle, thread)
                    self.assertEqual(k.ResumeThread(thread), 1)
                    node_pid = int(host.stdout.readline())
                    node_handle = k.OpenProcess(0x1000|0x100000, False, node_pid)
                    self.assertTrue(node_handle)
                    cleanup.callback(k.CloseHandle, node_handle)
                    host_identity = installer.root_process_identity(host.pid, int(host._handle))
                    node_identity = installer.root_process_identity(node_pid, node_handle)
                    with patch.object(installer, 'ready_process_proof', return_value=[host_identity, node_identity]):
                        scope = installer.selected_runtime_job_scope(base, k.GetCurrentProcess())
                        self.assertEqual(scope['host'], host_identity)
                        self.assertEqual(scope['node'], node_identity)
                        with self.assertRaisesRegex(RuntimeError, 'belongs to the selected runtime Job'):
                            installer.selected_runtime_job_scope(base, node_handle)

    @unittest.skipUnless(shutil.which("node"), "Real installer owner and maintenance SQLite")
    def test_unsupported_wait_does_not_create_original_and_explicit_force_keeps_its_cas(self):
        run = subprocess.run
        force_refusals = ("native-cas-rejected", "native-ack-lost", "refusal-store-unavailable")
        pre_admission_refusals = ("legacy-v1", "unfenced-v2", "invalid-capability", "missing-counts",
                                  "malformed-health", "probe-timeout", "calendar-without-wait",
                                  "missing-capability", "foreign-no-capability")
        for scenario in (*pre_admission_refusals, *force_refusals):
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as temp:
                force = scenario in force_refusals
                root, scratch = Path(temp)/"hub", Path(temp)/"scratch"
                cache = installer.autonomous_cache(scratch, root, "same-original")
                (root/"data").mkdir(parents=True)
                (cache/"verified").mkdir(parents=True)
                (cache/"verified/package-manifest.json").touch()
                module = "src/infrastructure/persistence/maintenance-operation-store.mjs"
                installed_module = cache/"verified/runtime"/module
                installed_module.parent.mkdir(parents=True)
                installed_module.write_text("export * from " + json.dumps((SOURCE.parents[1]/module).as_uri()),
                                            encoding="utf-8")
                old = root/"releases/legacy"
                old.mkdir(parents=True)
                manifest = old/"runtime-manifest.json"
                installer._write_record(manifest, dict(
                    releaseVersion={"renamed-build": "2.1.25+build.29930000",
                        "calendar-without-wait": "2026.10.12.1"}.get(scenario, "2.1.31+build.29931213"),
                    publicationRevision="0"*40, files=[]))
                previous = dict(releaseId="legacy", manifestSha256=installer.file_hash(manifest))
                archive, request = Path(temp)/"package.zip", cache/"request.json"
                archive.touch()
                installer._write_record(request, dict(
                    runtimeRoot=str(root), runtimeIdentity=installer._directory_identity(root),
                    archive=str(archive), release=None, operationId="same-original", mode="force" if force else "wait",
                    installerSha256=installer.file_hash(SOURCE), sha256=installer.file_hash(archive)))
                process = dict(pid=102, releaseId="legacy", instanceId="installed-instance")
                processes = [dict(pid=101), dict(pid=102)]
                calls = []
                def owner(args, **options):
                    if args[1] == "-e":
                        return subprocess.CompletedProcess(args, 0, "", "")
                    action = args[5]
                    calls.append(action)
                    if action == "previous":
                        # The worker staged the payload on the target volume. Supply the
                        # extracted fixture at that exact path before the first owner read.
                        shutil.copytree(cache/"verified", Path(args[2]), dirs_exist_ok=True)
                    if action == "wait-probe":
                        state = dict(protocol=1, operationId=None, revision=None, mode=None,
                                     admissionClosed=False, activeCount=1, unknownCount=0, pendingAdmission=False)
                        if scenario != "legacy-v1":
                            state["waitAdmissionProtocol"] = 2
                        if scenario == "missing-counts":
                            state["maintenanceAdmissionProtocol"] = 1
                        if scenario == "invalid-capability":
                            state["maintenanceAdmissionProtocol"] = True
                        result = dict(live=True, ready=True, process=process, installerCutover=state)
                        if scenario == "malformed-health":
                            result = []
                        if scenario == "probe-timeout":
                            result = dict(observation="timeout")
                        if scenario == "missing-counts":
                            del state["pendingAdmission"]
                        if scenario in ("calendar-without-wait", "missing-capability", "foreign-no-capability"):
                            del result["installerCutover"]
                            if scenario == "foreign-no-capability":
                                result["process"] = {**process, "pid": 999}
                    elif action == "create":
                        result = run(args, **options)
                        self.assertEqual(result.returncode, 0, result.stderr)
                        saved_binding = json.loads(result.stdout)["metadata"]["autonomousInstaller"]
                        self.assertEqual(saved_binding["mode"], "force")
                        self.assertNotIn("forceReason", saved_binding)
                        self.assertNotIn("waitAdmissionProtocol", saved_binding)
                        return result
                    elif action == "native-stop-begin":
                        if not scenario.endswith("cas-rejected"):
                            result = run(args, **options)
                            self.assertEqual(result.returncode, 0, result.stderr)
                            self.assertEqual(json.loads(result.stdout)["phase"], "installer-retiring")
                        return subprocess.CompletedProcess(args, 1, "", "injected native fence failure")
                    elif action == "force-begin-refused" and scenario == "refusal-store-unavailable":
                        return subprocess.CompletedProcess(args, 1, "", "injected refusal store failure")
                    elif action in ("wait-failed", "force-begin", "force-begin-refused", "unknown"):
                        return run(args, **options)
                    elif action == "wait-wake":
                        result = {}
                    else:
                        result = {
                            "previous": previous,
                            "package-preflight": previous,
                            "codex-preflight": dict(status="eligible"),
                        }[action]
                    return subprocess.CompletedProcess(args, 0, json.dumps(result), "")

                def retire(_root, *, expected_host=None, before_effect=None, scope=None, **_kwargs):
                    self.assertIsNotNone(before_effect, "Recovery cannot re-enter retirement without a fence")
                    self.assertEqual(expected_host, processes[0])
                    receipt = installer.read_update_original(root, "same-original")
                    self.assertEqual(receipt["phase"], "installer-stopping")
                    scope["refusedBeforeNativeStop"] = True
                    before_effect()
                    self.fail("Cannot cross a rejected native fence")

                def ready(*_args, **_kwargs):
                    if "native-stop-begin" in calls:
                        raise RuntimeError("The old Ready endpoint is now unavailable")
                    return processes, (root, root)

                with ExitStack() as mocks:
                    for name, result in (
                        ("extract_verified", dict(releaseId="target")),
                        ("verified_worker_scope", dict(pid=os.getpid())),
                    ):
                        mocks.enter_context(patch.object(installer, name, return_value=result))
                    mocks.enter_context(patch.object(installer, "ready_process_proof", side_effect=ready))
                    mocks.enter_context(patch.object(installer.subprocess, "run", side_effect=owner))
                    mocks.enter_context(patch.object(installer.time, "sleep", return_value=None))
                    stop = mocks.enter_context(patch.object(installer, "stop_selected", side_effect=retire))
                    if force:
                        with self.assertRaisesRegex(RuntimeError, "native-stop-begin exited 1"):
                            installer.autonomous_worker(request)
                        stop.assert_called_once()
                        self.assertEqual(calls.count("native-stop-begin"), 1)
                        self.assertNotIn("unknown", calls)
                    else:
                        with self.assertRaisesRegex(RuntimeError, {
                            "malformed-health": "Invalid waiting Hub health", "probe-timeout": "health timed out",
                            "foreign-no-capability": "not the selected native Hub",
                        }.get(scenario, "cannot confirm wait-current")):
                            installer.autonomous_worker(request)
                        stop.assert_not_called()
                self.assertNotIn("wait-close", calls)
                self.assertEqual(calls.count("force-begin"), int(force))
                receipt = installer.read_update_original(root, "same-original")
                if force:
                    self.assertNotIn("wait-probe", calls)
                    self.assertFalse(installer._read_record(cache/"failure.json")["effectsAdmitted"])
                    if scenario == "refusal-store-unavailable":
                        self.assertEqual((receipt["status"], receipt["phase"]), ("running", "installer-retiring"))
                        self.assertNotIn("wait-wake", calls)
                    else:
                        self.assertEqual((receipt["status"], receipt["phase"]), ("failed", "installer-force-refused-before-stop"))
                        self.assertFalse(receipt["metadata"]["autonomousError"]["nativeStopAttempted"])
                elif scenario in pre_admission_refusals:
                    self.assertIsNone(receipt)
                    self.assertNotIn("create", calls)
                    result = installer._read_record(cache/"result.json")
                    self.assertEqual((result["status"], result["phase"], result["outcome"]),
                                     ("failed", "installer-refused-before-admission", "refused"))
                    self.assertFalse(result["effectsAdmitted"])
                    self.assertFalse(result["effectsReplayed"])
                    if scenario == "missing-counts":
                        self.assertIn("2.1.31+build.29931213, cutover protocol 1", result["diagnostic"])
                        self.assertIn("maintenance admission is unproved", result["diagnostic"])
                    if scenario == "probe-timeout":
                        self.assertEqual(calls.count("wait-probe"), 2)
                    args = [str(SOURCE), "--archive", str(archive), "--sha256", installer.file_hash(archive),
                            "--runtime-root", str(root), "--scratch-root", str(scratch),
                            "--operation-id", "same-original"]
                    with patch.object(installer, "independent_worker") as dispatch:
                        for flag in ("--update-status", "--mode"):
                            output = io.StringIO()
                            with redirect_stdout(output), patch.object(sys, "argv",
                                    [*args, flag, *(["wait"] if flag == "--mode" else [])]):
                                installer.autonomous_main()
                            reply = json.loads(output.getvalue())
                            self.assertEqual(reply.get("result", reply), result)
                        dispatch.assert_not_called()
                    # The cache can only speak for its own original and input.
                    wrong_selection = installer._read_record(request)
                    self.assertIsNone(installer.retained_pre_admission_status(scratch,
                        {**wrong_selection, "release": "different-package"}))
                    self.assertIsNone(installer.retained_pre_admission_status(scratch,
                        {**wrong_selection, "runtimeIdentity": {}}))

    def test_scoped_stop_refusal_cannot_retire_or_replace_a_changed_host_during_recovery(self):
        for mode, atomic_wait, change_after_attempt, trace_failure in (
            ("force", False, False, None), ("wait", False, False, None),
            ("wait", True, False, None), ("wait", True, True, None),
            ("wait", True, False, "native"), ("wait", True, True, "native"),
            ("wait", True, False, "settlement"),
        ):
            with self.subTest(mode=mode, atomic_wait=atomic_wait, change_after_attempt=change_after_attempt,
                              trace_failure=trace_failure), \
                    tempfile.TemporaryDirectory() as temp:
                base = Path(temp).resolve()
                root, cache = base/"hub", base/"cache"
                root.mkdir()
                cache.mkdir()
                request = cache/"request.json"
                image = str(root/"AgentHub.RuntimeHost.exe")
                host = dict(pid=101, created="1000", image=image)
                node = dict(pid=102, created="1100", image=str(base/"node.exe"))
                previous_manifest = root/"releases/old/runtime-manifest.json"
                previous_manifest.parent.mkdir(parents=True)
                installer._write_record(previous_manifest, dict(releaseVersion="2.1.23", files=[]))
                previous = dict(releaseId="old", manifestSha256=installer.file_hash(previous_manifest))
                retired_scope = dict(kind="selected-runtime-job-v1", host=host, node=node, **previous)
                installer._write_record(request, dict(
                    runtimeRoot=str(root), runtimeIdentity=installer._directory_identity(root),
                    archive=str(base/"archive.zip"), operationId="same-original", mode=mode,
                    installerSha256="c"*64, sha256="d"*64))
                (base/"archive.zip").touch()
                (cache/"verified").mkdir()
                (cache/"verified/package-manifest.json").touch()
                calls = []
                process = dict(pid=node["pid"], releaseId=previous["releaseId"], instanceId="same-runtime")
                claimed = False

                def owner(args, **options):
                    nonlocal claimed
                    if args[1] == "-e":
                        return subprocess.CompletedProcess(args, 0, "", "")
                    action = args[5]
                    calls.append(action)
                    if action == "create":
                        value = installer._read_record(Path(args[6]))
                        result = dict(metadata=dict(autonomousInstaller=value))
                    else:
                        if action == "wait-close": claimed = True
                        result = {
                            "previous": previous,
                            "package-preflight": {},
                            "codex-preflight": dict(status="eligible"),
                            "wait-probe": dict(live=True, ready=True, installerCutover=dict(
                                protocol=1, waitAdmissionProtocol=2 if atomic_wait else 1, maintenanceAdmissionProtocol=1 if atomic_wait else None,
                                operationId="same-original", revision=2 if claimed else 1, mode="wait", admissionClosed=claimed or not atomic_wait,
                                activeCount=0, unknownCount=0, pendingAdmission=False), process=process),
                            "wait-close": dict(live=True, ready=True, installerCutover=dict(
                                protocol=1, waitAdmissionProtocol=2, maintenanceAdmissionProtocol=1, operationId="same-original", revision=2, mode="wait",
                                admissionClosed=True, activeCount=0, unknownCount=0, pendingAdmission=False),
                                process=process),
                            "force-begin": {},
                            "native-stop-begin": {},
                            "wait-failed": {},
                            "wait-wake": {},
                            "unknown": {},
                        }[action]
                    return subprocess.CompletedProcess(args, 0, json.dumps(result), "")

                new_host = dict(ProcessId=202, ParentProcessId=33, Created="2000", ExecutablePath=image)
                old_host = dict(ProcessId=host["pid"], ParentProcessId=33, Created=host["created"],
                                ExecutablePath=image)
                snapshots = [[old_host], [old_host], [new_host]] if change_after_attempt else [[new_host]]
                with ExitStack() as mocks:
                    for name, kwargs in {
                        "verified_worker_scope": dict(return_value=dict(pid=os.getpid(), outsideAllJobs=False,
                                                                         retirementScope=retired_scope)),
                        "selected_runtime_job_scope": dict(return_value=retired_scope),
                        "read_update_original": dict(return_value=None),
                        "ready_process_proof": dict(return_value=([host, node], (root, root))),
                        "process_snapshot": dict(side_effect=snapshots),
                        "extract_verified": dict(side_effect=lambda *args, **kwargs: fixture_extract(
                            *args, release_id="new", **kwargs)),
                    }.items():
                        mocks.enter_context(patch.object(installer, name, **kwargs))
                    if trace_failure:
                        open_path = Path.open

                        def open_with_failed_timing(path, *args, **kwargs):
                            if path.name == "stop-timing.jsonl" and args == ("a",) and (
                                trace_failure == "native" and installer.process_snapshot.called
                                or trace_failure == "settlement" and "wait-failed" in calls
                            ):
                                raise PermissionError("Injected stop timing write failure")
                            return open_path(path, *args, **kwargs)

                        mocks.enter_context(patch.object(Path, "open", open_with_failed_timing))
                    mocks.enter_context(patch.object(installer.subprocess, "run", side_effect=owner))
                    launch = mocks.enter_context(patch.object(installer.subprocess, "Popen"))
                    stop = mocks.enter_context(patch.object(installer, "stop_selected", wraps=installer.stop_selected))
                    terminate = mocks.enter_context(patch.object(installer, "terminate_retained"))
                    if change_after_attempt:
                        kernel = Mock(GetCurrentProcess=Mock(return_value=1), OpenProcess=Mock(return_value=2),
                                      WaitForSingleObject=Mock(return_value=0))
                        mocks.enter_context(patch.object(installer, "native_api", return_value=(None, None, kernel)))
                        mocks.enter_context(patch.object(installer, "process_exited", return_value=False))
                        mocks.enter_context(patch.object(installer, "process_birth", return_value=host["created"]))
                        mocks.enter_context(patch.object(installer, "process_identity",
                            return_value=dict(created=host["created"], image=image)))
                    if mode == "wait" and not atomic_wait:
                        with self.assertRaisesRegex(RuntimeError, "cannot confirm wait-current mode"):
                            installer.autonomous_worker(request)
                        stop.assert_not_called()
                        launch.assert_not_called()
                        self.assertEqual(calls, ["previous", "package-preflight", "package-preflight", "wait-probe"])
                        self.assertFalse(installer._read_record(cache/"failure.json")["effectsAdmitted"])
                        continue
                    with self.assertRaisesRegex(installer.RetirementScopeChanged, "Host changed"):
                        installer.autonomous_worker(request)
                    stop.assert_called_once()
                    self.assertEqual(stop.call_args.kwargs["expected_host"], host)
                    launch.assert_not_called()
                    self.assertEqual(terminate.call_count, int(change_after_attempt))
                prefix = ["previous", "package-preflight", "package-preflight"]
                if mode == "force":
                    prefix += ["create", "codex-preflight", "force-begin"]
                else:
                    prefix += ["wait-probe", "create", "codex-preflight", "wait-probe", "wait-close"]
                pre_stop_refusal = not change_after_attempt
                if change_after_attempt: prefix.append("native-stop-begin")
                if not pre_stop_refusal:
                    prefix += ["unknown", "wait-wake"]
                elif atomic_wait:
                    prefix += ["wait-failed", "wait-wake"]
                self.assertEqual(calls, prefix)
                self.assertEqual(installer._read_record(cache/"failure.json")["effectsAdmitted"], not pre_stop_refusal)
                samples = [json.loads(line) for line in (cache/"stop-timing.jsonl").read_text(encoding="utf-8").splitlines()]
                retirement = [sample for sample in samples if sample["stage"] == "stop-selected"]
                self.assertEqual([sample["nativeStopAttempted"] for sample in retirement],
                                 [] if trace_failure == "native" else [change_after_attempt])

    def test_recovery_does_not_readopt_a_host_after_completed_retirement(self):
        for independent_writer in (False, True):
            with self.subTest(independent_writer=independent_writer):
                with tempfile.TemporaryDirectory() as temp:
                    base = Path(temp).resolve()
                    root, cache = base/"hub", base/"cache"
                    root.mkdir()
                    (cache/"verified").mkdir(parents=True)
                    (cache/"verified/package-manifest.json").touch()
                    archive, request = base/"archive.zip", cache/"request.json"
                    archive.touch()
                    installer._write_record(request, dict(
                        runtimeRoot=str(root), runtimeIdentity=installer._directory_identity(root),
                        archive=str(archive), operationId="fixture-retirement", mode="force",
                        installerSha256="a"*64, sha256="b"*64))
                    actions = []

                    def run(args, **kwargs):
                        if args[1] == "-e":
                            return subprocess.CompletedProcess(args, 0, "", "")
                        action = args[5]
                        actions.append(action)
                        if action == "package-install":
                            return subprocess.CompletedProcess(args, 1, "", "stopped owner refused")
                        replies = {
                            "previous": dict(releaseId="old", manifestSha256="a"*64),
                            "package-preflight": {}, "codex-preflight": dict(status="eligible"), "force-begin": {},
                            "apply-begin": {}, "unknown": {}, "wait-wake": {},
                        }
                        response = (dict(metadata=dict(autonomousInstaller=installer._read_record(Path(args[6]))))
                                    if action == "create" else replies[action])
                        return subprocess.CompletedProcess(args, 0, json.dumps(response), "")

                    late_host = dict(pid=123, created="12345", image=str(root/"AgentHub.RuntimeHost.exe"))
                    with ExitStack() as mocks:
                        for name, kwargs in {
                            "verified_worker_scope": dict(return_value=dict(pid=os.getpid(), outsideAllJobs=True)),
                            "read_update_original": dict(return_value=None),
                            "ready_process_proof": dict(side_effect=RuntimeError("No Ready owner")),
                            "extract_verified": dict(side_effect=lambda *args, **kwargs: fixture_extract(
                                *args, release_id="new", **kwargs)),
                            "stop_selected": dict(side_effect=[[], [late_host], [],
                                RuntimeError("Independent writer appeared") if independent_writer else []]),
                        }.items():
                            mocks.enter_context(patch.object(installer, name, **kwargs))
                        mocks.enter_context(patch.object(installer.subprocess, "run", side_effect=run))
                        launch = mocks.enter_context(patch.object(installer.subprocess, "Popen"))
                        with self.assertRaisesRegex(RuntimeError, "Installer owner package-install exited 1"):
                            installer.autonomous_worker(request)
                        launch.assert_not_called()
                        retire_calls = [call for call in installer.stop_selected.call_args_list
                                        if not call.kwargs.get("inspect_only")]
                        self.assertEqual(len(retire_calls), 1)
                        self.assertTrue(installer.stop_selected.call_args.kwargs["inspect_only"])
                    self.assertEqual(actions, ["previous", "package-preflight", "package-preflight", "create", "codex-preflight", "force-begin",
                                               "apply-begin", "package-install", "unknown", "wait-wake"])
                    self.assertIn("Independent writer appeared" if independent_writer else
                                  "Previous runtime lexical launch root could not be verified",
                                  (cache/"worker.log").read_text(encoding="utf-8"))

    @unittest.skipUnless(os.environ.get("AGENT_HUB_LEGACY_PACKAGE_FIXTURE") and
                         os.environ.get("AGENT_HUB_LEGACY_PACKAGE_SHA256"), "exact legacy ZIP and SHA-256 required")
    def test_current_recipient_installs_unchanged_legacy_zip_in_both_version_directions(self):
        archive = Path(os.environ["AGENT_HUB_LEGACY_PACKAGE_FIXTURE"])
        checksum = os.environ["AGENT_HUB_LEGACY_PACKAGE_SHA256"]
        with tempfile.TemporaryDirectory(prefix="hub-legacy-recipient-") as temp:
            base = Path(temp)
            root, package = base/"recipient", base/"verified"
            root.mkdir()
            descriptor = installer.extract_verified(archive, checksum, package)
            self.assertEqual(descriptor["publicVersion"], "2.2.0")
            original_manifest = (package/"runtime/runtime-manifest.json").read_bytes()
            script = base/"installer-owner.mjs"
            script.write_text(installer.OWNER_MODULE, encoding="utf-8")
            (root/"data").mkdir()
            marker = root/"data"/"keep-data"
            marker.write_bytes(b"fixture data")
            node = shutil.which("node")

            def invoke(action, value=None, *, check=True):
                args = [node, str(script), str(package), str(root), "legacy-fixture", action]
                if value is not None:
                    input_file = base/("input-"+action+".json")
                    input_file.write_text(json.dumps(value), encoding="utf-8")
                    args.append(str(input_file))
                completed = subprocess.run(args, capture_output=True, encoding="utf-8",
                                           env=installer.clean_installer_environment(), timeout=120)
                if not check:
                    return completed
                self.assertEqual(completed.returncode, 0, completed.stderr)
                return json.loads(completed.stdout)

            for version, number in [("2.1.7", 29900000), ("2.3.0", 29999999)]:
                with self.subTest(previous=version):
                    if not (package/"runtime").exists():
                        package = base/"verified-replay"
                        installer.extract_verified(archive, checksum, package, installed_runtime=root)
                        self.assertFalse((package/"runtime").exists())
                        self.assertEqual((package/"runtime-manifest.public.json").read_bytes(), original_manifest)
                    release = "current-"+version
                    current = root/"releases"/release
                    current.mkdir(parents=True)
                    installer._write_record(current/"package.json", dict(name="agent-hub", version=version))
                    installer._write_record(current/"runtime-manifest.json", dict(releaseId=release, version=version,
                        releaseVersion=f"{version}+build.{number}", publicVersion=version, buildNumber=number,
                        versionScheme="semver-build-v1", files=[]))
                    pointer = root/"current.json"
                    pointer.write_text(json.dumps(dict(current=release)), encoding="utf-8")
                    previous = invoke("previous")
                    proof = invoke("package-preflight", previous)
                    self.assertEqual(proof["releaseId"], descriptor["releaseId"])
                    self.assertEqual(installer._read_record(pointer)["current"], release)
                    drift = invoke("package-install", dict(previous=previous, package={**proof, "manifestSha256": "0"*64}),
                                   check=False)
                    self.assertIn("Selected package changed after preflight", drift.stderr)
                    self.assertEqual(installer._read_record(pointer)["current"], release)
                    result = invoke("package-install", dict(previous=previous, package=proof, projectRoot=str(root)))
                    self.assertFalse(result["restarted"])
                    self.assertEqual(installer._read_record(pointer)["current"], descriptor["releaseId"])
                    installed_manifest = root/"releases"/descriptor["releaseId"]/"runtime-manifest.json"
                    self.assertEqual(installed_manifest.read_bytes(), original_manifest)
                    self.assertEqual(marker.read_bytes(), b"fixture data")

    @unittest.skipUnless(shutil.which("node"), "Node process fixture")
    def test_package_preflight_checks_identity_but_accepts_any_version_or_build_order(self):
        for public, build, eligible, calendar in [("2.2.0", 29934325, True, None), ("2.1.7", 29934375, True, None),
                                                  ("2.1.6", 29934377, True, None), ("2.2.0", 29934326, False, None),
                                                  ("2.2.0", 29934326, True, "2026.10.12"),
                                                  ("2.2.0", 29934326, True, "2026.10.99"),
                                                  ("2.2.0", 29934326, True, "2026.11.18")]:
            with self.subTest(public=public, build=build, calendar=calendar), tempfile.TemporaryDirectory() as temp:
                base = Path(temp)
                root, cache = base/"hub", base/"scratch"
                previous, runtime = root/"releases/temporary", cache/"verified/runtime"
                previous.mkdir(parents=True)
                runtime.mkdir(parents=True)
                archive = base/"test.zip"
                archive.touch()
                for location, release, version, number in [(previous, "temporary", "2.1.7", 29934376),
                                                            (runtime, "target", public, build)]:
                    if location == previous and calendar:
                        installer._write_record(location/"package.json", dict(name="agent-hub", version=calendar))
                        installer._write_record(location/"runtime-manifest.json", dict(
                            releaseId=release, version=calendar, releaseVersion=calendar+".1", files=[]))
                        continue
                    installer._write_record(location/"package.json", dict(name="agent-hub", version=version))
                    installer._write_record(location/"runtime-manifest.json", dict(releaseId=release,
                        version=version, publicVersion=version, releaseVersion=f"{version}+build.{number}",
                        buildNumber=number + int(release == "target" and not eligible),
                        versionScheme="semver-build-v1", publicationRevision="a"*40, files=[]))
                for name in ("src/infrastructure/filesystem/runtime-manifest-verifier.mjs",
                             "src/domain/agent-hub-version.mjs", "src/domain/runtime-package-identity.mjs",
                             "src/runtime/runtime-manager.mjs", "src/infrastructure/filesystem/runtime-security.mjs",
                             "src/infrastructure/process/publication-lock.mjs", "src/infrastructure/filesystem/config.mjs"):
                    module = runtime/name
                    module.parent.mkdir(parents=True, exist_ok=True)
                    module.write_text("export * from " + json.dumps((SOURCE.parents[1]/name).as_uri()), encoding="utf-8")
                target_manifest = runtime/"runtime-manifest.json"
                installer._write_record(runtime.parent/"package-manifest.json", dict(schema=1, releaseId="target",
                    version=f"{public}+build.{build}", sourceCommit="a"*40, files=[dict(
                        path="runtime/runtime-manifest.json", sha256=installer.file_hash(target_manifest))]))
                installer._write_record(root/"current.json", dict(current="temporary"))
                request = cache/"request.json"
                installer._write_record(request, dict(runtimeRoot=str(root), runtimeIdentity=installer._directory_identity(root),
                    archive=str(archive), sha256=installer.file_hash(archive), operationId="package-preflight-fixture",
                    installerSha256="a"*64, mode="wait"))
                run = subprocess.run
                stages = []

                def real_owner(args, **options):
                    if args[1] == "-e":
                        return run(args, **options)
                    stages.append(args[5])
                    if args[5] == "wait-probe":
                        return subprocess.CompletedProcess(args, 0, json.dumps(dict(
                            live=True, ready=True, process=dict(pid=102, releaseId="temporary", instanceId="fixture"),
                            installerCutover=dict(protocol=1))), "")
                    return run(args, **options)

                def extract_fixture(_archive, _checksum, destination, **_options):
                    shutil.move(runtime.parent, destination)
                    return dict(releaseId="target")

                with ExitStack() as mocks:
                    previous_processes = [dict(pid=101), dict(pid=102)]
                    mocks.enter_context(patch.object(installer, "extract_verified", side_effect=extract_fixture))
                    for name, result in (("verified_worker_scope", dict(pid=os.getpid())),
                                         ("ready_process_proof", (previous_processes, (root, root))),
                                         ("read_update_original", None)):
                        mocks.enter_context(patch.object(installer, name, return_value=result))
                    mocks.enter_context(patch.object(installer.subprocess, "run", side_effect=real_owner))
                    retire = mocks.enter_context(patch.object(installer, "stop_selected"))
                    launch = mocks.enter_context(patch.object(installer.subprocess, "Popen", wraps=subprocess.Popen))
                    pattern = "cannot confirm wait-current" if eligible else "package-preflight exited"
                    with self.assertRaisesRegex(RuntimeError, pattern):
                        installer.autonomous_worker(request)
                    retire.assert_not_called()
                    self.assertTrue(all(Path(call.args[0][0]).name.lower() in ("node", "node.exe")
                                        for call in launch.call_args_list))
                self.assertEqual(stages, ["previous", "package-preflight"]
                                 + (["package-preflight", "wait-probe"] if eligible else []))
                self.assertFalse(installer._read_record(cache/"failure.json")["effectsAdmitted"])
                self.assertFalse((cache/"backup").exists())
                if not eligible:
                    self.assertIn("Manifest version scheme/build mismatch",
                                  (cache/"owner-package-preflight.stderr").read_text(encoding="utf-8"))

    @unittest.skipUnless(shutil.which("node"), "Node process fixture")
    def test_lost_force_begin_ack_does_not_hold_message_admission(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp).resolve()
            runtime = base / "hub"
            (runtime / "data").mkdir(parents=True)
            cache = base / "cache"
            package = cache / "verified"
            package.mkdir(parents=True)
            (package / "package-manifest.json").touch()
            real_run = subprocess.run
            real_run(["node", "-e", "require('fs').symlinkSync(process.argv[1],process.argv[2],'junction')",
                      str(SOURCE.parents[1]), str(package / "runtime")], check=True, capture_output=True)
            archive = base / "archive.zip"
            archive.touch()
            request = cache / "request.json"
            installer._write_record(request, dict(
                runtimeRoot=str(runtime), runtimeIdentity=installer._directory_identity(runtime),
                archive=str(archive), operationId="force-lost-begin-ack", mode="force",
                installerSha256="a" * 64, sha256="b" * 64))
            host = dict(pid=101, created="100", image=str(runtime / "AgentHub.RuntimeHost.exe"))
            node = dict(pid=102, created="120", image="node.exe")
            actions = []

            def observe(args, **kwargs):
                if args[1] == "-e":
                    return real_run(args, **kwargs)
                action = args[5]
                actions.append(action)
                if action in ("previous", "package-preflight"):
                    return subprocess.CompletedProcess(args, 0, json.dumps(dict(releaseId="old", manifestSha256="a" * 64)), "")
                if action == "package-preflight":
                    return subprocess.CompletedProcess(args, 0, "{}", "")
                if action == "codex-preflight":
                    return subprocess.CompletedProcess(args, 0, '{"status":"eligible"}', "")
                result = real_run(args, **kwargs)
                if action == "force-begin":
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(json.loads(result.stdout)["phase"], "installer-stopping")
                    return subprocess.CompletedProcess(args, 0, "", "")
                return result

            def extracted(*args, **kwargs):
                descriptor = fixture_extract(*args, release_id="new", **kwargs)
                payload = args[2]/"runtime"
                payload.rmdir()
                real_run(["node","-e","require('fs').symlinkSync(process.argv[1],process.argv[2],'junction')",
                    str(SOURCE.parents[1]), str(payload)], check=True, capture_output=True)
                return descriptor

            with ExitStack() as mocks:
                mocks.enter_context(patch.object(installer, "verified_worker_scope",
                                               return_value=dict(pid=os.getpid(), outsideAllJobs=True)))
                mocks.enter_context(patch.object(installer, "ready_process_proof",
                                               return_value=([host, node], (runtime, runtime))))
                mocks.enter_context(patch.object(installer, "extract_verified", side_effect=extracted))
                stop = mocks.enter_context(patch.object(installer, "stop_selected"))
                mocks.enter_context(patch.object(installer.subprocess, "run", side_effect=observe))
                with self.assertRaises((ValueError, RuntimeError)):
                    installer.autonomous_worker(request)
                stop.assert_not_called()

            owner = cache / "installer-owner.mjs"
            read = real_run(["node", str(owner), str(package), str(runtime), "force-lost-begin-ack", "read"],
                            check=True, capture_output=True, encoding="utf-8")
            receipt = json.loads(read.stdout)
            gate_module = (SOURCE.parents[1] / "src/application/installer-cutover.mjs").as_uri()
            gate = real_run(["node", "--input-type=module", "-e",
                             f"import{{installerAdmissionClosed}}from {json.dumps(gate_module)};"
                             "console.log(installerAdmissionClosed(JSON.parse(process.argv[1])));", read.stdout],
                            check=True, capture_output=True, encoding="utf-8")
            closed = json.loads(gate.stdout)
            self.assertEqual(receipt["phase"], "installer-force-refused-before-stop")
            self.assertEqual(receipt["status"], "failed")
            self.assertEqual(actions[-2:], ["force-begin-refused", "wait-wake"])
            self.assertFalse(installer._read_record(cache / "failure.json")["effectsAdmitted"])
            self.assertFalse(closed, "A worker that exited before calling native stop cannot hold message admission")


    def test_rejected_codex_signature_preflight_records_terminal_refusal_without_stop(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root, cache, local = base / "hub", base / "scratch", base / "local"
            data, runtime = root / "data", cache / "verified/runtime"
            data.mkdir(parents=True)
            runtime.mkdir(parents=True)
            bundle = local / "OpenAI/Codex/bin/old"
            bundle.mkdir(parents=True)
            rejected = bundle.parent / "new/codex.exe"
            rejected.parent.mkdir()
            rejected.write_bytes(b"inert unsigned main executable fixture")
            executable = bundle / "codex.exe"
            original = dict(schemaVersion=1, lastKnownGood=dict(
                path=str(executable.resolve()), sha256="A" * 64,
                version="0.151.0", publisher='CN="OpenAI Opco, LLC", O=OpenAI', source="desktop"))
            state = data / "codex-executable-state.json"
            installer._write_record(state, original)
            before = state.read_bytes()
            source_root = SOURCE.parents[1]
            for name in (
                "src/infrastructure/filesystem/config.mjs",
                "src/infrastructure/process/codex-executable-update-service.mjs",
                "src/infrastructure/process/codex-executable.mjs",
                "src/infrastructure/persistence/maintenance-operation-store.mjs",
            ):
                output = runtime / name
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text("export * from " + json.dumps((source_root / name).as_uri()),
                                  encoding="utf-8")
            installer._write_record(root / "config.json", dict(components={}, projectRoot=str(root)))
            installer._write_record(root / "current.json", dict(current="old"))
            installer._write_record(cache / "verified/package-manifest.json", dict(releaseId="new"))
            archive = base / "archive.zip"
            archive.touch()
            request = cache / "request.json"
            installer._write_record(request, dict(runtimeRoot=str(root),
                runtimeIdentity=installer._directory_identity(root), archive=str(archive),
                sha256=installer.file_hash(archive), operationId="codex-preflight-test",
                installerSha256="a" * 64, mode="force"))

            real_run = subprocess.run
            calls = []

            def run(args, **kwargs):
                if args[1] == "-e":
                    return real_run(args, **kwargs)
                action = args[5]
                calls.append(action)
                if action in ("previous", "package-preflight"):
                    return subprocess.CompletedProcess(args, 0, json.dumps(
                        dict(releaseId="old", manifestSha256="b" * 64)), "")
                if action == "package-preflight":
                    return subprocess.CompletedProcess(args, 0, "{}", "")
                return real_run(args, **kwargs)

            def extracted(*args, **kwargs):
                descriptor = fixture_extract(*args, release_id="new", **kwargs)
                shutil.copytree(runtime, args[2]/"runtime", dirs_exist_ok=True)
                return descriptor

            with ExitStack() as mocks:
                mocks.enter_context(patch.dict(os.environ, {"LOCALAPPDATA": str(local),
                                                            "USERPROFILE": str(base / "profile")}))
                mocks.enter_context(patch.object(installer, "extract_verified", side_effect=extracted))
                mocks.enter_context(patch.object(installer, "verified_worker_scope",
                                                  return_value=dict(pid=os.getpid())))
                mocks.enter_context(patch.object(installer.subprocess, "run", side_effect=run))
                stop = mocks.enter_context(patch.object(installer, "stop_selected"))
                installer.autonomous_worker(request)
                stop.assert_called_once_with(root, inspect_only=True)
            self.assertEqual(calls, ["previous", "package-preflight", "package-preflight",
                                     "create", "codex-preflight", "codex-preflight-blocked"])
            original_readback = installer.read_update_original(root, "codex-preflight-test")
            status = installer.original_status("codex-preflight-test", original_readback)
            self.assertEqual(status["status"], "failed")
            self.assertEqual(status["phase"], "codex-preflight-blocked")
            self.assertRegex(status["codexPreflight"]["rejection"], r"^Codex executable signature is not trusted \(\w+\)$")
            self.assertEqual(status["codexPreflight"]["reason"], "no-eligible-trusted-codex")
            self.assertEqual(installer._read_record(cache / "result.json"), original_readback)
            self.assertEqual(installer._read_record(root / "current.json")["current"], "old")
            self.assertEqual(state.read_bytes(), before)
            self.assertFalse((cache / "retired.json").exists())
            self.assertFalse((cache / "backup").exists())

    def test_worker_does_not_require_an_interactive_desktop_shell(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);marker=base/'completed';c,w,k=installer.native_api()
            class Native:
                def __getattr__(self,key):return getattr(c,key)
                def WinDLL(self,name,*args,**kwargs):
                    if name=='user32':raise OSError('No interactive desktop shell in this fixture')
                    return c.WinDLL(name,*args,**kwargs)
            with patch.object(installer,'native_api',return_value=(Native(),w,k)):
                proof=installer.independent_worker([sys.executable,'-c',"from pathlib import Path;Path("+repr(str(marker))+").touch()"],base,installer.clean_installer_environment())
            handle=k.OpenProcess(0x1000|0x100000,False,proof['pid'])
            if handle:
                try:self.assertEqual(k.WaitForSingleObject(handle,10000),0)
                finally:k.CloseHandle(handle)
            self.assertTrue(marker.exists())

    def test_provider_refusal_keeps_one_creation_intent_and_original_readback(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);request=dict(operationId='same-original')
            installer._write_record(base/'request.json',request)
            def refused(command,**kwargs):
                data=json.loads(kwargs['input'])
                reply=dict(returnValue=2,pid=None)
                installer._write_record(Path(data['result']),reply)
                return subprocess.CompletedProcess(command,0,json.dumps(reply),'')
            with patch.object(installer.subprocess,'run',side_effect=refused) as provider:
                with self.assertRaisesRegex(RuntimeError,'refused creation: 2'):
                    installer.independent_worker([sys.executable,'-c','raise AssertionError()'],base,installer.clean_installer_environment())
                self.assertEqual(provider.call_count,1)
            self.assertEqual(installer._read_record(base/'request.json'),request)
            self.assertEqual(installer._read_record(base/'worker-create-intent.json')['operationId'],'same-original')
            self.assertFalse((base/'worker-verified-suspended.json').exists())
            self.assertTrue((base/'worker-dispatch-failure.json').exists())

    def dispatch_cli_args(self, base):
        root = base / "private-installation-path"
        (root / "data").mkdir(parents=True)
        archive = base / "private-archive-name.zip"
        archive.touch()
        return root, [str(SOURCE), "--archive", str(archive), "--sha256", installer.file_hash(archive),
                      "--runtime-root", str(root), "--scratch-root", str(base / "scratch"),
                      "--mode", "force", "--operation-id", "same-original"]

    def read_dispatch_cli_failure(self):
        err, out = io.StringIO(), io.StringIO()
        with redirect_stderr(err), redirect_stdout(out), self.assertRaises(SystemExit) as outcome:
            installer.autonomous_main()
        self.assertEqual(outcome.exception.code, 1)
        self.assertEqual(out.getvalue(), "")
        self.assertNotIn("private", err.getvalue())
        return json.loads(err.getvalue())

    def test_cli_reports_dispatch_failure_without_private_input_or_second_creation(self):
        for record_saved in (True, False):
            with self.subTest(record_saved=record_saved), tempfile.TemporaryDirectory() as temp:
                base = Path(temp)
                root, args = self.dispatch_cli_args(base)
                write_record = installer._write_record

                def write_or_refuse(path, value):
                    if not record_saved and path.name == "worker-dispatch-failure.json":
                        raise OSError("private record path unavailable")
                    write_record(path, value)

                def refuse_provider(command, **kwargs):
                    reply = dict(returnValue=2, pid=None)
                    write_record(Path(json.loads(kwargs["input"])["result"]), reply)
                    return subprocess.CompletedProcess(command, 0, json.dumps(reply), "private provider output")

                with patch.object(sys, "argv", args), patch.object(installer, "_write_record", side_effect=write_or_refuse), \
                     patch.object(installer.subprocess, "run", side_effect=refuse_provider) as provider:
                    report = self.read_dispatch_cli_failure()
                    self.assertEqual(report["kind"], "installer-worker-dispatch-failed")
                    self.assertEqual(report["operationId"], "same-original")
                    self.assertEqual(report["installerSha256"], installer.file_hash(SOURCE))
                    self.assertEqual(report["stage"], "wmi-reply")
                    self.assertEqual(report["reason"], "wmi-create-refused")
                    self.assertEqual(report["providerExitCode"], 0)
                    self.assertEqual(report["providerReturnValue"], 2)
                    self.assertIs(report["failureRecordSaved"], record_saved)
                    self.assertIs(type(report["callerOutsideAllJobs"]), bool)
                    self.assertIs(report["workerIdentityVerified"], False)
                    self.assertIsNone(report["workerOutsideAllJobs"])
                    self.assertIsNone(report["workerJoined"])
                    self.assertIs(report["resumeAttempted"], False)
                    if record_saved:
                        self.assertEqual(self.read_dispatch_cli_failure(), report)
                    self.assertEqual(provider.call_count, 1)
                self.assertIsNone(installer.read_update_original(root, "same-original"))

    def test_cli_distinguishes_wmi_reply_failures_and_reads_them_back_without_replay(self):
        cases = [
            ("private unparseable stdout", {"returnValue": 2, "pid": None}, "wmi-reply-invalid", None),
            ('{"returnValue":0,"pid":123}', None, "wmi-result-unreadable", None),
            ('{"returnValue":0,"pid":123}', {"returnValue": 0, "pid": 456}, "wmi-reply-mismatch", None),
            ('{"returnValue":2,"pid":123}', {"returnValue": 2, "pid": 123}, "wmi-reply-invalid", 2),
        ]
        for stdout, record, reason, return_value in cases:
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as temp:
                root, args = self.dispatch_cli_args(Path(temp))

                def wmi_reply(command, **kwargs):
                    if record is not None:
                        installer._write_record(Path(json.loads(kwargs["input"])["result"]), record)
                    return subprocess.CompletedProcess(command, 0, stdout, "")

                with patch.object(sys, "argv", args), patch.object(installer.subprocess, "run", side_effect=wmi_reply) as provider:
                    report = self.read_dispatch_cli_failure()
                    self.assertEqual(report["stage"], "wmi-reply")
                    self.assertEqual(report["reason"], reason)
                    self.assertEqual(report["providerExitCode"], 0)
                    self.assertEqual(report["providerReturnValue"], return_value)
                    self.assertIs(report["workerIdentityVerified"], False)
                    self.assertIs(report["resumeAttempted"], False)
                    self.assertEqual(self.read_dispatch_cli_failure(), report)
                    self.assertEqual(provider.call_count, 1)
                self.assertIsNone(installer.read_update_original(root, "same-original"))

    def test_cli_reports_worker_preparation_failure_without_path_or_worker(self):
        for stage in ("working-directory", "prepare-worker"):
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as temp:
                root, args = self.dispatch_cli_args(Path(temp))
                resolve = Path.resolve

                def denied_directory(path, *args, **kwargs):
                    if path.name.startswith("agenthub-autonomous-"):
                        raise PermissionError("private working directory")
                    return resolve(path, *args, **kwargs)

                denial = (patch.object(Path, "resolve", denied_directory) if stage == "working-directory"
                          else patch.object(installer.shutil, "copyfile", side_effect=PermissionError("private source path")))
                with patch.object(sys, "argv", args), denial, patch.object(installer.subprocess, "run") as provider:
                    report = self.read_dispatch_cli_failure()
                    self.assertEqual(report["stage"], stage)
                    self.assertEqual(report["reason"], f"{stage}-failed")
                    self.assertIsNone(report["providerExitCode"])
                    self.assertIs(report["workerIdentityVerified"], False)
                    self.assertIs(report["resumeAttempted"], False)
                    self.assertIs(report["failureRecordSaved"], stage == "prepare-worker")
                    if report["failureRecordSaved"]:
                        self.assertEqual(self.read_dispatch_cli_failure(), report)
                    provider.assert_not_called()
                self.assertIsNone(installer.read_update_original(root, "same-original"))


if __name__ == "__main__":
    unittest.main()
