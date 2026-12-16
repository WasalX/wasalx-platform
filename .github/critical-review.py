"""Require the deciding reviewer's GO on the PR's critical changes."""

import ast
import base64
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from functools import wraps
import hashlib
import json
import os
from pathlib import Path
import posixpath
import re
import shlex
import subprocess
import sys
from threading import Lock


POLICY_PATH = ".github/critical-paths.json"
SHA = re.compile(r"[0-9a-f]{40}")
VERDICT = re.compile(r"VERDICT: (GO|NO_GO) ([0-9a-f]{40})")
BROWSER_FIXTURE = re.compile(r".+\.fixture\.[^/]+")
TEST_FILE = re.compile(
    r"(?:^|/)(?:[^/]+\.(?:test|spec|tftest)\.[^/]+|[^/]+\.bats|"
    r"(?:test[-_][^/]+|[^/]+[-_]test)\.(?:py|rb|sh))$"
    r"|^tests/(?:.*(?:-(?:browser|postgres(?:-check)?|real-schema-check)\.mjs|"
    r"(?:-native|-integration|-scenario|_spec)\.rb)|ci-[\w-]+\.py|hosted-[\w-]+\.mjs|"
    r"fixtures/native-session-state-contract\.rb)$"
)
PLAYWRIGHT_CONFIG = re.compile(r"(?:.*/)?playwright[^/]*\.config\.[^/]+")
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
# One string or regex literal from its opening character: an escape skips the
# next character (a backslash-newline continues a string), a newline ends an
# unterminated one, and `/` inside a regex character class does not close it.
JS_QUOTED = {
    "'": re.compile(r"'(?:[^'\\\n]+|\\[\s\S])*'?"),
    '"': re.compile(r'"(?:[^"\\\n]+|\\[\s\S])*"?'),
    "/": re.compile(r"/(?:[^/\\\n\[]+|\\[\s\S]|\[(?:[^\]\\\n]+|\\[\s\S])*\]?)*/?"),
}
# Tokens after which a `/` opens a regular expression: operators, a division
# `/` and a spread `...`. A regex literal itself reads as JS_REGEX_END. `!` is
# not one: after a TypeScript non-null assertion (`x!`) a `/` divides.
JS_REGEX_BEFORE = set("(,=:[&|?{;+-*%<>~^/") | {"..."}
JS_REGEX_END = "/regex"
# Keywords after which a `/` opens a regular expression, not a division.
JS_REGEX_KEYWORDS = frozenset(
    {
        "return",
        "throw",
        "case",
        "delete",
        "void",
        "typeof",
        "in",
        "instanceof",
        "new",
        "else",
        "do",
        "default",
        "break",
        "continue",
        "debugger",
    }
)
# Keywords whose parenthesised header is followed by a statement, so a `/`
# right after the header's `)` opens a regular expression.
JS_HEADER_KEYWORDS = frozenset({"if", "while", "for", "with"})
JS_HEADER_CLOSE = ")header"
# After `}` (a block or an object literal), `++`, `--`, `!` (logical not or a
# TypeScript non-null assertion) and the contextual keywords `of`, `await` and
# `yield` (also plain names), a `/` may be a division or a regex, so nothing
# from it on reads as code (fail closed).
JS_AMBIGUOUS_BEFORE = frozenset({"}", "++", "--", "!", "of", "await", "yield"})
# Line terminators other than `\n` (a lone `\r`, U+2028, U+2029) end a `//`
# comment or a string where js_code does not; callers read `\r\n` as `\n`.
JS_ODD_BREAKS = re.compile("\r|\u2028|\u2029")
# A backslash-newline continues a string onto the next line.
CONTINUED_LINE = re.compile(r"\\\r?\n")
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


def normalize_lines(text):
    return text.replace("\r\n", "\n").replace("\r", "\n")


def patch_lines(file):
    additions, deletions = file["additions"], file["deletions"]
    if type(additions) is not int or type(deletions) is not int:
        raise ValueError("Invalid diff counts")
    hunks = [
        (int(start) if count == "0" else int(start) - 1, body.split("\n"))
        for start, count, body in PATCH_HUNK.findall(normalize_lines(file["patch"]))
    ]
    if any(
        line and not line.startswith((" ", "+", "-", "\\ No newline"))
        for _, hunk in hunks
        for line in hunk
    ):
        return None
    added = [line[1:] for _, hunk in hunks for line in hunk if line.startswith("+")]
    removed = [line[1:] for _, hunk in hunks for line in hunk if line.startswith("-")]
    if len(added) != additions or len(removed) != deletions:
        return None
    return added, removed, hunks


def is_test_support(path):
    # Helpers can change what runs without changing any assertion or declaration.
    if path.startswith("scripts/test-"):
        return True
    if not path.startswith("tests/") or PLAYWRIGHT_CONFIG.fullmatch(path):
        return False
    if not (TEST_FILE.search(path) or BROWSER_FIXTURE.fullmatch(path)):
        return True
    # This Minitest suite exercises the session contract inside the fixture tree.
    if path == "tests/fixtures/native-session-state-contract.rb":
        return False
    return (
        any(part in {"helpers", "fixtures", "support"} for part in path.split("/"))
        or path.endswith(("-support.mjs", "-fixture.mjs", "-fixture-postgres.mjs"))
        # This module only exports a fixture factory for the funding suites.
        or path == "tests/meta-managed-funding-postgres.mjs"
    )


FIXTURE_RESERVED = frozenset(
    "test it t testInfo skip skipIf skipUnless todo fixme fail only describe step use "
    "setTimeout slow beforeEach afterEach beforeAll afterAll info extend expect "
    "serial parallel configure".split()
)
SCRIPT = re.compile(r"\.(?:[cm]?[jt]s|[jt]sx)$")
JS_TOKEN = re.compile(
    r"""(?P<space>\s+)|(?P<comment>//[^\n]*|/\*[\s\S]*?\*/)|"""
    r"""'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|"""
    r"""[A-Za-z_$][\w$]*|[0-9]+(?:\.[0-9]+)?|=>|[(){}\[\],.;:=<>/-]""",
    re.ASCII,
)
DIRECTIVE = re.compile(
    r"@(?:ts-|jest|vitest|playwright)|eslint-|istanbul|c8\s+ignore|"
    r"v8\s+ignore|prettier-ignore|source(?:Mapping)?URL|^///\s*<",
    re.IGNORECASE,
)
UNSAFE_NAMES = frozenset(
    "testInfo eval Function Reflect globalThis window self Proxy Object process with "
    "debugger export skip fixme fail only slow setTimeout configure extend todo "
    "constructor prototype __proto__ this super arguments".split()
)
# A new local must not replace the runtime or a fixture used by existing guards.
RESERVED_LOCALS = UNSAFE_NAMES | frozenset(
    "await break case catch class const continue default delete do else enum extends "
    "false finally for if implements import in instanceof interface let new null of "
    "package private protected public return static switch throw true try typeof var "
    "void while yield async function abstract as from get set "
    "Boolean Array String Number BigInt Promise Error TypeError SyntaxError RangeError "
    "ReferenceError URIError EvalError AggregateError RegExp Date Math JSON Symbol "
    "Set Map WeakMap WeakSet WeakRef Intl ArrayBuffer DataView Uint8Array Atomics "
    "URL URLSearchParams TextEncoder TextDecoder AbortController AbortSignal Buffer "
    "global document navigator location history console performance crypto screen top parent opener name frames "
    "undefined NaN Infinity isNaN isFinite parseInt parseFloat require module exports "
    "__dirname __filename setInterval clearInterval clearTimeout setImmediate "
    "clearImmediate queueMicrotask fetch Request Response Headers WebSocket "
    "localStorage sessionStorage alert confirm prompt page browser context request "
    "playwright browserName baseURL testDir testIdAttribute".split()
)
TEST_MODULES = {
    "@playwright/test": {"test", "expect"},
    "vitest": {"test", "expect", "describe", "it", "assert"},
    "node:test": {"test", "describe", "it"},
    "node:assert": {"assert"},
    "node:assert/strict": {"assert"},
}
HOOKS = {"beforeEach", "afterEach", "beforeAll", "afterAll"}
LOCATORS = {
    "locator",
    "getByRole",
    "getByText",
    "getByLabel",
    "getByTestId",
    "getByPlaceholder",
    "getByAltText",
    "getByTitle",
}
READS = LOCATORS | {
    "url",
    "title",
    "first",
    "last",
    "nth",
    "count",
    "textContent",
    "innerText",
    "inputValue",
    "getAttribute",
    "isVisible",
    "isEnabled",
    "isChecked",
}
LOCATOR_ACTIONS = {
    "click",
    "fill",
    "check",
    "uncheck",
    "press",
    "selectOption",
    "hover",
    "focus",
    "blur",
    "clear",
    "type",
    "tap",
    "dblclick",
    "scrollIntoViewIfNeeded",
    "waitFor",
}
ACTIONS = LOCATOR_ACTIONS | {"goto", "close"}
MATCHERS = {
    "toBe",
    "toEqual",
    "toStrictEqual",
    "toBeTruthy",
    "toBeFalsy",
    "toBeDefined",
    "toBeUndefined",
    "toBeNull",
    "toContain",
    "toHaveLength",
    "toHaveText",
    "toContainText",
    "toBeVisible",
    "toBeHidden",
    "toHaveCount",
    "toHaveTitle",
    "toHaveURL",
    "toHaveValue",
    "toBeEnabled",
    "toBeDisabled",
    "toBeChecked",
    "toBeGreaterThan",
    "toBeLessThan",
    "toMatch",
}


def statement_tokens(source):
    """Group balanced delimiters. Never skip unknown input or parse a prefix."""
    stack = []
    tokens = []
    pairs = {"(": ")", "[": "]", "{": "}"}
    pos = 0
    newline = False
    if JS_ODD_BREAKS.search(source):
        raise ValueError
    while pos < len(source):
        match = JS_TOKEN.match(source, pos)
        if not match:
            raise ValueError
        token, pos = match[0], match.end()
        if match.lastgroup in {"space", "comment"}:
            if match.lastgroup == "comment" and DIRECTIVE.search(token):
                raise ValueError
            newline |= "\n" in token
            continue
        # Infer a separator only between a complete value or call and a known
        # statement starter in a block. Never split arguments or continuations.
        if (
            newline
            and tokens
            and (not stack or (stack[-1][1] == "{" and stack[-1][0][-1:] == ["=>"]))
            and token
            in {
                "const",
                "let",
                "await",
                "test",
                "describe",
                "it",
                "expect",
                "assert",
                "import",
            }
            and (isinstance(tokens[-1], tuple) or literal(tokens[-1], set()))
        ):
            tokens.append(";")
        newline = False
        if token in UNSAFE_NAMES or re.search(r"\\[ux]|\$\{", token):
            raise ValueError
        if token in pairs:
            stack.append((tokens, token))
            tokens = []
        elif token in (")", "]", "}"):
            if not stack:
                raise ValueError
            parent, opening = stack.pop()
            if pairs[opening] != token:
                raise ValueError
            parent.append((opening, tuple(tokens)))
            tokens = parent
        else:
            tokens.append(token)
    if stack:
        raise ValueError
    return tuple(tokens)


def group(token, opening):
    return isinstance(token, tuple) and token[0] == opening


def parts(tokens, separator=","):
    start = 0
    for index, token in enumerate(tokens):
        if token == separator:
            yield tokens[start:index]
            start = index + 1
    if start < len(tokens):
        yield tokens[start:]


def quoted(token):
    return isinstance(token, str) and token[0] in "'\"`"


def identifier(token):
    return isinstance(token, str) and re.fullmatch(r"[A-Za-z_]\w*", token, re.ASCII)


def literal(token, bindings):
    if group(token, "["):
        return all(
            len(item) == 1 and literal(item[0], bindings) for item in parts(token[1])
        )
    if group(token, "{"):
        return all(
            len(item) == 3
            and identifier(item[0])
            and item[0] not in bindings
            and item[1] == ":"
            and literal(item[2], bindings)
            for item in parts(token[1])
        )
    return isinstance(token, str) and (
        quoted(token)
        or token in {"true", "false", "null"}
        or re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", token)
    )


def safe_import(tokens):
    if len(tokens) == 4 and tokens[0] == "import" and tokens[2] == "from":
        binding, module = tokens[1], tokens[3]
    elif (
        len(tokens) == 5
        and tokens[0] == "const"
        and tokens[2:4] == ("=", "require")
        and group(tokens[4], "(")
        and len(tokens[4][1]) == 1
    ):
        binding, module = tokens[1], tokens[4][1][0]
    else:
        return False
    if not quoted(module):
        return False
    allowed = TEST_MODULES.get(module[1:-1], set())
    if group(binding, "{"):
        return bool(binding[1]) and all(
            len(item) == 1 and item[0] in allowed for item in parts(binding[1])
        )
    return binding in allowed and binding in {"assert", "test"}


class TestStatements:
    """Recognize complete statements in a deliberately small JS/TS grammar."""

    def __init__(self, aliases, before):
        self.tests = aliases | {"test"}
        self.bindings = self.tests | {"describe", "it", "assert", "expect"}
        # Use the entire reconstructed base, not only the lines near the edit.
        self.known_base = before is not None
        self.taken = (
            set(RESERVED_LOCALS)
            | self.bindings
            | set(re.findall(r"\b\w+\b", before or ""))
        )
        self.declared = set()

    def arguments(self, token):
        return group(token, "(") and all(self.atom(arg) for arg in parts(token[1]))

    def page_call(self, tokens, actions=False):
        if len(tokens) < 4 or tokens[0] != "page" or (len(tokens) - 1) % 3:
            return False
        for i in range(1, len(tokens), 3):
            dot, method, args = tokens[i : i + 3]
            final_action = actions and i + 3 == len(tokens) and method in ACTIONS
            if (
                dot != "."
                or not (method in READS or final_action)
                or not self.arguments(args)
                or (method in {"first", "last"} and args[1])
                or (
                    method == "nth"
                    and (
                        len(args[1]) != 1
                        or not isinstance(args[1][0], str)
                        or not re.fullmatch(r"0|[1-9][0-9]*", args[1][0])
                    )
                )
            ):
                return False
        return True

    def atom(self, tokens):
        if len(tokens) >= 3 and tokens[-2] == "as" and identifier(tokens[-1]):
            tokens = tokens[:-2]
        if not tokens:
            return False
        head = tokens[0]
        if len(tokens) == 1 and group(head, "("):
            return self.atom(head[1])
        if len(tokens) == 1 and literal(head, self.bindings):
            return True
        if head == "await":
            return self.page_call(tokens[1:])
        if tokens[:1] == ("<",) and tokens[-2:] == ("/", ">"):
            attrs = tokens[2:-2]
            return (
                len(tokens) >= 4
                and identifier(tokens[1])
                and tokens[1][0].islower()
                and tokens[1] not in self.bindings
                and len(attrs) % 3 == 0
                and all(
                    identifier(attrs[i])
                    and attrs[i + 1] == "="
                    and quoted(attrs[i + 2])
                    for i in range(0, len(attrs), 3)
                )
            )
        if not identifier(head) or head in self.bindings:
            return False
        if len(tokens) == 2 and group(tokens[1], "["):
            index = tokens[1][1]
            return len(index) == 1 and isinstance(index[0], str) and index[0].isdigit()
        return len(tokens) == 1 or self.page_call(tokens)

    def callback(self, tokens):
        if tokens[:1] == ("async",):
            tokens = tokens[1:]
        if len(tokens) < 3 or not group(tokens[0], "(") or tokens[1] != "=>":
            return False
        params = tokens[0][1]
        if params and not (
            len(params) == 1
            and group(params[0], "{")
            and all(
                len(item) == 1 and identifier(item[0]) and item[0] not in self.bindings
                for item in parts(params[0][1])
            )
        ):
            return False
        if params:
            names = {item[0] for item in parts(params[0][1])}
            if names & self.declared:
                return False
            self.taken.update(names)
        if len(tokens) == 3 and group(tokens[2], "{"):
            return self.block(tokens[2][1])
        return tokens[2] in {"expect", "assert"} and self.statement(tokens[2:], set())

    def registration(self, tokens, awaited):
        name = tokens[0]
        if not group(tokens[-1], "("):
            return False
        args = list(parts(tokens[-1][1]))
        if len(tokens) == 4 and tokens[1] == "." and name in self.tests:
            method = tokens[2]
            if method == "use":
                return (
                    not awaited
                    and len(args) == 1
                    and len(args[0]) == 1
                    and group(args[0][0], "{")
                    and literal(args[0][0], self.bindings)
                )
            if method in HOOKS:
                return not awaited and len(args) == 1 and self.callback(args[0])
            if method not in {"describe", "step"} or (awaited and method != "step"):
                return False
        elif len(tokens) != 2 or awaited:
            return False
        return (
            len(args) == 2
            and len(args[0]) == 1
            and quoted(args[0][0])
            and self.callback(args[1])
        )

    def statement(self, tokens, locators):
        if not tokens:
            return True
        if safe_import(tokens):
            return True
        if tokens[0] in {"const", "let"}:
            if not (len(tokens) >= 4 and identifier(tokens[1]) and tokens[2] == "="):
                return False
            name, value = tokens[1], tokens[3:]
            if not self.known_base or name in self.taken or name in self.declared:
                return False
            self.declared.add(name)
            if (
                tokens[0] == "const"
                and len(value) >= 4
                and value[2] in LOCATORS
                and all(
                    method in {"first", "last", "nth"}
                    for method in value[slice(5, None, 3)]
                )
                and self.page_call(value)
            ):
                locators.add(name)
                return True
            if group(value[0], "("):
                inner = value[0][1]
                return self.atom(value) and inner[:2] == ("await", "page")
            return self.atom(value) and (
                literal(value[0], self.bindings)
                or value[0] == "<"
                or value[:2] in {("page", "."), ("await", "page")}
            )
        awaited = tokens[0] == "await"
        if awaited:
            tokens = tokens[1:]
        if not tokens:
            return False
        if tokens[0] in self.tests | {"it", "describe"}:
            return self.registration(tokens, awaited)
        if any(token in self.tests for token in tokens):
            return False
        if tokens[0] == "expect":
            if len(tokens) < 5 or not self.arguments(tokens[1]):
                return False
            chain = tokens[2:]
            if chain[:2] == (".", "not"):
                chain = chain[2:]
            return (
                len(chain) == 3
                and chain[0] == "."
                and chain[1] in MATCHERS
                and self.arguments(chain[2])
            )
        if tokens[0] == "assert":
            return (
                len(tokens) == 4
                and tokens[1] == "."
                and tokens[2]
                in {"equal", "strictEqual", "deepEqual", "deepStrictEqual", "ok"}
                and self.arguments(tokens[3])
            )
        if awaited and tokens[0] in locators:
            return (
                len(tokens) == 4
                and tokens[1] == "."
                and tokens[2] in LOCATOR_ACTIONS
                and group(tokens[3], "(")
                and all(
                    len(arg) == 1 and literal(arg[0], self.bindings)
                    for arg in parts(tokens[3][1])
                )
            )
        return awaited and self.page_call(tokens, actions=True)

    def block(self, tokens):
        # Locator provenance never crosses a callback or insertion boundary.
        locators = set()
        return all(
            self.statement(statement, locators) for statement in parts(tokens, ";")
        )


FIXTURE_BINDING = re.compile(
    r"(?:\b(?:const|let|var)\s+|,)\s*([^=;,]+?)\s*=\s*[\w$]+\s*\.\s*extend\b"
)


def browser_cases(source, aliases, changed):
    # This mask can prove a case exists. Never use it to rule out a modifier:
    # template substitutions and code after an ambiguous slash may be masked.
    code = js_code(source)
    if code is None:
        return set()
    masked = "".join(
        char if plain or char == "\n" else " " for char, plain in zip(source, code)
    )
    members = {match.end() for match in re.finditer(r"[.#]\s*", masked)}
    # A method declaration can also start a line with the binding and '('.
    members.update(
        match.start(1) for match in re.finditer(r"\b(\w+)\s*\([^(){};]*\)\s*\{", masked)
    )
    # Only direct case/hook calls own fixture code. Any other changed
    # statement may affect setup, including objects referenced by extend().
    cases = set()
    depth = offset = 0
    changed = set(changed)
    original = source.split("\n")
    names = aliases | {"test"}
    for row, line in enumerate(masked.split("\n")):
        if not depth:
            call = re.match(
                r"\s*(\w+)(\s*\.\s*(?:beforeEach|afterEach|beforeAll|afterAll))?\s*\(",
                line,
            )
            if call and call[1] in names and offset + call.start(1) not in members:
                if not call[2]:
                    cases.add(call[1])
            elif (
                row in changed
                and original[row].strip()
                and not original[row].lstrip().startswith("//")
            ):
                return set()
            else:
                offset += len(line) + 1
                continue
        for index, char in enumerate(line):
            if char == "(":
                depth += 1
            elif char == ")":
                depth -= 1
                if not depth:
                    if row in changed and line[index + 1 :].strip(" ;\t"):
                        return set()
                    break
        offset += len(line) + 1
    return cases if not depth else set()


def added_statements(hunks):
    # Context is not part of the change. Never allow an incomplete expression
    # from one insertion to consume code from another insertion.
    for _, hunk in hunks:
        lines = []
        for line in hunk:
            if line.startswith("+"):
                lines.append(line[1:])
            elif lines:
                yield "\n".join(lines)
                lines = []
        if lines:
            yield "\n".join(lines)


def javascript_requires_review(file, repo, hunks, fixture):
    aliases = set()
    before = "" if file["status"] == "added" else None
    if file.get("sha"):
        sources = reconstruct_before_after(repo, file, hunks)
        if not sources:
            return True
        before, after = sources
        code = js_code(after)
        if code is None:
            return True
        aliases = {
            match[1].strip()
            for match in FIXTURE_BINDING.finditer(after)
            if code[match.start(1)]
        }
        if aliases & (FIXTURE_RESERVED | UNSAFE_NAMES) or any(
            not identifier(name) or ASSERTION.match(name + "(") for name in aliases
        ):
            return True
        if fixture or aliases:
            old_rows, new_rows = changed_rows(hunks)
            cases = browser_cases(after, aliases, new_rows)
            if not cases or (
                file["status"] != "added"
                and browser_cases(before, aliases, old_rows) != cases
            ):
                return True
    elif fixture:
        return True

    parser = TestStatements(aliases, before)
    try:
        return any(
            not parser.block(statement_tokens(source))
            for source in added_statements(hunks)
        )
    except (ValueError, RecursionError):
        return True


RUNNER_TEXT = re.compile(r"@playwright|vitest|node:test")
# Only a single, unescaped constant module name makes a loader call static.
TEST_HELPER = re.compile(
    r"\.\s*extend\s*(?:<|\()"
    r"|\b(?:import|require)\s*(?:\?\.\s*)?\((?!\s*"
    r"""(?:'[^'\\\n]*'|"[^"\\\n]*"|`(?:[^`\\$]|\$(?!\{))*`)\s*\))"""
)


LOADER_REFERENCE = re.compile(
    r"\bimport\s*\.\s*meta\s*\.\s*resolve\b|\bcreateRequire\b|(?<!--)\brequire\b(?!\s*\()"
)


def without_comments(source):
    return EXPRESSION_TOKEN.sub(
        lambda m: " " if m[0].startswith(("//", "/*")) else m[0], source
    )


def test_helper_changes(files, repo, already_critical):
    # A helper's import can be far outside the patch. Check both sides so
    # removing an import or splitting an extension over several lines is safe.
    helpers, barrels = set(), set()
    for file in files:
        path = file["filename"]
        if path in already_critical or not SCRIPT.search(path) or test_path(path):
            continue
        patch = normalize_lines(file.get("patch") or "")
        if file["status"] == "removed":
            sources = [
                "\n".join(
                    line[1:] for line in patch.split("\n") if line.startswith("-")
                )
            ]
        elif file.get("sha"):
            diff = patch_lines(file) if patch else None
            if diff:
                sources = reconstruct_before_after(repo, file, diff[2])
            else:
                body = blob_text(repo, commit_sha(file["sha"]))
                sources = [normalize_lines(body)] if body is not None else None
            if not sources or (not diff and file.get("deletions")):
                helpers.add(path)
                continue
        elif patch:
            helpers.add(path)
            continue
        else:
            continue
        for source in sources:
            text = without_comments(source)
            # A bare loader is executable code, unlike UI copy or the --require CLI flag.
            code = EXPRESSION_TOKEN.sub(lambda m: " " if quoted(m[0]) else m[0], text)
            if (
                RUNNER_TEXT.search(source)
                or TEST_HELPER.search(text)
                or LOADER_REFERENCE.search(code)
            ):
                helpers.add(path)
            if re.search(r"\bexport\s*\*\s*from\b", text):
                barrels.add(path)
    return helpers | barrels if helpers else set()


def test_path(path):
    return (
        is_test_support(path)
        or TEST_FILE.search(path)
        or BROWSER_FIXTURE.fullmatch(path)
        or PLAYWRIGHT_CONFIG.fullmatch(path)
    )


MODULE_EXTENSIONS = (
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".json",
)
ESM_SOURCES = {
    ".js": (".ts", ".tsx"),
    ".jsx": (".tsx",),
    ".mjs": (".mts",),
    ".cjs": (".cts",),
}
STRING_LITERAL = r"""'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`"""
MODULE_REFERENCE = re.compile(
    r"\b(?P<call>(?:import(?:\s*\.\s*meta\s*\.\s*resolve)?|require(?:\s*\.\s*resolve)?)\s*\(\s*)"
    r"|\b(?:from|import)\s*(?=['\"`])"
    r"|(?P<string>" + STRING_LITERAL + ")"
)
STRING_VALUE = re.compile(STRING_LITERAL)
NODE_MODULES = frozenset(
    "assert async_hooks buffer child_process cluster console constants crypto dgram "
    "diagnostics_channel dns domain events fs http http2 https inspector module net "
    "os path perf_hooks process punycode querystring readline repl stream string_decoder "
    "sys timers tls trace_events tty url util v8 vm wasi worker_threads zlib".split()
)


class UnresolvedDependency(ValueError):
    pass


def browser_root(path):
    return SCRIPT.search(path) and (
        path.startswith("tests/e2e/")
        or ".spec." in posixpath.basename(path)
        or BROWSER_FIXTURE.fullmatch(path)
        or PLAYWRIGHT_CONFIG.fullmatch(path)
    )


def module_names(text):
    for match in MODULE_REFERENCE.finditer(text):
        if match["string"]:
            if (
                match[0].startswith("`")
                and "${" in match[0]
                and re.search(
                    r"\b(?:import|require)\s*(?:\(|\.\s*(?:resolve|meta)\b)", match[0]
                )
            ):
                raise UnresolvedDependency("module reference in interpolated template")
            continue
        value = STRING_VALUE.match(text, match.end())
        if not value or (
            match["call"] and not text[value.end() :].lstrip().startswith((")", ","))
        ):
            raise UnresolvedDependency("dynamic module name")
        name = value[0][1:-1]
        if not name or "\\" in name or "${" in name:
            raise UnresolvedDependency("nonliteral module name")
        yield name


def targets(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, (dict, list)):
        for child in value.values() if isinstance(value, dict) else value:
            yield from targets(child)


def mapped_paths(rules, name):
    for pattern, value in rules.items():
        prefix, star, suffix = pattern.partition("*")
        if name == pattern or (
            star and name.startswith(prefix) and name.endswith(suffix)
        ):
            middle = name[len(prefix) : len(name) - len(suffix)]
            for target in targets(value):
                yield target.replace("*", middle)


CONFIG_TOKEN = re.compile(
    r"""(?<![\w$])(?P<key>['"]?(?:globalSetup|globalTeardown|testDir|webServer|command|storageState)['"]?)"""
    r"(?:(?P<colon>\s*:)|(?=\s*[,}]))"
    r"|(?P<string>" + STRING_LITERAL + r")|[{}\[\],]"
)


def config_inputs(text):
    # Track server objects and arrays. Other data models also have a
    # "command" property, unrelated to starting a Playwright web server.
    server = False
    stack = []
    previous = ""
    for token in CONFIG_TOKEN.finditer(text):
        if token["key"] and previous in {"{", ","}:
            key = token["key"].strip("'\"")
            if key == "webServer":
                server = True
            elif key != "command" or server:
                yield key, token.end() if token["colon"] else None
        elif token[0] in {"{", "["}:
            stack.append(server)
        elif token[0] in {"}", "]"}:
            server = stack.pop() if stack else False
        elif token[0] == ",":
            server = stack[-1] if stack else False
        previous = token[0]


def server_command(value, text):
    # Only substitute complete, non-path arguments. Never execute shell code.
    code = STRING_VALUE.sub("''", text)

    def replace(match):
        name = match["name"]
        if name == "process.execPath":
            return "node"
        if re.fullmatch(r"[a-zA-Z_]\w*", name) and re.search(
            rf"\bconst\s+{name}\s*=\s*Number\s*\([^();]*\)\s*;", code
        ):
            return "0"
        raise UnresolvedDependency("dynamic server argument")

    command = re.sub(
        r"""(?<!\S)(['"]?)\$\{(?P<name>[^{}]+)\}\1(?!\S)""", replace, value
    )
    return command


def command_words(command):
    lexer = shlex.shlex(command, posix=True, punctuation_chars=";&|")
    lexer.whitespace_split = True
    words = []
    try:
        for token in lexer:
            if token in {";", "&&", "||", "|", "&"}:
                yield words
                words = []
            else:
                words.append(token)
    except ValueError as exc:
        raise UnresolvedDependency("invalid web server command") from exc
    yield words


SCRIPT_SELECTOR = re.compile(
    r"--(?:filter|workspace|workspaces|prefix|dir|cwd|recursive)(?:=.*)?"
    r"|-(?:[FCw].*|r(?:=.*)?)"
)


class BrowserGraph:
    def __init__(self, repo, commit, pool):
        self.repo = repo
        self.pool = pool
        self.files = {
            item["path"]: (item["mode"], commit_sha(item["sha"]))
            for item in commit_tree(repo, commit)
            if item["type"] == "blob"
        }
        self.dynamic_storage = False
        self.packages = None
        self.config_cache = {}
        self.options = self.compiler_options("tsconfig.json")
        self.build_configs = [
            p
            for p in self.files
            if re.fullmatch(r"(?:.*/)?tsconfig(?:\.[^/]+)?\.json", p)
        ]

    def read(self, path):
        text = blob_text(self.repo, self.files[path][1])
        if text is None:
            raise ValueError(f"Unreadable browser dependency {path}")
        return normalize_lines(text)

    def parent_config(self, path, specifier):
        if not isinstance(specifier, str) or not specifier:
            raise UnresolvedDependency(f"invalid extends in {path}")
        if specifier.startswith(("./", "../")) or specifier in {".", ".."}:
            target = posixpath.join(posixpath.dirname(path), specifier)
        else:
            parts = specifier.split("/")
            package = "/".join(parts[:2] if specifier.startswith("@") else parts[:1])
            matches = [
                (root, pkg)
                for root, pkg in self.manifests().items()
                if pkg.get("name") == package
            ]
            if len(matches) != 1:
                raise UnresolvedDependency(f"unknown config package in {path}")
            root, pkg = matches[0]
            target = posixpath.join(
                root,
                specifier[len(package) + 1 :] or pkg.get("tsconfig", "tsconfig.json"),
            )
        target = posixpath.normpath(target)
        for candidate in (
            target,
            target + ".json",
            posixpath.normpath(posixpath.join(target, "tsconfig.json")),
        ):
            if candidate in self.files:
                return candidate
        raise UnresolvedDependency(f"unresolved extends in {path}")

    def compiler_options(self, path):
        if path not in self.files:
            return {}
        if path in self.config_cache:
            return self.config_cache[path]
        # Relative options belong to their declaring file. TypeScript's
        # configDir placeholder instead follows the consuming project.
        project = posixpath.dirname(path) or "."
        resolved = {}

        def location(base, value):
            if not isinstance(value, str):
                raise UnresolvedDependency(f"invalid compiler path in {path}")
            if value.startswith("${configDir}"):
                return posixpath.normpath(value.replace("${configDir}", project))
            return posixpath.normpath(posixpath.join(base, value))

        def visit(current, active):
            if current in active:
                raise UnresolvedDependency(f"cyclic extends in {current}")
            if current in resolved:
                return resolved[current]
            config = parse_unique_json_object(without_comments(self.read(current)))
            parents = config.get("extends", [])
            if isinstance(parents, str):
                parents = [parents]
            own = config.get("compilerOptions", {})
            if not isinstance(parents, list) or not isinstance(own, dict):
                raise UnresolvedDependency(f"invalid TypeScript config {current}")
            options = {}
            for specifier in parents:
                parent = self.parent_config(current, specifier)
                options.update(visit(parent, active | {current}))
            directory = posixpath.dirname(current)
            for key in ("baseUrl", "rootDir", "outDir"):
                if key in own:
                    options[key] = location(directory, own[key])
            if "paths" in own:
                if not isinstance(own["paths"], dict):
                    raise UnresolvedDependency(f"invalid paths in {current}")
                paths = {}
                for pattern, entries in own["paths"].items():
                    if not isinstance(entries, list) or not entries:
                        raise UnresolvedDependency(f"invalid paths in {current}")
                    paths[pattern] = [
                        location(options.get("baseUrl", directory), item)
                        for item in entries
                    ]
                options["paths"] = paths
            resolved[current] = options
            return options

        try:
            self.config_cache[path] = visit(path, set())
        except (
            ValueError,
            TypeError,
            KeyError,
            OSError,
            subprocess.SubprocessError,
            RecursionError,
        ) as exc:
            raise UnresolvedDependency(f"cannot resolve {path}: {exc}") from exc
        return self.config_cache[path]

    def paths(self, raw):
        path = posixpath.normpath(raw)
        if path in self.files:
            yield path
        stem, ext = posixpath.splitext(path)
        for suffix in ESM_SOURCES.get(ext, ()):
            if stem + suffix in self.files:
                yield stem + suffix
        for base in (path, posixpath.normpath(posixpath.join(path, "index"))):
            for suffix in MODULE_EXTENSIONS:
                if base + suffix in self.files:
                    yield base + suffix

    def manifests(self):
        # Relative-only graphs need no package metadata.
        if self.packages is None:
            names = sorted(p for p in self.files if is_package_manifest(p))
            self.packages = {
                posixpath.dirname(p): parse_unique_json_object(text)
                for p, text in zip(names, self.pool.map(self.read, names), strict=True)
            }
        return self.packages

    def workspace(self, directory, manifest, subpath):
        exports = manifest.get("exports")
        if isinstance(exports, dict) and any(k.startswith(".") for k in exports):
            entries = list(mapped_paths(exports, "./" + subpath if subpath else "."))
        else:
            entries = [] if subpath else list(targets(exports))
        if not entries:
            entries = (
                [subpath]
                if subpath
                else [manifest.get(k) for k in ("main", "module")] + ["index"]
            )
        for entry in filter(None, entries):
            yield posixpath.join(directory, entry)

    def built_sources(self, target):
        # Published output may exist only after a build. Map it back to
        # tracked sources using the owning project's compiler settings.
        target = posixpath.normpath(target)
        for config in self.build_configs:
            directory = posixpath.dirname(config)
            if directory and not target.startswith(directory + "/"):
                continue
            options = self.compiler_options(config)
            if "outDir" in options:
                output = options["outDir"] + "/"
                if target.startswith(output):
                    relative = target[len(output) :].replace(".d.ts", ".ts")
                    yield from self.paths(
                        posixpath.join(options.get("rootDir", directory), relative)
                    )

    def resolve(self, source, name):
        directory = posixpath.dirname(source)
        raw = []
        if name in {".", ".."} or name.startswith(("./", "../")):
            raw.append(posixpath.join(directory, name))
        elif name.startswith("#"):
            packages = self.manifests()
            while directory and directory not in packages:
                directory = posixpath.dirname(directory)
            rules = packages.get(directory, {}).get("imports", {})
            raw.extend(
                posixpath.join(directory, target)
                for target in mapped_paths(rules, name)
            )
        else:
            raw.extend(mapped_paths(self.options.get("paths", {}), name))
            if name.startswith("@/"):
                raw.append(name[2:])
            if "baseUrl" in self.options and not name.startswith(("/", "node:")):
                local = posixpath.join(self.options["baseUrl"], name)
                if any(self.paths(local)):
                    raw.append(local)
            if not raw and re.fullmatch(r"(?:@[\w.-]+/)?[\w-][\w.-]*(?:/[^/]+)*", name):
                parts = name.split("/")
                package = "/".join(parts[:2] if name.startswith("@") else parts[:1])
                if package in NODE_MODULES:
                    return set()
                packages = self.manifests()
                for root, manifest in packages.items():
                    if manifest.get("name") == package:
                        raw.extend(
                            self.workspace(root, manifest, name[len(package) + 1 :])
                        )
                if not raw:
                    deps = {
                        dep
                        for m in packages.values()
                        for field in PACKAGE_STRING_DEPENDENCY_FIELDS
                        for dep in m.get(field, {})
                    }
                    # Vinext supplies the Next.js compatibility modules.
                    if "vinext" in deps and name == "next/headers":
                        return set()
                    if package in deps or (
                        not deps and package in {"@playwright/test", "vitest"}
                    ):
                        return set()
            elif name.startswith("node:"):
                return set()
        resolved = set()
        for target in raw:
            resolved.update(list(self.paths(target)) or self.built_sources(target))
        if not resolved:
            raise UnresolvedDependency(f"{source} imports {name}")
        return resolved

    def literal_paths(self, directory, token):
        for base in {"", directory}:
            yield from self.paths(posixpath.join(base, token))

    def command_paths(self, directory, command):
        pending = [command]
        seen = set()
        while pending:
            command = pending.pop()
            if "$" in command or "`" in command:
                raise UnresolvedDependency("dynamic server script")
            for words in command_words(command):
                for word in words:
                    yield from self.literal_paths(directory, word.split("=", 1)[-1])
                for index, manager in enumerate(words):
                    if manager not in {"npm", "pnpm", "yarn", "bun"}:
                        continue
                    arguments = words[index + 1 :]
                    if any(SCRIPT_SELECTOR.fullmatch(arg) for arg in arguments):
                        raise UnresolvedDependency(
                            "workspace or directory selector in server script"
                        )
                    args = [w for w in arguments if not w.startswith("-")]
                    if args[:1] == ["run"]:
                        args = args[1:]
                    elif manager == "npm" and args[:1] not in (["test"], ["start"]):
                        raise UnresolvedDependency("unknown npm command")
                    scripts = self.manifests().get("", {}).get("scripts", {})
                    if not args or args[0] not in scripts:
                        raise UnresolvedDependency("unknown web server script")
                    name = args[0]
                    if name not in seen:
                        seen.add(name)
                        pending.extend(
                            scripts[hook]
                            for hook in (f"pre{name}", name, f"post{name}")
                            if hook in scripts
                        )
                    break

    def config_paths(self, path, text):
        directory = posixpath.dirname(path)
        for match in STRING_VALUE.finditer(text):
            value = match[0][1:-1]
            for token in {value, *value.split()}:
                token = token.strip("'\"")
                if "/" in token or token.endswith(MODULE_EXTENSIONS):
                    yield from self.literal_paths(directory, token)
        for key, offset in config_inputs(text):
            rhs = text[offset:].lstrip() if offset is not None else ""
            literal = STRING_VALUE.match(rhs)
            if key == "storageState" and rhs.startswith("{"):
                depth = 0
                for token in EXPRESSION_TOKEN.finditer(rhs):
                    if token[0] == "{":
                        depth += 1
                    elif token[0] == "}":
                        depth -= 1
                        if not depth:
                            break
                if not depth and rhs[token.end() :].lstrip().startswith((",", "}")):
                    continue
            if (
                not literal
                or not rhs[literal.end() :].lstrip().startswith((",", "}"))
                or "\\" in literal[0]
                or (key != "command" and "${" in literal[0])
            ):
                if key == "storageState":
                    self.dynamic_storage = True
                    continue
                raise UnresolvedDependency(f"{path} has a dynamic {key}")
            value = literal[0][1:-1]
            if key == "command":
                yield from self.command_paths(directory, server_command(value, text))
            elif key == "testDir":
                roots = set()
                for base in {"", directory}:
                    target = posixpath.normpath(posixpath.join(base, value))
                    prefix = "" if target == "." else target + "/"
                    roots.update(
                        p
                        for p in self.files
                        if p.startswith(prefix) and p.endswith(MODULE_EXTENSIONS)
                    )
                if not roots:
                    raise UnresolvedDependency(f"{path} has an unknown testDir")
                yield from roots
            else:
                yield from self.literal_paths(directory, value)

    def dependencies(self, path, source, config):
        if self.files[path][0] == "120000":
            seen = set()
            while self.files[path][0] == "120000":
                seen.add(path)
                path = posixpath.normpath(
                    posixpath.join(posixpath.dirname(path), self.read(path))
                )
                if path in seen or path not in self.files:
                    raise UnresolvedDependency("invalid browser symlink")
                yield path
            return
        text = without_comments(source)
        for name in module_names(text):
            yield from self.resolve(path, name)
        if config:
            yield from self.config_paths(path, text)

    def reachable(self, candidates):
        # A module first reached from a spec may later supply config values.
        # Track both visits so discovery order cannot hide configuration.
        frontier = {
            (p, bool(PLAYWRIGHT_CONFIG.fullmatch(p)))
            for p in self.files
            if browser_root(p)
        }
        seen = set()
        found = set()
        while frontier:
            seen.update(frontier)
            found.update(p for p, _ in frontier if p in candidates)
            if candidates <= found:
                break
            sources = sorted(
                (p, config)
                for p, config in frontier
                if SCRIPT.search(p) or self.files[p][0] == "120000"
            )
            texts = self.pool.map(self.read, (p for p, _ in sources))
            frontier = {
                (dep, config)
                for (path, config), text in zip(sources, texts, strict=True)
                for dep in self.dependencies(path, text, config)
                if (dep, config) not in seen
            }
            if self.dynamic_storage:
                found.update(p for p in candidates if p.endswith(".json"))
        return found


def browser_dependencies(repo, commits, candidates):
    found = set()
    with ThreadPoolExecutor(max_workers=12) as pool:
        for commit in commits:
            if found == candidates:
                break
            try:
                found.update(
                    BrowserGraph(repo, commit, pool).reachable(candidates - found)
                )
            except UnresolvedDependency as exc:
                print(f"Browser dependencies require review: {exc}", file=sys.stderr)
                return candidates
    return found


def test_review_paths(files, repo, base=None, head=None, already_critical=()):
    paths = test_helper_changes(files, repo, already_critical)
    for file in files:
        path, status = file["filename"], file["status"]
        old = file.get("previous_filename", path)
        if not (test_path(path) or test_path(old)):
            continue
        if status in {"removed", "renamed"} or old != path or is_test_support(path):
            paths.update({old, path})
            continue
        patch = patch_lines(file) if file.get("patch") and status != "changed" else None
        if not patch or not patch[2]:
            paths.add(path)
            continue
        _, removed, hunks = patch
        config = PLAYWRIGHT_CONFIG.fullmatch(path)
        fixture = BROWSER_FIXTURE.fullmatch(path)
        if config:
            if (
                not file.get("sha")
                or any(weakened_hunk(hunk, config) for _, hunk in hunks)
                or not retries_in_code(repo, file, hunks)
            ):
                paths.add(path)
        elif removed:
            paths.add(path)
        elif SCRIPT.search(path) or fixture:
            if javascript_requires_review(file, repo, hunks, fixture):
                paths.add(path)
        elif any(weakened_hunk(hunk, config) for _, hunk in hunks):
            paths.add(path)
        elif path.endswith(".py") and python_skips_changed(repo, file, hunks):
            paths.add(path)
    if base is not None or head is not None:
        candidates = {
            path
            for file in files
            for path in (file["filename"], file.get("previous_filename"))
            if path
            and path.endswith(MODULE_EXTENSIONS)
            and not is_package_manifest(path)
            and not test_path(path)
            and path not in paths
            and path not in already_critical
        }
        if candidates:
            paths.update(browser_dependencies(repo, (base, head), candidates))
    return paths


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


def git_cache(limit):
    """Cache immutable reads only. Keep the reader alive to prevent id reuse."""

    def decorate(read):
        lock = Lock()
        cache = {}

        @wraps(read)
        def cached(repo, sha):
            reader = github
            key = (id(reader), repo, sha)
            with lock:
                if key in cache:
                    return cache[key][1]
            result = read(reader, repo, sha)
            with lock:
                if len(cache) >= limit:
                    cache.pop(next(iter(cache)))
                cache[key] = reader, result
            return result

        return cached

    return decorate


@git_cache(512)
def blob_text(reader, repo, sha):
    blob = reader(f"{repo}/git/blobs/{sha}")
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
    after = normalize_lines(content).split("\n")
    before = []
    end = 0
    # The PR patch uses the merge base, which can differ from the event's base commit.
    for start, hunk in hunks:
        new = [line[1:] for line in hunk if line.startswith((" ", "+"))]
        if start < end or start > len(after) or after[start : start + len(new)] != new:
            return None
        before.extend(after[end:start])
        before.extend(line[1:] for line in hunk if line.startswith((" ", "-")))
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


def without_retry_values(line):
    """A line with each integer retry count masked; every other character is kept.

    Whitespace is compared exactly, so a change inside a Playwright regex or
    string beside a retry count still needs a verdict. A `retries:` after a
    quote, slash or backtick may sit inside a string, regex or comment, so it is
    never masked and any change to it needs a verdict.
    """
    parts, position = [], 0
    for match in RETRIES.finditer(line):
        if match.start() < position or re.search(r"[\"'`/]", line[: match.start()]):
            continue
        value = expression(line, match.end())
        if not COUNT.fullmatch(value):
            continue
        start = line.find(value, match.end())
        parts.append(line[position:start] + "<retries>")
        position = start + len(value)
    parts.append(line[position:])
    return "".join(parts)


def js_code(source):
    """Mark each character of JavaScript source that is plain code.

    Comments, strings, regexes and whole template literals (their `${}`
    substitutions included) are not code, so a value inside a multiline
    template or block comment never reads as configuration. A `)` closing an
    if, while, for or with header lets a `/` open a regex; after `}`, `++` or
    `--`, or after a line break following a token a `/` would divide (automatic
    semicolon insertion), a `/` may be a division or a regex, so nothing from
    it on is code. Source with a line terminator other than `\n` returns None
    (fail closed); callers read `\r\n` as `\n` first.
    """
    if JS_ODD_BREAKS.search(source):
        return None
    code, n = bytearray(len(source)), len(source)
    templates, previous, parens, i = [], "", [], 0
    # The token before the name in `previous`, so `for await (` opens a header.
    before_word = ""
    # Whether a line break came after the token in `previous`.
    newline = False
    # Where the name in `previous` ends, and whether a `.` came before it (a
    # member name such as `x.return` is not a keyword).
    word_end, dotted = -1, False
    while i < n:
        char = source[i]
        if char == "`" or (char == "}" and templates and templates[-1] == 0):
            if char == "}":
                templates.pop()
            i += 1
            previous = "`"
            while i < n:
                if source[i] == "\\":
                    i += 2
                elif source[i] == "`":
                    i += 1
                    break
                elif source.startswith("${", i):
                    templates.append(0)
                    i += 2
                    previous = "{"
                    break
                else:
                    i += 1
            newline = False
        elif source.startswith("//", i):
            end = source.find("\n", i)
            i = n if end < 0 else end
        elif source.startswith("/*", i):
            end = source.find("*/", i + 2)
            newline = newline or "\n" in source[i : n if end < 0 else end]
            i = n if end < 0 else end + 2
        elif char == "/" and previous in JS_AMBIGUOUS_BEFORE:
            return code
        elif char in "'\"" or (
            char == "/"
            and (
                not previous
                or previous in JS_REGEX_BEFORE
                or previous == JS_HEADER_CLOSE
                or (previous in JS_REGEX_KEYWORDS and not dotted)
            )
        ):
            i = JS_QUOTED[char].match(source, i).end()
            previous = JS_REGEX_END if char == "/" else char
            newline = False
        elif char == "/" and newline:
            return code  # a line break may end the statement before a regex
        elif char == "." and source.startswith("...", i):
            if not templates:
                code[i : i + 3] = b"\x01\x01\x01"
            previous, newline = "...", False
            i += 3
        elif char in "+-" and source.startswith(char, i + 1):
            if not templates:
                code[i] = code[i + 1] = 1
            previous, newline = char * 2, False
            i += 2
        else:
            if templates and char in "{}":
                templates[-1] += 1 if char == "{" else -1
            elif not templates:
                code[i] = 1
            if char.isalnum() or char in "_$":
                if word_end == i:
                    previous += char
                else:
                    before_word = previous
                    # A member (`.name`) or private (`#name`) identifier is
                    # never a keyword.
                    dotted, previous = previous in (".", "#"), char
                word_end = i + 1
            elif char == "(":
                parens.append(
                    not dotted
                    and (
                        previous in JS_HEADER_KEYWORDS
                        or (previous == "await" and before_word == "for")
                    )
                )
                previous = char
            elif char == ")":
                header = parens.pop() if parens else False
                previous = JS_HEADER_CLOSE if header else char
            elif not char.isspace():
                previous = char
            if char == "\n":
                newline = True
            elif not char.isspace():
                newline = False
            i += 1
    return code


def changed_rows(hunks):
    """The before and after row of each changed line, blank lines included."""
    before, after, shift = [], [], 0
    for start, hunk in hunks:
        old, new = start + shift, start
        for line in hunk:
            if line.startswith(" "):
                old, new = old + 1, new + 1
            elif line.startswith("-"):
                before.append(old)
                old += 1
            elif line.startswith("+"):
                after.append(new)
                new += 1
        shift = old - new
    return before, after


def retries_in_code(repo, file, hunks):
    """Whether each changed line starts in plain code with every retry count in code.

    The patch alone cannot show whether a line sits inside a template literal or
    block comment opened earlier, so both whole files are read; the retry
    exemption fails closed when they cannot be rebuilt or when either file has
    a backtick or a backslash-newline (a continued string) before or on a
    changed line.
    """
    reconstructed = reconstruct_before_after(repo, file, hunks)
    if reconstructed is None:
        return False
    for text, rows in zip(reconstructed, changed_rows(hunks)):
        # `\r\n` reads as `\n` (a `\\\r\n` continues a string like `\\\n`);
        # any other line terminator leaves no code (fail closed).
        text = text.replace("\r\n", "\n")
        code = js_code(text)
        if code is None:
            return False
        lines, offsets, at = text.split("\n"), [], 0
        for line in lines:
            offsets.append(at)
            at += len(line) + 1
        for row in rows:
            if row >= len(lines) or (row and not code[offsets[row] - 1]):
                return False
            # Any backtick before or on a changed line may open a template, and
            # any backslash-newline may continue a string, that a regex or
            # division guess misreads, so the exemption fails closed.
            upto = text[: offsets[row] + len(lines[row]) + 1]
            if "`" in upto or CONTINUED_LINE.search(upto):
                return False
            if any(
                not code[offsets[row] + match.start()]
                for match in RETRIES.finditer(lines[row])
            ):
                return False
    return True


def retry_only_pairs(hunk):
    """Pair each removed line with its added line when only retry values differ.

    Returns None when any changed line differs in anything but a retry value,
    or when the removed and added lines do not pair up in order.
    """
    removed = [line[1:] for line in hunk if line.startswith("-")]
    added = [line[1:] for line in hunk if line.startswith("+")]
    if not removed or len(removed) != len(added):
        return None
    for before, after in zip(removed, added):
        if not RETRIES.search(before) or without_retry_values(
            before
        ) != without_retry_values(after):
            return None
        if not any(
            COUNT.fullmatch(old) and COUNT.fullmatch(new) and int(new) < int(old)
            for old, new in zip(retry_values(before), retry_values(after))
        ):
            return None
    return list(zip(removed, added))


def timeouts(lines, config):
    return sorted(
        int(number.replace("_", ""))
        for line in lines
        for name, number in TIMEOUT.findall(line)
        if config
        or name.startswith(("test", "t."))
        or re.search(r"\b(?:test|it)\(", line)
    )


def weakened_hunk(hunk, config):
    old = "\n".join(line[1:] for line in hunk if line.startswith((" ", "-")))
    new_lines = [line for line in hunk if line.startswith((" ", "+"))]
    new = "\n".join(line[1:] for line in new_lines)
    previous = Counter(marker for marker, _ in disabled(old))
    current = Counter(marker for marker, _ in disabled(new))
    if current - previous or retries_increased(old, new):
        return True
    # A Playwright configuration chooses, splits and focuses the browser plan through
    # multiline values, referenced lists and project members, so every changed line
    # needs a verdict unless the pair differs only in a retry count, which
    # retries_increased has already shown did not rise.
    if config and retry_only_pairs(hunk) is None:
        return True
    removed = timeouts((line[1:] for line in hunk if line.startswith("-")), config)
    added = timeouts((line[1:] for line in hunk if line.startswith("+")), config)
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


@git_cache(32)
def commit_root(reader, repo, commit):
    commit_sha(commit)
    revision = reader(f"{repo}/git/commits/{commit}")
    if revision["sha"] != commit:
        raise ValueError(f"Could not identify commit {commit}")
    return commit_sha(revision["tree"]["sha"])


@git_cache(8)
def tree_entries(reader, repo, tree):
    response = reader(f"{repo}/git/trees/{tree}?recursive=1")
    if response["sha"] != tree or response["truncated"] is not False:
        raise ValueError(f"Could not read the complete tree at {tree}")
    return response["tree"]


def commit_tree(repo, commit):
    return tree_entries(repo, commit_root(repo, commit))


def critical_entries(repo, commit, paths):
    return {
        item["path"]: (item["mode"], commit_sha(item["sha"]))
        for item in commit_tree(repo, commit)
        if item["type"] != "tree" and item["path"] in paths
    }


def check(event_name, event, repository, ref, candidate, base):
    repo = f"repos/{repository}"
    number, head, branch = event_pr(
        event_name, event, repository, ref, commit_sha(candidate), commit_sha(base)
    )
    reviewer_ids, patterns = load_policy(repo, base)
    paths, files, live_base = changed_files(
        f"{repo}/pulls/{number}", number, head, branch
    )
    critical = {
        path for path in paths if any(pattern.fullmatch(path) for pattern in patterns)
    }
    manifest_paths = package_manifest_review_paths(files, repo, live_base, head)
    if manifest_paths:
        print(
            "Package manifest changes requiring independent review:",
            ", ".join(sorted(manifest_paths)),
            flush=True,
        )
        critical.update(manifest_paths)
    test_paths = test_review_paths(
        files, repo, base=live_base, head=head, already_critical=critical
    )
    if test_paths:
        print(
            "Test changes requiring independent review:",
            ", ".join(sorted(test_paths)),
            flush=True,
        )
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
