#!/usr/bin/env python3
"""Exercise each native host entry from a rendered packet."""

import hashlib
import json
from pathlib import Path
from runpy import run_path
import shlex
import subprocess
import sys
import tempfile
import unittest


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
        self.refuses(path.name, ["relative.sock"], "HOLD_DEV_CLEAN_SHUTDOWN")


if __name__ == "__main__":
    unittest.main(verbosity=2)
