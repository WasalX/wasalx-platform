#!/usr/bin/env python3
"""Verify the active dev guest firewall from the sealed configuration."""

import hashlib
import json
import socket
import subprocess


GUARD = None  # render:guard


def rule_digest(raw):
    def omit_handles(item):
        return {key: value for key, value in item.items() if key != "handle"}

    entries = json.loads(raw, object_hook=omit_handles)["nftables"]
    rules = [row for row in entries if "metainfo" not in row]
    hooks = {row["chain"].get("hook") for row in rules if "chain" in row}
    if not {"output", "forward"} <= hooks:
        raise ValueError("dev guard must cover output and forwarding")
    return hashlib.sha256(
        json.dumps(rules, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def verify_guard():
    if socket.gethostname() != GUARD["expected_hostname"]:
        raise ValueError("dev guest hostname mismatch")
    subprocess.run(
        ["systemctl", "is-active", "--quiet", "--", GUARD["guard_unit"]],
        stdin=subprocess.DEVNULL,
        check=True,
        timeout=10,
    )
    rules = subprocess.check_output(
        ["nft", "-j", "-s", "list", "table", "inet", GUARD["guard_table"]],
        stdin=subprocess.DEVNULL,
        timeout=10,
    )
    if rule_digest(rules) != GUARD["guard_sha256"]:
        raise ValueError("dev firewall differs from the approved guard")


if __name__ == "__main__":
    try:
        verify_guard()
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        raise SystemExit("HOLD_DEV_GUEST_GUARD") from None
    print("GUARD_AND_CLOSED=PASS")
