"""Move GHCR discovery aliases from an attempt-bound main CI publication."""

import argparse
from importlib import import_module
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from time import monotonic, sleep

from image_registry_retry import last_diagnostic, registry_output


images = import_module("images-by-digest")
IMAGETOOLS = ("docker", "buildx", "imagetools")
POSITIVE_INTEGER = re.compile(r"[1-9][0-9]*")
READ_AFTER_WRITE_DELAYS = (2, 4, 8)
READ_AFTER_WRITE_BUDGET = 30


def image_revision(reference):
    config = registry_output(
        *IMAGETOOLS,
        "inspect",
        "--format",
        "{{json .Image.Config.Labels}}",
        reference,
        timeout=20,
    )
    try:
        revision = json.loads(config)["org.opencontainers.image.revision"]
    except (ValueError, KeyError, TypeError):
        return None
    if isinstance(revision, str) and images.SHA.fullmatch(revision):
        return revision
    return None


def ancestry_status(ancestor, descendant):
    try:
        return subprocess.run(
            ["git", "merge-base", "--is-ancestor", ancestor, descendant],
            stderr=subprocess.DEVNULL,
            timeout=10,
        ).returncode
    except (OSError, subprocess.SubprocessError):
        return None


def is_stale_alias_read(revision, current, commit, ancestry):
    if revision is None:
        return False
    if ancestry == 0:
        return revision == current or ancestry_status(revision, current) == 0
    if current == commit:
        return False
    return (
        ancestry_status(commit, current) == 0
        and ancestry_status(current, "refs/remotes/origin/main") == 0
        and ancestry_status(revision, current) == 0
    )


def advance_alias(reference, commit):
    repository, digest = reference.split("@")
    alias = repository + ":main"
    try:
        current = image_revision(alias)
    except subprocess.CalledProcessError as error:
        reason = last_diagnostic(error.stderr).lower()
        if "manifest unknown" not in reason and not reason.endswith(
            f"{alias}: not found"
        ):
            raise
        current = None
    if current is None:
        return (
            f"Skipped `{alias}` because its current revision could not be determined.",
            "warning",
        )
    ancestry = ancestry_status(current, commit) if current != commit else 1
    if ancestry not in (0, 1):
        return (
            f"Skipped `{alias}` because ancestry from `{current}` could not be verified.",
            "warning",
        )
    if ancestry == 0:
        # Every attempt tags the same immutable digest under the serialized alias job.
        registry_output(
            *IMAGETOOLS,
            "create",
            "--prefer-index=false",
            "--tag",
            alias,
            reference,
            timeout=60,
            capture_stdout=False,
        )
    deadline = monotonic() + READ_AFTER_WRITE_BUDGET
    observed_revisions = {}
    run_id = os.environ.get("GITHUB_RUN_ID") or "local"
    for attempt, delay in enumerate((*READ_AFTER_WRITE_DELAYS, None), start=1):
        inspect_kwargs = {"timeout": 20}
        if attempt > 1:
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise ValueError(
                    f"Discovery alias digest mismatch for {alias}: "
                    f"expected {digest} ({commit}), verification budget exhausted"
                )
            inspect_kwargs["timeout"] = min(20, remaining)
            inspect_kwargs["budget"] = remaining
        raw = registry_output(*IMAGETOOLS, "inspect", "--raw", alias, **inspect_kwargs)
        observed_digest = images.sha256(raw)
        if observed_digest == digest:
            if ancestry != 0:
                return f"Kept `{alias}` at `{commit}`.", None
            return f"Advanced `{alias}` from `{current}` to `{commit}`.", None
        observed = f"{repository}@{observed_digest}"
        if observed_digest not in observed_revisions:
            observed_revisions[observed_digest] = image_revision(observed)
        revision = observed_revisions[observed_digest]
        if revision == commit or (
            revision is not None
            and ancestry_status(commit, revision) == 0
            and ancestry_status(revision, "refs/remotes/origin/main") == 0
        ):
            images.verify_signatures(observed, commit=revision)
            relation = "same" if revision == commit else "newer"
            return (
                f"Kept `{alias}` at {relation} main revision `{revision}` "
                f"(`{observed_digest}`).",
                "notice",
            )
        stale_read = is_stale_alias_read(revision, current, commit, ancestry)
        if not stale_read or delay is None or monotonic() + delay >= deadline:
            raise ValueError(
                f"Discovery alias digest mismatch for {alias}: "
                f"expected {digest} ({commit}), observed {observed_digest} ({revision})"
            )
        print(
            f"Stale read-after-write for {alias} (run={run_id}) on attempt "
            f"{attempt}/{len(READ_AFTER_WRITE_DELAYS) + 1} "
            f"(expected {commit}, observed pre-update revision {revision}); "
            f"retrying in {delay} seconds.",
            file=sys.stderr,
        )
        sleep(delay)


def publication_event():
    source = tuple(
        os.environ.get(key)
        for key in ("GITHUB_EVENT_NAME", "GITHUB_REF", "GITHUB_REPOSITORY")
    )
    if source == ("push", "refs/heads/main", images.REPOSITORY):
        workflow_ref = os.environ.get("GITHUB_WORKFLOW_REF") or ""
        if not workflow_ref.startswith(
            f"{images.REPOSITORY}/.github/workflows/ci.yml@"
        ):
            raise ValueError("Discovery alias updates require a completed main CI push")
        run_id_raw = os.environ.get("GITHUB_RUN_ID") or ""
        attempt_raw = os.environ.get("GITHUB_RUN_ATTEMPT") or ""
        return {
            "id": int(run_id_raw) if POSITIVE_INTEGER.fullmatch(run_id_raw) else 0,
            "run_attempt": (
                int(attempt_raw) if POSITIVE_INTEGER.fullmatch(attempt_raw) else 0
            ),
            "head_sha": os.environ.get("GITHUB_SHA"),
        }
    if source != ("workflow_run", "refs/heads/main", images.REPOSITORY):
        raise ValueError("Discovery alias updates require a completed main CI push")
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes())
    run = event["workflow_run"]
    if (
        event.get("action") != "completed"
        or run.get("path") != ".github/workflows/ci.yml"
        or run.get("head_repository", {}).get("full_name") != source[2]
        or (run.get("event"), run.get("head_branch"), run.get("conclusion"))
        != ("push", "main", "success")
    ):
        raise ValueError("Discovery alias updates require a completed main CI push")
    return run


def validate_publication(manifest_path, event):
    run_id, event_attempt, commit = (
        event.get("id"),
        event.get("run_attempt"),
        event.get("head_sha"),
    )
    images.require(
        type(run_id) is int
        and run_id > 0
        and type(event_attempt) is int
        and event_attempt > 0,
        "Invalid triggering CI run ID or attempt",
    )
    images.require(
        isinstance(commit, str) and images.SHA.fullmatch(commit),
        "Invalid triggering main commit",
    )
    manifest_path = Path(manifest_path)
    raw = manifest_path.read_bytes()
    attempt_path = manifest_path.with_name("images-manifest-attempt.json")
    images.require(
        attempt_path.is_file(), "Alias publication requires a producing-attempt binding"
    )
    binding = json.loads(attempt_path.read_bytes())
    images.require(
        isinstance(binding, dict)
        and binding.get("runId") == str(run_id)
        and binding.get("manifestSha256") == images.sha256(raw),
        "Publication attempt binding does not match the triggering run and manifest bytes",
    )
    attempt = binding.get("runAttempt")
    images.require(
        isinstance(attempt, str) and POSITIVE_INTEGER.fullmatch(attempt),
        "Invalid producing CI attempt",
    )
    producer_attempt = int(attempt)
    images.require(
        producer_attempt <= event_attempt, "Manifest was produced by a later CI attempt"
    )

    manifest = json.loads(raw)
    images.require(
        isinstance(manifest, dict)
        and all(isinstance(manifest.get(key), dict) for key in ("images", "pending")),
        "Publication manifest requires image and pending receipt maps",
    )
    tree = images.run(
        "git", "rev-parse", "--verify", f"{commit}^{{commit}}^{{tree}}", cwd=images.ROOT
    )
    images.require(
        (manifest.get("commit"), manifest.get("tree")) == (commit, tree),
        "Publication manifest does not match the main push commit and tree",
    )
    catalog = images.catalog(commit=commit)
    published = list(manifest["images"].values())
    pending = manifest["pending"]
    records = published + list(pending.values())
    assembled = images.assemble(records, rows=catalog)
    # Check the envelope and map keys against the publisher's canonical assembly.
    images.require(
        raw == (json.dumps(assembled, indent=2) + "\n").encode()
        and (assembled["commit"], assembled["tree"]) == (commit, tree),
        "Unmodified publication manifest for the triggering source required",
    )
    images.require(
        not pending or set(pending) == images.addon_images(catalog),
        "Pending publication must account for every add-on-dependent image",
    )
    images.require(
        all(
            set(row) == {"image", "commit", "tree", "platform", "status"}
            for row in pending.values()
        ),
        "Pending add-on receipts cannot contain publication claims",
    )
    images.require(
        all(row.get("platform") == assembled["platform"] for row in records),
        "Publication receipt platform does not match the manifest",
    )
    images.require_main_published_rows(published)
    # A rerun can reassemble receipts for successful image legs from earlier attempts of this run.
    for row in published:
        row_attempt = row.get("runAttempt")
        images.require(
            row.get("workflowSha") == commit
            and row.get("runId") == str(run_id)
            and isinstance(row_attempt, str)
            and POSITIVE_INTEGER.fullmatch(row_attempt)
            and int(row_attempt) <= producer_attempt,
            f"Published image {row['image']} does not belong to this CI run and producing attempt",
        )
    return manifest, producer_attempt


def advance_main_aliases(manifest_path, *, validate_only=False):
    event = publication_event()
    manifest, producer_attempt = validate_publication(manifest_path, event)
    commit = manifest["commit"]
    ready = producer_attempt == event["run_attempt"]
    if not ready:
        message = (
            f"HELD_PRIOR_ATTEMPT: CI run {event['id']} attempt {event['run_attempt']} reused "
            f"the manifest from attempt {producer_attempt}. No aliases moved."
        )
        print(f"::warning::{message}")
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
            summary.write(f"- {message}\n")
    if validate_only:
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            output.write(f"ready={str(ready).lower()}\n")
    if validate_only or not ready:
        return

    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
        for row in manifest["images"].values():
            reference = row["pullReference"]
            try:
                message, annotation = advance_alias(reference, commit)
            except (OSError, RuntimeError, subprocess.SubprocessError, ValueError):
                alias = reference.split("@", 1)[0] + ":main"
                message = f"Failed to verify `{alias}` at `{commit}`. The alias may have changed."
                print(f"::error::{message}")
                summary.write(f"- {message}\n")
                raise
            print(f"::{annotation}::{message}" if annotation else message)
            summary.write(f"- {message}\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest")
    parser.add_argument("--validate-only", action="store_true")
    args = parser.parse_args()
    advance_main_aliases(args.manifest, validate_only=args.validate_only)
