"""Require the deciding reviewer's GO on the PR's critical changes."""

from collections import Counter
import json
import os
from pathlib import Path
import re
import subprocess
import sys


POLICY_PATH = ".github/critical-paths.json"
SHA = re.compile(r"[0-9a-f]{40}")
VERDICT = re.compile(r"VERDICT: (GO|NO_GO) ([0-9a-f]{40})")
TEST_FILE = re.compile(
    r"(?:^|/)(?:[^/]+\.(?:test|spec|tftest)\.[^/]+|[^/]+\.bats|"
    r"(?:test[-_][^/]+|[^/]+[-_]test)\.(?:py|rb|sh)|[^/]+-postgres(?:-check)?\.mjs)$"
)
PLAYWRIGHT_CONFIG = re.compile(r"playwright(?:\.[\w-]+)?\.config\.[cm]?[jt]s")
TEST_DECLARATION = re.compile(r"\b(?:test|it)(?:\.skip\))?\(\s*['\"`]")
ASSERTION = re.compile(
    r"\b(?:assert(?:[._]\w+|[A-Z]\w+)?|expect(?:\.(?:soft|poll))?|refute(?:_\w+)?)\s*\("
    r"|^\s*(?:assert|refute)(?:_\w+)?[ \t]+"
)
DISABLE_TEST = re.compile(
    r"\b(?:test(?:\.describe)?|it|describe|t|unittest)\s*"
    r"(?:\.\s*(?:skip(?:If|Unless)?|only|todo)\b|\[\s*['\"](?:skip|only|todo)['\"]\s*\])"
    r"|\b(?:skip|only|todo)\s*:\s*true\b"
)
PARTITION = re.compile(
    r"^\s*\((?:role |[^\n]*\.includes\(role\))[^\n]*\?\s*test\s*:\s*test\.skip\)\("
    r"|^\s*test\.skip\((?:!?[^\n]*\.includes\(testInfo\.project\.name\)|"
    r"testInfo\.project\.name\s*[!=]==|!ready,\s*['\"]Requires the hosted signed-in platform fixture)"
)
LIMIT = re.compile(r"(\b(?:test|testInfo|t)\.setTimeout\s*\(|\b(?:timeout|retries)\s*:\s*)([\d_]+)")
REPLACEMENT = re.compile(r"^Test replacement: `([^`\r\n]+)` -> `([^`\r\n]+)`[ \t]*\r?$", re.MULTILINE)
QUEUE_ENTRY = """
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      mergeQueueEntry { baseCommit { oid } headCommit { oid } }
    }
  }
}
"""


def github(*args):
    result = subprocess.run(
        ["gh", "api", *args], check=True, stdout=subprocess.PIPE, timeout=20
    )
    return json.loads(result.stdout)


def commit_sha(value):
    if not isinstance(value, str) or not SHA.fullmatch(value):
        raise ValueError("Expected a full commit SHA")
    return value


def load_policy(repo, base):
    config = github(
        "-H",
        "Accept: application/vnd.github.raw+json",
        f"{repo}/contents/{POLICY_PATH}?ref={base}",
    )
    ids, classes = config["reviewerAccountIds"], config["classes"]
    if (
        not isinstance(ids, list)
        or not ids
        or any(type(account_id) is not int or account_id <= 0 for account_id in ids)
    ):
        raise ValueError("Invalid reviewerAccountIds in critical-path configuration")
    if not isinstance(classes, dict) or not classes:
        raise ValueError("Missing critical-path classes")
    globs = set()
    for name, paths in classes.items():
        if (
            not isinstance(paths, list)
            or not paths
            or any(
                not isinstance(path, str)
                or not re.fullmatch(r"[\w.*-]+(?:/[\w.*-]+)*", path, re.ASCII)
                or {".", ".."} & set(path.split("/"))
                for path in paths
            )
        ):
            raise ValueError(f"Invalid paths in critical class {name}")
        globs.update(paths)
    patterns = [
        re.compile(
            re.escape(path)
            .replace(r"\*\*/", "(?:.*/)?")
            .replace(r"\*\*", ".*")
            .replace(r"\*", "[^/]*"),
            re.DOTALL,
        )
        for path in sorted(globs)
    ]
    if not any(pattern.fullmatch(POLICY_PATH) for pattern in patterns):
        raise ValueError("The critical-path configuration must cover its own path")
    return set(ids), patterns


def event_pr(event_name, event, repository, ref, candidate, base):
    if event_name == "pull_request":
        pr = event["pull_request"]
        number, head = pr["number"], pr["head"]["sha"]
        if (
            type(number) is not int
            or number <= 0
            or pr["base"]["sha"] != base
            or ref != f"refs/pull/{number}/merge"
        ):
            raise ValueError("Pull request does not match the event")
        return number, commit_sha(head), pr["base"]["ref"]

    if event_name != "merge_group":
        raise ValueError("Unsupported critical review event")
    group = event["merge_group"]
    branch = group["base_ref"].removeprefix("refs/heads/")
    match = re.fullmatch(
        rf"refs/heads/gh-readonly-queue/{re.escape(branch)}/pr-([1-9][0-9]*)-[0-9a-f]{{40}}",
        ref,
    )
    if (
        not match
        or group["head_ref"] != ref
        or group["head_sha"] != candidate
        or group["base_sha"] != base
    ):
        raise ValueError("Merge-group ref does not identify the event's PR")
    number = int(match[1])
    owner, name = repository.split("/")
    response = github(
        "graphql",
        "-f",
        f"query={QUEUE_ENTRY}",
        "-f",
        f"owner={owner}",
        "-f",
        f"name={name}",
        "-F",
        f"number={number}",
    )
    if response.get("errors"):
        raise ValueError("Could not read the PR's merge-queue entry")
    pr = response["data"]["repository"]["pullRequest"]
    entry = pr["mergeQueueEntry"]
    if (
        not entry
        or entry["baseCommit"]["oid"] != base
        or entry["headCommit"]["oid"] != candidate
    ):
        raise ValueError(f"PR #{number} no longer matches the merge-group candidate")
    return number, commit_sha(pr["headRefOid"]), branch


def pr_snapshot(endpoint, number):
    pr = github(endpoint)
    count = pr["changed_files"]
    if (
        pr["number"] != number
        or pr["state"] != "open"
        or type(count) is not int
        or not 0 <= count <= 3000
    ):
        raise ValueError(f"PR #{number} has no complete changed-file snapshot")
    return commit_sha(pr["head"]["sha"]), pr["base"]["ref"], commit_sha(pr["base"]["sha"]), count, pr.get("body") or ""


def changed_files(endpoint, number, head, branch):
    snapshot = pr_snapshot(endpoint, number)
    live_head, live_branch, _, count, body = snapshot
    if live_head != head or live_branch != branch:
        raise ValueError(f"PR #{number} no longer matches the event's head or target branch")
    pages = github("--paginate", "--slurp", f"{endpoint}/files?per_page=100")
    files = [file for page in pages for file in page]
    paths = {file["filename"] for file in files}
    if (
        len(files) != len(paths)
        or len(files) != count
        or pr_snapshot(endpoint, number) != snapshot
    ):
        raise ValueError(
            f"PR #{number} changed-file snapshot is incomplete or has moved"
        )
    paths.update(
        file["previous_filename"] for file in files if file["status"] == "renamed"
    )
    if any(
        not isinstance(path, str)
        or "\0" in path
        or {"", ".", ".."} & set(path.split("/"))
        for path in paths
    ):
        raise ValueError(f"PR #{number} has an invalid changed-file path")
    return paths, files, body


def patch_lines(file):
    additions, deletions = file["additions"], file["deletions"]
    if type(additions) is not int or type(deletions) is not int:
        raise ValueError("Invalid test diff counts")
    patch = file.get("patch", "")
    # The files endpoint omits binary and oversized patches. Verify completeness before reading them.
    hunks = []
    for hunk in re.split(r"(?m)^@@ [^\n]*\n", patch)[1:]:
        lines = hunk.split("\n")
        plus = [line[1:] for line in lines if line.startswith("+")]
        minus = [line[1:] for line in lines if line.startswith("-")]
        hunks.append((plus, minus))
    added = [line for plus, _ in hunks for line in plus]
    removed = [line for _, minus in hunks for line in minus]
    if len(added) != additions or len(removed) != deletions:
        raise ValueError(f"Incomplete test diff: {file['filename']}")
    return added, removed, hunks


def test_review_paths(files, body):
    paths = set()
    changed = {file["filename"]: file["status"] for file in files}
    replacements = dict(REPLACEMENT.findall(body))
    removed_assertions = {}
    new_assertions = Counter()
    for file in files:
        path, status = file["filename"], file["status"]
        old = file.get("previous_filename", path)
        if status in {"removed", "renamed"} and TEST_FILE.search(old):
            replacement = replacements.get(old, "")
            if (
                replacement == old
                or not TEST_FILE.search(replacement)
                or changed.get(replacement) not in {"added", "modified", "renamed"}
                or (status == "renamed" and replacement != path)
            ):
                raise ValueError(f"Name the changed test replacement in the PR body for {old}")
            paths.update({old, replacement})
        config = PLAYWRIGHT_CONFIG.fullmatch(path)
        if status == "removed" or not (config or TEST_FILE.search(path) or path.startswith("tests/e2e/")):
            continue
        added, removed, hunks = patch_lines(file)
        if status == "changed" or (status == "modified" and not (added or removed)):
            paths.add(path)
        new_partition = path.startswith("tests/e2e/") and (
            status == "added" or (
                any(TEST_DECLARATION.search(line) for line in added)
                and not any(TEST_DECLARATION.search(line) for line in removed)
            )
        )
        disabled = Counter(marker for line in removed if (marker := disabled_marker(line)))
        for line in added:
            marker = disabled_marker(line)
            if not marker:
                continue
            if disabled[marker]:
                disabled[marker] -= 1
            elif not (new_partition and PARTITION.search(line)):
                paths.add(path)
        if any(limits_lowered(minus, plus, config) for plus, minus in hunks):
            paths.add(path)
        removed_assertions[path] = assertions(removed)
        new_assertions.update(assertions(added))

    for path, removed in removed_assertions.items():
        if removed - new_assertions:
            paths.add(path)
        new_assertions.subtract(removed)
    return paths


def assertions(lines):
    return Counter(
        re.sub(r"\s+", "", line[match.start():])
        for line in lines if not line.lstrip().startswith(("//", "#", "*"))
        for match in ASSERTION.finditer(line)
    )


def disabled_marker(line):
    match = DISABLE_TEST.search(line)
    if not match:
        return ""
    return (line[:match.end()] + line[match.end():].split(";", 1)[0]).strip()


def limits_lowered(removed, added, config):
    before, after = (limits(lines, config) for lines in (removed, added))
    return any(new < old for kind in before for old, new in zip(sorted(before[kind]), sorted(after[kind])))


def limits(lines, config):
    result = {"retries": [], "timeout": []}
    for line in lines:
        for name, number in LIMIT.findall(line):
            if config or name.startswith(("test", "t.", "retries")) or re.search(r"\b(?:test|it)\(", line):
                result["retries" if name.startswith("retries") else "timeout"].append(int(number.replace("_", "")))
    return result


def reviewed_commit(repo, number, reviewer_ids):
    pages = github(
        "--paginate", "--slurp", f"{repo}/issues/{number}/comments?per_page=100"
    )
    # GitHub lists issue comments in ascending ID order across pages.
    for comment in (row for page in reversed(pages) for row in reversed(page)):
        if (comment["user"] or {}).get("id") not in reviewer_ids:
            continue
        lines = [
            line
            for line in (comment["body"] or "").splitlines()
            if line.lstrip().startswith("VERDICT:")
        ]
        if not lines:
            continue
        match = VERDICT.fullmatch(lines[0])
        if len(lines) != 1 or not match:
            raise ValueError(
                f"PR #{number} has a malformed verdict in comment {comment['id']}"
            )
        if match[1] != "GO":
            raise ValueError(f"PR #{number} has a NO_GO verdict on {match[2]}")
        return match[2]
    raise ValueError(f"PR #{number} needs a VERDICT: GO from a configured reviewer")


def critical_entries(repo, commit, paths):
    revision = github(f"{repo}/git/commits/{commit}")
    if revision["sha"] != commit:
        raise ValueError(f"Could not identify commit {commit}")
    tree = commit_sha(revision["tree"]["sha"])
    response = github(f"{repo}/git/trees/{tree}?recursive=1")
    if response["sha"] != tree or response["truncated"] is not False:
        raise ValueError(f"Could not read the complete tree at {commit}")
    return {
        item["path"]: (item["mode"], commit_sha(item["sha"]))
        for item in response["tree"]
        if item["type"] != "tree" and item["path"] in paths
    }


def check(event_name, event, repository, ref, candidate, base):
    repo = f"repos/{repository}"
    number, head, branch = event_pr(
        event_name, event, repository, ref, commit_sha(candidate), commit_sha(base)
    )
    reviewer_ids, patterns = load_policy(repo, base)
    paths, files, body = changed_files(f"{repo}/pulls/{number}", number, head, branch)
    critical = {
        path for path in paths if any(pattern.fullmatch(path) for pattern in patterns)
    }
    test_paths = test_review_paths(files, body)
    if test_paths:
        print("Test changes requiring independent review:", ", ".join(sorted(test_paths)), flush=True)
        critical.update(test_paths)
    if not critical:
        print(f"PR #{number} changes no listed critical paths.")
        return

    reviewed = reviewed_commit(repo, number, reviewer_ids)
    if reviewed != head:
        head_entries = critical_entries(repo, head, critical)
        reviewed_entries = critical_entries(repo, reviewed, critical)
        if head_entries != reviewed_entries:
            raise ValueError(
                f"PR #{number} has changed critical paths since the GO on {reviewed}"
            )
    print(f"PR #{number} head {head} is covered by the GO on {reviewed}.")


if __name__ == "__main__":
    try:
        check(
            os.environ["GITHUB_EVENT_NAME"],
            json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes()),
            os.environ["GITHUB_REPOSITORY"],
            os.environ["GITHUB_REF"],
            os.environ["GITHUB_SHA"],
            os.environ["REVIEW_BASE"],
        )
    except (
        KeyError,
        TypeError,
        ValueError,
        OSError,
        subprocess.SubprocessError,
    ) as exc:
        sys.exit(f"Critical review gate failed: {exc}")
