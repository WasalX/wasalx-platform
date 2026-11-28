"""Qualify FreshClam in the full-profile scanner on a disposable Linux runner."""

import json
import os
import subprocess
import tempfile
import time
from pathlib import Path

OLDER_IMAGE = "clamav/clamav:1.5.3@sha256:d06c1d6a451d616e1dd79b42f44c8c8c291bba9cf4e75ebc4d0e43c1c6dd87bb"
GIB = 1024**3
DATABASES = ("main.cvd", "daily.cvd", "bytecode.cvd")
CHECK_CONFIG = """#!/bin/sh
set -eu
config=/etc/clamav/freshclam.conf
for arg in "$@"; do
  case "$arg" in --config-file=*) config=${arg#*=} ;; esac
done
if [ "$config" = /etc/clamav/freshclam.conf ]; then
  grep -qx 'NotifyClamd /etc/clamav/clamd.conf' "$config"
elif grep -q '^NotifyClamd ' "$config"; then
  echo 'Cold FreshClam must wait for clamd before sending reload notifications' >&2
  exit 1
fi
if [ "$(sed -n 's/^TestDatabases //p' "$config")" != yes ]; then
  echo 'FreshClam database validation is disabled' >&2
  exit 1
fi
exec freshclam "$@"
"""


def docker(*args, check=True):
    return subprocess.run(
        ["docker", *args], check=check, stdout=subprocess.PIPE, text=True, timeout=120
    ).stdout.strip()


def signatures(image, directory, databases):
    directory.mkdir()
    container = docker("create", "--platform", "linux/amd64", image)
    try:
        for name in databases:
            docker("cp", f"{container}:/var/lib/clamav/{name}", str(directory / name))
    finally:
        docker("rm", "-v", container)


def verify_signatures(image, directory, databases):
    for name in databases:
        result = docker(
            "run",
            "--rm",
            "--network",
            "none",
            "--entrypoint",
            "sigtool",
            "--volume",
            f"{directory}:/signatures:ro",
            image,
            "--info",
            f"/signatures/{name}",
        )
        assert "Verification OK" in result, result


def daily_version(directory):
    with (directory / "daily.cvd").open("rb") as database:
        return int(database.read(512).split(b":")[2])


def memory_events(cgroup):
    return {
        key: int(value)
        for key, value in (
            line.split() for line in (cgroup / "memory.events").read_text().splitlines()
        )
    }


def measure(
    compose, container, cgroup, phase, started, version, peak, before, prior_tests
):
    sampled_peak = 0
    while time.monotonic() - started < 90:
        sampled_peak = max(sampled_peak, int((cgroup / "memory.current").read_text()))
        ready = compose(
            "exec",
            "-T",
            "clamav",
            "sh",
            "-ec",
            "test \"$(printf 'PING\\n' | nc -w 2 127.0.0.1 3310)\" = PONG && "
            "printf 'VERSION\\n' | nc -w 2 127.0.0.1 3310",
            check=False,
        )
        if f"/{version}/" in ready:
            scan = compose(
                "exec",
                "-T",
                "clamav",
                "clamdscan",
                "--stream",
                "--no-summary",
                "/etc/hostname",
            )
            assert scan.endswith(": OK"), scan
            break
        time.sleep(0.5)
    else:
        raise RuntimeError(
            f"{phase}: clamd did not serve revision {version} within 90 seconds"
        )

    seconds = round(time.monotonic() - started, 2)
    peak.seek(0)
    peak_bytes = int(peak.read())
    after = memory_events(cgroup)
    events = {
        key: after[key] - before.get(key, 0) for key in ("max", "oom", "oom_kill")
    }
    oom_killed = docker("inspect", "--format", "{{.State.OOMKilled}}", container)
    assert 0 < sampled_peak <= peak_bytes <= 4 * GIB, (sampled_peak, peak_bytes)
    assert events["oom"] == events["oom_kill"] == 0 and oom_killed == "false", events
    tests = docker("logs", container).count("Database test passed.")
    assert tests - prior_tests == (3 if phase == "start" else 1), (
        phase,
        prior_tests,
        tests,
    )
    return {
        "phase": phase,
        "daily_revision": version,
        "ready_and_scan_seconds": seconds,
        "peak_bytes": peak_bytes,
        "sampled_peak_bytes": sampled_peak,
        "memory_events": events,
        "validated_databases": tests - prior_tests,
    }


def qualify(compose, current, older, newer):
    current.symlink_to("older")
    try:
        compose("up", "-d", "mirror")
        compose("create", "clamav")
        container = compose("ps", "--all", "--quiet", "clamav")
        assert container

        started = time.monotonic()
        compose("start", "clamav")
        pid = docker("inspect", "--format", "{{.State.Pid}}", container)
        relative = Path(f"/proc/{pid}/cgroup").read_text().strip().removeprefix("0::/")
        cgroup = Path("/sys/fs/cgroup") / relative
        assert int((cgroup / "memory.max").read_text()) == 4 * GIB
        assert int((cgroup / "memory.low").read_text()) == 3 * GIB
        with (cgroup / "memory.peak").open("r+b", buffering=0) as peak:
            cold = measure(
                compose, container, cgroup, "start", started, older, peak, {}, 0
            )

            # SIGUSR1 wakes the normal daemon only after it begins waiting for its next check.
            for _ in range(30):
                mask = compose(
                    "exec",
                    "-T",
                    "clamav",
                    "sh",
                    "-ec",
                    """awk '/^SigCgt:/ { print $2 }' "/proc/$(cat /run/clamav/freshclam.pid)/status" """,
                )
                if int(mask, 16) & (1 << 9):
                    break
                time.sleep(0.5)
            else:
                raise RuntimeError("FreshClam did not begin waiting for its next check")

            before = memory_events(cgroup)
            # The reset is scoped to this open file descriptor.
            peak.seek(0)
            peak.write(b"0")
            started = time.monotonic()
            replacement = current.with_name("next")
            replacement.symlink_to("newer")
            replacement.replace(current)
            compose(
                "exec",
                "-T",
                "--user",
                "clamav",
                "clamav",
                "sh",
                "-ec",
                'kill -USR1 "$(cat /run/clamav/freshclam.pid)"',
            )
            refresh = measure(
                compose, container, cgroup, "refresh", started, newer, peak, before, 3
            )
        return cold, refresh
    except Exception:
        print(compose("logs", "--tail", "60", check=False), flush=True)
        raise
    finally:
        compose("down", "--volumes")
        current.unlink()


def main(root):
    model = json.loads(
        docker(
            "compose",
            "-f",
            "compose.yaml",
            "-f",
            "compose.full.yaml",
            "--profile",
            "full",
            "config",
            "--no-interpolate",
            "--no-env-resolution",
            "--format",
            "json",
        )
    )
    scanner = model["services"]["clamav"]
    image = scanner["image"]
    assert "@sha256:" in image
    assert scanner["environment"]["CLAMD_CONF_ConcurrentDatabaseReload"] == "no"
    assert scanner["environment"]["CLAMD_CONF_MaxThreads"] == "2"
    for ref in (OLDER_IMAGE, image):
        docker("pull", "--platform", "linux/amd64", ref)
    signatures(OLDER_IMAGE, root / "older", DATABASES)
    signatures(image, root / "newer", ("daily.cvd",))
    verify_signatures(image, root / "older", DATABASES)
    verify_signatures(image, root / "newer", ("daily.cvd",))
    for name in ("main.cvd", "bytecode.cvd"):
        (root / "newer" / name).hardlink_to(root / "older" / name)
    older, newer = (daily_version(root / revision) for revision in ("older", "newer"))
    assert newer > older, (older, newer)
    os.utime(root / "newer" / "daily.cvd", None)

    wrapper = root / "check-config"
    wrapper.write_text(CHECK_CONFIG)
    wrapper.chmod(0o755)
    scanner.pop("profiles")
    scanner["networks"] = ["default"]
    scanner["restart"] = "no"
    for mount in scanner["volumes"]:
        if mount["target"] == "/var/lib/clamav":
            mount["volume"] = {"nocopy": True}
    scanner["volumes"].append(f"{wrapper}:/check-freshclam-config:ro")
    scanner["environment"].update(
        {
            "CLAMAV_FRESHCLAM_BIN": "/check-freshclam-config",
            "FRESHCLAM_CONF_PrivateMirror": "http://mirror:8080/current",
            "FRESHCLAM_CONF_PidFile": "/run/clamav/freshclam.pid",
        }
    )
    stack = root / "compose.json"
    stack.write_text(
        json.dumps(
            {
                "services": {
                    "clamav": scanner,
                    "mirror": {
                        "image": image,
                        "entrypoint": [
                            "busybox",
                            "httpd",
                            "-f",
                            "-p",
                            "8080",
                            "-h",
                            "/signatures",
                        ],
                        "volumes": [f"{root}:/signatures:ro"],
                        "healthcheck": {"disable": True},
                    },
                },
                "networks": {"default": {"internal": True}},
                "volumes": {"clamav-db": {}},
            }
        )
    )
    print(
        json.dumps(
            {
                "image": image,
                "memory_limit_bytes": 4 * GIB,
                "memory_reservation_bytes": 3 * GIB,
            }
        ),
        flush=True,
    )
    for attempt in (1, 2):

        def compose(*args, check=True):
            return docker(
                "compose",
                "-p",
                f"{root.name}-{attempt}",
                "-f",
                str(stack),
                *args,
                check=check,
            )

        for phase in qualify(compose, root / "current", older, newer):
            print(json.dumps({"attempt": attempt, **phase}), flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="clamav-proof-") as directory:
        main(Path(directory))
