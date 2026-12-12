"""Require the deciding reviewer's GO on the PR's critical changes."""

import ast
import base64
from collections import Counter
import hashlib
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import unicodedata


POLICY_PATH = ".github/critical-paths.json"
SHA = re.compile(r"[0-9a-f]{40}")
# Reviewers can withdraw a prior GO in any comment containing either token.
# Only the original two-line GO can grant admission.
DECISION_TOKEN = re.compile(r"\b(?:verdict|no[\W_]*go)\b", re.IGNORECASE)
INLINE_MARKS = str.maketrans("", "", "*_~`")
VERDICT = re.compile(rf"VERDICT: (GO|NO_GO) ({SHA.pattern})")
# Match the whole comment so a Markdown example or a contradictory finding
# cannot supply the attestation. Accept GitHub's LF and CRLF line endings.
GO_COMMENT = re.compile(rf"VERDICT: GO ({SHA.pattern})\r?\nFindings: none(?:\r?\n)?")
REVIEWER_ID = 368042591
REVIEWER_LOGIN = "wasalx-review-verdict[bot]"
CONTEXT = "review-verdict"
RECEIPT = re.compile(
    rf"PR #([1-9][0-9]{{0,9}}): (GO \(Findings: none\)|NO_GO) "
    rf"({SHA.pattern}) ({SHA.pattern}) ([0-9a-f]{{16}})"
)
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
JSON_WHITESPACE = re.compile(r"[ \t\n\r]*")
PACKAGE_STRING_DEPENDENCY_FIELDS = frozenset(
    {
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
    }
)
PACKAGE_DEPENDENCY_FIELDS = PACKAGE_STRING_DEPENDENCY_FIELDS | {
    "peerDependenciesMeta"
}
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
    return (
        commit_sha(pr["head"]["sha"]),
        pr["base"]["ref"],
        commit_sha(pr["base"]["sha"]),
        count,
    )


def changed_files(endpoint, number, head, branch):
    snapshot = pr_snapshot(endpoint, number)
    live_head, live_branch, live_base, count = snapshot
    if live_head != head or live_branch != branch:
        raise ValueError(
            f"PR #{number} no longer matches the event's head or target branch"
        )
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
    return paths, files, live_base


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


def blob_text(repo, sha):
    blob = github(f"{repo}/git/blobs/{sha}")
    if blob["sha"] != sha:
        raise ValueError(f"Git blob response did not match {sha}")
    if blob["encoding"] != "base64":
        return None
    try:
        content = base64.b64decode("".join(blob["content"].split()), validate=True)
    except ValueError:
        return None
    digest = hashlib.sha1(f"blob {len(content)}\0".encode("ascii"))
    digest.update(content)
    if digest.hexdigest() != sha:
        raise ValueError(f"Git blob contents did not match {sha}")
    try:
        return content.decode("utf-8")
    except UnicodeDecodeError:
        return None


def reconstruct_before_after(repo, file, hunks):
    content = blob_text(repo, commit_sha(file["sha"]))
    if content is None:
        return None
    after = [line.removesuffix("\r") for line in content.split("\n")]
    before = []
    end = 0
    # The PR patch uses the merge base, which can differ from the event's base commit.
    for start, hunk in hunks:
        new = [
            line[1:].removesuffix("\r")
            for line in hunk
            if line.startswith((" ", "+"))
        ]
        if start < end or start > len(after) or after[start : start + len(new)] != new:
            return None
        before.extend(after[end:start])
        before.extend(
            line[1:].removesuffix("\r") for line in hunk if line.startswith((" ", "-"))
        )
        end = start + len(new)
    before.extend(after[end:])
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


def package_manifest_sections(source):
    source = source.removeprefix("\ufeff")
    manifest = parse_unique_json_object(source)
    decoder = json.JSONDecoder()
    non_dependencies = []
    dependencies = {}
    separator = JSON_WHITESPACE.match(source).end()
    # Walk the validated object for spans. Decoded values can lose source spelling.
    for field, value in manifest.items():
        start = JSON_WHITESPACE.match(source, separator + 1).end()
        _, key_end = decoder.raw_decode(source, start)
        colon = JSON_WHITESPACE.match(source, key_end).end()
        value_start = JSON_WHITESPACE.match(source, colon + 1).end()
        _, value_end = decoder.raw_decode(source, value_start)
        member = source[start:value_end]
        separator = JSON_WHITESPACE.match(source, value_end).end()
        if field in PACKAGE_DEPENDENCY_FIELDS:
            dependencies[field] = (member, value)
        else:
            non_dependencies.append(member)
    return non_dependencies, dependencies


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


def package_manifest_requires_review(repo, file, previous, current):
    if previous is None or current is None:
        return True
    previous_mode, previous_sha = previous
    current_mode, current_sha = current
    if file["sha"] != current_sha:
        raise ValueError(
            f"PR file blob does not match the head tree for {file['filename']}"
        )
    if previous_mode not in {"100644", "100755"} or previous_mode != current_mode:
        return True
    before_text = blob_text(repo, previous_sha)
    after_text = blob_text(repo, current_sha)
    if before_text is None or after_text is None:
        return True
    try:
        before_fields, before_dependencies = package_manifest_sections(before_text)
        after_fields, after_dependencies = package_manifest_sections(after_text)
    except ValueError:
        return True
    if before_fields != after_fields:
        return True
    return any(
        (field not in before_dependencies or before_dependencies[field][0] != member)
        and not valid_dependency_section(field, value)
        for field, (member, value) in after_dependencies.items()
    )


def package_manifest_review_paths(files, repo, base, head):
    paths = set()
    modified = {}
    for file in files:
        path = file["filename"]
        old = file.get("previous_filename", path)
        if not is_package_manifest(path) and not is_package_manifest(old):
            continue
        if (
            file["status"] == "modified"
            and old == path
            and file.get("patch")
            and patch_lines(file) is not None
        ):
            modified[path] = file
        else:
            paths.update({old, path})
    if modified:
        # Read the original blobs so patch formatting cannot change the manifest bytes.
        comparison = github(f"{repo}/compare/{base}...{head}?per_page=1")
        merge_base = commit_sha(comparison["merge_base_commit"]["sha"])
        previous = critical_entries(repo, merge_base, modified)
        current = critical_entries(repo, head, modified)
        paths.update(
            path
            for path, file in modified.items()
            if package_manifest_requires_review(
                repo, file, previous.get(path), current.get(path)
            )
        )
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


class LabelText(HTMLParser):
    """Collect visible text across nested tags, excluding attributes."""

    def __init__(self):
        super().__init__()
        self.parts = []

    def handle_data(self, data):
        self.parts.append(data)


def skip_destination(chars, opening):
    closing = ")" if opening == "(" else "]"
    depth = 0
    quote = None
    after_space = False
    for _, token in chars:
        if token == "\\":
            next(chars, None)
        elif quote:
            if token == quote:
                quote = None
        elif opening == "(" and depth == 1 and after_space and token in ("'", '"'):
            # A quoted title follows whitespace outside the URL. Its
            # parentheses are text, even when they are unbalanced.
            quote = token
        elif token == opening:
            depth += 1
        elif token == closing:
            depth -= 1
            if not depth:
                return
        after_space = token.isspace()


def link_text(line):
    # Remove paired link brackets as well as destinations. Consume each
    # character once, including escapes and nested destination delimiters.
    text = []
    brackets = []
    chars = enumerate(line)
    for index, char in chars:
        if char == "[":
            brackets.append(len(text))
        elif char == "]" and brackets:
            start = brackets.pop()
            opening = line[index + 1 : index + 2]
            if opening in ("(", "["):
                text[start] = ""
                skip_destination(chars, opening)
                continue
            # Shortcut references have no suffix. Preserve task list markers.
            if line[index - 2 : index + 1].lower() != "[x]":
                text[start] = ""
                continue
        text.append(char)
    return "".join(text)


def visible_text(value):
    # Recover tokens split by formatting. Raw text is also checked so a
    # token in a link destination or title still withdraws the earlier GO.
    if "<" in value or "&" in value:
        parser = LabelText()
        parser.feed(value)
        parser.close()
        value = "".join(parser.parts)
    normalized = "".join(
        unicodedata.normalize("NFKC", char)
        for char in value
        if unicodedata.category(char) not in {"Cf", "Mn"}
    )
    return link_text(normalized).translate(INLINE_MARKS)


def has_decision_token(value):
    return DECISION_TOKEN.search(value) or DECISION_TOKEN.search(visible_text(value))


def reviewed_commit(repo, number, reviewer_ids):
    pages = github(
        "--paginate", "--slurp", f"{repo}/issues/{number}/comments?per_page=100"
    )
    # GitHub lists issue comments in ascending ID order across pages.
    for comment in (row for page in reversed(pages) for row in reversed(page)):
        if (comment["user"] or {}).get("id") not in reviewer_ids:
            continue
        body = comment["body"]
        if not isinstance(body, str):
            raise ValueError(f"PR #{number} has an unreadable reviewer comment")
        if not has_decision_token(body):
            continue
        lines = [line for line in body.splitlines() if has_decision_token(line)]
        match = VERDICT.fullmatch(lines[0]) if len(lines) == 1 else None
        if not match:
            raise ValueError(
                f"PR #{number} has a malformed verdict in comment {comment['id']}"
            )
        if match[1] != "GO":
            raise ValueError(f"PR #{number} has a NO_GO verdict on {match[2]}")
        if not GO_COMMENT.fullmatch(body):
            raise ValueError(
                f"GO in comment {comment['id']} must contain only the verdict "
                "and a second line reading 'Findings: none'"
            )
        return match[2], comment["id"]
    raise ValueError(f"PR #{number} needs a VERDICT: GO from a configured reviewer")


def signed_reviews():
    account = os.environ.get("REVIEW_VERDICT_APP_ACCOUNT_ID", "")
    if account and account != str(REVIEWER_ID):
        raise ValueError("Invalid review-verdict account configuration")
    return bool(account)


def receipt_scope(status, repository, creator):
    """Validate a single signer receipt or status event before using its scope."""
    if (
        status.get("context") != CONTEXT
        or type(status.get("id")) is not int
        or status["id"] < 1
        or not isinstance(creator, dict)
        or type(creator.get("id")) is not int
        or creator["id"] != REVIEWER_ID
        or creator.get("login") != REVIEWER_LOGIN
        or creator.get("type", "Bot") != "Bot"
    ):
        raise ValueError("Invalid review-verdict identity")
    match = RECEIPT.fullmatch(status.get("description") or "")
    if not match:
        raise ValueError("Malformed review-verdict description")
    number, label, head, base, _ = match.groups()
    if label == "NO_GO" or status.get("state") != "success":
        raise ValueError("No successful review-verdict GO")
    # Actions supplies this origin independently of the status and its sender.
    server = os.environ.get("GITHUB_SERVER_URL", "")
    if not re.fullmatch(r"https://[A-Za-z0-9.-]+(?::[0-9]+)?", server):
        raise ValueError("Missing or invalid GitHub server origin")
    target = f"{server}/{repository}/pull/{number}#issuecomment-"
    comment = re.fullmatch(
        re.escape(target) + r"([1-9][0-9]{0,19})", status.get("target_url") or ""
    )
    if not comment:
        raise ValueError("Invalid review-verdict comment target")
    return int(number), head, base, int(comment[1])


def require_receipt(repo, number, head, base, comment_id):
    pages = github(
        "--paginate", "--slurp", f"{repo}/commits/{head}/statuses?per_page=100"
    )
    # The statuses API is newest first. Select by context before validating
    # anything else: an invalid replacement must never uncover an older GO.
    rows = [
        row
        for page in pages
        for row in page
        if row["context"].casefold() == CONTEXT
    ]
    if not rows:
        raise ValueError("Missing review-verdict status")
    latest = rows[0]
    scope = receipt_scope(latest, repo.removeprefix("repos/"), latest.get("creator"))
    if type(comment_id) is not int or scope != (number, head, base, comment_id):
        raise ValueError("Stale or mismatched review-verdict scope")
    for older in rows[1:]:
        if type(older.get("id")) is not int or older["id"] >= latest["id"]:
            raise ValueError("Ambiguous review-verdict status order")
    return latest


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
    return check_pr(repo, number, head, branch, reviewer_ids, patterns)


def check_pr(repo, number, head, branch, reviewer_ids, patterns):
    paths, files, live_base = changed_files(f"{repo}/pulls/{number}", number, head, branch)
    critical = {
        path for path in paths if any(pattern.fullmatch(path) for pattern in patterns)
    }
    test_paths = test_review_paths(files, repo)
    if test_paths:
        print(
            "Test changes requiring independent review:",
            ", ".join(sorted(test_paths)),
            flush=True,
        )
        critical.update(test_paths)
    manifest_paths = package_manifest_review_paths(files, repo, live_base, head)
    if manifest_paths:
        print(
            "Package manifest changes requiring independent review:",
            ", ".join(sorted(manifest_paths)),
            flush=True,
        )
        critical.update(manifest_paths)
    if not critical:
        print(f"PR #{number} changes no listed critical paths.")
        return

    reviewed, comment_id = reviewed_commit(repo, number, reviewer_ids)
    receipt = None
    if signed_reviews():
        if reviewed != head:
            raise ValueError("Signed GO must name the live head")
        if branch != "main":
            raise ValueError("Unexpected review-verdict target branch")
        receipt = require_receipt(repo, number, head, live_base, comment_id)
        current = pr_snapshot(f"{repo}/pulls/{number}", number)
        if current[:3] != (head, branch, live_base):
            raise ValueError("PR moved during review-verdict verification")
    elif reviewed != head:
        head_entries = critical_entries(repo, head, critical)
        reviewed_entries = critical_entries(repo, reviewed, critical)
        if head_entries != reviewed_entries:
            raise ValueError(
                f"PR #{number} has changed critical paths since the GO on {reviewed}"
            )
    print(f"PR #{number} head {head} is covered by the GO on {reviewed}.")
    return receipt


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
