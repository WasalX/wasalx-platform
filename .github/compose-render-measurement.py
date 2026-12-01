"""One hosted comparison. Raw traces stay in runner scratch."""

import os
from pathlib import Path
import re
import shlex
import shutil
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
    for line in trace.read_text(errors="replace").splitlines():
        fields = line.split(maxsplit=2)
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
        rows.append((stamp, pid, call))
    return sorted(rows)


def elapsed_ms(start, end):
    return "unseen" if start is None or end is None else f"{(end - start) * 1000:.1f}"


def summarize(trace):
    renders = []
    for stamp, pid, call in events(trace):
        executable = re.match(r'execve\("[^"]*/(docker(?:-compose)?)",', call)
        if executable and '"config"' in call and (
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
    for i, run in enumerate(renders, 1):
        print(
            f'render={i} pid={run["pid"]} '
            f'total_ms={elapsed_ms(run["start"], run["ended"])} '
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
    return len(renders)


sample = sys.argv[1]
env = dict(os.environ)
with tempfile.TemporaryDirectory() as scratch:
    root = Path(scratch)
    if sample == "dev-offline":
        env["WASALX_DEV_COMPOSE_BINARY"] = "/usr/libexec/docker/cli-plugins/docker-compose"
        args = ["node", "--test", "tests/installer-dev-recreatability.test.mjs"]
    else:
        docker = shutil.which("docker")
        if docker is None:
            raise SystemExit("Docker CLI unavailable")
        shim = root / "docker"
        shim.write_text(f'#!/bin/sh\nexec {shlex.quote(docker)} --debug "$@"\n')
        shim.chmod(0o700)
        env["PATH"] = f'{root}:{env["PATH"]}'
        env["GODEBUG"] = "inittrace=1,schedtrace=1000,scheddetail=0"
        if sample == "portal-offline":
            env.update(DOCKER_CONTEXT="", DOCKER_HOST="tcp://127.0.0.1:0", DOCKER_TLS="", DOCKER_TLS_VERIFY="")
        args = [
            "node", "--experimental-strip-types", "--import", "./tests/helpers/operator-input-fixtures.mjs",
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
        rb"Candidate Compose render took \d+(?:\.\d+)? ms"
        rb"|Docker Compose failed \((?:exit=\d+|ETIMEDOUT|SIGTERM), \d+ ms\)"
        rb"|Runner CPU/I/O stall during render \(us\): (?:\d+|unavailable)/(?:\d+|unavailable)"
        rb"|spawnSync docker(?:-compose)? ETIMEDOUT",
        result.stdout + result.stderr,
    ):
        print(line.decode("ascii"))
    count = summarize(trace) if trace.is_file() else 0
    print(f"render_count={count}")
    if count == 0 or result.returncode:
        raise SystemExit(result.returncode or 1)
