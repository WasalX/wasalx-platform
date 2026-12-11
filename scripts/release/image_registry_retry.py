"""Retry recognized registry failures within one command budget."""

import codecs
import os
import re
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
    r"(?:no matching attestations:|"
    r"none of the attestations matched the predicate type: slsaprovenance, "
    r"found: https://sigstore\.dev/cosign/sign/v1)"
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


def last_diagnostic(stderr):
    return (stderr or b"").decode("utf-8", errors="replace").strip().rsplit("\n", 1)[-1]


def run_with_live_stderr(command, *, stdout, timeout):
    # A file lets the relay finish on timeout even if a child still owns stderr.
    captured = bytearray()
    finished = Event()
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    with tempfile.TemporaryDirectory() as directory:
        log = os.path.join(directory, "stderr")
        with open(log, "wb") as writer, open(log, "rb") as reader:
            def flush_progress():
                available = os.fstat(reader.fileno()).st_size - reader.tell()
                chunk = reader.read(available)
                captured.extend(chunk)
                sys.stderr.write(decoder.decode(chunk))
                sys.stderr.flush()

            def relay():
                while not finished.wait(0.05):
                    flush_progress()
                flush_progress()
                sys.stderr.write(decoder.decode(b"", final=True))
                sys.stderr.flush()

            thread = Thread(target=relay)
            thread.start()
            try:
                try:
                    result = subprocess.run(
                        command, check=True, stdout=stdout, stderr=writer, timeout=timeout
                    )
                finally:
                    writer.close()
                    finished.set()
                    thread.join()
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
                error.stderr = bytes(captured)
                raise
    result.stderr = bytes(captured)
    return result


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
    report_failure=None,
):
    """Apply the per-attempt timeout and optional budget across attempts and backoff."""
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
            if stream_stderr:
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
                elif diagnostic and not stream_stderr:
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
            # After an upload, Cosign can see no candidates or only the image signature.
            # A nonempty verification reason or any other diagnostic keeps its normal classification.
            missing_provenance = (
                retry_missing_bundle
                and command[:2] == ("cosign", "verify-attestation")
                and bool(stripped)
                and all(MISSING_PROVENANCE.fullmatch(line.strip()) for line in stripped.splitlines())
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
                elif missing_provenance:
                    failure = f"Cosign registry lookup did not return SLSA provenance for {command[-1]}"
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
            if result.stderr and report_failure is None and not stream_stderr:
                sys.stderr.write(result.stderr.decode("utf-8", errors="replace"))
            return result.stdout
