"""Require the deciding reviewer's GO on the PR's critical changes."""

import ast
import base64
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys


POLICY_PATH = ".github/critical-paths.json"
TEST_SUPPORT_CLASS = "test-support-and-coverage-selection"
SHA = re.compile(r"[0-9a-f]{40}")
VERDICT = re.compile(r"VERDICT: (GO|NO_GO) ([0-9a-f]{40})")
TEST_FILE = re.compile(
    r"(?:^|/)(?:[^/]+\.(?:test|spec|tftest)\.[^/]+|[^/]+\.bats|"
    r"(?:test[-_][^/]+|[^/]+[-_]test)\.(?:py|rb|sh))$"
    r"|^tests/(?:.*(?:-(?:postgres(?:-check)?|real-schema-check)\.mjs|"
    r"(?:-native|-integration|-scenario|_spec)\.rb)|ci-[\w-]+\.py)$"
)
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
    patterns_by_class = {}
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
        patterns_by_class[name] = [
            re.compile(
                re.escape(path)
                .replace(r"\*\*/", "(?:.*/)?")
                .replace(r"\*\*", ".*")
                .replace(r"\*", "[^/]*"),
                re.DOTALL,
            )
            for path in paths
        ]
    patterns = [pattern for group in patterns_by_class.values() for pattern in group]
    if not any(pattern.fullmatch(POLICY_PATH) for pattern in patterns):
        raise ValueError("The critical-path configuration must cover its own path")
    if TEST_SUPPORT_CLASS not in patterns_by_class:
        raise ValueError(f"Missing critical class {TEST_SUPPORT_CLASS}")
    return set(ids), patterns, patterns_by_class[TEST_SUPPORT_CLASS]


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


def is_test_support_path(path, support_patterns):
    return any(pattern.fullmatch(path) for pattern in support_patterns) or (
        path.startswith("tests/") and not TEST_FILE.search(path)
    )


def test_review_paths(files, repo, support_patterns):
    paths = set()
    losses = {}
    total_losses = Counter()
    replacements = Counter()
    unknown_losses = False
    for file in files:
        path, status = file["filename"], file["status"]
        old = file.get("previous_filename", path)
        support = is_test_support_path(path, support_patterns) or (
            old != path and is_test_support_path(old, support_patterns)
        )
        if support or (status == "renamed" and TEST_FILE.search(old)):
            paths.update({old, path})
            # A rename out of runnable tests can lose even unchanged lines.
            if status == "renamed" and (support or not TEST_FILE.search(path)):
                unknown_losses = True
        if not support and not TEST_FILE.search(path):
            continue
        patch = patch_lines(file) if file.get("patch") and status != "changed" else None
        sources = test_sources(repo, file, patch) if patch is not None else None
        before = source_checks(old, sources[0]) if sources else None
        after = source_checks(path, sources[1]) if sources else None
        if before is None or after is None:
            # Neither an incomplete source nor an uncertain expression can
            # establish that an existing check survived.
            paths.add(path)
            if status != "added":
                unknown_losses = True
            continue
        if status == "removed":
            # A reviewed deletion still consumes its share of the replacements.
            paths.add(path)
            total_losses.update(before)
            continue
        # A launcher can also run tests. Count outgoing checks from every file,
        # but only ordinary tests can supply replacements for another file.
        losses[path] = before - after
        total_losses.update(losses[path])
        if support:
            continue
        replacements.update(after - before)
        if any(
            weakened_hunk(hunk, path.startswith("tests/e2e/"), before)
            for _, hunk in patch[2]
        ):
            paths.add(path)
        elif path.endswith(".py") and python_skips_changed(*sources):
            paths.add(path)

    # An unobserved loss could consume any replacement. Bind every possible source.
    missing = total_losses if unknown_losses else total_losses - replacements
    for path, lost in losses.items():
        if lost.keys() & missing.keys():
            paths.add(path)
    return paths


def test_sources(repo, file, patch):
    added, removed, hunks = patch
    if file["status"] == "removed":
        return "\n".join(removed), ""
    if file["status"] == "added":
        return "", "\n".join(added)
    if not file.get("sha"):
        return None
    # An opener, argument or surrounding literal may be outside every hunk.
    return reconstruct_before_after(repo, file, hunks)


def declaration_key(match):
    return (
        "test",
        next(
            value
            for value in (match["title"], match["method"], match["bats"], match["tofu"])
            if value is not None
        ),
    )


JS_TOKEN = re.compile(
    r"(?P<ignore>\s+|//[^\r\n\u2028\u2029]*|/\*.*?\*/)"
    r"""|'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"|"""
    r"[\w$]+|=>|\?\.|\.\.\.|\+\+|--|===|!==|==|!=|<=|>=|&&|\|\||\?\?|\*\*|.",
    re.DOTALL,
)
JS_TEMPLATE = re.compile(r"\\.|`|\$\{", re.DOTALL)
JS_REGEX = re.compile(r"/(?:\\.|[^/\\[\r\n]|\[(?:\\.|[^\]\\\r\n])*\])+/[a-z]*")
JS_PAIRS = {"(": ")", "[": "]", "{": "}"}
REGEX_PREFIX = {
    "(",
    "[",
    "{",
    ",",
    ":",
    ";",
    "=",
    "=>",
    "!",
    "?",
    "~",
    "...",
    "+",
    "-",
    "*",
    "**",
    "/",
    "/=",
    "%",
    "&",
    "|",
    "^",
    "&&",
    "||",
    "??",
    "<",
    ">",
    "<=",
    ">=",
    "==",
    "===",
    "!=",
    "!==",
    "return",
    "throw",
    "case",
    "typeof",
    "void",
    "delete",
    "yield",
    "await",
    "in",
    "instanceof",
}
CONTROL_CONDITION = {"if", "while", "for", "with", "switch", "catch"}
JS_WORD = re.compile(r"[\w$]+")
CHECK_NAME = re.compile(r"assert(?:_\w+|[A-Z]\w+)?|expect|refute(?:_\w+)?")


def control_condition(tokens, opening):
    if tokens[opening - 2 : opening] == ["for", "await"]:
        return True
    return (
        opening > 0
        and tokens[opening - 1] in CONTROL_CONDITION
        and (opening < 2 or tokens[opening - 2] not in {".", "?."})
    )


def javascript_checks(source):
    # Keep literals intact as argument tokens. Only code, including template
    # substitutions, can contribute declarations and assertions.
    checks = Counter()

    def template(start):
        while match := JS_TEMPLATE.search(source, start):
            start = match.end()
            if match[0] == "`":
                return start
            if match[0] == "${":
                start = code(start, substitution=True)
        raise ValueError("Unterminated template")

    def code(position, substitution=False):
        tokens = []
        stack = []
        ends = {}
        control_end = False
        while position < len(source):
            match = JS_TOKEN.match(source, position)
            position = match.end()
            if match["ignore"]:
                continue
            value = match[0]
            if value == "}" and substitution and not stack:
                break
            closes_control = False
            if value == "`":
                position = template(position)
                value = source[match.start() : position]
            elif value in {"'", '"', "\\"}:
                raise ValueError("Uncertain JavaScript literal")
            elif value == "/":
                if javascript_division(tokens, control_end):
                    if source.startswith("=", position):
                        value, position = "/=", position + 1
                else:
                    literal = JS_REGEX.match(source, match.start())
                    if not literal or source.startswith("/*", match.start()):
                        raise ValueError("Uncertain regular expression")
                    value, position = literal[0], literal.end()
            elif value in JS_PAIRS:
                stack.append((len(tokens), JS_PAIRS[value]))
            elif value in JS_PAIRS.values():
                if not stack or stack[-1][1] != value:
                    raise ValueError("Unmatched delimiter")
                opening, _ = stack.pop()
                ends[opening] = len(tokens) + 1
                closes_control = value == ")" and control_condition(tokens, opening)
            tokens.append(value)
            control_end = closes_control
        else:
            if substitution:
                raise ValueError("Unterminated substitution")
        if stack:
            raise ValueError("Unclosed delimiter")
        checks.update(javascript_calls(tokens, ends))
        return position

    code(0)
    return checks


def javascript_division(tokens, control_end):
    if not tokens:
        return False
    previous = tokens[-1]
    member = len(tokens) > 1 and tokens[-2] in {".", "?."}
    if previous in REGEX_PREFIX and not member:
        return False
    if not control_end and (
        previous in {")", "]"}
        or JS_WORD.fullmatch(previous)
        or (len(previous) > 1 and previous.startswith(("'", '"', "`", "/")))
    ):
        return True
    # A closing brace can end either a block or an expression. A closing
    # control condition can introduce a statement instead of ending a call.
    raise ValueError("Ambiguous slash")


def javascript_declaration(tokens, ends, index):
    # A regular expression's .test("text") and test.describe("group")
    # cannot replace an executable case. Keep Node's t.test and the
    # application's (role ? test : test.skip)("title", ...) partitions.
    if index and tokens[index - 1] in {".", "?."}:
        if index < 2 or tokens[index - 2] != "t":
            return None
    cursor = index + 1
    kind = "test"
    if tokens[cursor : cursor + 3] == [".", "skip", ")"]:
        cursor += 3
    elif tokens[cursor : cursor + 1] == ["."] and cursor + 1 < len(tokens):
        kind = tokens[cursor + 1]
        if kind not in {"skip", "only", "todo"}:
            return None
        cursor += 2
    if tokens[cursor : cursor + 1] != ["("]:
        return None
    end = ends[cursor] - 1
    start = cursor + 1
    cursor = start
    while cursor < end and tokens[cursor] != ",":
        cursor = ends.get(cursor, cursor + 1)
    title = tokens[start:cursor]
    if not title:
        return None
    if len(title) == 1 and title[0][0] in {"'", '"'}:
        return (kind, title[0][1:-1])
    return (kind, tuple(title))


def javascript_calls(tokens, ends):
    for index, name in enumerate(tokens):
        if name in {"test", "it"}:
            declaration = javascript_declaration(tokens, ends, index)
            if declaration:
                yield declaration
            continue
        if not CHECK_NAME.fullmatch(name):
            continue
        # Include the whole call chain, e.g. expect.poll(...).not.toEqual(...).
        cursor = index + 1
        called = False
        while cursor < len(tokens):
            if tokens[cursor] in {".", "?."}:
                if cursor + 1 >= len(tokens):
                    raise ValueError("Incomplete member access")
                cursor += 1 if tokens[cursor + 1] in {"(", "["} else 2
            elif tokens[cursor] in {"(", "["}:
                called |= tokens[cursor] == "("
                cursor = ends[cursor]
            elif tokens[cursor] in {"<", "!"}:
                raise ValueError("Uncertain call continuation")
            else:
                break
        if called:
            start = index - 1 if index and tokens[index - 1] == "await" else index
            yield ("assertion", tuple(tokens[start:cursor]))


def python_checks(source):
    checks = Counter()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name.startswith("test_"):
                checks["python-test", node.name] += 1
        elif isinstance(node, ast.Assert) or (
            isinstance(node, ast.Call)
            and CHECK_NAME.fullmatch(python_target_name(node.func).split(".")[-1])
        ):
            checks["python-assertion", ast.dump(node)] += 1
    return checks


def source_checks(path, source):
    if not source:
        return Counter()
    try:
        if path.endswith(".py"):
            return python_checks(source)
        if re.search(r"\.[cm]?[jt]s$", path):
            return javascript_checks(source)
    except (SyntaxError, ValueError, RecursionError):
        return None
    # Retain line matching for the remaining runners. Its keys cannot stand
    # in for a parsed JavaScript or Python check.
    counts = Counter()
    language = Path(path).suffix
    for line in source.splitlines():
        if line.lstrip().startswith(("//", "#", "*")):
            continue
        for match in TEST_DECLARATION.finditer(line):
            counts[language, declaration_key(match)] += 1
        for match in ASSERTION.finditer(line):
            key = re.sub(r"\s+", "", line[match.start() :])
            counts[language, "assertion", key] += 1
    return counts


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


def python_skips_changed(before, after):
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
        previous = tree_entries(repo, merge_base, modified)
        current = tree_entries(repo, head, modified)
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


def timeouts(lines):
    return sorted(
        int(number.replace("_", ""))
        for line in lines
        for name, number in TIMEOUT.findall(line)
        if name.startswith(("test", "t.")) or re.search(r"\b(?:test|it)\(", line)
    )


def weakened_hunk(hunk, e2e, old_tests):
    old = "\n".join(line[1:] for line in hunk if line.startswith((" ", "-")))
    new_lines = [line for line in hunk if line.startswith((" ", "+"))]
    new = "\n".join(line[1:] for line in new_lines)
    previous = Counter(marker for marker, _ in disabled(old))
    partitions = set(partition_rows(new_lines, old_tests)) if e2e else set()
    current = Counter(marker for marker, row in disabled(new) if row not in partitions)
    if current - previous or retries_increased(old, new):
        return True
    removed = timeouts(line[1:] for line in hunk if line.startswith("-"))
    added = timeouts(line[1:] for line in hunk if line.startswith("+"))
    return any(new < old for old, new in zip(removed, added))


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


def tree_entries(repo, commit, paths=None):
    revision = github(f"{repo}/git/commits/{commit}")
    if revision["sha"] != commit:
        raise ValueError(f"Could not identify commit {commit}")
    tree = commit_sha(revision["tree"]["sha"])
    response = github(f"{repo}/git/trees/{tree}?recursive=1")
    if (
        response["sha"] != tree
        or response["truncated"] is not False
        or not isinstance(response["tree"], list)
    ):
        raise ValueError(f"Could not read the complete tree at {commit}")
    return {
        item["path"]: (item["mode"], commit_sha(item["sha"]))
        for item in response["tree"]
        if item["type"] != "tree" and (paths is None or item["path"] in paths)
    }


def review_changed(repo, reviewed, head, critical, support_patterns):
    # A replacement may have vanished or reverted to base, leaving no PR patch.
    # Recursive trees also avoid the compare API's 300-file limit.
    previous = tree_entries(repo, reviewed)
    current = tree_entries(repo, head)
    changed = {
        path
        for path in previous.keys() | current.keys()
        if previous.get(path) != current.get(path)
    }
    if changed & critical or any(
        is_test_support_path(path, support_patterns) for path in changed
    ):
        return True

    tests = {path for path in changed if TEST_FILE.search(path)}
    if tests.isdisjoint(previous):
        return False

    # Only changed ordinary tests remain. Compare totals so a second move can
    # preserve a check, but a single copy cannot satisfy two reviewed copies.
    def checks(entries):
        total = Counter()
        for path in sorted(tests & entries.keys()):
            mode, sha = entries[path]
            source = blob_text(repo, sha) if mode in {"100644", "100755"} else None
            if source is None:
                raise ValueError(f"Could not read test contents for {path}")
            counts = source_checks(path, source)
            if counts is None:
                return None
            total.update(counts)
        return total

    before, after = checks(previous), checks(current)
    return before is None or after is None or bool(before - after)


def check(event_name, event, repository, ref, candidate, base):
    repo = f"repos/{repository}"
    number, head, branch = event_pr(
        event_name, event, repository, ref, commit_sha(candidate), commit_sha(base)
    )
    reviewer_ids, patterns, support_patterns = load_policy(repo, base)
    paths, files, live_base = changed_files(f"{repo}/pulls/{number}", number, head, branch)
    critical = {
        path for path in paths if any(pattern.fullmatch(path) for pattern in patterns)
    }
    test_paths = test_review_paths(files, repo, support_patterns)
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

    reviewed = reviewed_commit(repo, number, reviewer_ids)
    if reviewed != head and review_changed(
        repo, reviewed, head, critical, support_patterns
    ):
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
