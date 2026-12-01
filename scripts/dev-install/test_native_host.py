#!/usr/bin/env python3
"""Exercise each native host entry from a rendered packet."""

from datetime import datetime, timezone
import hashlib
import io
import json
import os
from pathlib import Path
from runpy import run_path
import shlex
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
from threading import Thread
from types import SimpleNamespace
import unittest
from unittest.mock import patch


HERE = Path(__file__).resolve().parent
RENDER = run_path(str(HERE / "render.py"))
RUN = "20000101T010203Z"


class NativeHostTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.packet = Path(directory.name) / "host"
        identity = json.loads(
            (HERE / "fixtures/host-identity.example.json").read_bytes()
        )
        RENDER["render_host"](identity, RUN, "a" * 40, [], self.packet)
        self.env = dict(
            shlex.split(line)[1].split("=", 1)
            for line in (self.packet / "host.env").read_text().splitlines()
        )
        self.checksums = dict(
            reversed(line.split("  ", 1))
            for line in (self.packet / "SHA256SUMS").read_text().splitlines()
        )

    def entry(self, name):
        path = self.packet / name
        self.assertTrue(path.is_file(), f"{name} is absent from the host packet")
        self.assertEqual(
            self.checksums.get(name), hashlib.sha256(path.read_bytes()).hexdigest()
        )
        return path

    def refuses(self, name, args, receipt):
        result = subprocess.run(
            [sys.executable, "-I", "-B", self.entry(name), *args],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        self.assertEqual(result.returncode, 75, result.stderr)
        self.assertIn(receipt, result.stderr)

    def test_driver_prepare(self):
        self.driver_action(self.entry("native-driver.py"), "prepare")

    def test_driver_install(self):
        self.driver_action(self.entry("native-driver.py"), "install")

    def test_driver_recover(self):
        driver = self.entry("native-driver.py")
        self.driver_action(driver, "recover")
        mutant = self.packet.parent / "mutated-driver.py"
        source = driver.read_text()
        original = 'args[0] in ("prepare", "install", "recover")'
        self.assertIn(original, source)
        mutant.write_text(
            source.replace(original, 'args[0] in ("prepare", "install")', 1)
        )
        with self.assertRaises(AssertionError):
            self.driver_action(mutant, "recover")
        print("DEV_HOST_MUTATION_RED missing-recover-action", flush=True)

    def driver_action(self, path, action):
        result = subprocess.run(
            [sys.executable, "-I", "-B", path, action, self.packet, "--target", "dev"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        expected = "HOLD_DEV_DRIVER_CUSTODY" if os.geteuid() else "HOLD_DEV_DRIVER_WORK"
        self.assertEqual((result.returncode, result.stderr.strip()), (75, expected))

    def test_invalid_environment_refuses_before_prepare_side_effects(self):
        scope = run_path(str(self.entry("native-driver.py")))["prepare"].__globals__
        work = self.packet.parent / "work"
        work.mkdir()
        config = self.packet.parent / "config"
        config.mkdir()
        (config / "host-identity.json").write_text(
            json.dumps({"GHCR_PULL_HOURS_UTC": [23, 15]})
        )
        guest = {"original_env": "/fixture/dev.env"}
        raw = b"verified offer"

        def refuse(*args):
            self.assertEqual(args[0], guest)
            raise scope["Hold"]("HOLD_DEV_DRIVER_GUEST_ENV")

        seal = {
            "RENDER": {"load_identity": lambda path: guest},
            "RECEIPTS": {"json_bytes": lambda offer: raw},
        }
        with (
            patch.dict(
                scope,
                {
                    "CONFIG": config,
                    "private": lambda path: path,
                    "guest_env_digest": refuse,
                },
            ),
            self.assertRaisesRegex(scope["Hold"], "HOLD_DEV_DRIVER_GUEST_ENV"),
        ):
            scope["prepare"](work, {}, raw, b"manifest", seal, {})
        self.assertEqual(list(work.iterdir()), [])

    def test_changed_sealed_environment_refuses_before_native_lease(self):
        scope = run_path(str(self.entry("native-driver.py")))["run"].__globals__
        work = self.packet.parent / "work"
        guest = work / "sealed/guest"
        guest.mkdir(parents=True)
        snapshot = str(scope["snapshot_path"]("a" * 64))
        (guest / "packet.json").write_text(
            json.dumps(
                {
                    "identity": {},
                    "run": {"env_sha256": "a" * 64, "env_snapshot": snapshot},
                }
            )
        )
        seal = {"checkout_env": lambda work: {"PATH": "/usr/bin"}, "NODE_BIN": "/node"}

        def native(*args, **kwargs):
            self.fail("The native lease started with a changed environment")

        with (
            patch.dict(
                scope,
                {
                    "candidate": lambda work: ({}, b"", b""),
                    "custody": lambda *args: None,
                    "private": lambda path: path,
                    "run_path": lambda path: seal,
                    "verified_packet": lambda *args: self.packet,
                    "guest_env_digest": lambda *_: "b" * 64,
                    "command": native,
                },
            ),
            self.assertRaisesRegex(scope["Hold"], "HOLD_DEV_DRIVER_GUEST_ENV"),
        ):
            scope["run"]("install", work)

    def test_unstarted_sealed_candidate_preserves_recovery_admission(self):
        scope = run_path(str(self.entry("native-driver.py")))[
            "recovery_needs_lease"
        ].__globals__
        config = self.packet.parent / "config"
        config.mkdir()
        (config / "host-identity.json").write_text(
            json.dumps({"LEASE_PREFIX": "fixture"})
        )
        record = self.packet / "step-record"
        seal = {
            "HOST": {
                "dev_step_record_path": lambda profile: record,
                "step_receipt": lambda path: (json.loads(path.read_bytes()), ""),
            }
        }
        with patch.dict(scope, {"CONFIG": config, "private": lambda path: path}):
            with patch.dict(
                scope, {"command": lambda *a, **kw: SimpleNamespace(stdout=b"inactive")}
            ):
                self.assertFalse(scope["recovery_needs_lease"](self.packet, seal))
            with (
                patch.dict(
                    scope,
                    {"command": lambda *a, **kw: SimpleNamespace(stdout=b"active")},
                ),
                self.assertRaisesRegex(scope["Hold"], "HOLD_DEV_DRIVER_LEASE"),
            ):
                scope["recovery_needs_lease"](self.packet, seal)
            record.write_text(json.dumps({"run_id": RUN}))
            self.assertTrue(scope["recovery_needs_lease"](self.packet, seal))
        record.write_text(json.dumps({"run_id": "20000101T010204Z"}))

        def foreign_record_is_unstarted(module):
            with patch.dict(
                module,
                {
                    "CONFIG": config,
                    "private": lambda path: path,
                    "command": lambda *_a, **_kw: SimpleNamespace(stdout=b"inactive"),
                },
            ):
                self.assertFalse(module["recovery_needs_lease"](self.packet, seal))

        self.mutation(
            "recovery-foreign-step",
            "native-driver.py",
            'if record["run_id"] == run:',
            "if True:",
            foreign_record_is_unstarted,
        )

    def test_unstarted_recovery_refuses_invalid_environment_without_lock(self):
        scope = run_path(str(self.entry("native-driver.py")))["run"].__globals__
        seal = {
            "checkout_env": lambda _work: {"PATH": "/usr/bin"},
            "NODE_BIN": "/node",
            "RENDER": {"load_identity": lambda _path: {}},
        }

        def no_lock(*_args, **_options):
            self.fail("Unstarted recovery reached a shared command")

        def refuse(*_):
            raise scope["EnvironmentRefused"]()

        with (
            patch.dict(
                scope,
                {
                    "candidate": lambda _work: ({}, b"", b""),
                    "custody": lambda *_: None,
                    "run_path": lambda _path: seal,
                    "private": lambda path: path,
                    "guest_env_digest": refuse,
                    "command": no_lock,
                    "unstarted_recovery": no_lock,
                },
            ),
            self.assertRaises(scope["EnvironmentRefused"]),
        ):
            scope["run"]("recover", self.packet.parent / "unsealed")

    def test_manual_environment_uses_the_sealed_guest_and_validator(self):
        scope = run_path(str(self.entry("native-driver.py")))[
            "check_manual_environment"
        ].__globals__
        guest = self.packet.parent / "guest"
        guest.mkdir()
        manifest = guest / "packet.json"
        identity = {"original_env": "/fixture/dev.env"}
        snapshot = scope["snapshot_path"]("a" * 64)
        raw = json.dumps(
            {
                "identity": identity,
                "run": {"env_sha256": "a" * 64, "env_snapshot": str(snapshot)},
            }
        )
        manifest.write_text(raw)
        sums = f"{hashlib.sha256(manifest.read_bytes()).hexdigest()}  packet.json\n"
        (guest / "SHA256SUMS").write_text(sums)
        expected = hashlib.sha256(sums.encode()).hexdigest()

        def digest(profile, validator, frozen):
            self.assertEqual(profile, identity)
            self.assertEqual(validator, self.entry("preflight-full-env.mjs"))
            self.assertEqual(frozen, snapshot)
            return "a" * 64

        with (
            patch.dict(
                os.environ,
                {
                    "STAGING": str(self.packet.parent / "staging"),
                    "GUEST_PACKET_SHA256": expected,
                },
            ),
            patch.dict(
                scope, {"private": lambda path: path, "guest_env_digest": digest}
            ),
        ):
            scope["check_manual_environment"](self.packet)
            manifest.write_text("{}")
            with self.assertRaisesRegex(scope["Hold"], "HOLD_DEV_DRIVER_SEAL"):
                scope["check_manual_environment"](self.packet)

    def test_driver_terminal_receipts_are_handled_by_agent(self):
        driver = run_path(str(self.entry("native-driver.py")))
        agent = run_path(str(HERE / "templates/dev-deploy.py"))
        self.assertEqual(
            {action for action, _ in driver["LEASE_RECEIPTS"]}, {"install", "recover"}
        )
        for action, receipts in (
            ("install", agent["INSTALL_RECEIPTS"]),
            ("recover", agent["RECOVERY_RECEIPTS"]),
        ):
            actual = {
                code.encode("ascii")
                for (verb, _), code in driver["LEASE_RECEIPTS"].items()
                if action == verb
            }
            self.assertTrue(actual <= receipts.keys(), actual - receipts.keys())

    def test_engine_free(self):
        path = self.entry("engine-free.py")
        self.assertEqual(self.env["ENGINE_FREE"], str(path))
        self.refuses(path.name, ["invalid"], "HOLD_ENGINE_BUSY")

    def test_poweroff_helper(self):
        path = self.entry("qmp-poweroff.py")
        self.assertEqual(self.env["POWEROFF_HELPER"], str(path))
        self.assertEqual(self.env["POWEROFF_SHA"], self.checksums[path.name])
        self.refuses(path.name, ["relative.sock", "2"], "HOLD_DEV_CLEAN_SHUTDOWN")

    def test_recovery_distinguishes_an_armed_replacement_from_preflight_failure(self):
        script = self.entry("native-cycle.sh").read_text()
        _, marker, receipt_case = script.partition('case "$accepted" in')
        self.assertTrue(marker)
        (self.packet / "native-started").touch()

        def check(recovery):
            for accepted, expected in [(0, 0), (1, 21), (75, 75), (1, 20)]:
                result = subprocess.run(
                    [
                        "bash",
                        "-c",
                        'STATE="$1"; accepted="$2"; bash() { return 0; }; '
                        "finish_dev_step() { return 0; }; " + marker + recovery,
                        "fixture",
                        self.packet,
                        str(accepted),
                    ],
                    capture_output=True,
                    timeout=10,
                    check=False,
                )
                self.assertEqual(result.returncode, expected, result.stderr)
                if expected == 75:
                    (self.packet / "overlay-verification-armed").touch()

        check(receipt_case)
        (self.packet / "overlay-verification-armed").unlink()
        self.assertIn("overlay-verification-armed", receipt_case)
        with self.assertRaises(AssertionError):
            check(receipt_case.replace("overlay-verification-armed", "native-started"))
        print("DEV_HOST_MUTATION_RED recovery-before-arm", flush=True)

    def mutation(self, name, file, before, after, check):
        source = self.entry(file).read_text()
        self.assertIn(before, source)
        for candidate, should_pass in (
            (source, True),
            (source.replace(before, after, 1), False),
        ):
            scope = {"__file__": str(self.packet / file)}
            exec(compile(candidate, file, "exec"), scope)
            if should_pass:
                check(scope)
            else:
                with self.assertRaises(AssertionError):
                    check(scope)
        print(f"DEV_HOST_MUTATION_RED {name}", flush=True)

    def test_native_recovery_takeover_refusals(self):
        lock = self.packet.parent / "lock" / "active"
        lock.parent.mkdir()
        lock.touch()
        record = self.packet / "dev-step.run"
        previous_run = "20000101T010202Z"
        prefix = "fixture"
        recovery_unit = f"{prefix}-native-recover-{RUN}.service"

        def attempt(
            scope,
            *,
            entry="native-recovery",
            step="native-recover",
            unit=recovery_unit,
            group=None,
            run=RUN,
        ):
            captured = {
                "run_id": run,
                "step": "native-install",
                "started_at": "2000-01-01T01:02:02Z",
                "claim": "a" * 32,
                "lock_device": lock.stat().st_dev,
                "lock_inode": lock.stat().st_ino,
            }
            record.write_text(json.dumps(captured))
            record.chmod(0o600)
            args = SimpleNamespace(
                operation="acquire",
                run_id=RUN,
                step=step,
                entry=entry,
                inherited="",
                started_at="2000-01-01T01:02:03Z",
            )
            actual_group = f"0::/system.slice/{unit}" if group is None else group

            def path(value):
                if value == "/proc/self/cgroup":
                    return SimpleNamespace(read_text=lambda: actual_group + "\n")
                return Path(value)

            with (
                patch.dict(scope, {"Path": path}),
                patch.dict(
                    os.environ,
                    {
                        "DEV_STEP_RECORD": str(record),
                        "DEV_STEP_LOCK": str(lock),
                        "LEASE_UNIT": unit,
                        "LEASE_PREFIX": prefix,
                    },
                ),
                patch("builtins.print"),
            ):
                return scope["update_dev_step_record"](
                    args, lock, lock.stat()
                ), captured

        source = "host-maintenance.py"
        scopes = run_path(str(self.entry(source)))
        good, captured = attempt(scopes["update_dev_step_record"].__globals__)
        self.assertIsNone(good)
        self.assertNotEqual(json.loads(record.read_bytes())["claim"], captured["claim"])
        for label, inputs, before, after, token in (
            (
                "step",
                {"step": "native-install"},
                'args.step != "native-recover"',
                "False",
                "HOLD_DEV_STEP_RECORD",
            ),
            (
                "unit",
                {"unit": "fixture-rollback.service"},
                "or lease\n            != f\"{os.environ.get('LEASE_PREFIX')}-native-recover-{args.run_id}.service\"",
                "or False",
                "HOLD_DEV_STEP_RECORD",
            ),
            (
                "cgroup",
                {"group": "0::/other"},
                'or f"0::/system.slice/{lease}"\n            not in Path("/proc/self/cgroup").read_text().splitlines()',
                "or False",
                "HOLD_DEV_STEP_RECORD",
            ),
            (
                "run",
                {"run": previous_run},
                'and record["run_id"] == args.run_id\n            and record["step"] in',
                'and record["step"] in',
                f"HOLD_DEV_STEP_UNRESOLVED run_id={previous_run}",
            ),
            (
                "direct",
                {"entry": "direct"},
                'recovery = args.entry == "native-recovery"',
                "recovery = True",
                f"HOLD_DEV_STEP_UNRESOLVED run_id={RUN}",
            ),
            (
                "lease",
                {"entry": "lease"},
                'recovery = args.entry == "native-recovery"',
                "recovery = True",
                f"HOLD_DEV_STEP_UNRESOLVED run_id={RUN}",
            ),
        ):
            with self.subTest(label=label):

                def check(scope):
                    actual, prior = attempt(scope, **inputs)
                    self.assertEqual(actual, token)
                    self.assertEqual(json.loads(record.read_bytes()), prior)

                self.mutation(f"native-recovery-{label}", source, before, after, check)

    def test_previous_health_requires_both_exact_healthy_containers(self):
        commit = "a" * 40
        rows = {
            name: {
                "Config": {"Labels": {"org.opencontainers.image.revision": commit}},
                "State": {"Running": True, "Health": {"Status": "healthy"}},
            }
            for name in ("control-api", "portal")
        }
        guest = RENDER["load_identity"](HERE / "fixtures/identity.example.json")
        file = self.packet.parent / "old-held-readback.py"
        file.write_bytes(RENDER["render_guest_checks"](guest)[file.name])
        scope = run_path(str(file))
        scope["verify_health"](rows, commit)
        source = file.read_text()
        for label, before, after, change, error in (
            (
                "revision",
                'row["Config"]["Labels"].get("org.opencontainers.image.revision") != commit',
                "False",
                lambda data: data["portal"]["Config"]["Labels"].clear(),
                ValueError,
            ),
            (
                "stopped",
                'row["State"]["Running"] is not True',
                "False",
                lambda data: data["portal"]["State"].update(Running=False),
                ValueError,
            ),
            (
                "unhealthy",
                'row["State"]["Health"]["Status"] != "healthy"',
                "False",
                lambda data: data["portal"]["State"]["Health"].update(
                    Status="unhealthy"
                ),
                ValueError,
            ),
            (
                "missing",
                "row = rows[name]",
                "if name not in rows:\n            continue\n        row = rows[name]",
                lambda data: data.pop("portal"),
                KeyError,
            ),
        ):
            with self.subTest(label=label):
                broken = json.loads(json.dumps(rows))
                change(broken)
                with self.assertRaises(error):
                    scope["verify_health"](broken, commit)
                self.assertIn(before, source)
                mutated = {"__file__": str(file)}
                exec(
                    compile(source.replace(before, after, 1), str(file), "exec"),
                    mutated,
                )
                with self.assertRaises(AssertionError):
                    with self.assertRaises(error):
                        mutated["verify_health"](broken, commit)
                print(f"DEV_HOST_MUTATION_RED previous-health-{label}", flush=True)

    def shell_entry(self, source, *args, env=None):
        return subprocess.run(
            ["bash", "-c", source, "fixture", *args],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
            env=env,
        )

    def test_overlay_requires_exact_native_lease_mode_and_run(self):
        source = self.entry("overlay-action.sh").read_text()
        _, marker, tail = source.partition('case "$LEASE_UNIT:$MODE" in')
        self.assertTrue(marker)
        gate = marker + tail.partition("esac")[0] + "esac"
        prelude = 'LEASE_PREFIX=fixture; RUN="$1"; LEASE_UNIT="$2"; MODE="$3"; '
        for action, admitted in (
            ("install", {"install", "commit"}),
            ("recover", {"rollback", "commit"}),
        ):
            for mode in ("install", "commit", "rollback", "audit"):
                with self.subTest(action=action, mode=mode):
                    unit = f"fixture-native-{action}-{RUN}.service"
                    if mode in admitted:
                        self.assertEqual(
                            self.shell_entry(
                                prelude + gate, RUN, unit, mode
                            ).returncode,
                            0,
                        )
                    for run in (
                        (RUN,) if mode not in admitted else ("20000101T010202Z",)
                    ):

                        def refused(program):
                            result = self.shell_entry(
                                prelude + program, run, unit, mode
                            )
                            self.assertEqual(
                                (result.returncode, result.stdout.strip()),
                                (75, "HOLD_LEASE_MODE"),
                            )

                        refused(gate)
                        with self.assertRaises(AssertionError):
                            refused(
                                gate.replace(
                                    "*) echo HOLD_LEASE_MODE; exit 75 ;;", "*) ;;"
                                )
                            )
                        print(
                            f"DEV_HOST_MUTATION_RED overlay-{action}-{mode}-{run}",
                            flush=True,
                        )

    def test_native_cycle_refuses_unsafe_lease_transitions(self):
        source = self.entry("native-cycle.sh").read_text()
        bin_dir = self.packet.parent / "bin"
        bin_dir.mkdir()
        launch = bin_dir / "systemd-run"
        launch.write_text("#!/bin/bash\necho FIXTURE_LEASE_STARTED\n")
        launch.chmod(0o700)
        env = os.environ | {"PATH": f"{bin_dir}:{os.environ['PATH']}"}
        prelude = """
stat() { echo directory:0:700; }
grep() { [[ "${*: -1}" == /proc/self/cgroup ]]; }
lease_runtime() { echo "$FIXTURE_RUNTIME"; }
systemctl() { echo "$FIXTURE_UNIT_STATE"; }
dev_step_flock() { touch "$STATE/flock-attempt"; }
environment_check() {
  if [[ "$FIXTURE_ENVIRONMENT" == refused ]]; then
    echo DEV_DEPLOY_ENV_REFUSED
    return 75
  fi
}
hold_dev_step_lock() { echo FIXTURE_STEP_CLAIMED; exit 0; }
"""
        seams = {
            'source "$STATE/host.env"': 'source "$STATE/host.env"\nENGINE_FREE=/bin/true',
            'source "$STATE/dev-step-lock.sh"': ":",
            '/usr/bin/python3 -I -B "$STATE/host-maintenance.py" lease-runtime': "lease_runtime",
            '/usr/bin/python3 -I -B "$STATE/native-driver.py" --check-environment': "environment_check",
        }
        for before, after in seams.items():
            self.assertIn(before, source)
            source = source.replace(before, after)
        (self.packet / "native-started").touch()

        def run(program, args, runtime, unit_state, environment="valid"):
            return self.shell_entry(
                prelude + program,
                args[0],
                self.packet,
                "a" * 40,
                *args[1:],
                env=env
                | {
                    "FIXTURE_RUNTIME": runtime,
                    "FIXTURE_UNIT_STATE": unit_state,
                    "FIXTURE_ENVIRONMENT": environment,
                },
            )

        self.assertEqual(
            run(source, ["recover"], "60", "inactive").stdout.strip(),
            "FIXTURE_LEASE_STARTED",
        )
        self.assertEqual(
            run(source, ["recover", "--lease"], "60", "inactive").stdout.strip(),
            "FIXTURE_STEP_CLAIMED",
        )
        marker = self.packet / "flock-attempt"
        marker.unlink()
        refused = run(source, ["install"], "60", "inactive", "refused")
        self.assertEqual((refused.returncode, refused.stdout), (22, ""))
        self.assertFalse(marker.exists())

        for token, before, after, args, runtime, unit_state in (
            (
                "HOLD_LEASE_RUNTIME",
                '[[ "$runtime" -gt 0 && "$runtime" -lt 57600 ]]',
                "true",
                ["recover"],
                "0",
                "inactive",
            ),
            (
                "HOLD_DEV_INSTALL_ALREADY_STARTED",
                'test ! -e "$STATE/native-started" && test ! -L "$STATE/native-started"',
                "true",
                ["install", "--lease"],
                "60",
                "inactive",
            ),
            (
                "HOLD_DEV_STEP_BUSY",
                "inactive | failed) ;;",
                "inactive | failed | active) ;;",
                ["recover", "--lease"],
                "60",
                "active",
            ),
        ):
            with self.subTest(token=token):

                def refused(program):
                    result = run(program, args, runtime, unit_state)
                    self.assertEqual(
                        (result.returncode, result.stdout.strip()),
                        (75, token),
                        result.stderr,
                    )

                self.assertIn(before, source)
                refused(source)
                with self.assertRaises(AssertionError):
                    refused(source.replace(before, after, 1))
                print(f"DEV_HOST_MUTATION_RED {token}", flush=True)

    def test_driver_refuses_unscoped_targets_and_non_root(self):
        def check(scope):
            main = scope["main"]
            reached = []
            with (
                patch("os.geteuid", return_value=0),
                patch.dict(
                    scope,
                    {
                        "run": lambda *_: "REACHED_NATIVE_ACTION",
                        "check_manual_environment": lambda path, *, validate: (
                            reached.append((path, validate))
                        ),
                    },
                ),
                patch("builtins.print"),
            ):
                self.assertEqual(main(["install", str(self.packet)]), 75)
                self.assertEqual(
                    main(["recover", str(self.packet), "--target", "wrong"]), 75
                )
                self.assertEqual(
                    main(["unknown", str(self.packet), "--target", "dev"]), 75
                )
                self.assertEqual(
                    main(
                        ["--check-environment", str(self.packet), "--target", "wrong"]
                    ),
                    75,
                )
                self.assertFalse(reached)
                self.assertEqual(
                    main(["prepare", str(self.packet), "--target", "dev"]), 0
                )
                self.assertEqual(
                    main(["--check-environment", str(self.packet), "--target", "dev"]),
                    0,
                )
                self.assertEqual(
                    main(["--verify-environment-snapshot", str(self.packet)]), 75
                )
                self.assertEqual(
                    main(
                        [
                            "--verify-environment-snapshot",
                            str(self.packet),
                            "--target",
                            "dev",
                        ]
                    ),
                    0,
                )
                self.assertEqual(reached, [(self.packet, True), (self.packet, False)])

        self.mutation(
            "driver-target",
            "native-driver.py",
            'and args[2:] == ["--target", "dev"]',
            "and True",
            check,
        )
        self.mutation(
            "driver-action",
            "native-driver.py",
            'args[0] in ("prepare", "install", "recover")',
            "True",
            check,
        )

        def unprivileged(scope):
            reached = []
            with (
                patch("os.geteuid", return_value=1000),
                patch.dict(
                    scope,
                    {
                        "run": lambda *_: "REACHED_NATIVE_ACTION",
                        "check_manual_environment": lambda path, **_: reached.append(
                            path
                        ),
                    },
                ),
                patch("builtins.print"),
            ):
                for action in (
                    "install",
                    "--check-environment",
                    "--verify-environment-snapshot",
                ):
                    self.assertEqual(
                        scope["main"]([action, str(self.packet), "--target", "dev"]), 75
                    )
                self.assertFalse(reached)

        self.mutation(
            "driver-root",
            "native-driver.py",
            'require(os.geteuid() == 0, "HOLD_DEV_DRIVER_CUSTODY")',
            "pass",
            unprivileged,
        )

    def test_candidate_binding_refusals(self):
        commit = "a" * 40
        work = self.packet.parent / f"{commit}-17-2"
        work.mkdir()
        raw = b'{"images":{}}'
        (work / "images-manifest.json").write_bytes(raw)
        metadata = {
            "id": work.name,
            "version": 1,
            "commit": commit,
            "previousCommit": "b" * 40,
            "tree": "c" * 40,
            "run": 17,
            "attempt": 2,
            "manifestDigest": "sha256:" + hashlib.sha256(raw).hexdigest(),
        }

        def check(scope, changed, token):
            offer = work / "candidate.json"
            offer.write_text(json.dumps(metadata | changed))
            with patch.dict(
                scope,
                {
                    "STATE": work.parent,
                    "custody": lambda *_: None,
                    "private": lambda p: p,
                },
            ):
                with self.assertRaisesRegex(scope["Hold"], token):
                    scope["candidate"](work)
                offer.write_text(json.dumps(metadata))
                self.assertEqual(scope["candidate"](work)[0], metadata)

        for name, change, before, after, token in (
            (
                "id",
                {"id": f"{commit}-17-1"},
                'offer["id"] == work.name == coordinates',
                "work.name == coordinates",
                "HOLD_DEV_DRIVER_CANDIDATE",
            ),
            (
                "digest",
                {"manifestDigest": "sha256:" + "0" * 64},
                'offer["manifestDigest"] == "sha256:" + hashlib.sha256(manifest).hexdigest()',
                "True",
                "HOLD_DEV_DRIVER_MANIFEST",
            ),
            (
                "tree",
                {"tree": "mismatch"},
                "re.fullmatch(HEX, offer[key])",
                "True",
                "HOLD_DEV_DRIVER_CANDIDATE",
            ),
        ):
            with self.subTest(name=name):
                self.mutation(
                    name,
                    "native-driver.py",
                    before,
                    after,
                    lambda scope: check(scope, change, token),
                )

    def test_engine_memory_and_coordinate(self):
        def check(scope, run, meminfo, refusal):
            admit = scope["admit"]
            with self.assertRaisesRegex(ValueError, refusal):
                admit(run, meminfo)
            admit(RUN, "MemAvailable: 8388608 kB\n")

        self.mutation(
            "engine-low-memory",
            "engine-free.py",
            "int(available) < LEASE_MEMORY_KIB",
            "False",
            lambda scope: check(
                scope, RUN, "MemAvailable: 8388607 kB\n", "insufficient"
            ),
        )
        self.mutation(
            "engine-invalid-run",
            "engine-free.py",
            r'if not re.fullmatch(r"[0-9]{8}T[0-9]{6}(?:\.[0-9]+)?Z", run):',
            "if False:",
            lambda scope: check(
                scope, "invalid", "MemAvailable: 8388608 kB\n", "run ID"
            ),
        )

    def test_uncached_image_pulls_require_approved_window_and_time_to_finish(self):
        def utc(hour, minute=0):
            return datetime(2000, 1, 1, hour, minute, tzinfo=timezone.utc)

        def check(scope):
            admit = scope["admit_pull"]
            for instant in (utc(11), utc(19, 51)):
                with self.assertRaisesRegex(scope["Hold"], "HOLD_TIME_WINDOW"):
                    admit([13, 20], instant)
            admit([13, 20], utc(13))
            admit([20, 13], utc(0))
            with self.assertRaisesRegex(scope["Hold"], "HOLD_DEV_DRIVER_PULL_POLICY"):
                admit([13, 13], utc(13))

        self.mutation(
            "driver-pull-window",
            "native-driver.py",
            'remaining >= PULL_SECONDS, "HOLD_TIME_WINDOW"',
            'True, "HOLD_TIME_WINDOW"',
            check,
        )

    def test_classic_export_proves_the_admitted_archive(self):
        self.check_archive_roundtrip(containerd=False)

    def test_containerd_export_proves_the_admitted_archive(self):
        self.check_archive_roundtrip(containerd=True)

    def check_archive_roundtrip(self, *, containerd):
        verifier = HERE.parent / "release/image_archive.py"
        proof_source = verifier.read_text()
        media = "application/vnd.oci.image.manifest.v1+json"
        mutations = {
            "extra-ref": ("set(indexed.values()) != configs", "False"),
            "platform": (
                '(document.get("os"), document.get("architecture")) != ("linux", "amd64")',
                "False",
            ),
            "manifest-binding": (
                "(digest in want and want[digest] != config)",
                "False",
            ),
            "legacy-config": (
                'or {row["Config"] for row in legacy}\n            != {blob_name(config) for config in configs}',
                "or False",
            ),
            "tagged": (
                'any(row.get("RepoTags") not in (None, []) for row in legacy)',
                "False",
            ),
            "duplicate": ("member.name in members", "False"),
            "oversized": ("not 0 < member.size <= JSON_LIMIT", "not 0 < member.size"),
            "non-regular": ("not member.isfile() or ", ""),
            "media-type": ('entry["mediaType"] not in IMAGE_MANIFESTS', "False"),
        }

        def digest(raw):
            return "sha256:" + hashlib.sha256(raw).hexdigest()

        def entry_path(value):
            return "blobs/sha256/" + value.removeprefix("sha256:")

        def image(name, *, arch="amd64", kind=media):
            config = json.dumps(
                {"architecture": arch, "os": "linux", "variant": name}
            ).encode()
            manifest = json.dumps(
                {
                    "schemaVersion": 2,
                    "mediaType": kind,
                    "config": {"digest": digest(config), "size": len(config)},
                    "layers": [],
                }
            ).encode()
            return SimpleNamespace(
                name=name,
                config=config,
                manifest=manifest,
                media=kind,
                ref=f"ghcr.io/wasalx/{name}@{digest(manifest)}",
            )

        primary_archive = self.packet / "images.tar"
        staged_manifest = self.packet / "images-manifest.json"
        driver = self.entry("native-driver.py")
        scope = {"__file__": str(driver)}
        exec(compile(driver.read_text(), driver.name, "exec"), scope)
        guest = run_path(str(HERE / "templates/guest-run.py"))["load_candidate_images"]

        def make_archive(stream, fault, artifacts):
            members = {}
            descriptors = []
            legacy = []
            for number, artifact in enumerate(artifacts):
                config = digest(artifact.config)
                exported = artifact.manifest
                if (
                    not containerd and fault != "manifest-binding"
                ) or fault == "reference":
                    exported += b"\n"
                key = digest(exported)
                descriptors.append(
                    {"mediaType": artifact.media, "digest": key, "size": len(exported)}
                )
                legacy.append(
                    {"Config": entry_path(config), "RepoTags": None, "Layers": []}
                )
                members[entry_path(key)] = exported + (
                    b" " if not number and fault == "manifest" else b""
                )
                members[entry_path(config)] = artifact.config + (
                    b" " if not number and fault == "config" else b""
                )
            if fault == "reference" and not containerd:
                descriptors.clear()
            if fault == "extra-ref":
                # The legacy table still lists the admitted config so only index coverage holds.
                legacy[-1] = dict(legacy[0])
            if fault == "legacy-config":
                legacy[0]["Config"] = entry_path("sha256:" + "4" * 64)
                members[legacy[0]["Config"]] = artifacts[0].config
            if fault == "tagged":
                legacy[0]["RepoTags"] = ["fixture.invalid/portal:tagged"]
            index = json.dumps({"schemaVersion": 2, "manifests": descriptors}).encode()
            members["manifest.json"] = json.dumps(legacy).encode()
            members["index.json"] = index + (
                b" " * (4 * 1024 * 1024) if fault == "oversized" else b""
            )

            def add(result, name, raw):
                member = tarfile.TarInfo(name)
                member.size = len(raw)
                result.addfile(member, io.BytesIO(raw))

            with tarfile.open(fileobj=stream, mode="w") as result:
                if fault == "non-regular":
                    target = "index-target.json"
                    add(result, target, members.pop("index.json"))
                    member = tarfile.TarInfo("index.json")
                    member.type = tarfile.SYMTYPE
                    member.linkname = target
                    member.size = len(index)
                    result.addfile(member)
                for name, raw in members.items():
                    add(result, name, raw)
                if fault == "duplicate":
                    add(result, "index.json", index)

        def check(fault, source, *, guard_removed=False):
            primary_archive.unlink(missing_ok=True)
            primary = image(
                "portal",
                arch="arm64" if fault == "platform" else "amd64",
                kind="application/vnd.oci.image.index.v1+json"
                if fault == "media-type"
                else media,
            )
            secondary = image("control-api")
            configs = {primary.ref: digest(primary.config)}
            artifacts = [primary]
            if fault == "manifest-binding":
                configs = {
                    primary.ref: digest(secondary.config),
                    secondary.ref: digest(primary.config),
                }
            if fault in ("manifest-binding", "extra-ref"):
                artifacts.append(secondary)
            staged_manifest.write_text(
                json.dumps(
                    {
                        "images": {
                            str(index): {"pullReference": ref, "configDigest": config}
                            for index, (ref, config) in enumerate(configs.items())
                        },
                    }
                )
            )
            ids = (
                {ref.rsplit("@", 1)[1] for ref in configs}
                if containerd
                else set(configs.values())
            )
            proof = {"__file__": str(verifier)}
            exec(compile(source, verifier.name, "exec"), proof)

            def engine(argv, _seconds, **options):
                if argv[3] == "info":
                    raw = str(self.packet).encode()
                elif argv[4] == "inspect":
                    descriptor = f" {argv[-1].rsplit('@', 1)[1]}" if containerd else ""
                    raw = f"32{descriptor}\n".encode()
                elif argv[4] == "save":
                    self.assertEqual(
                        argv[5:], ["--platform", "linux/amd64", *sorted(configs)]
                    )
                    make_archive(options["stdout"], fault, artifacts)
                    raw = b""
                else:
                    self.fail(f"Unexpected engine command: {argv[3:5]}")
                return SimpleNamespace(stdout=raw, returncode=0)

            def prepare():
                scope["image_archive"](
                    primary_archive,
                    {"images": sorted(configs)},
                    staged_manifest.read_bytes(),
                    512,
                    [13, 20],
                    {},
                )

            def guest_proof():
                guest(primary_archive, staged_manifest)

            with (
                patch.dict(scope, {"command": engine, "run_path": lambda _path: proof}),
                patch.dict(guest.__globals__, {"run_path": lambda _path: proof}),
                patch("shutil.disk_usage", return_value=SimpleNamespace(free=10_000)),
                patch.object(
                    subprocess,
                    "run",
                    return_value=SimpleNamespace(
                        stdout="".join(
                            f"Loaded image ID: {value}\n" for value in sorted(ids)
                        ),
                    ),
                ) as load,
            ):
                if fault is None:
                    prepare()
                    guest_proof()
                    load.assert_called_once()
                elif guard_removed:
                    prepare()
                    if fault == "extra-ref" and containerd:
                        with self.assertRaisesRegex(ValueError, "only the verified"):
                            guest_proof()
                    else:
                        guest_proof()
                    load.assert_called_once()
                else:
                    with self.assertRaisesRegex(
                        scope["Hold"], "HOLD_DEV_DRIVER_IMAGES"
                    ):
                        prepare()
                    with self.assertRaises(ValueError):
                        guest_proof()
                    if fault == "reference" and containerd:
                        load.assert_called_once()
                    else:
                        load.assert_not_called()

        for fault in (None, "config", "manifest", "reference", *mutations):
            with self.subTest(fault=fault):
                check(fault, proof_source)
                if fault in mutations:
                    before, after = mutations[fault]
                    self.assertEqual(proof_source.count(before), 1)
                    check(
                        fault,
                        proof_source.replace(before, after, 1),
                        guard_removed=True,
                    )
                    store = "containerd" if containerd else "classic"
                    print(
                        f"DEV_ARCHIVE_MUTATION_RED {store} {fault} host guest",
                        flush=True,
                    )

    def test_archive_rejects_unbound_images_and_engine_results(self):
        ref = "ghcr.io/wasalx/portal@sha256:" + "1" * 64
        config = "sha256:" + "2" * 64
        archive = self.packet / "images.tar"
        manifest = json.dumps(
            {"images": {"portal": {"pullReference": ref, "configDigest": config}}}
        ).encode()

        def check(scope, *, refs=None, free=1024, size=b"32\n", token):
            archive.unlink(missing_ok=True)
            seen = []

            def engine(argv, _seconds, **options):
                seen.append(argv[3])
                match argv[3:5]:
                    case ["info", _]:
                        result = str(archive.parent).encode()
                    case ["image", "inspect"]:
                        result = size
                    case ["image", "save"]:
                        options["stdout"].write(b"image archive")
                        result = b""
                    case _:
                        raise AssertionError("unapproved engine command")
                return SimpleNamespace(stdout=result, returncode=0)

            with (
                patch.dict(
                    scope, {"command": engine, "verify_archive": lambda *_: None}
                ),
                patch("shutil.disk_usage", return_value=SimpleNamespace(free=free)),
            ):
                with self.assertRaisesRegex(scope["Hold"], token):
                    scope["image_archive"](
                        archive,
                        {"images": [ref] if refs is None else refs},
                        manifest,
                        512,
                        [13, 20],
                        {},
                    )
            self.assertFalse(archive.exists())
            self.assertNotIn("pull", seen)

        for label, before, after, options in (
            (
                "source",
                'sorted(images) == offer["images"]',
                "True",
                {"refs": [], "token": "HOLD_DEV_DRIVER_IMAGES"},
            ),
            (
                "image-size",
                "size.isdigit()",
                "True",
                {"size": b"-32", "token": "HOLD_DEV_DRIVER_IMAGES"},
            ),
            (
                "archive-space",
                "shutil.disk_usage(path.parent).free > root_floor + 3 * sum(sizes)",
                "True",
                {"free": 600, "token": "HOLD_ROOT_FLOOR"},
            ),
        ):
            with self.subTest(label=label):
                self.mutation(
                    f"archive-{label}",
                    "native-driver.py",
                    before,
                    after,
                    lambda scope: check(scope, **options),
                )

    def test_seal_rejects_mismatched_publication_checksum_and_driver(self):
        work = self.packet.parent
        sealed = work / "sealed"
        sealed.mkdir()
        shutil.copytree(self.packet, sealed / "host")
        for name in ("staging", "guest", "evidence"):
            (sealed / name).mkdir()
        raw = b"candidate evidence"
        (sealed / "evidence/verified.json").write_bytes(raw)
        commit = "a" * 40
        offer = {
            "commit": commit,
            "tree": "2" * 40,
            "run": 17,
            "attempt": 2,
            "manifestDigest": "sha256:" + "3" * 64,
        }
        evidence = {
            "verify_receipt": lambda *args, **kwargs: None,
            "content_digest": lambda value: hashlib.sha256(value).hexdigest(),
        }
        seal = {
            "RECEIPTS": evidence,
            "SEAL_NAMESPACE": "wasalx-dev-seal",
            "verify_packet": lambda path, _sums, **kwargs: path.name,
        }
        receipt = {
            "schema": "ot3.wasalx.dev-main-install-seal/v1",
            "status": "STAGED/SEALED",
            "commit": commit,
            "tree": offer["tree"],
            "run_id": RUN,
            "receipt": {"prev_hash": evidence["content_digest"](raw)},
            "publication": {
                key: offer[key] for key in ("run", "attempt", "manifestDigest")
            },
            "sha256": {name: name for name in ("host", "staging", "guest", "evidence")},
        }

        def check(scope, changed):
            (sealed / "seal.json").write_text(json.dumps(receipt | changed))
            with patch.dict(
                scope, {"private": lambda p: p, "custody": lambda *_: None}
            ):
                with self.assertRaisesRegex(scope["Hold"], "HOLD_DEV_DRIVER_SEAL"):
                    scope["verified_packet"](work, offer, raw, seal)

        for label, changed, before, after in (
            (
                "attempt",
                {"publication": receipt["publication"] | {"attempt": 3}},
                'receipt["publication"]',
                '{key: offer[key] for key in ("run", "attempt", "manifestDigest")}',
            ),
            (
                "staging",
                {"sha256": receipt["sha256"] | {"staging": "changed"}},
                '== receipt["sha256"][name]',
                "== name",
            ),
        ):
            with self.subTest(label=label):
                self.mutation(
                    f"driver-seal-{label}",
                    "native-driver.py",
                    before,
                    after,
                    lambda scope: check(scope, changed),
                )

        installed = sealed / "host/native-driver.py"
        installed.write_bytes(b"unbound driver")
        self.mutation(
            "driver-seal-member",
            "native-driver.py",
            '(host / "native-driver.py").read_bytes() == Path(__file__).read_bytes()',
            "True",
            lambda scope: check(scope, {}),
        )

    def qmp(
        self, scope, *, greeting=None, caps=None, ack=None, shutdown=None, peer=None
    ):
        path = self.packet / "qmp.sock"
        path.unlink(missing_ok=True)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
            listener.settimeout(3)
            listener.bind(str(path))
            listener.listen()
            commands = []

            def serve():
                with listener.accept()[0] as channel, channel.makefile("rb") as stream:
                    channel.settimeout(3)

                    def send(message):
                        channel.sendall(json.dumps(message).encode() + b"\n")

                    send(greeting if greeting is not None else {"QMP": {}})
                    if line := stream.readline():
                        commands.append(json.loads(line)["execute"])
                        send(
                            caps
                            if caps is not None
                            else {"id": "qmp_capabilities", "return": {}}
                        )
                    if line := stream.readline():
                        commands.append(json.loads(line)["execute"])
                        send(
                            ack
                            if ack is not None
                            else {"id": "system_powerdown", "return": {}}
                        )
                        send(
                            shutdown
                            if shutdown is not None
                            else {
                                "event": "SHUTDOWN",
                                "data": {"guest": True, "reason": "guest-shutdown"},
                            }
                        )

            def guarded_serve():
                try:
                    serve()
                except BrokenPipeError:
                    pass

            server = Thread(target=guarded_serve)
            server.start()
            try:
                scope["poweroff"](path, peer or os.getpid())
            finally:
                server.join(4)
            return commands

    def test_qmp_requires_peer_greeting_acknowledgments_and_guest_exit(self):
        file = "qmp-poweroff.py"
        good = run_path(str(self.entry(file)))
        self.assertEqual(self.qmp(good), ["qmp_capabilities", "system_powerdown"])
        for name, before, after, bad, token in (
            (
                "qmp-peer",
                'struct.unpack("3i", peer)[0] != pid',
                "False",
                {"peer": os.getpid() + 1},
                "peer",
            ),
            (
                "qmp-greeting",
                'not isinstance(read().get("QMP"), dict)',
                "not isinstance((read(), {})[1], dict)",
                {"greeting": {}},
                "greeting",
            ),
            (
                "qmp-capabilities",
                'reply.get("id") != "qmp_capabilities" or "return" not in reply',
                "False",
                {"caps": {"id": "wrong"}},
                "capabilities",
            ),
            (
                "qmp-ack",
                'reply.get("id") != "system_powerdown" or "return" not in reply',
                "False",
                {"ack": {"id": "wrong"}},
                "acknowledged",
            ),
            (
                "qmp-shutdown",
                'data.get("guest") is not True',
                "False",
                {
                    "shutdown": {
                        "event": "SHUTDOWN",
                        "data": {
                            "guest": False,
                            "reason": "guest-shutdown",
                        },
                    }
                },
                "shutdown was not",
            ),
            (
                "qmp-shutdown-reason",
                'data.get("reason") != "guest-shutdown"',
                "False",
                {
                    "shutdown": {
                        "event": "SHUTDOWN",
                        "data": {
                            "guest": True,
                            "reason": "host-qmp-quit",
                        },
                    }
                },
                "shutdown was not",
            ),
        ):
            with self.subTest(name=name):

                def check(scope):
                    with self.assertRaisesRegex(ValueError, token):
                        self.qmp(scope, **bad)

                self.mutation(name, file, before, after, check)


if __name__ == "__main__":
    unittest.main(verbosity=2)
