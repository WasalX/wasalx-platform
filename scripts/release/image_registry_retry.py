"""Retry recognized registry failures within one command budget."""

import codecs
from contextlib import ExitStack, contextmanager
import errno
import os
import re
import select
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
MISSING_PROVENANCE = re.compile(
    r"(?:[Ee]rror(?: during command execution)?: )?"
    r"(?:no matching attestations: ?|"
    r"none of the attestations matched the predicate type: slsaprovenance, "
    r"found: (?P<sign>https://sigstore\.dev/cosign/sign/v1)(?:,(?P=sign))*)"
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
    r"no matching attestations|none of the attestations matched the predicate type|"
    r"certificate identity mismatch|invalid provenance|x509|"
    r"did not complete successfully: exit code)\b",
    re.IGNORECASE,
)
COSIGN_SIGNING = re.compile(r"\bSigning artifact\b")
GO_SIGQUIT_DUMP = b"SIGQUIT: quit\n"
COSIGN_CLEANUP_RESERVE = 0.5
# Leave time after reaping for the relay and final phase diagnostic.
COSIGN_LOG_DRAIN_RESERVE = 0.25
COSIGN_NOTICE_RESERVE = 0.05


class CosignLogTimeout(RuntimeError):
    """The runner did not accept Cosign output within the command budget."""


class CosignPublicationFailure(RuntimeError):
    """A signing or attestation failure already handled by the bounded CLI reporter."""


class CosignProcess:
    """Own the child PID before Linux finishes loading the executable."""

    def __init__(self, command, pid, exec_report):
        self.command = command
        self.pid = pid
        self.exec_report = exec_report
        self.returncode = None

    @classmethod
    def start(cls, command, output):
        read_end, write_end = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
        try:
            pid = os.fork()
        except BaseException:
            os.close(read_end)
            os.close(write_end)
            raise
        if pid == 0:
            try:
                os.close(read_end)
                os.dup2(output.fileno(), 1)
                os.dup2(output.fileno(), 2)
                signal.signal(signal.SIGPIPE, signal.SIG_DFL)
                signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
                os.execvp(command[0], command)
            except OSError as error:
                os.write(write_end, str(error.errno or errno.EIO).encode("ascii"))
            finally:
                os._exit(127)
        os.close(write_end)
        return cls(command, pid, read_end)

    def wait_for_exec(self, deadline):
        # Successful exec closes the pipe. Only a failed exec writes to it.
        ready = select.poll()
        ready.register(self.exec_report, select.POLLIN)
        if not ready.poll(max(0, deadline - time.monotonic()) * 1000):
            return False
        failure = os.read(self.exec_report, 32)
        if failure:
            code = int(failure)
            raise OSError(code, os.strerror(code), self.command[0])
        return True

    def poll(self):
        if self.returncode is None:
            pid, status = os.waitpid(self.pid, os.WNOHANG)
            if pid:
                self.returncode = os.waitstatus_to_exitcode(status)
        return self.returncode

    def wait(self, timeout):
        deadline = time.monotonic() + timeout
        while self.poll() is None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired(self.command, timeout)
            time.sleep(min(0.05, remaining))
        return self.returncode

    def send_signal(self, number):
        # An unreaped PID cannot be reused. Poll first to preserve a normal exit.
        if self.poll() is None:
            try:
                os.kill(self.pid, number)
            except ProcessLookupError:
                self.poll()
            else:
                return True
        return False

    def close(self):
        os.close(self.exec_report)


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
        worker = Thread(target=emit, name="cosign-diagnostic", daemon=True)
        worker.start()
        remaining = max(0, deadline - time.monotonic())
        if done.wait(timeout=remaining):
            worker.join(timeout=max(0, deadline - time.monotonic()))
            if not worker.is_alive() and time.monotonic() <= deadline:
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
    The caller starts the reader after forking, so the child inherits no relay thread.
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

            def relay(prefix):
                nonlocal drained, relay_error
                try:
                    with reader:
                        if prefix:
                            stderr.write(prefix)
                            stderr.flush()
                        while not finished.wait(0.05):
                            flush_progress()
                        flush_progress()
                        emit(decoder.decode(b"", final=True), final=True)
                    drained = True
                except Exception as error:
                    if deadline is None:
                        raise
                    relay_error = error

            thread = None

            def start_relay(prefix=""):
                nonlocal thread
                # The relay owns the reader if a blocked sink outlives the command.
                worker = Thread(target=relay, args=(prefix,), daemon=deadline is not None)
                worker.start()
                thread = worker

            try:
                yield writer, captured, start_relay
            finally:
                writer.close()
                finished.set()
                if thread is None:
                    reader.close()
                else:
                    drain_timeout = None if deadline is None else max(0, deadline - time.monotonic())
                    thread.join(timeout=drain_timeout)
                    if relay_error is not None:
                        raise RuntimeError("Could not relay Cosign output") from relay_error
                    if deadline is not None and (thread.is_alive() or not drained):
                        raise CosignLogTimeout(
                            "Cosign output relay did not finish within the command budget"
                        )


def run_with_live_stderr(command, *, stdout, timeout):
    failure = None
    with relayed_output() as (writer, captured, start_relay):
        start_relay()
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
    if action == "attach":
        return "attaching signed bundle (registry write)"
    if COSIGN_SIGNING.search(text):
        return 'after "Signing artifact" (Fulcio, TSA, Rekor or local bundle output)'
    return 'before "Signing artifact" (Sigstore TUF setup, registry read, identity token or key setup)'


def kill_and_reap_cosign(process, deadline):
    killed = process.send_signal(signal.SIGKILL)
    reap_until = deadline - COSIGN_LOG_DRAIN_RESERVE
    try:
        return process.wait(timeout=max(0, reap_until - time.monotonic())), killed
    except subprocess.TimeoutExpired:
        return process.poll(), killed


def wait_for_cosign_attempt(process, writer, quit_at, kill_at, deadline):
    try:
        return process.wait(timeout=max(0, quit_at - time.monotonic())), None, 0, False
    except subprocess.TimeoutExpired:
        pass
    quit_offset = None
    if process.poll() is None:
        offset = os.fstat(writer.fileno()).st_size
        if process.send_signal(signal.SIGQUIT):
            quit_offset = offset
    # Signal delivery may have observed an exit in its own poll.
    if process.returncode is not None:
        return process.returncode, quit_offset, 0, False
    grace_used = max(0, kill_at - time.monotonic())
    try:
        return process.wait(timeout=grace_used), quit_offset, grace_used, False
    except subprocess.TimeoutExpired:
        returncode, kill_sent = kill_and_reap_cosign(process, deadline)
        return returncode, quit_offset, grace_used, kill_sent


def run_with_stack_dump(
    command, *, timeout, grace, deadline, retry_window, retry, attempt_deadline=None
):
    """Stream timestamped Cosign output and request Go stacks at the attempt deadline."""
    quit_offset = None
    kill_sent = False
    startup_cutoff = False
    work_deadline = deadline - COSIGN_CLEANUP_RESERVE
    # A second process in the same attempt inherits its absolute cutoff,
    # including time spent draining the first process and starting this one.
    launch_deadline = (
        work_deadline - timeout if attempt_deadline is None else attempt_deadline
    )
    notice_deadline = deadline - COSIGN_NOTICE_RESERVE
    relay_deadline = notice_deadline - COSIGN_NOTICE_RESERVE
    starting = "Cosign retry started.\n" if retry else ""
    abandoned = "Cosign retry abandoned: startup left too little time for a full attempt.\n" if retry else ""
    with ExitStack() as resources:
        try:
            writer, captured, start_relay = resources.enter_context(
                relayed_output(stamp=True, deadline=relay_deadline)
            )
            now = time.monotonic()
            if now > launch_deadline or now == attempt_deadline:
                if abandoned:
                    write_diagnostic(abandoned, deadline=notice_deadline)
                raise subprocess.TimeoutExpired(command, timeout)
            process = CosignProcess.start(command, writer)
            resources.callback(process.close)
            try:
                exec_ready = process.wait_for_exec(launch_deadline)
            except BaseException:
                kill_and_reap_cosign(process, deadline)
                raise
        except OSError:
            if retry:
                write_diagnostic(
                    "Cosign retry abandoned: startup failed.\n", deadline=notice_deadline
                )
            raise
        now = time.monotonic()
        quit_at = now + timeout if attempt_deadline is None else attempt_deadline
        if not exec_ready or now > launch_deadline or quit_at > work_deadline:
            returncode, stopped = kill_and_reap_cosign(process, deadline)
            startup_cutoff = returncode is None or (stopped and returncode == -signal.SIGKILL)
            if not startup_cutoff and not exec_ready:
                # A normal exit racing the cutoff may have closed the exec
                # pipe too. Check for a reported exec error before classifying it.
                try:
                    process.wait_for_exec(time.monotonic())
                except OSError:
                    if retry:
                        write_diagnostic(
                            "Cosign retry abandoned: exec failed.\n", deadline=notice_deadline
                        )
                    raise
            start_relay(abandoned if startup_cutoff else starting)
        else:
            # Grace can use the time left over from cleanup and a full retry.
            grace_deadline = work_deadline - retry_window
            if grace_deadline < quit_at:
                grace_deadline = work_deadline
            kill_at = min(quit_at + grace, grace_deadline)
            try:
                start_relay(starting)
                returncode, quit_offset, grace_used, kill_sent = wait_for_cosign_attempt(
                    process, writer, quit_at, kill_at, deadline
                )
            except BaseException:
                kill_and_reap_cosign(process, deadline)
                raise
    output = bytes(captured)
    if startup_cutoff:
        if returncode is None:
            raise RuntimeError("Cosign did not exit after startup exhausted the command budget")
        error = subprocess.TimeoutExpired(command, timeout, stderr=output)
        error.add_note("Cosign startup left too little time for a full attempt and cleanup.")
        raise error
    if returncode == 0:
        return subprocess.CompletedProcess(command, 0, stderr=output), quit_at
    dump_at = output.find(GO_SIGQUIT_DUMP, quit_offset) if quit_offset is not None else -1
    # Go exits with status 2 after its dump, or the wait reports signal termination.
    dumped = (returncode == 2 and dump_at >= 0) or returncode == -signal.SIGQUIT
    killed = returncode is None or (kill_sent and returncode == -signal.SIGKILL)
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
            deadline=notice_deadline,
        )
        output = before
    if returncode is None:
        raise RuntimeError("Cosign did not exit after SIGKILL within the command budget")
    if (quit_offset is not None and dumped) or killed:
        raise subprocess.TimeoutExpired(command, timeout, stderr=output)
    raise subprocess.CalledProcessError(returncode, command, stderr=output)


def registry_output(
    *command, budget=None, stack_dump_grace=None, report_final_failure=False, **options
):
    """Run the command and optionally report terminal signing errors on its deadline."""
    if report_final_failure and (stack_dump_grace is None or budget is None):
        raise ValueError("Final Cosign reporting needs a stack dump and a command budget")
    deadline = time.monotonic() + budget if budget is not None else None
    try:
        return retry_registry_output(
            *command, budget=budget, deadline=deadline, stack_dump_grace=stack_dump_grace, **options
        )
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        if not report_final_failure:
            raise
        if not isinstance(error, CosignLogTimeout):
            if isinstance(error, subprocess.CalledProcessError):
                reason = f"process exited with status {error.returncode}"
            elif isinstance(error, subprocess.TimeoutExpired):
                reason = "attempt deadline or command budget expired"
            elif isinstance(error, OSError):
                reason = f"process or output I/O failed (errno {error.errno})"
            else:
                reason = "bundle output, process cleanup or diagnostic output failed"
            phase = command[1]
            if isinstance(error, (subprocess.CalledProcessError, subprocess.TimeoutExpired)):
                if error.cmd[1] == "attach":
                    phase += " bundle upload"
            try:
                write_diagnostic(
                    f"Cosign publication failed ({phase}): {reason}.\n",
                    deadline=deadline,
                )
            except (OSError, RuntimeError):
                # This is the only stderr sink. Exit without retrying it.
                pass
        raise CosignPublicationFailure from None


def retry_registry_output(
    *command,
    timeout=None,
    budget,
    deadline,
    delays=(10, 20),
    capture_stdout=True,
    stream_stderr=False,
    retry_unknown_blob=False,
    retry_missing_manifest=False,
    retry_missing_bundle=False,
    retry_actions_oidc=False,
    retry_go_proxy=False,
    stack_dump_grace=None,
    cosign_bundle=None,
    report_failure=None,
):
    """Apply the per-attempt timeout and optional budget across attempts and backoff.

    With stack_dump_grace, the command is cosign: its merged output streams with
    UTC timestamps, and a deadline names the last phase it reached. With
    cosign_bundle, creation and attachment share the same retry and attempt clock.
    """
    stack_dump = stack_dump_grace is not None
    if stack_dump and (timeout is None or budget is None):
        raise ValueError("A stack dump needs a per-attempt timeout and a command budget")
    if cosign_bundle is not None:
        if not stack_dump or command[:2] not in (("cosign", "sign"), ("cosign", "attest")):
            raise ValueError("Bundle publication needs a supervised Cosign signing command")
        command = (*command[:-1], "--bundle", str(cosign_bundle), command[-1])
    streamed = stream_stderr or stack_dump
    retry_minimum = timeout + COSIGN_CLEANUP_RESERVE if stack_dump else 0
    log_deadline = deadline - COSIGN_NOTICE_RESERVE if stack_dump else None

    def log(text):
        write_diagnostic(text, deadline=log_deadline)

    def can_retry_after(delay):
        if deadline is None:
            return True
        remaining = deadline - time.monotonic() - delay
        return remaining > 0 and remaining >= retry_minimum

    for attempt in range(len(delays) + 1):
        attempt_timeout = timeout
        if deadline is not None and not stack_dump:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise subprocess.TimeoutExpired(command, budget)
            attempt_timeout = min(timeout, remaining) if timeout is not None else remaining
        try:
            stdout = subprocess.PIPE if capture_stdout else None
            if stack_dump:
                retry_window = delays[attempt] + retry_minimum if attempt < len(delays) else 0
                if attempt and cosign_bundle is not None:
                    # A failed signer may have left partial output.
                    cosign_bundle.unlink(missing_ok=True)
                result, quit_at = run_with_stack_dump(
                    command, timeout=timeout, grace=stack_dump_grace,
                    deadline=deadline, retry_window=retry_window, retry=attempt > 0,
                )
                if cosign_bundle is not None:
                    if not cosign_bundle.stat().st_size:
                        raise RuntimeError("Cosign produced an empty bundle")
                    # Commit the transition before launching attach. Even a
                    # startup timeout must retry only this same signed file.
                    command = (
                        "cosign", "attach", "attestation", "--attestation",
                        str(cosign_bundle), command[-1],
                    )
                    cosign_bundle = None
                    result, _ = run_with_stack_dump(
                        command, timeout=timeout, grace=stack_dump_grace,
                        deadline=deadline, retry_window=retry_window, retry=False,
                        attempt_deadline=quit_at,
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
                        lambda error=error: report_failure(attempt + 1, error), log_deadline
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
            # A lost upload response can leave several referrers for the same
            # signature. Cosign lists one predicate per verified referrer.
            missing_provenance = (
                retry_missing_bundle
                and command[:2] == ("cosign", "verify-attestation")
                and command[-3:-1] == ("--type", "slsaprovenance")
                and bool(stripped)
                and all(MISSING_PROVENANCE.fullmatch(line) for line in diagnostic.splitlines())
            )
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
            elif go_proxy or missing_provenance:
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
                if stack_dump:
                    log("Cosign retry abandoned: too little time for backoff and a full attempt.\n")
                raise
            if report_failure is None:
                failure = f"Transient registry transport failure in {command[0]}"
                if unknown_blob:
                    failure = "Image push returned unknown blob"
                elif missing_manifest:
                    failure = "Published image manifest is not yet visible"
                elif missing_provenance:
                    failure = f"Cosign registry lookup did not return SLSA provenance for {command[-1]}"
                elif missing_bundle:
                    failure = "Cosign registry lookup reported missing verification material"
                elif oidc_status:
                    failure = "Transient Actions OIDC identity token failure"
                elif go_proxy:
                    failure = "Transient Go module proxy failure"
                qualification = " if the command budget permits" if stack_dump else ""
                log(f"{failure}; retrying in {delay} seconds{qualification}.\n")
            if stack_dump and not can_retry_after(delay):
                log("Cosign retry abandoned: too little time for backoff and a full attempt.\n")
                raise
            time.sleep(delay)
        else:
            if result.stderr and report_failure is None and not streamed:
                log(result.stderr.decode("utf-8", errors="replace"))
            return result.stdout
