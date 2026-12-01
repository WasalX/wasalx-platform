#!/usr/bin/env python3
"""Manage DEV step custody, measured lease inputs and closed support archives."""

import argparse
import hashlib
import hmac
import json
import os
from pathlib import Path, PurePosixPath
import re
from runpy import run_path
import secrets
import stat
import subprocess
import time


PHASES = {
    "install": re.compile(r"DEV_SIGNED_INSTALL=PASS release=HELD \S+"),
    "rollback": re.compile(r"DISCARD_OVERLAY=PASS TOP_RESTORED \S+"),
    "commit": re.compile(r"COMMIT_PASS \S+ overlay_retained=\S+"),
}
TIMING = re.compile(
    r"PHASE_TIMING phase=(install|rollback|audit|commit)"
    r" step=([a-z-]+) event=(start|pass) epoch_ns=([0-9]{19}) at=\S+"
    r"(?: bytes=([1-9][0-9]{0,18}))?"
)
ORIGIN = re.compile(
    r"LEASE_RECEIPT_ORIGIN host_sha256=([0-9a-f]{64})"
    r" disk_device=([0-9]{1,20}) disk_inode=([0-9]{1,20}) captured_ns=([0-9]{19})"
)
REVIEWED_RESERVATIONS = {"install": 13_400, "rollback": 11_400}
# DEV cycle timings (2026-11-22): 2,880 s per ~115 GB hash at ~40 MB/s.
# Reserve two hashes, one assumed full-disk pass for qemu-img commit, and 11,400 s for restore, plus 25%.
COMMIT_FALLBACK_S = 25_050
GB = 10**9
RUN_ID = re.compile(r"[0-9]{8}T[0-9]{6}Z")
STEP_RUN_ID = re.compile(r"(?:[0-9a-f]{64}|[0-9]{8}T[0-9]{6}Z)")
STEP_NAME = re.compile(r"[a-z][a-z0-9-]{0,47}")
UTC_STAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")


def sizing_top(path):
    top = path.lstat()
    if not stat.S_ISREG(top.st_mode) or top.st_nlink != 1 or top.st_size <= 0:
        raise ValueError("invalid TOP for lease sizing")
    return top


def timing_origin(path):
    machine_id = Path("/etc/machine-id").read_text(encoding="ascii").strip()
    if not re.fullmatch(r"[0-9a-f]{32}", machine_id) or int(machine_id, 16) == 0:
        raise ValueError("invalid machine ID for lease timing")
    # Receipt v1 uses the WasalX label as the HMAC key and the machine ID as the message.
    host = hmac.digest(
        b"WasalX DEV timing receipt v1", bytes.fromhex(machine_id), "sha256"
    ).hex()
    top = sizing_top(path)
    return (
        f"LEASE_RECEIPT_ORIGIN host_sha256={host} disk_device={top.st_dev}"
        f" disk_inode={top.st_ino} captured_ns={time.time_ns()}"
    )


def lease_receipts_match(receipts, policy):
    if policy is None:
        return False
    if (
        not isinstance(policy, dict)
        or set(policy)
        != {"host_sha256", "disk_device", "disk_inode", "max_age_seconds"}
        or not isinstance(policy["host_sha256"], str)
        or not re.fullmatch(r"[0-9a-f]{64}", policy["host_sha256"])
        or type(policy["disk_device"]) is not int
        or not 0 <= policy["disk_device"] < 2**64
        or type(policy["disk_inode"]) is not int
        or not 0 < policy["disk_inode"] < 2**64
        or type(policy["max_age_seconds"]) is not int
        or not 0 < policy["max_age_seconds"] < 2**31
    ):
        raise ValueError("invalid LEASE_RECEIPT_POLICY")

    now = time.time_ns()
    max_age = policy["max_age_seconds"] * 10**9
    for receipt in receipts:
        captured_ns = None
        previous_was_origin = False
        for line in receipt.splitlines():
            if line.startswith("LEASE_RECEIPT_ORIGIN"):
                origin = ORIGIN.fullmatch(line)
                if not origin:
                    return False
                host, device, inode, captured = origin.groups()
                captured_ns = int(captured)
                if (
                    host != policy["host_sha256"]
                    or int(device) != policy["disk_device"]
                    or int(inode) != policy["disk_inode"]
                    or not 0 <= now - captured_ns <= max_age
                ):
                    return False
                previous_was_origin = True
                continue
            if timing := TIMING.fullmatch(line):
                tick = int(timing[4])
                lease_start = (timing[2], timing[3]) == ("lease", "start")
                if lease_start and not previous_was_origin:
                    return False
                # The lease clock includes the preflight that verifies the packet before origin capture.
                earliest = now - max_age if lease_start else captured_ns
                if captured_ns is None or not earliest <= tick <= now:
                    return False
            previous_was_origin = False
        if captured_ns is None:
            return False
    return True


def lease_budgets(receipts):
    worst = {}
    worst_work = {"qemu-commit": 0, "top-restore": 0}
    hash_ns_per_gb = 0
    legacy_commit = False
    for receipt in receipts:
        pending = {}
        completed = {}
        saw_timing = False
        for line in receipt.splitlines():
            match = TIMING.fullmatch(line)
            if not match:
                for phase, terminal in PHASES.items():
                    if terminal.fullmatch(line):
                        steps = completed.pop(phase, {})
                        duration = steps.get("lease", 0)
                        if duration <= 0:
                            raise ValueError(f"unbound terminal receipt: {phase}")
                        worst[phase] = max(worst.get(phase, 0), duration)
                        for step in worst_work:
                            worst_work[step] = max(worst_work[step], steps.get(step, 0))
                continue
            phase, step, event, value, size = match.groups()
            saw_timing = True
            if step not in ("lease", "full-top-hash", *worst_work):
                continue
            if step != "qemu-commit" and (step == "full-top-hash") != (
                size is not None
            ):
                raise ValueError(f"invalid phase timing: {phase}/{step}")
            key = (phase, step)
            tick = int(value)
            if event == "start":
                pending[key] = tick, size
                if step == "lease":
                    # A resumed lease is usable only as its own complete measured sample.
                    completed.pop(phase, None)
                continue
            started, started_size = pending.pop(key, (tick, None))
            if tick <= started or size != started_size:
                raise ValueError(f"invalid phase timing: {phase}/{step}")
            duration = tick - started
            if step == "qemu-commit" and size is None:
                legacy_commit = True
                continue
            if size is not None:
                size = int(size)
                duration = (duration * GB + size - 1) // size
            if step == "full-top-hash":
                hash_ns_per_gb = max(hash_ns_per_gb, duration)
            else:
                steps = completed.setdefault(phase, {})
                steps[step] = max(steps.get(step, 0), duration)
        if not saw_timing:
            raise ValueError(
                "lease input must be a raw host receipt with timing stamps"
            )
    measured = REVIEWED_RESERVATIONS.keys() <= worst.keys() and hash_ns_per_gb > 0
    budgets = (
        {phase: with_margin(worst[phase]) for phase in REVIEWED_RESERVATIONS}
        if measured
        else REVIEWED_RESERVATIONS
    )
    commit_measured = (
        hash_ns_per_gb > 0 and all(worst_work.values()) and not legacy_commit
    )
    return {
        "INSTALL_SECONDS": budgets["install"],
        "DISCARD_SECONDS": budgets["rollback"],
        "INSTALL_DISCARD_BUDGET_SOURCE": "measured-receipts"
        if measured
        else "reviewed-reservations",
        "HASH_NS_PER_GB": hash_ns_per_gb,
        "QEMU_COMMIT_NS_PER_GB": worst_work["qemu-commit"],
        "TOP_RESTORE_NS": worst_work["top-restore"],
        "COMMIT_FALLBACK_SECONDS": 0 if commit_measured else COMMIT_FALLBACK_S,
        "LEASE_BUDGET_SOURCE": "measured-receipts"
        if commit_measured
        else "fallback-commit",
    }


def with_margin(ns):
    # Round p100 * 1.25 up to whole seconds.
    return (ns * 5 + 4_000_000_000 - 1) // 4_000_000_000


def lease_runtime(mode, env):
    fallback = int(env["COMMIT_FALLBACK_SECONDS"])
    if (
        mode == "commit"
        and fallback
        and not all(
            int(env.get(key, 0))
            for key in ("HASH_NS_PER_GB", "QEMU_COMMIT_NS_PER_GB", "TOP_RESTORE_NS")
        )
    ):
        return max(COMMIT_FALLBACK_S, fallback)
    measured = env["INSTALL_DISCARD_BUDGET_SOURCE"] == "measured-receipts"
    hash_ns = 0
    if measured or mode == "commit":
        top = sizing_top(Path(env["TOP"]))
        hash_rate = int(env["HASH_NS_PER_GB"])
        hash_ns = (hash_rate * top.st_size + GB - 1) // GB
    if mode == "commit":
        try:
            overlay = Path(env["OVERLAY"]).lstat()
        except FileNotFoundError:
            # A resumed commit may already have archived the overlay.
            overlay_bytes = 0
        else:
            if (
                not stat.S_ISREG(overlay.st_mode)
                or overlay.st_nlink != 1
                or overlay.st_size <= 0
            ):
                raise ValueError("invalid OVERLAY for lease sizing")
            overlay_bytes = overlay.st_size
        post_hash_ns = (hash_rate * (top.st_size + overlay_bytes) + GB - 1) // GB
        qemu_ns = (int(env["QEMU_COMMIT_NS_PER_GB"]) * overlay_bytes + GB - 1) // GB
        measured_ns = hash_ns + post_hash_ns + qemu_ns + int(env["TOP_RESTORE_NS"])
        return max(COMMIT_FALLBACK_S, fallback, with_margin(measured_ns))
    discard = int(env["DISCARD_SECONDS"]) + with_margin(hash_ns)
    return int(env["INSTALL_SECONDS"]) + discard if mode == "install" else discard


def private_directory(path):
    st = path.lstat()
    return (
        stat.S_ISDIR(st.st_mode)
        and st.st_uid == os.geteuid()
        and stat.S_IMODE(st.st_mode) == 0o700
    )


def archive_support(source, archive, run_id, receipt_name):
    if not RUN_ID.fullmatch(run_id) or not re.fullmatch(
        r"[A-Za-z0-9_.-]+\.raw", receipt_name
    ):
        raise ValueError("invalid archive binding")
    if not private_directory(archive):
        raise ValueError("invalid archive directory")
    target = archive / run_id
    moved = not os.path.lexists(source)
    if not moved and os.path.lexists(target):
        raise ValueError("archive target exists")
    previous = target if moved else source
    if (
        not private_directory(previous)
        or previous.stat().st_dev != archive.stat().st_dev
        or archive.resolve().is_relative_to(previous.resolve())
    ):
        raise ValueError("invalid support directory")
    for file in (previous / "run-id", previous / receipt_name):
        st = file.lstat()
        if (
            not stat.S_ISREG(st.st_mode)
            or st.st_nlink != 1
            or st.st_uid != os.geteuid()
            or st.st_mode & 0o022
        ):
            raise ValueError("invalid support receipt")
    if (previous / "run-id").read_text(encoding="ascii").strip() != run_id:
        raise ValueError("support run-id mismatch")
    terminal = (
        (previous / receipt_name).read_text(encoding="utf-8").rstrip().splitlines()[-1:]
    )
    if not terminal or not any(
        pattern.fullmatch(terminal[0]) for pattern in PHASES.values()
    ):
        raise ValueError("support archive requires terminal PASS")
    if not moved:
        subprocess.run(["mv", "-T", "--no-clobber", "--", source, target], check=True)
        if os.path.lexists(source) or not private_directory(target):
            raise ValueError("support archive did not move")
        for parent in {source.parent, archive}:
            fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)


def private_file(path):
    info = path.lstat()
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_uid != os.geteuid()
        or info.st_nlink != 1
        or info.st_mode & 0o022
    ):
        raise ValueError("invalid receipt custody")
    return info


def step_receipt(path):
    if private_file(path).st_size > 4096:
        raise ValueError("invalid receipt size")
    raw = path.read_bytes()
    receipt = json.loads(raw)
    if not isinstance(receipt, dict):
        raise ValueError("invalid receipt")
    return receipt, hashlib.sha256(raw).hexdigest()


def expected_handback(evidence, record, record_sha):
    terminal, terminal_sha = step_receipt(evidence / "terminal.json")
    stop, stop_sha = step_receipt(evidence / "stop.json")
    run_id = record["run_id"]
    if (
        terminal.get("run_id") != run_id
        or terminal.get("status") != "terminal"
        or stop.get("run_id") != run_id
        or stop.get("status") not in ("stopped", "no-work")
    ):
        raise ValueError("invalid terminal evidence")
    return {
        "run_id": run_id,
        "record_sha256": record_sha,
        "released": True,
        "lock_device": record["lock_device"],
        "lock_inode": record["lock_inode"],
        "terminal_sha256": terminal_sha,
        "stop_sha256": stop_sha,
    }


def verified_handback(evidence, record, record_sha, write=None):
    if not private_directory(evidence):
        raise ValueError("invalid evidence directory")
    expected = expected_handback(evidence, record, record_sha)
    handback = evidence / "handback.json"
    completion = evidence / "completion.json"
    if write:
        write(handback, expected)
        _, handback_sha = step_receipt(handback)
        write(completion, {"run_id": record["run_id"], "handback_sha256": handback_sha})
    actual, handback_sha = step_receipt(handback)
    done, _ = step_receipt(completion)
    return (
        actual.get("released") is True
        and type(actual.get("lock_device")) is int
        and type(actual.get("lock_inode")) is int
        and all(actual.get(key) == value for key, value in expected.items())
        and done.get("run_id") == record["run_id"]
        and done.get("handback_sha256") == handback_sha
    )


def dev_step_record_path(identity):
    if "DEV_STEP_RECORD" in identity:
        return identity["DEV_STEP_RECORD"]
    return str(PurePosixPath(identity["DISK_STATE"]) / "dev-step.run")


def dev_step(args):
    handback = args.operation in ("handback", "local-handback")
    try:
        configured_lock = os.environ.get("DEV_STEP_LOCK")
        if not configured_lock:
            return "HOLD_DEV_STEP_MARKER_DIR" if handback else "HOLD_DEV_STEP_RECORD"
        lock = Path(configured_lock)
        if handback and not lock.parent.is_dir():
            return "HOLD_DEV_STEP_MARKER_DIR"
        directory = lock.parent.lstat()
        if (
            not lock.is_absolute()
            or not stat.S_ISDIR(directory.st_mode)
            or directory.st_uid != os.geteuid()
            or directory.st_mode & 0o022
        ):
            raise ValueError("invalid lock directory")
        if handback and not lock.is_file():
            return "HOLD_DEV_STEP_MARKER"
        lock_stat = lock.stat()
        if handback:
            return dev_step_handback(args, lock, lock_stat)
        try:
            held = os.path.samestat(os.fstat(7), lock_stat) and re.search(
                r"^lock:.* FLOCK\s+ADVISORY\s+WRITE\s",
                Path("/proc/self/fdinfo/7").read_text(),
                re.M,
            )
        except OSError:
            held = False
        if not held:
            return "HOLD_DEV_STEP_DESCRIPTOR"
        return update_dev_step_record(args, lock, lock_stat)
    except (OSError, ValueError, KeyError, TypeError):
        return (
            "HOLD_DEV_STEP_RECORD"
            if args.operation in ("acquire", "check")
            else "HOLD_DEV_STEP_HANDBACK"
        )


def dev_step_handback(args, lock, lock_stat):
    import fcntl

    try:
        marker = lock.open("rb")
    except OSError:
        return "HOLD_DEV_STEP_MARKER"
    # A fresh open description must contend with the original lock, including an inherited fd 7.
    with marker:
        try:
            fcntl.flock(marker, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return "HOLD_DEV_STEP_BUSY"
        except OSError:
            return "HOLD_DEV_STEP_LOCK"
        locked = os.fstat(marker.fileno())
        if not os.path.samestat(locked, lock_stat) or not os.path.samestat(
            locked, lock.stat()
        ):
            return "HOLD_DEV_STEP_HANDBACK"
        return update_dev_step_record(args, lock, locked)


def update_dev_step_record(args, lock, lock_stat):
    record_path = Path(dev_step_record_path(os.environ))
    if (
        not record_path.is_absolute()
        or not private_directory(record_path.parent)
        or (record_path.parent.resolve() / record_path.name).is_relative_to(
            lock.parent.resolve()
        )
    ):
        raise ValueError("invalid run record path")
    # Preserve a hold from an older packet until its original helper verifies handback.
    try:
        lock.with_name(lock.name + ".run").lstat()
    except FileNotFoundError:
        pass
    else:
        raise ValueError("legacy run record awaits handback")
    try:
        record, record_sha = step_receipt(record_path)
    except FileNotFoundError:
        record = None
    else:
        if not (
            STEP_RUN_ID.fullmatch(record["run_id"])
            and STEP_NAME.fullmatch(record["step"])
            and UTC_STAMP.fullmatch(record["started_at"])
            and re.fullmatch(r"[0-9a-f]{32}", record["claim"])
            and type(record["lock_device"]) is int
            and record["lock_device"] >= 0
            and type(record["lock_inode"]) is int
            and record["lock_inode"] > 0
        ):
            raise ValueError("invalid run record")
        if (record["lock_device"], record["lock_inode"]) != (
            lock_stat.st_dev,
            lock_stat.st_ino,
        ):
            if args.operation in ("acquire", "check"):
                return f"HOLD_DEV_STEP_UNRESOLVED run_id={record['run_id']}"
            return "HOLD_DEV_STEP_HANDBACK"
    if args.operation == "check":
        return f"HOLD_DEV_STEP_UNRESOLVED run_id={record['run_id']}" if record else None
    if not STEP_RUN_ID.fullmatch(args.run_id):
        return "HOLD_DEV_STEP_RUN_ID"
    if args.operation in ("acquire", "terminal") and not STEP_NAME.fullmatch(args.step):
        return "HOLD_DEV_STEP_ARGUMENTS"
    if args.operation == "acquire":
        if (
            record
            and args.inherited == record["claim"]
            and record["run_id"] == args.run_id
        ):
            print("inherited")
            return None
        # The matching lease takes its reservation once. The overlay checks its cgroup before VM work.
        lease = os.environ.get("LEASE_UNIT", "")
        reserved = (
            args.entry == "lease"
            and record
            and record["run_id"] == args.run_id
            and args.step in PHASES
            and record["step"] == f"register-{args.step}"
            and lease
            and lease
            == f"{os.environ.get('LEASE_PREFIX')}-{args.step}-{args.run_id}.service"
        )
        recovery = args.entry == "native-recovery"
        if recovery and (
            args.step != "native-recover"
            or lease
            != f"{os.environ.get('LEASE_PREFIX')}-native-recover-{args.run_id}.service"
            or f"0::/system.slice/{lease}"
            not in Path("/proc/self/cgroup").read_text().splitlines()
        ):
            return "HOLD_DEV_STEP_RECORD"
        recoverable = (
            recovery
            and record
            and record["run_id"] == args.run_id
            and record["step"] in ("native-install", "native-recover")
        )
        if record and not (reserved or recoverable):
            return f"HOLD_DEV_STEP_UNRESOLVED run_id={record['run_id']}"
        if not UTC_STAMP.fullmatch(args.started_at):
            return "HOLD_DEV_STEP_CLOCK"
        disk = run_path(str(Path(__file__).with_name("frozen-disk.py")))
        claim = secrets.token_hex(16)
        disk["write_receipt"](
            record_path,
            {
                "run_id": args.run_id,
                "step": args.step,
                "started_at": args.started_at,
                "claim": claim,
                "lock_device": lock_stat.st_dev,
                "lock_inode": lock_stat.st_ino,
            },
        )
        print(claim)
        return None
    if not record or record["run_id"] != args.run_id:
        return "HOLD_DEV_STEP_HANDBACK"
    disk = run_path(str(Path(__file__).with_name("frozen-disk.py")))
    evidence = Path(args.evidence)
    if args.operation == "terminal":
        if (
            record["step"] != args.step
            or not private_directory(evidence)
            or (evidence / "run-id").read_text(encoding="ascii").strip() != args.run_id
        ):
            return "HOLD_DEV_STEP_HANDBACK"
        evidence = evidence / f"dev-step-{record['claim']}"
        evidence.mkdir(mode=0o700)
        disk["write_receipt"](
            evidence / "terminal.json", {"run_id": args.run_id, "status": "terminal"}
        )
        disk["write_receipt"](
            evidence / "stop.json", {"run_id": args.run_id, "status": args.stop}
        )
        print(evidence)
        return None
    write = disk["write_receipt"] if args.operation == "local-handback" else None
    if write and evidence.name != f"dev-step-{record['claim']}":
        return "HOLD_DEV_STEP_HANDBACK"
    if not verified_handback(evidence, record, record_sha, write):
        return "HOLD_DEV_STEP_HANDBACK"
    record_path.unlink()
    disk["sync_dir"](record_path.parent)
    if args.operation == "handback":
        print("DEV_STEP_HANDBACK=PASS")
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_subparsers(dest="action", required=True)
    budget = action.add_parser("lease-budgets")
    budget.add_argument("receipts", type=Path, nargs="+")
    origin = action.add_parser("timing-origin")
    origin.add_argument("top", type=Path)
    runtime = action.add_parser("lease-runtime")
    runtime.add_argument("mode", choices=("install", "rollback", "commit"))
    archive = action.add_parser("archive-support")
    archive.add_argument("source", type=Path)
    archive.add_argument("archive", type=Path)
    archive.add_argument("run_id")
    archive.add_argument("receipt_name")
    step = action.add_parser("dev-step")
    operation = step.add_subparsers(dest="operation", required=True)
    operation.add_parser("check")
    acquire = operation.add_parser("acquire")
    acquire.add_argument("run_id")
    acquire.add_argument("step")
    acquire.add_argument("inherited")
    acquire.add_argument("started_at")
    acquire.add_argument("entry", choices=("direct", "lease", "native-recovery"))
    for name in ("handback", "local-handback", "terminal"):
        subcommand = operation.add_parser(name)
        subcommand.add_argument("run_id")
        subcommand.add_argument("evidence")
        if name == "terminal":
            subcommand.add_argument("step")
            subcommand.add_argument("stop", choices=("stopped", "no-work"))
    args = parser.parse_args()
    if args.action == "lease-budgets":
        budgets = lease_budgets(
            path.read_text(encoding="utf-8") for path in args.receipts
        )
        print(json.dumps(budgets, sort_keys=True))
    elif args.action == "timing-origin":
        print(timing_origin(args.top))
    elif args.action == "lease-runtime":
        seconds = lease_runtime(args.mode, os.environ)
        if not 0 < seconds < 2**31:
            raise ValueError("invalid lease duration")
        print(seconds)
    elif args.action == "archive-support":
        archive_support(args.source, args.archive, args.run_id, args.receipt_name)
        print(f"SUPPORT_ARCHIVE=PASS run_id={args.run_id}")
    elif refusal := dev_step(args):
        print(refusal)
        raise SystemExit(75)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        raise SystemExit(f"HOLD_HOST_MAINTENANCE: {error}") from None
