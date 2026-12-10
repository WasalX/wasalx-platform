"""Require the deciding reviewer's GO on the PR's critical changes."""

import ast
import base64
from collections import Counter
import json
import os
from pathlib import Path
import re
import subprocess
import sys


POLICY_PATH = ".github/critical-paths.json"
SHA = re.compile(r"[0-9a-f]{40}")
VERDICT_CONTEXT = "review-verdict"
VERDICT_ACCOUNT_VAR = "REVIEW_VERDICT_APP_ACCOUNT_ID"
VERDICT = re.compile(r"VERDICT: (GO|NO_GO|WITHDRAWN) ([0-9a-f]{40})")
NO_FINDINGS = "Findings: none"
STATUS_RECORDS = {
    "GO": ("success", f"GO ({NO_FINDINGS})"),
    "NOT_REQUIRED": ("success", "review not required"),
    "NO_GO": ("failure", "NO_GO"),
    "WITHDRAWN": ("failure", "WITHDRAWN"),
    "INVALID": ("failure", "INVALID"),
}
TEST_FILE = re.compile(
    r"(?:^|/)(?:[^/]+\.(?:test|spec|tftest)\.[^/]+|[^/]+\.bats|"
    r"(?:test[-_][^/]+|[^/]+[-_]test)\.(?:py|rb|sh))$"
    r"|^tests/(?:.*(?:-(?:browser|postgres(?:-check)?|real-schema-check)\.mjs|"
    r"(?:-native|-integration|-scenario|_spec)\.rb)|ci-[\w-]+\.py|hosted-[\w-]+\.mjs|"
    r"fixtures/native-session-state-contract\.rb)$"
    r"|^scripts/test-(?:[^/]+\.sh|postgres-integration\.mjs|unit\.mjs)$"
)
PLAYWRIGHT_CONFIG = re.compile(r"playwright(?:\.[\w-]+)?\.config\.[cm]?[jt]s")
TEST_DECLARATION = re.compile(
    r"\b(?:test|it)(?:\s*\.\s*(?:skip\)|skip|only|todo))?\(\s*"
    r"(?P<quote>['\"`])(?P<title>(?:\\.|(?!(?P=quote)).)*)(?P=quote)"
    r"|^\s*(?:def\s+test_(?P<method>\w+)|@test\s+\"(?P<bats>[^\"]+)\"|"
    r"run\s+\"(?P<tofu>[^\"]+)\")"
)
ASSERTION = re.compile(
    r"\b(?:assert(?:[._]\w+|[A-Z]\w+)?|expect(?:\.(?:soft|poll))?|refute(?:_\w+)?)\s*\("
    r"|^\s*(?:assert|refute)(?:_\w+)?[ \t]+"
)
DISABLE_TEST = re.compile(
    r"(?P<method>\b(?:test(?:\.describe)?|it|describe|t|unittest)\s*"
    r"(?:\.\s*(?:skip(?:If|Unless)?|only|todo)\b|\[\s*['\"`](?:skip|only|todo)['\"`]\s*\])"
    r"|\b(?:test(?:\s*\.\s*describe)?|describe)\s*"
    r"(?:\.\s*(?:fixme|fail)\b|\[\s*['\"`](?:fixme|fail)['\"`]\s*\])(?:\s*\.\s*only\b)?"
    r"|\b(?:testInfo|test\s*\.\s*info\s*\(\s*\))\s*"
    r"(?:\.\s*(?:skip|fixme|fail)\b|\[\s*['\"`](?:skip|fixme|fail)['\"`]\s*\])(?:\s*\.\s*only\b)?)"
    r"|\b(?:skip|only|todo)['\"]?\s*:"
)
PARTITION = re.compile(
    r"^\s*\((?:role |[^\n]*\.includes\(role\))[^\n]*\?\s*test\s*:\s*test\.skip\)\("
    r"|^\s*test\.skip\((?:!?[^\n]*\.includes\(testInfo\.project\.name\)|"
    r"testInfo\.project\.name\s*[!=]==|!ready,\s*['\"]Requires the hosted signed-in platform fixture)"
)
EXPRESSION_TOKEN = re.compile(
    r"""'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|//[^\n]*|/\*[\s\S]*?\*/|[()\[\]{},;]"""
)
RETRIES = re.compile(r"\bretries['\"]?\s*:")
TIMEOUT = re.compile(
    r"(\b(?:test|testInfo|t)\.setTimeout\s*\(|\btimeout\s*:\s*)([\d_]+)"
)
CALL_START = re.compile(r"\s*\(")
PATCH_HUNK = re.compile(
    r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@[^\n]*\n(.*?)(?=^@@ |\Z)",
    re.MULTILINE | re.DOTALL,
)
COUNT = re.compile(r"\d(?:_?\d)*")
PACKAGE_MANIFEST = "package.json"
PACKAGE_STRING_DEPENDENCY_FIELDS = frozenset(
    {
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
    }
)
PACKAGE_DEPENDENCY_FIELDS = PACKAGE_STRING_DEPENDENCY_FIELDS | {"peerDependenciesMeta"}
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


def github(*args, parse=True):
    result = subprocess.run(
        ["gh", "api", *args], check=True, stdout=subprocess.PIPE, timeout=20
    )
    return json.loads(result.stdout) if parse else None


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
    classes = config["classes"]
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
    return patterns


def queue_object(parent, field, number):
    value = parent.get(field) if isinstance(parent, dict) else None
    if not isinstance(value, dict):
        raise ValueError(
            f"PR #{number} has no {field} object in the merge-queue response"
        )
    return value


def queue_commit_identity(repo, sha):
    revision = github(f"{repo}/git/commits/{sha}")
    if not isinstance(revision, dict) or revision.get("sha") != sha:
        raise ValueError(f"Could not identify merge-queue commit {sha}")
    try:
        tree = commit_sha(revision["tree"]["sha"])
        parents = tuple(commit_sha(parent["sha"]) for parent in revision["parents"])
        if not parents:
            raise ValueError("Expected at least one parent")
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError(
            f"Could not read the tree and parents of merge-queue commit {sha}"
        ) from exc
    return tree, parents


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
    if isinstance(response, dict) and response.get("errors"):
        raise ValueError(f"Could not read the merge-queue entry for PR #{number}")
    data = queue_object(response, "data", number)
    repo_data = queue_object(data, "repository", number)
    pr = queue_object(repo_data, "pullRequest", number)
    entry = queue_object(pr, "mergeQueueEntry", number)
    queue_base = queue_object(entry, "baseCommit", number).get("oid")
    queue_head = queue_object(entry, "headCommit", number).get("oid")
    try:
        head = commit_sha(pr.get("headRefOid"))
        queue_base, queue_head = commit_sha(queue_base), commit_sha(queue_head)
    except ValueError as exc:
        raise ValueError(
            f"PR #{number} has a missing or invalid merge-queue SHA"
        ) from exc
    repo = f"repos/{repository}"
    # GitHub can re-create a squash commit for the same tree and parents.
    if queue_base != base or (
        queue_head != candidate
        and queue_commit_identity(repo, queue_head)
        != queue_commit_identity(repo, candidate)
    ):
        raise ValueError(f"PR #{number} no longer matches the merge-group candidate")
    return number, head, branch


def pr_target(pr, number, repository, *, allow_closed=False):
    if pr["number"] != number or (
        pr["state"] != "open" and not (allow_closed and pr["state"] == "closed")
    ):
        raise ValueError(f"PR #{number} is not open")
    if (pr["base"].get("repo") or {}).get("full_name") != repository:
        raise ValueError(f"PR #{number} targets a different repository")
    if (pr["head"].get("repo") or {}).get("full_name") != repository:
        raise ValueError(f"PR #{number} comes from a fork or has no head repository")
    return commit_sha(pr["head"]["sha"]), pr["head"]["ref"], pr["base"]["ref"]


def pr_snapshot(repo, number, *, allow_closed=False):
    pr = github(f"{repo}/pulls/{number}")
    target = pr_target(
        pr, number, repo.removeprefix("repos/"), allow_closed=allow_closed
    )
    count = pr["changed_files"]
    if type(count) is not int or not 0 <= count <= 3000:
        raise ValueError(f"PR #{number} has no complete changed-file snapshot")
    return target, commit_sha(pr["base"]["sha"]), count


def changed_files(repo, number, head, branch):
    snapshot = pr_snapshot(repo, number)
    (live_head, _, live_branch), _, count = snapshot
    if live_head != head or live_branch != branch:
        raise ValueError(
            f"PR #{number} no longer matches the event's head or target branch"
        )
    pages = github("--paginate", "--slurp", f"{repo}/pulls/{number}/files?per_page=100")
    files = [file for page in pages for file in page]
    paths = {file["filename"] for file in files}
    if (
        len(files) != len(paths)
        or len(files) != count
        or pr_snapshot(repo, number) != snapshot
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
    return paths, files


def patch_lines(file):
    additions, deletions = file["additions"], file["deletions"]
    if type(additions) is not int or type(deletions) is not int:
        raise ValueError("Invalid diff counts")
    hunks = [
        (int(start) if count == "0" else int(start) - 1, body.split("\n"))
        for start, count, body in PATCH_HUNK.findall(file["patch"])
    ]
    added = [line[1:] for _, hunk in hunks for line in hunk if line.startswith("+")]
    removed = [line[1:] for _, hunk in hunks for line in hunk if line.startswith("-")]
    if len(added) != additions or len(removed) != deletions:
        return None
    return added, removed, hunks


def test_review_paths(files, repo):
    paths = set()
    removed_checks = {}
    new_checks = Counter()
    for file in files:
        path, status = file["filename"], file["status"]
        old = file.get("previous_filename", path)
        if status in {"removed", "renamed"} and TEST_FILE.search(old):
            paths.update({old, path})
        config = PLAYWRIGHT_CONFIG.fullmatch(path)
        if status == "removed" or not (
            config or TEST_FILE.search(path) or path.startswith("tests/e2e/")
        ):
            continue
        patch = patch_lines(file) if file.get("patch") and status != "changed" else None
        # Bind the path to the review when GitHub does not supply a complete patch.
        if patch is None:
            paths.add(path)
            continue
        added, removed, hunks = patch
        old_tests = declarations(removed)
        if any(
            weakened_hunk(hunk, config, path.startswith("tests/e2e/"), old_tests)
            for _, hunk in hunks
        ):
            paths.add(path)
        elif path.endswith(".py") and python_skips_changed(repo, file, hunks):
            paths.add(path)
        removed_checks[path] = old_tests + assertions(removed)
        new_checks.update(declarations(added) + assertions(added))

    for path, removed in removed_checks.items():
        if removed - new_checks:
            paths.add(path)
        new_checks.subtract(removed)
    return paths


def assertions(lines):
    return Counter(
        re.sub(r"\s+", "", line[match.start() :])
        for line in lines
        if not line.lstrip().startswith(("//", "#", "*"))
        for match in ASSERTION.finditer(line)
    )


def declaration_key(match):
    return (
        "test",
        next(
            value
            for value in (match["title"], match["method"], match["bats"], match["tofu"])
            if value is not None
        ),
    )


def declarations(lines):
    return Counter(
        declaration_key(match)
        for line in lines
        if not line.lstrip().startswith(("//", "#", "*"))
        for match in TEST_DECLARATION.finditer(line)
    )


def expression(source, start):
    depth = 0
    for token in EXPRESSION_TOKEN.finditer(source, start):
        value = token[0]
        if value in {"(", "[", "{"}:
            depth += 1
        elif value in {")", "]", "}", ",", ";"}:
            if depth == 0:
                return source[start : token.start()].strip()
            if value in {")", "]", "}"}:
                depth -= 1
    return source[start:].strip()


def python_target_name(target):
    if isinstance(target, ast.Name):
        return target.id
    if isinstance(target, ast.Attribute):
        return f"{python_target_name(target.value)}.{target.attr}"
    return ""


def python_skip_markers(source):
    markers = Counter()

    def visit_sequence(nodes, context):
        fallthrough = ()
        for node in nodes:
            if not isinstance(node, ast.AST):
                continue
            if fallthrough is None:
                # Keep comparing skip markers even in unreachable statements.
                visit(node, (*context, None))
                continue
            guard = visit(node, (*context, *fallthrough))
            fallthrough = None if guard is None else (*fallthrough, *guard)
        return fallthrough

    def visit(node, context=()):
        if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            context = (*context, node.name)
        if (
            isinstance(node, ast.Call)
            and python_target_name(node.func) == "self.skipTest"
        ):
            markers[context, ast.dump(node)] += 1
        elif isinstance(node, ast.Raise):
            target = node.exc.func if isinstance(node.exc, ast.Call) else node.exc
            exception = python_target_name(target)
            if exception in {"SkipTest", "unittest.SkipTest", "unittest.case.SkipTest"}:
                markers[context, ast.dump(node)] += 1
        if isinstance(node, ast.If):
            condition = ast.dump(node.test)
            visit(node.test, context)
            body = visit_sequence(node.body, (*context, (True, condition)))
            otherwise = visit_sequence(node.orelse, (*context, (False, condition)))
            if body is None and otherwise is None:
                return None
            if body == otherwise == ():
                return ()
            # Keep each branch's conditions on reaching the enclosing sequence.
            return ((condition, body, otherwise),)
        elif isinstance(node, ast.IfExp):
            condition = ast.dump(node.test)
            visit(node.test, context)
            visit(node.body, (*context, (True, condition)))
            visit(node.orelse, (*context, (False, condition)))
        elif isinstance(node, ast.BoolOp):
            when = isinstance(node.op, ast.And)
            for value in node.values:
                visit(value, context)
                context = (*context, (when, ast.dump(value)))
        else:
            for _, value in ast.iter_fields(node):
                if isinstance(value, list):
                    visit_sequence(value, context)
                elif isinstance(value, ast.AST):
                    visit(value, context)
        return None if isinstance(node, ast.Return) else ()

    visit(ast.parse(source))
    return markers


def reconstruct_before_after(repo, file, hunks):
    sha = commit_sha(file["sha"])
    blob = github(f"{repo}/git/blobs/{sha}")
    if blob["sha"] != sha or blob["encoding"] != "base64":
        return None
    try:
        content = base64.b64decode("".join(blob["content"].split()), validate=True)
        after = [
            line.removesuffix("\r") for line in content.decode("utf-8").split("\n")
        ]
        before = []
        end = 0
        # The PR patch uses the merge base, which can differ from the event's base commit.
        for start, hunk in hunks:
            new = [
                line[1:].removesuffix("\r")
                for line in hunk
                if line.startswith((" ", "+"))
            ]
            if (
                start < end
                or start > len(after)
                or after[start : start + len(new)] != new
            ):
                return None
            before.extend(after[end:start])
            before.extend(
                line[1:].removesuffix("\r")
                for line in hunk
                if line.startswith((" ", "-"))
            )
            end = start + len(new)
        before.extend(after[end:])
    except ValueError:
        return None
    return (
        "\n".join(before).removeprefix("\ufeff"),
        "\n".join(after).removeprefix("\ufeff"),
    )


def python_skips_changed(repo, file, hunks):
    reconstructed = reconstruct_before_after(repo, file, hunks)
    if reconstructed is None:
        return True
    before, after = reconstructed
    try:
        return bool(python_skip_markers(after) - python_skip_markers(before))
    except (SyntaxError, ValueError):
        return True


def reject_json_constant(token):
    raise ValueError(f"Unsupported JSON constant {token}")


def parse_unique_json_object(source):
    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError(f"Duplicate JSON key {key}")
            result[key] = value
        return result

    parsed = json.loads(
        source,
        object_pairs_hook=unique_object,
        parse_constant=reject_json_constant,
    )
    if not isinstance(parsed, dict):
        raise ValueError("Expected a JSON object")
    return parsed


def exact_json_value(value):
    if isinstance(value, dict):
        return (
            "object",
            tuple((key, exact_json_value(item)) for key, item in value.items()),
        )
    if isinstance(value, list):
        return ("array", tuple(exact_json_value(item) for item in value))
    if isinstance(value, float):
        # Preserve float distinct from int/bool and distinguish 0.0 from -0.0.
        return ("float", repr(value))
    return (type(value).__name__, value)


def non_dependency_manifest_signature(manifest):
    return tuple(
        (key, exact_json_value(value))
        for key, value in manifest.items()
        if key not in PACKAGE_DEPENDENCY_FIELDS
    )


def valid_dependency_section(field, value):
    if not isinstance(value, dict):
        return False
    if field in PACKAGE_STRING_DEPENDENCY_FIELDS:
        return all(
            isinstance(name, str) and isinstance(spec, str)
            for name, spec in value.items()
        )
    return all(
        isinstance(name, str)
        and isinstance(meta, dict)
        and all(
            isinstance(key, str) and (key != "optional" or type(val) is bool)
            for key, val in meta.items()
        )
        for name, meta in value.items()
    )


def is_package_manifest(path):
    return path == PACKAGE_MANIFEST or path.endswith(f"/{PACKAGE_MANIFEST}")


def package_manifest_requires_review(repo, file):
    if file["status"] != "modified":
        return True
    patch = patch_lines(file) if file.get("patch") else None
    if patch is None:
        return True
    _, _, hunks = patch
    reconstructed = reconstruct_before_after(repo, file, hunks)
    if reconstructed is None:
        return True
    before_text, after_text = reconstructed
    try:
        before = parse_unique_json_object(before_text)
        after = parse_unique_json_object(after_text)
    except ValueError:
        return True
    if non_dependency_manifest_signature(before) != non_dependency_manifest_signature(
        after
    ):
        return True
    return any(
        field in after
        and (
            field not in before
            or exact_json_value(before[field]) != exact_json_value(after[field])
        )
        and not valid_dependency_section(field, after[field])
        for field in PACKAGE_DEPENDENCY_FIELDS
    )


def package_manifest_review_paths(files, repo):
    paths = set()
    for file in files:
        path = file["filename"]
        old = file.get("previous_filename", path)
        if not is_package_manifest(path) and not is_package_manifest(old):
            continue
        if package_manifest_requires_review(repo, file):
            paths.update({old, path})
    return paths


def disabled(source):
    for match in DISABLE_TEST.finditer(source):
        row = source.count("\n", 0, match.start())
        line_start = source.rfind("\n", 0, match.start()) + 1
        prefix = source[line_start : match.start()]
        if prefix.lstrip().startswith(("//", "#", "*")):
            continue
        start = match.end()
        if match["method"]:
            call = CALL_START.match(source, start)
            if not call:
                yield (prefix.strip(), match[0]), row
                continue
            start = call.end()
        condition = prefix.strip() if re.match(r"\s*if\b", prefix) else ""
        yield (condition, match[0], expression(source, start)), row


def partition_rows(lines, old_tests):
    indent = None
    for row, line in enumerate(lines):
        content = line[1:].lstrip()
        if not content:
            continue
        width = len(line) - len(content) - 1
        if indent is not None and width <= indent:
            indent = None
        header = TEST_DECLARATION.search(content)
        if header and (header.start() == 0 or PARTITION.match(content)):
            indent = (
                width
                if line.startswith("+") and declaration_key(header) not in old_tests
                else None
            )
        if indent is not None and PARTITION.match(content):
            yield row


def retry_values(source):
    return [expression(source, match.end()) for match in RETRIES.finditer(source)]


def retries_increased(before, after):
    old, new = retry_values(before), retry_values(after)
    if len(new) > len(old):
        return True
    if len(new) < len(old):
        # Remove unchanged settings before comparing a hunk that also drops a setting.
        before_counts, after_counts = Counter(old), Counter(new)
        old = list((before_counts - after_counts).elements())
        new = list((after_counts - before_counts).elements())
    return any(
        prior != value
        and (
            not COUNT.fullmatch(prior)
            or not COUNT.fullmatch(value)
            or int(value.replace("_", "")) > int(prior.replace("_", ""))
        )
        for prior, value in zip(old, new)
    )


def timeouts(lines, config):
    return sorted(
        int(number.replace("_", ""))
        for line in lines
        for name, number in TIMEOUT.findall(line)
        if config
        or name.startswith(("test", "t."))
        or re.search(r"\b(?:test|it)\(", line)
    )


def weakened_hunk(hunk, config, e2e, old_tests):
    old = "\n".join(line[1:] for line in hunk if line.startswith((" ", "-")))
    new_lines = [line for line in hunk if line.startswith((" ", "+"))]
    new = "\n".join(line[1:] for line in new_lines)
    previous = Counter(marker for marker, _ in disabled(old))
    partitions = set(partition_rows(new_lines, old_tests)) if e2e else set()
    current = Counter(marker for marker, row in disabled(new) if row not in partitions)
    if current - previous or retries_increased(old, new):
        return True
    removed = timeouts((line[1:] for line in hunk if line.startswith("-")), config)
    added = timeouts((line[1:] for line in hunk if line.startswith("+")), config)
    return any(new < old for old, new in zip(removed, added))


def app_account_id(value):
    if not re.fullmatch(r"[1-9][0-9]*", value):
        raise ValueError(f"Missing or invalid {VERDICT_ACCOUNT_VAR}")
    return int(value)


def pr_url(server, repository, number):
    return f"{server}/{repository}/pull/{number}"


def valid_evidence(url, pull_url):
    return bool(re.fullmatch(re.escape(pull_url) + r"#issuecomment-[1-9][0-9]*", url))


def parse_review_record(source, head, pull_url):
    """Parse the complete source record. Review prose lives at the evidence link."""
    line, *fields = source.replace("\r\n", "\n").removesuffix("\n").split("\n")
    match = VERDICT.fullmatch(line)
    if not match:
        raise ValueError("malformed verdict record")
    decision, reviewed = match.groups()
    if reviewed != head:
        raise ValueError(
            f"{decision} on {reviewed} does not name the current head {head}"
        )
    evidence = pull_url
    if fields and fields[-1].startswith("Evidence: "):
        evidence = fields.pop().removeprefix("Evidence: ")
        if not valid_evidence(evidence, pull_url):
            raise ValueError("verdict evidence must link to a comment on this PR")
    if decision == "GO" and fields != [NO_FINDINGS]:
        raise ValueError(
            f"GO verdict must state `{NO_FINDINGS}`; a GO cannot carry findings (#1470)"
        )
    if decision != "GO" and fields:
        raise ValueError("malformed verdict record")
    return decision, evidence


def status_description(number, decision, head):
    return f"PR #{number}: {STATUS_RECORDS[decision][1]} at {head}"


def prepare_status(repo, number, head, server, record):
    target, base, _ = pr_snapshot(repo, number, allow_closed=record is not None)
    if target[0] != head:
        raise ValueError(f"PR #{number} does not have the expected head {head}")
    url = pr_url(server, repo.removeprefix("repos/"), number)
    decision, evidence = "NOT_REQUIRED", url
    if record is not None:
        try:
            decision, evidence = parse_review_record(record, head, url)
        except ValueError as reason:
            print(f"PR #{number} will be blocked: {reason}", file=sys.stderr)
            decision = "INVALID"
    if STATUS_RECORDS[decision][0] == "success":
        critical = critical_changes(repo, number, head, target[2], base)
        if pr_snapshot(repo, number)[:2] != (target, base):
            raise ValueError(f"PR #{number} changed during status preparation")
        if decision == "NOT_REQUIRED" and critical:
            raise ValueError(f"PR #{number} needs a review record")
        if decision == "GO" and not critical:
            print(
                f"PR #{number} will be blocked: this change needs no independent review",
                file=sys.stderr,
            )
            decision = "INVALID"
    return {
        "context": VERDICT_CONTEXT,
        "state": STATUS_RECORDS[decision][0],
        "description": status_description(number, decision, head),
        "target_url": evidence,
    }


def latest_review_status(repo, number, head, account_id):
    # GitHub returns commit statuses newest first, including on equal timestamps.
    pages = github(
        "--paginate", "--slurp", f"{repo}/commits/{head}/statuses?per_page=100"
    )
    for page in pages:
        for status in page:
            creator = status.get("creator") or {}
            if status["context"] == VERDICT_CONTEXT and creator.get("id") == account_id:
                if (
                    creator.get("type") != "Bot"
                    or type(status["id"]) is not int
                    or status["id"] <= 0
                ):
                    raise ValueError(
                        f"PR #{number} has an invalid reviewer App status identity"
                    )
                return status
    raise ValueError(f"PR #{number} at {head} needs a reviewer App status")


def status_decision(status, number, head, url):
    target = status.get("target_url")
    if not isinstance(target, str) or (
        target != url and not valid_evidence(target, url)
    ):
        raise ValueError(f"Reviewer App status does not belong to PR #{number}")
    description = status["description"] or ""
    _, separator, reviewed = description.rpartition(" at ")
    if not separator or not SHA.fullmatch(reviewed):
        raise ValueError(f"PR #{number} has a malformed reviewer App status")
    if reviewed != head:
        raise ValueError(
            f"Reviewer App decision on {reviewed} does not name the current head {head}"
        )
    for decision, (state, _) in STATUS_RECORDS.items():
        if description == status_description(number, decision, head):
            if status.get("state") == state:
                return decision
            break
    raise ValueError(f"PR #{number} has a malformed reviewer App status")


def critical_changes(repo, number, head, branch, base):
    patterns = load_policy(repo, base)
    paths, files = changed_files(repo, number, head, branch)
    critical = {
        path for path in paths if any(pattern.fullmatch(path) for pattern in patterns)
    }
    test_paths = test_review_paths(files, repo)
    if test_paths:
        print(
            "Test changes requiring independent review:",
            ", ".join(sorted(test_paths)),
            file=sys.stderr,
        )
        critical.update(test_paths)
    manifest_paths = package_manifest_review_paths(files, repo)
    if manifest_paths:
        print(
            "Package manifest changes requiring independent review:",
            ", ".join(sorted(manifest_paths)),
            file=sys.stderr,
        )
        critical.update(manifest_paths)
    return critical


def check(event_name, event, repository, ref, candidate, base):
    repo = f"repos/{repository}"
    number, head, branch = event_pr(
        event_name, event, repository, ref, commit_sha(candidate), commit_sha(base)
    )
    critical = critical_changes(repo, number, head, branch, base)
    print(f"PR #{number} critical review policy base: {base}.", flush=True)
    if not critical:
        print(f"PR #{number} changes no listed critical paths.")
        return
    account = os.environ.get(VERDICT_ACCOUNT_VAR, "")
    status = latest_review_status(repo, number, head, app_account_id(account))
    decision = status_decision(
        status,
        number,
        head,
        pr_url(os.environ["GITHUB_SERVER_URL"], repository, number),
    )
    if decision != "GO":
        raise ValueError(
            f"PR #{number} at {head} has reviewer App decision {decision}; requires GO"
        )
    print(f"PR #{number} head {head} has reviewer App decision {decision}.")


if __name__ == "__main__":
    try:
        repository = os.environ["GITHUB_REPOSITORY"]
        if sys.argv[1:2] == ["prepare-status"] and len(sys.argv) in (4, 5):
            number, head = int(sys.argv[2]), commit_sha(sys.argv[3])
            if number <= 0:
                raise ValueError("Expected a positive PR number")
            record = (
                Path(sys.argv[4]).read_bytes().decode("utf-8", errors="replace")
                if len(sys.argv) == 5
                else None
            )
            payload = prepare_status(
                f"repos/{repository}",
                number,
                head,
                os.environ["GITHUB_SERVER_URL"],
                record,
            )
            print(json.dumps(payload))
        elif len(sys.argv) == 1:
            check(
                os.environ["GITHUB_EVENT_NAME"],
                json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes()),
                repository,
                os.environ["GITHUB_REF"],
                os.environ["GITHUB_SHA"],
                os.environ["REVIEW_BASE"],
            )
        else:
            raise ValueError(
                "Usage: critical-review.py [prepare-status PR HEAD [RECORD]]"
            )
    except (
        KeyError,
        TypeError,
        ValueError,
        OSError,
        subprocess.SubprocessError,
    ) as exc:
        sys.exit(f"Critical review gate failed: {exc}")
