"""One hosted stress run per render path. Raw traces stay in runner scratch."""

import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


def runner_pressure():
    totals = []
    for resource in ("cpu", "io"):
        text = Path(f"/proc/pressure/{resource}").read_text()
        totals.append(int(re.search(r"^some .* total=(\d+)$", text, re.M)[1]))
    return totals


def events(trace):
    unfinished = {}
    rows = []
    with trace.open(errors="replace") as lines:
        for line in lines:
            fields = line.strip().split(maxsplit=2)
            if len(fields) != 3 or not fields[0].isdigit():
                continue
            pid, stamp, call = fields
            stamp = float(stamp)
            if call.endswith("<unfinished ...>"):
                unfinished[pid] = (stamp, call.removesuffix("<unfinished ...>"))
                continue
            if call.startswith("<... ") and pid in unfinished:
                stamp, prefix = unfinished.pop(pid)
                call = prefix + call.split(" resumed>", 1)[-1]
            if call.startswith(("execve(", "+++", "connect(", "write(1", "write(2", "getdents64(")) or (
                "HTTP/1." in call or "/_ping HTTP/" in call or
                re.search(r'\.env|compose[^"/]*\.(?:json|ya?ml)|wasalx-native-hash-', call)
            ):
                rows.append((stamp, pid, call))
    return sorted(rows)


def elapsed_ms(start, end):
    return "unseen" if start is None or end is None else f"{(end - start) * 1000:.1f}"


def render_phases(trace, samples):
    observed_pids = {str(sample["pid"]) for sample in samples if sample.get("pid")}
    renders = []
    for stamp, pid, call in events(trace):
        executable = re.match(r'execve\("[^"]*/(docker(?:-compose)?)",', call)
        if pid in observed_pids and executable and '"config"' in call and (
            not renders or renders[-1]["ended"] is not None
        ):
            renders.append({
                "pid": pid, "start": stamp, "ended": None, "plugin": None,
                "metadata": None, "metadata_pid": None, "metadata_exit": None,
                "output": None, "ping": None, "reply": None, "engine_socket": 0,
                "loopback": 0, "input_ms": 0.0, "context_ms": 0.0, "dir_reads": 0,
                "init_ms": 0.0, "sched_ms": 0, "debug_writes": 0,
            })
        if not renders or renders[-1]["ended"] is not None:
            continue
        run = renders[-1]
        if executable and executable[1] == "docker-compose":
            if '"docker-cli-plugin-metadata"' in call:
                run["metadata"] = stamp
                run["metadata_pid"] = pid
            elif '"config"' in call:
                run["plugin"] = stamp
        if call.startswith("+++"):
            if pid == run["metadata_pid"]:
                run["metadata_exit"] = stamp
            if pid == run["pid"]:
                run["ended"] = stamp
        if call.startswith("connect("):
            run["engine_socket"] += int("/docker.sock" in call)
            run["loopback"] += int("htons(0)" in call and '"127.0.0.1"' in call)
        if call.startswith("write(") and re.search(r'"(?:HEAD|GET) /_ping HTTP/', call):
            if run["ping"] is None:
                run["ping"] = stamp
        if call.startswith("read(") and '"HTTP/1.' in call and run["ping"] is not None:
            if run["reply"] is None:
                run["reply"] = stamp
        if re.match(r'write\(1(?:[<,])', call) and run["plugin"] is not None:
            if run["output"] is None:
                run["output"] = stamp
        if call.startswith("write(2"):
            init = re.search(r'init [^ ]+ @([\d.]+) ms', call)
            sched = re.search(r'SCHED (\d+)ms', call)
            if init:
                run["init_ms"] = max(run["init_ms"], float(init[1]))
            if sched:
                run["sched_ms"] = max(run["sched_ms"], int(sched[1]))
            run["debug_writes"] += int("level=debug" in call)
        duration = re.search(r"<([\d.]+)>$", call)
        if duration and call.startswith(("openat(", "newfstatat(", "getdents64(", "read(")):
            ms = float(duration[1]) * 1000
            if re.search(r'(?:/|")(?:\.env(?:\.example)?|compose[^"/]*\.(?:json|ya?ml))[">]', call):
                run["input_ms"] = max(run["input_ms"], ms)
            elif "wasalx-native-hash-" in call:
                run["context_ms"] = max(run["context_ms"], ms)
            run["dir_reads"] += int(call.startswith("getdents64("))
    return {run["pid"]: run for run in renders}


def report_renders(samples, phases):
    times = sorted(sample["elapsed_ms"] for sample in samples)
    failures = sum(sample["status"] != 0 or sample["timed_out"] for sample in samples)
    tail = [sample for sample in samples if sample["elapsed_ms"] > 3000]
    peak_cpu = max((sample["cpu_stall_us"] for sample in samples), default=0)
    peak_io = max((sample["io_stall_us"] for sample in samples), default=0)
    print(f"renders={len(samples)} phases_observed={len(phases)} failures={failures} over_3s={len(tail)}")
    if times:
        p50 = times[math.ceil(len(times) * .50) - 1]
        p99 = times[math.ceil(len(times) * .99) - 1]
        print(f"p50_ms={p50:.1f} p99_ms={p99:.1f} max_ms={times[-1]:.1f}")
        print(f"max_cpu_stall_us={peak_cpu} max_io_stall_us={peak_io}")
    for sample in tail:
        prefix = (
            f'render={sample["index"]} pid={sample.get("pid")} wall_ms={sample["elapsed_ms"]:.1f} '
            f'status={sample["status"]} timed_out={sample["timed_out"]} signal={sample["signal"]} '
            f'cpu_stall_us={sample["cpu_stall_us"]} io_stall_us={sample["io_stall_us"]}'
        )
        run = phases.get(str(sample.get("pid")))
        if run is None:
            print(f"{prefix} phases=unseen")
            continue
        print(
            f'{prefix} exec_to_exit_ms={elapsed_ms(run["start"], run["ended"])} '
            f'cli_to_config_ms={elapsed_ms(run["start"], run["plugin"])} '
            f'metadata_ms={elapsed_ms(run["metadata"], run["metadata_exit"])} '
            f'config_to_first_stdout_ms={elapsed_ms(run["plugin"], run["output"])} '
            f'config_to_exit_ms={elapsed_ms(run["plugin"], run["ended"])} '
            f'engine_socket_connects={run["engine_socket"]} loopback_connects={run["loopback"]} '
            f'ping_to_response_ms={elapsed_ms(run["ping"], run["reply"])} '
            f'ping_to_exit_ms={elapsed_ms(run["ping"], run["ended"])} '
            f'max_input_syscall_ms={run["input_ms"]:.3f} max_context_syscall_ms={run["context_ms"]:.3f} '
            f'directory_reads={run["dir_reads"]} go_init_ms={run["init_ms"]} '
            f'go_sched_ms={run["sched_ms"]} debug_writes={run["debug_writes"]}',
        )
    return failures


sample = sys.argv[1]
env = dict(os.environ)
with tempfile.TemporaryDirectory() as scratch:
    root = Path(scratch)
    sample_file = root / "samples"
    env["COMPOSE_MEASUREMENT_SAMPLES"] = str(sample_file)
    preload = ["--import", "./.github/compose-render-stress.mjs"]
    if sample == "dev-offline":
        env["WASALX_DEV_COMPOSE_BINARY"] = "/usr/libexec/docker/cli-plugins/docker-compose"
        args = ["node", *preload, "--test", "tests/installer-dev-recreatability.test.mjs"]
    else:
        args = [
            "node", *preload, "--experimental-strip-types", "--import", "./tests/helpers/operator-input-fixtures.mjs",
            "--test", "--test-concurrency=1", "--test-name-pattern=ServiceHash normalizes build",
            "tests/installer-preimage.test.mjs",
        ]
    trace = root / "trace"
    before = runner_pressure()
    start = time.monotonic()
    result = subprocess.run([
        "strace", "-f", "-q", "-ttt", "-T", "-y", "-s", "160",
        "-e", "trace=execve,connect,openat,newfstatat,getdents64,read,write",
        "-o", str(trace), *args,
    ], env=env, capture_output=True)
    elapsed = round((time.monotonic() - start) * 1000)
    cpu, io = (after - before_value for before_value, after in zip(before, runner_pressure()))
    print(f"test_exit={result.returncode} wall_ms={elapsed} cpu_stall_us={cpu} io_stall_us={io}")
    print(f"test_stdout_bytes={len(result.stdout)} test_stderr_bytes={len(result.stderr)}")
    for line in re.findall(
        rb"Docker Compose failed \((?:exit=\d+|ETIMEDOUT|SIGTERM), \d+ ms\)"
        rb"|spawnSync docker(?:-compose)? ETIMEDOUT",
        result.stdout + result.stderr,
    ):
        print(line.decode("ascii"))
    samples = [json.loads(line) for line in sample_file.read_text().splitlines()] if sample_file.is_file() else []
    phases = render_phases(trace, samples) if trace.is_file() else {}
    failures = report_renders(samples, phases)
    if len(samples) != 200 or len(phases) != len(samples) or failures or result.returncode:
        raise SystemExit(result.returncode or 1)
