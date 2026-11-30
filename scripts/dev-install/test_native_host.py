#!/usr/bin/env python3
"""Exercise each native host entry from a rendered packet."""

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
from runpy import run_path
import shlex
import shutil
import socket
import subprocess
import sys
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
        self.refuses(
            "native-driver.py", ["prepare", self.packet], "HOLD_DEV_DRIVER_ARGUMENTS"
        )

    def test_driver_install(self):
        self.refuses(
            "native-driver.py", ["install", self.packet], "HOLD_DEV_DRIVER_ARGUMENTS"
        )

    def test_driver_recover(self):
        self.refuses(
            "native-driver.py", ["recover", self.packet], "HOLD_DEV_DRIVER_ARGUMENTS"
        )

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

    def test_driver_refuses_unscoped_targets_and_non_root(self):
        def check(scope):
            main = scope["main"]
            with (
                patch("os.geteuid", return_value=0),
                patch.dict(scope, {"run": lambda *_: "REACHED_NATIVE_ACTION"}),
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
                    main(["prepare", str(self.packet), "--target", "dev"]), 0
                )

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
            'and args[0] in ("prepare", "install", "recover")',
            "and True",
            check,
        )

        def unprivileged(scope):
            with (
                patch("os.geteuid", return_value=1000),
                patch.dict(scope, {"run": lambda *_: "REACHED_NATIVE_ACTION"}),
                patch("builtins.print"),
            ):
                self.assertEqual(
                    scope["main"](["install", str(self.packet), "--target", "dev"]), 75
                )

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

    def test_archive_rejects_unbound_images_and_engine_results(self):
        ref = "ghcr.io/wasalx/portal@sha256:" + "1" * 64
        config = "sha256:" + "2" * 64
        archive = self.packet / "images.tar"
        manifest = json.dumps(
            {"images": {"portal": {"pullReference": ref, "configDigest": config}}}
        ).encode()

        def check(scope, *, refs=None, loaded=config, free=1024, size=b"32\n", token):
            archive.unlink(missing_ok=True)
            seen = []

            def engine(argv, _seconds, **options):
                seen.append(argv[3])
                match argv[3:5]:
                    case ["info", _]:
                        result = str(archive.parent).encode()
                    case ["image", "inspect"]:
                        result = loaded.encode() if "{{.Id}}" in argv else size
                    case ["image", "save"]:
                        options["stdout"].write(b"image archive")
                        result = b""
                    case _:
                        raise AssertionError("unapproved engine command")
                return SimpleNamespace(stdout=result, returncode=0)

            with (
                patch.dict(scope, {"command": engine}),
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
                "loaded-config",
                "actual.stdout.decode().strip() == config",
                "True",
                {"loaded": "sha256:" + "3" * 64, "token": "HOLD_DEV_DRIVER_IMAGES"},
            ),
            (
                "archive-space",
                "shutil.disk_usage(path.parent).free > root_floor + 3 * sum(map(int, sizes))",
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
