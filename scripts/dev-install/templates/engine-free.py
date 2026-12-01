#!/usr/bin/python3 -IB
"""Refuse a dev lease when the host cannot reserve its memory allowance."""

import os
from pathlib import Path
import re
import sys


LEASE_MEMORY_KIB = 8 * 1024 * 1024


def admit(run, meminfo):
    if not re.fullmatch(r"[0-9]{8}T[0-9]{6}(?:\.[0-9]+)?Z", run):
        raise ValueError("invalid resource run ID")
    (available,) = re.findall(r"^MemAvailable:\s+([0-9]+) kB$", meminfo, re.MULTILINE)
    if int(available) < LEASE_MEMORY_KIB:
        raise ValueError("insufficient memory for the dev lease")


def main(args):
    try:
        if len(args) != 1 or os.geteuid() != 0:
            raise ValueError("expected a root dev resource check")
        admit(args[0], Path("/proc/meminfo").read_text(encoding="ascii"))
    except (OSError, ValueError):
        print("HOLD_ENGINE_BUSY", file=sys.stderr)
        return 75
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
