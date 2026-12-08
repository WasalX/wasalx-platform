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


def last_diagnostic(stderr):
    return (stderr or b"").decode("utf-8", errors="replace").strip().rsplit("\n", 1)[-1]


def utc_stamp():
    now = time.time()
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + f".{int(now % 1 * 1000):03d}Z"


def without_oidc_response(line):
    status = ACTIONS_OIDC_STATUS.search(line)
    return line[: status.end()] if status else line


@contextmanager
def relayed_output(*, stamp=False):
    """Copy a child's output to stderr while it runs and collect the raw bytes.

    A file lets the relay finish on timeout even if a child still owns it.
    With stamp, each line gets a UTC timestamp and loses any OIDC response body.
    """
    captured = bytearray()
    finished = Event()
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
        sys.stderr.write(text)
        sys.stderr.flush()

    with tempfile.TemporaryDirectory() as directory:
        log = os.path.join(directory, "output")
        with open(log, "wb") as writer, open(log, "rb") as reader:
            def flush_progress():
                available = os.fstat(reader.fileno()).st_size - reader.tell()
                chunk = reader.read(available)
                captured.extend(chunk)
                emit(decoder.decode(chunk))

            def relay():
                while not finished.wait(0.05):
                    flush_progress()
                flush_progress()
                emit(decoder.decode(b"", final=True), final=True)

            thread = Thread(target=relay)
            thread.start()
            try:
                yield writer, captured
            finally:
                writer.close()
                finished.set()
                thread.join()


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
    return 'before "Signing artifact" (identity token or key setup)'


def run_with_stack_dump(command, *, timeout, grace, deadline):
    """Stream timestamped Cosign output and request Go stacks at the attempt deadline."""
    quit_offset = None
    killed = False
    with relayed_output(stamp=True) as (writer, captured):
        process = subprocess.Popen(command, stdout=writer, stderr=writer)
        quit_at = time.monotonic() + timeout
        kill_at = quit_at + grace
        if deadline is not None:
            quit_at = min(quit_at, deadline)
            kill_at = min(kill_at, deadline)
        try:
            returncode = process.wait(timeout=max(0, quit_at - time.monotonic()))
        except subprocess.TimeoutExpired:
            if process.poll() is None:
                quit_offset = os.fstat(writer.fileno()).st_size
                process.send_signal(signal.SIGQUIT)
            # POSIX send_signal also polls, so it may have seen an exit during the race.
            if process.returncode is not None:
                returncode = process.returncode
                quit_offset = None
            else:
                grace_remaining = max(0, kill_at - time.monotonic())
                try:
                    returncode = process.wait(timeout=grace_remaining)
                except subprocess.TimeoutExpired:
                    process.kill()
                    returncode = process.wait()
                    killed = True
    output = bytes(captured)
    if returncode == 0:
        return subprocess.CompletedProcess(command, 0, stderr=output)
    if quit_offset is not None:
        # Classify the attempt on what cosign printed before the stack dump.
        before = output[:quit_offset]
        outcome = (
            f"was killed after a {grace_remaining:.3g} s grace" if killed
            else f"exited with status {returncode}"
        )
        print(
            f"{utc_stamp()} Cosign deadline phase: {cosign_phase(command[1], before)}. "
            f"{' '.join(command[:2])} got SIGQUIT at its {timeout:g} s deadline and {outcome}.",
            file=sys.stderr,
        )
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
    if stack_dump_grace is not None and timeout is None:
        raise ValueError("A stack dump needs a per-attempt timeout")
    streamed = stream_stderr or stack_dump_grace is not None
    deadline = time.monotonic() + budget if budget is not None else None
    for attempt in range(len(delays) + 1):
        attempt_timeout = timeout
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired(command, budget)
            attempt_timeout = min(timeout, remaining) if timeout is not None else remaining
        try:
            stdout = subprocess.PIPE if capture_stdout else None
            if stack_dump_grace is not None:
                result = run_with_stack_dump(
                    command, timeout=attempt_timeout, grace=stack_dump_grace, deadline=deadline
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
                report_failure(attempt + 1, error)
            else:
                if retry_unknown_blob:
                    print(
                        f"Image push attempt {attempt + 1}/{len(delays) + 1} failed.",
                        file=sys.stderr,
                    )
                    if error.stdout:
                        sys.stderr.write(error.stdout.decode("utf-8", errors="replace"))
                if oidc_status:
                    print(
                        f"Actions OIDC identity token request failed with HTTP {oidc_status[1]}.",
                        file=sys.stderr,
                    )
                elif diagnostic and not streamed:
                    sys.stderr.write(diagnostic)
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
            if not transient or (
                deadline is not None and time.monotonic() + delays[attempt] >= deadline
            ):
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
                print(
                    f"{failure}; retrying in {delays[attempt]} seconds.",
                    file=sys.stderr,
                )
            time.sleep(delays[attempt])
        else:
            if result.stderr and report_failure is None and not streamed:
                sys.stderr.write(result.stderr.decode("utf-8", errors="replace"))
            return result.stdout
