#!/usr/bin/env python3
"""Prove that the dev workload remains held."""

import json
import os
import re
import subprocess


POLICY = None  # render:held
PROJECT_LABEL = "com.docker.compose.project"
SERVICE_LABEL = "com.docker.compose.service"
NEW_HELD_SERVICES = (
    "connector-worker",
    "identity-policy-activator",
    "invitation-mailer",
)


def docker(*args):
    return subprocess.check_output(
        ["docker", *args], stdin=subprocess.DEVNULL, timeout=30
    )


def containers():
    ids = (
        docker("ps", "-aq", "--filter", f"label={PROJECT_LABEL}={POLICY['project']}")
        .decode()
        .split()
    )
    if not ids or not all(re.fullmatch("[a-f0-9]{12,64}", item) for item in ids):
        raise ValueError("missing or invalid dev project containers")
    rows = json.loads(docker("inspect", "--type", "container", *ids))
    services = {}
    if len(rows) != len(ids):
        raise ValueError("dev container census changed")
    for row in rows:
        labels = row["Config"]["Labels"]
        name = labels[SERVICE_LABEL]
        if labels[PROJECT_LABEL] != POLICY["project"] or name in services:
            raise ValueError("ambiguous dev project containers")
        services[name] = row
    return services


def verify_held(rows, never_started=False):
    for name in POLICY["held"]:
        container = rows[name]
        state = container["State"]
        if (
            state["Status"] not in ("created", "exited")
            or state["Pid"] != 0
            or any(
                state[key] is not False
                for key in ("Running", "Restarting", "Paused", "Dead")
            )
        ):
            raise ValueError("a held dev service is active")
        if (
            never_started
            and name in NEW_HELD_SERVICES
            and (
                state["Status"] != "created"
                or not state["StartedAt"].startswith("0001-01-01T00:00:00")
            )
        ):
            raise ValueError("a candidate held service was started")
    mailer = rows["invitation-mailer"]
    policy = mailer["HostConfig"]["RestartPolicy"]
    if (
        policy["Name"] != "no"
        or policy["MaximumRetryCount"] != 0
        or mailer["RestartCount"] != 0
    ):
        raise ValueError("dev mailer restart policy changed")


def verify_health(rows, commit):
    for name in ("control-api", "portal"):
        row = rows[name]
        if (
            row["Config"]["Labels"].get("org.opencontainers.image.revision") != commit
            or row["State"]["Running"] is not True
            or row["State"]["Health"]["Status"] != "healthy"
        ):
            raise ValueError("dev build identity or health mismatch")


if __name__ == "__main__":
    try:
        rows = containers()
        verify_held(rows, never_started=os.environ.get("EXPECT_NEVER_STARTED") == "1")
        if commit := os.environ.get("EXPECTED_DEV_COMMIT"):
            verify_health(rows, commit)
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        raise SystemExit("HOLD_DEV_GUEST_SERVICES") from None
    print("OLD_HELD_READBACK=PASS")
