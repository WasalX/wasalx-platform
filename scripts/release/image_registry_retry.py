"""Retry recognized registry failures within one command budget."""

import codecs
from contextlib import contextmanager
import os
import re
import signal
import subprocess
import sys
import tempfile
from threading import Event, Thread
import time


HTTP_STATUS = (
    r"\b(?:unexpected (?:http )?status(?: code)?(?: from [^\n]+)?:?\s+|HTTP/[\d.]+\s+)"
)
TRANSIENT = re.compile(
    HTTP_STATUS + r"(?:408|429|500|502|503|504)\b"
    r"|\b(?:toomanyrequests:|net/http: TLS handshake timeout|Client\.Timeout exceeded while awaiting headers)"
    r"|\b(?:dial|read|write) tcp\b[^\n]*: (?:i/o timeout|connection reset by peer|broken pipe|connection refused)\b"
    r"|\blookup\b[^\n]*: (?:temporary failure in name resolution|i/o timeout)\b"
    r'|\b(?:Get|Head|Put|Post) "https?://[^"\n]+": stream error: stream ID \d+; INTERNAL_ERROR; received from peer',
    re.IGNORECASE,
)
MISSING_MANIFEST = re.compile(
    r"ERROR: httpReadSeeker: failed open: content at https://([^/\s]+)/v2/"
    r"([^@\s]+)/manifests/(sha256:[0-9a-f]{64}) not found: not found"
)
MISSING_BUNDLE = re.compile(
    r"(?:error(?: during command execution)?: )?"
    r"(?:no valid bundles exist in registry|no signatures found|no attestations found)",
    re.IGNORECASE,
)
ACTIONS_OIDC_STATUS = re.compile(
    r"\bidentity token request to provider github-actions failed with status ([1-5]\d{2})\b"
)
BUILDKIT_FAILED_STEP = re.compile(
    r'^#(\d+) ERROR: process "[^\n]+" did not complete successfully: exit code: [1-9]\d*$',
    re.MULTILINE,
)
GO_PROXY_ERROR = re.compile(
    r"\breading https://proxy\.golang\.org/\S+: ([45]\d{2})\b"
    r'|\b(?:Get|read) "https://proxy\.golang\.org/[^"\s]+": '
    r"stream error: stream ID \d+; INTERNAL_ERROR; received from peer\b"
)
TERMINAL = re.compile(
    HTTP_STATUS + r"(?:400|401|403|404|405|409|422)\b"
    r"|\b(?:unauthorized|denied|forbidden|authentication required|invalid credentials|manifest unknown|"
    r"digest mismatch|checksum mismatch|signature verification failed|no matching signatures|"
    r"no matching attestations|certificate identity mismatch|invalid provenance|x509|"
    r"did not complete successfully: exit code)\b",
    re.IGNORECASE,
)
COSIGN_SIGN_PUSH = re.compile(r"\bPushing signature to:")
COSIGN_SIGNING = re.compile(r"\bSigning artifact\b")
GO_SIGQUIT_DUMP = b"SIGQUIT: quit\n"
COSIGN_CLEANUP_RESERVE = 0.5
# Leave time after reaping for the relay and final phase diagnostic.
COSIGN_LOG_DRAIN_RESERVE = 0.25
COSIGN_NOTICE_RESERVE = 0.05


class CosignLogTimeout(RuntimeError):
    """The runner did not accept Cosign output within the command budget."""


def last_diagnostic(stderr):
    return (stderr or b"").decode("utf-8", errors="replace").strip().rsplit("\n", 1)[-1]


def utc_stamp():
    now = time.time()
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + f".{int(now % 1 * 1000):03d}Z"


def without_oidc_response(line):
    status = ACTIONS_OIDC_STATUS.search(line)
    return line[: status.end()] if status else line


def bounded_cosign_log(write, deadline):
    done = Event()
    failure = None

    def emit():
        nonlocal failure
        try:
            write()
        except Exception as error:
            failure = error
        finally:
            done.set()

    # A stalled runner must not hold the publisher or keep the CLI alive.
    if time.monotonic() < deadline:
        Thread(target=emit, daemon=True).start()
        remaining = max(0, deadline - time.monotonic())
        if done.wait(timeout=remaining) and time.monotonic() <= deadline:
            if failure is not None:
                raise RuntimeError(
                    "Could not write the Cosign publisher diagnostic"
                ) from failure
            return
    raise CosignLogTimeout(
        "Cosign publisher diagnostic did not finish within the command budget"
    )


def write_diagnostic(text, *, deadline=None):
    stderr = sys.stderr
    if deadline is None:
        stderr.write(text)
        return

    def write():
        stderr.write(text)
        stderr.flush()

    bounded_cosign_log(write, deadline)


@contextmanager
def relayed_output(*, stamp=False, deadline=None):
    """Copy a child's output to stderr while it runs and collect the raw bytes.

    A file lets the relay finish on timeout even if a child still owns it.
    With stamp, each line gets a UTC timestamp and loses any OIDC response body.
    """
    captured = bytearray()
    finished = Event()
    drained = False
    relay_error = None
    stderr = sys.stderr
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    pending = ""

    def emit(text, final=False):
        nonlocal pending
        if stamp:
            lines = (pending + text).split("\n")
            pending = lines.pop()
            if final and pending:
                lines.append(pending)
                pending = ""
            text = "".join(f"{utc_stamp()} {without_oidc_response(line)}\n" for line in lines)
        stderr.write(text)
        stderr.flush()

    with tempfile.TemporaryDirectory() as directory:
        log = os.path.join(directory, "output")
        with open(log, "wb") as writer:
            reader = open(log, "rb")

            def flush_progress():
                available = os.fstat(reader.fileno()).st_size - reader.tell()
                chunk = reader.read(available)
                captured.extend(chunk)
                emit(decoder.decode(chunk))

            def relay():
                nonlocal drained, relay_error
                try:
                    with reader:
                        while not finished.wait(0.05):
                            flush_progress()
                        flush_progress()
                        emit(decoder.decode(b"", final=True), final=True)
                    drained = True
                except Exception as error:
                    if deadline is None:
                        raise
                    relay_error = error

            # The relay owns the reader even if a blocked log sink outlives the command.
            thread = Thread(target=relay, daemon=deadline is not None)
            try:
                thread.start()
            except BaseException:
                reader.close()
                raise
            try:
                yield writer, captured
            finally:
                writer.close()
                finished.set()
                drain_timeout = None if deadline is None else max(0, deadline - time.monotonic())
                thread.join(timeout=drain_timeout)
                if relay_error is not None:
                    raise RuntimeError("Could not relay Cosign output") from relay_error
                if deadline is not None and not drained:
                    raise CosignLogTimeout(
                        "Cosign output relay did not finish within the command budget"
                    )


def run_with_live_stderr(command, *, stdout, timeout):
    failure = None
    with relayed_output() as (writer, captured):
        try:
            result = subprocess.run(
                command, check=True, stdout=stdout, stderr=writer, timeout=timeout
            )
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            failure = error
    if failure is not None:
        failure.stderr = bytes(captured)
        raise failure
    result.stderr = bytes(captured)
    return result


def cosign_phase(action, output):
    text = (output or b"").decode("utf-8", errors="replace")
    if action == "sign" and COSIGN_SIGN_PUSH.search(text):
        return 'after "Pushing signature to:" (registry write)'
    if COSIGN_SIGNING.search(text):
        if action == "attest":
            return "after Signing artifact (Sigstore or registry write; attest prints no push marker)"
        return 'after "Signing artifact" (Fulcio, TSA or Rekor)'
    return 'before "Signing artifact" (Sigstore TUF setup, registry read, identity token or key setup)'


def kill_and_reap_cosign(process, deadline):
    process.kill()
    reap_until = deadline - COSIGN_LOG_DRAIN_RESERVE
    try:
        return process.wait(timeout=max(0, reap_until - time.monotonic()))
    except subprocess.TimeoutExpired:
        return process.poll()


def run_with_stack_dump(command, *, timeout, grace, deadline, retry_window):
    """Stream timestamped Cosign output and request Go stacks at the attempt deadline."""
    quit_offset = None
    kill_sent = False
    work_deadline = deadline - COSIGN_CLEANUP_RESERVE
    relay_deadline = deadline - COSIGN_NOTICE_RESERVE
    with relayed_output(stamp=True, deadline=relay_deadline) as (writer, captured):
        if time.monotonic() + timeout > work_deadline:
            raise subprocess.TimeoutExpired(command, timeout)
        process = subprocess.Popen(command, stdout=writer, stderr=writer)
        # Popen waits for exec. Charge that time to the shared budget and give
        # an admitted child the full attempt window from startup.
        quit_at = time.monotonic() + timeout
        if quit_at > work_deadline:
            if kill_and_reap_cosign(process, deadline) is None:
                raise RuntimeError(
                    "Cosign did not exit after startup exhausted the command budget"
                )
            error = subprocess.TimeoutExpired(command, timeout)
            error.add_note(
                "Cosign startup left too little time for a full attempt and cleanup."
            )
            raise error
        # Diagnostic grace can use the time left over from cleanup and a full retry.
        grace_deadline = work_deadline - retry_window
        if grace_deadline < quit_at:
            grace_deadline = work_deadline
        kill_at = min(quit_at + grace, grace_deadline)
        try:
            returncode = process.wait(timeout=max(0, quit_at - time.monotonic()))
        except subprocess.TimeoutExpired:
            if process.poll() is None:
                quit_offset = os.fstat(writer.fileno()).st_size
                process.send_signal(signal.SIGQUIT)
            # Popen.send_signal may have observed an exit in its own poll.
            returncode = process.returncode
            if returncode is None:
                grace_used = max(0, kill_at - time.monotonic())
                try:
                    returncode = process.wait(timeout=grace_used)
                except subprocess.TimeoutExpired:
                    kill_sent = True
                    returncode = kill_and_reap_cosign(process, deadline)
    output = bytes(captured)
    if returncode == 0:
        return subprocess.CompletedProcess(command, 0, stderr=output)
    dump_at = output.find(GO_SIGQUIT_DUMP, quit_offset) if quit_offset is not None else -1
    # Go exits with status 2 after its dump. Popen can also report signal termination.
    dumped = (returncode == 2 and dump_at >= 0) or returncode == -signal.SIGQUIT
    killed = kill_sent and returncode in (-signal.SIGKILL, None)
    if quit_offset is not None and (dumped or killed):
        before = output[:dump_at] if dump_at >= 0 else output
        if returncode is None:
            outcome = "could not be reaped within the command budget after SIGKILL"
        elif killed:
            outcome = f"was killed after a {grace_used:.3g} s grace"
        else:
            outcome = f"exited with status {returncode}"
        write_diagnostic(
            f"{utc_stamp()} Cosign deadline phase: {cosign_phase(command[1], before)}. "
            f"{' '.join(command[:2])} got SIGQUIT at its {timeout:g} s deadline and {outcome}.\n",
            deadline=deadline,
        )
        if returncode is None:
            raise RuntimeError("Cosign did not exit after SIGKILL within the command budget")
        raise subprocess.TimeoutExpired(command, timeout, stderr=before)
    raise subprocess.CalledProcessError(returncode, command, stderr=output)


def registry_output(
    *command,
    timeout=None,
    budget=None,
    delays=(10, 20),
    capture_stdout=True,
    stream_stderr=False,
    retry_unknown_blob=False,
    retry_missing_manifest=False,
    retry_missing_bundle=False,
    retry_actions_oidc=False,
    retry_go_proxy=False,
    stack_dump_grace=None,
    report_failure=None,
):
    """Apply the per-attempt timeout and optional budget across attempts and backoff.

    With stack_dump_grace, the command is cosign: its merged output streams with
    UTC timestamps, and a deadline names the last phase it reached.
    """
    stack_dump = stack_dump_grace is not None
    if stack_dump and (timeout is None or budget is None):
        raise ValueError("A stack dump needs a per-attempt timeout and a command budget")
    streamed = stream_stderr or stack_dump
    retry_minimum = timeout + COSIGN_CLEANUP_RESERVE if stack_dump else 0
    deadline = time.monotonic() + budget if budget is not None else None
    log_deadline = deadline if stack_dump else None

    def log(text):
        write_diagnostic(text, deadline=log_deadline)

    def can_retry_after(delay):
        if deadline is None:
            return True
        remaining = deadline - time.monotonic() - delay
        return remaining > 0 and remaining >= retry_minimum

    for attempt in range(len(delays) + 1):
        attempt_timeout = timeout
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired(command, budget)
            attempt_timeout = min(timeout, remaining) if timeout is not None else remaining
        try:
            stdout = subprocess.PIPE if capture_stdout else None
            if stack_dump:
                retry_window = delays[attempt] + retry_minimum if attempt < len(delays) else 0
                result = run_with_stack_dump(
                    command, timeout=timeout, grace=stack_dump_grace,
                    deadline=deadline, retry_window=retry_window,
                )
            elif stream_stderr:
                result = run_with_live_stderr(command, stdout=stdout, timeout=attempt_timeout)
            else:
                result = subprocess.run(
                    command, check=True, stdout=stdout, stderr=subprocess.PIPE,
                    timeout=attempt_timeout,
                )
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            diagnostic = (error.stderr or b"").decode("utf-8", errors="replace")
            reason = last_diagnostic(error.stderr)
            oidc_status = (
                ACTIONS_OIDC_STATUS.search(reason) if retry_actions_oidc else None
            )
            if report_failure is not None:
                if stack_dump:
                    bounded_cosign_log(
                        lambda error=error: report_failure(attempt + 1, error), deadline
                    )
                else:
                    report_failure(attempt + 1, error)
            else:
                if retry_unknown_blob:
                    log(f"Image push attempt {attempt + 1}/{len(delays) + 1} failed.\n")
                    if error.stdout:
                        log(error.stdout.decode("utf-8", errors="replace"))
                if oidc_status:
                    log(f"Actions OIDC identity token request failed with HTTP {oidc_status[1]}.\n")
                elif diagnostic and not streamed:
                    log(diagnostic)
            if attempt == len(delays) or (
                isinstance(error, subprocess.CalledProcessError) and error.returncode <= 0
            ):
                raise
            stripped = diagnostic.strip()
            unknown_blob = retry_unknown_blob and stripped == "unknown blob"
            manifest = (
                MISSING_MANIFEST.fullmatch(stripped) if retry_missing_manifest else None
            )
            missing_manifest = retry_missing_manifest and (
                stripped == f"ERROR: {command[-1]}: not found"
                or (
                    manifest is not None
                    and f"{manifest[1]}/{manifest[2]}@{manifest[3]}" == command[-1]
                )
            )
            missing_bundle = retry_missing_bundle and MISSING_BUNDLE.fullmatch(reason)
            go_proxy = False
            failed_steps = (
                BUILDKIT_FAILED_STEP.findall(diagnostic) if retry_go_proxy else []
            )
            if len(failed_steps) == 1:
                # BuildKit repeats the command and Dockerfile after the failure.
                # Classify only output produced by the failed RUN step.
                step_output = "\n".join(
                    re.findall(
                        rf"^#{failed_steps[0]} \d+(?:\.\d+)? (.+)$",
                        diagnostic,
                        re.MULTILINE,
                    )
                )
                proxy_errors = GO_PROXY_ERROR.findall(step_output)
                go_proxy = (
                    bool(proxy_errors)
                    and all(not status.startswith("4") for status in proxy_errors)
                    and not TERMINAL.search(step_output)
                    and "SECURITY ERROR" not in step_output
                )
            if oidc_status:
                transient = oidc_status[1].startswith("5")
            elif go_proxy:
                transient = True
            elif TERMINAL.search(diagnostic):
                transient = False
            elif isinstance(error, subprocess.TimeoutExpired):
                transient = True
            else:
                transient = (
                    unknown_blob
                    or missing_manifest
                    or missing_bundle
                    or TRANSIENT.search(reason)
                )
            if not transient:
                raise
            delay = delays[attempt]
            if not can_retry_after(delay):
                raise
            if report_failure is None:
                failure = f"Transient registry transport failure in {command[0]}"
                if unknown_blob:
                    failure = "Image push returned unknown blob"
                elif missing_manifest:
                    failure = "Published image manifest is not yet visible"
                elif missing_bundle:
                    failure = "Cosign registry lookup reported missing verification material"
                elif oidc_status:
                    failure = "Transient Actions OIDC identity token failure"
                elif go_proxy:
                    failure = "Transient Go module proxy failure"
                log(f"{failure}; retrying in {delay} seconds.\n")
            if stack_dump and not can_retry_after(delay):
                raise
            time.sleep(delay)
        else:
            if result.stderr and report_failure is None and not streamed:
                log(result.stderr.decode("utf-8", errors="replace"))
            return result.stdout
