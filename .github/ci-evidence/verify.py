"""Verify a CI run against the protected plan (engineering standard r63).

ci-gate downloads this file from the PR base, never from the candidate, and
evaluates the run under the base plan (.github/ci-evidence/plan.json). Every
base-plan failure blocks. A PR that changes the plan is also evaluated under
its own plan; those failures block too, and the plan differences are listed
for the critical-path review, which every plan path requires. Only the PR that
installs the verifier on BOOTSTRAP_BASE runs the candidate copy.

Commands:
  report REPO EXIT     validate one compliance report on stdin and preserve its exit
  shadow               verify native evidence in the read-only candidate job
  gate                 gather evidence from the GitHub API and evaluate it
  evaluate             read one evidence object on stdin, print a JSON report
  evaluate-batch       read {"bases": {name: evidence}, "cases": [{"base",
                       "set": [[path, value]], "delete": [path]}]} on stdin,
                       apply each case's changes to a copy of its base and
                       print one report per case
  owners               read {"policy", "tracked", "unitFiles", "config"} on
                       stdin and print each owned test file's owners
  selection            read {"policy", "needs", "tested", "base",
                       "baseSelectorBlob"} on stdin and print selection errors

Exit status: 0 pass, 1 plan failure, 2 invalid or unreadable evidence.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from statistics import median
import functools
import hashlib
import io
import zipfile
import json
import math
import os
import re
import shlex
import subprocess
import sys
import time


BUDGET_PATH = ".github/ci-evidence/budgets.json"
CONFIRMATION = "unit-confirmation"
HARD_CEILING = 30
POLICY_PATH = ".github/ci-evidence/plan.json"
VERIFIER_PATH = ".github/ci-evidence/verify.py"
CRITICAL_PATHS = ".github/critical-paths.json"
# The only base without a verifier that may install one (live main before this PR).
BOOTSTRAP_BASE = "4a24e11fdef46d3fe6b152e0c2a91dd132993045"
MAIN_REF = "refs/heads/main"
SHA = re.compile(r"[0-9a-f]{40}")
SHA_LINES = re.compile(r"(?:[0-9a-f]{40}\n)*[0-9a-f]{40}")
UNIT_FILES = re.compile(r"export const unitFiles = (\[[\s\S]*?\]);")
QUOTED = re.compile(r"""["']([^"']+)["']""")
JOB_MODES = {"always", "never"}
RECORD_KEYS = {
    "schema",
    "base",
    "head",
    "full",
    "checks",
    "lanes",
    "reason",
    "selector",
}
INHERITED = {"success", "skipped"}
# A unit test's hang timeout must fire before the six-minute unit job limit, so
# a hang fails with the responsible test rather than the cancelled job.
UNIT_TEST_TIMEOUT_MAX_MS = 5 * 60_000
# Tier 3 targets 20 minutes end to end. A job limit beyond an hour is unbounded
# for this pipeline, as is GitHub's 360-minute default for a missing one.
JOB_TIMEOUT_MAX_MINUTES = 60
JOB_KEY = re.compile(r"  ([A-Za-z_][\w-]*):[ \t]*(?:#.*)?")
JOB_FIELD = re.compile(r"    ([\w-]+):(?:[ \t]+(.*?))?[ \t]*(?:[ \t]#.*)?")
LITERAL_MINUTES = re.compile(r"(?:&[\w-]+[ \t]+)?([1-9][0-9]*)")


class EvidenceError(Exception):
    """Evidence is missing, malformed or unreadable."""


@functools.lru_cache(maxsize=None)
def glob_regex(pattern):
    """Translate the repo's path globs (**, *, ?) like Node's matchesGlob."""
    out, i = [], 0
    while i < len(pattern):
        if pattern.startswith("/**", i) and i + 3 == len(pattern):
            out.append("(?:/.*)?")
            i += 3
        elif pattern.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
        elif pattern.startswith("**", i):
            out.append(".*")
            i += 2
        elif pattern[i] == "*":
            out.append("[^/]*")
            i += 1
        elif pattern[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(pattern[i]))
            i += 1
    return re.compile("".join(out) + r"\Z")


@functools.lru_cache(maxsize=None)
def any_glob(patterns):
    return re.compile("|".join(f"(?:{glob_regex(p).pattern})" for p in patterns))


def matches(path, patterns):
    patterns = tuple(patterns)
    if not patterns or not any_glob(patterns).match(path):
        return []
    return [pattern for pattern in patterns if glob_regex(pattern).match(path)]


def is_sha(value):
    return isinstance(value, str) and SHA.fullmatch(value) is not None


def strings(value):
    return isinstance(value, list) and all(
        isinstance(item, str) and item for item in value
    )


def lanes_of(policy):
    return [name for name in policy["selection"]["outputs"] if name != "checks"]


def selector_lanes(policy):
    """Every lane the selector records, including lanes no job output consumes."""
    return policy["selection"]["lanes"]


JS_SOURCE = re.compile(r"\.[cm]?[jt]sx?\Z")
JS_SPECIAL = re.compile(r"[/'\"`]")
JS_SPECIAL_OR_BRACE = re.compile(r"[/'\"`{}]")
# Tokens after which a `/` opens a regular expression: operators, a division
# `/` and a spread `...`. A regex literal itself reads as REGEX_END. `!` is
# not one: after a TypeScript non-null assertion (`x!`) a `/` divides.
REGEX_BEFORE = set("(,=:[&|?{;+-*%<>~^/") | {"..."}
REGEX_END = "/regex"
# Keywords after which a `/` opens a regular expression, not a division.
REGEX_KEYWORDS = frozenset(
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
HEADER_KEYWORDS = frozenset({"if", "while", "for", "with"})
# The token a `)` closing such a header reads as.
HEADER_CLOSE = ")header"
# After `}` (a block or an object literal), `++` or `--` (postfix or prefix),
# `!` (logical not or a TypeScript non-null assertion) and the contextual
# keywords `of`, `await` and `yield` (also plain names), a `/` may be a
# division or a regex; the scan cannot tell, so code with one fails closed.
AMBIGUOUS_BEFORE = frozenset({"}", "++", "--", "!", "of", "await", "yield"})
# Line terminators other than `\n` (a lone `\r`, U+2028, U+2029) end a `//`
# comment or a string where this scan does not, so source with one fails
# closed; a `\r\n` pair reads as `\n`.
JS_ODD_BREAKS = re.compile("\r|\u2028|\u2029")
JS_TOKEN = re.compile(r"[\w$]+|\+\+|--|\.\.\.|\S")
# One literal from its opening character: an escape skips the next character,
# a newline ends an unterminated string or regex, and `/` inside a regex
# character class does not close it. Templates are parsed by template_end.
JS_LITERALS = {
    "'": re.compile(r"'(?:[^'\\\n]+|\\[\s\S]|\\\Z)*'?"),
    '"': re.compile(r'"(?:[^"\\\n]+|\\[\s\S]|\\\Z)*"?'),
    "/": re.compile(
        r"/(?:[^/\\\n\[]+|\\[\s\S]|\\\Z|\[(?:[^\]\\\n]+|\\[\s\S]|\\\Z)*\]?)*/?"
    ),
}


def js_name_char(char):
    return char.isalnum() or char in "_$"


def last_token(plain, previous, parens):
    """The last token of plain code, given the token before it.

    A trailing name is returned whole, so a keyword such as `return` is told
    from other names; a member name after `.` or a private name after `#`
    (`this.#return`) reads as an ordinary name.
    `++` and `--` are tokens of their own. `parens` holds, for each open `(`,
    whether a statement keyword (if, while, for, with) opened it; the `)`
    closing such a header reads as HEADER_CLOSE. In `for await (`, the
    `await` keeps the `for` header open.
    """
    for token in JS_TOKEN.findall(plain):
        if token == "(":
            parens.append(previous in HEADER_KEYWORDS)
        elif token == ")":
            token = HEADER_CLOSE if parens and parens.pop() else ")"
        elif token == "await" and previous == "for":
            token = "for"
        elif js_name_char(token[0]) and previous in (".", "#"):
            token = "x"  # a member or private (#name) identifier
        previous = token
    return previous


def slash_kind(previous, newline=False):
    """Whether a `/` after the token `previous` is a regex, a division or unknown.

    A line break between `previous` and a `/` that would otherwise divide may
    end the statement (automatic semicolon insertion), so the `/` may open a
    regex; the scan cannot tell, so it reads as ambiguous (fail closed).
    """
    if previous in AMBIGUOUS_BEFORE:
        return "ambiguous"
    if (
        not previous
        or previous in REGEX_BEFORE
        or previous in REGEX_KEYWORDS
        or previous == HEADER_CLOSE
    ):
        return "regex"
    return "ambiguous" if newline else "division"


def ends_line(plain, newline):
    """Whether a line break follows the last token of `plain` (or, when it has
    no token, came before it)."""
    stripped = plain.rstrip()
    if not stripped:
        return newline or "\n" in plain
    return "\n" in plain[len(stripped) :]


def template_end(source, i):
    """The end of the template literal opening at source[i], nesting included.

    A stack holds each open template (None) and each open `${...}`
    substitution (its brace depth). A substitution is code with its own
    strings, comments, regexes and nested templates, so a backtick inside a
    substituted string never closes the template. An unterminated template
    runs to the end of the source. Returns the end and whether a `/` inside a
    substitution was ambiguous.
    """
    n, i, stack, previous = len(source), i + 1, [None], ""
    parens, ambiguous, newline = [], False, False
    while i < n:
        if stack[-1] is None:
            char = source[i]
            if char == "\\":
                i += 2
            elif char == "`":
                i += 1
                stack.pop()
                if not stack:
                    return i, ambiguous
                previous, newline = "`", False
            elif source.startswith("${", i):
                stack.append(0)
                previous, newline = "{", False
                i += 2
            else:
                i += 1
            continue
        hit = JS_SPECIAL_OR_BRACE.search(source, i)
        if hit is None:
            return n, ambiguous
        at = hit.start()
        newline = ends_line(source[i:at], newline)
        previous = last_token(source[i:at], previous, parens)
        i, char = at, source[at]
        if source.startswith("//", i):
            end = source.find("\n", i)
            i = n if end < 0 else end
            continue
        if source.startswith("/*", i):
            end = source.find("*/", i + 2)
            newline = newline or "\n" in source[i : n if end < 0 else end]
            i = n if end < 0 else end + 2
            continue
        kind = slash_kind(previous, newline) if char == "/" else None
        ambiguous = ambiguous or kind == "ambiguous"
        newline = False
        if char in "'\"" or kind == "regex":
            i = JS_LITERALS[char].match(source, i).end()
            if kind == "regex":
                previous = REGEX_END
                continue
        elif char == "`":
            stack.append(None)
            i += 1
        elif char == "{":
            stack[-1] += 1
            i += 1
        elif char == "}":
            if stack[-1]:
                stack[-1] -= 1
            else:
                stack.pop()  # back in the template text
            i += 1
        else:
            i += 1  # a division
        previous = char
    return n, ambiguous


# Batch fixtures append different invocations to the same large runner.
# Resume only at an identical opening quote, before scanning that literal.
# Keep one checkpoint, and never reuse a conclusion about the rest of the file.
JS_PREFIX = {}


@functools.lru_cache(maxsize=64)
def scan_js(source):
    """Drop // and /* */ comments, keeping string, template and regex literals.

    Returns the code, the (start, end) span of each literal in it, and whether
    any `/` could be either a division or a regex (the caller fails closed).
    `\r\n` reads as `\n`; any other line terminator fails closed.
    """
    source = source.replace("\r\n", "\n")
    if JS_ODD_BREAKS.search(source):
        return "", (), True
    out, spans, i, n = [], [], 0, len(source)
    size, previous, parens, ambiguous = 0, "", [], False
    newline = False
    checkpoint = len(source) > 128_000
    for prefix, state in JS_PREFIX.items():
        if source.startswith(prefix):
            code, saved_spans, previous, stack, ambiguous, newline = state
            out, spans, parens = [code], list(saved_spans), list(stack)
            size, i, checkpoint = len(code), len(prefix) - 1, False
    while i < n:
        hit = JS_SPECIAL.search(source, i)
        if hit is None:
            out.append(source[i:])
            break
        at = hit.start()
        if at > i:
            plain = source[i:at]
            out.append(plain)
            size += len(plain)
            newline = ends_line(plain, newline)
            previous = last_token(plain, previous, parens)
        i = at
        char = source[i]
        if checkpoint and i > n - 8192 and char in "'\"":
            JS_PREFIX.clear()
            JS_PREFIX[source[: i + 1]] = (
                "".join(out),
                tuple(spans),
                previous,
                tuple(parens),
                ambiguous,
                newline,
            )
            checkpoint = False
        if source.startswith("//", i):
            end = source.find("\n", i)
            i = n if end < 0 else end
            continue
        if source.startswith("/*", i):
            end = source.find("*/", i + 2)
            newline = newline or "\n" in source[i : n if end < 0 else end]
            i = n if end < 0 else end + 2
            out.append(" ")
            size += 1
            continue
        kind = slash_kind(previous, newline) if char == "/" else None
        newline = False
        if kind == "ambiguous":
            ambiguous = True
        if kind in ("division", "ambiguous"):
            # Division (or a `/` read as one), not a regular expression literal.
            out.append(char)
            size += 1
            previous = char
            i += 1
            continue
        if char == "`":
            j, nested = template_end(source, i)
            ambiguous = ambiguous or nested
        else:
            j = JS_LITERALS[char].match(source, i).end()
        out.append(source[i:j])
        spans.append((size, size + j - i))
        size += j - i
        previous = REGEX_END if char == "/" else char
        i = j
    return "".join(out), tuple(spans), ambiguous


def strip_js_comments(source):
    code, _, ambiguous = scan_js(source)
    if ambiguous:
        raise EvidenceError(
            "a `/` after `}`, `++`, `--`, `!`, `of`, `await`, `yield` or a line"
            " break may be a division or a regex, or the source has a lone"
            " carriage return or a U+2028/U+2029 line terminator"
        )
    return code


def strip_hash_comments(source):
    """Drop # comments (line start or after whitespace) from a YAML header."""
    return re.sub(r"(?m)(?:^|(?<=\s))#.*$", "", source)


# Characters after which an unquoted `#` starts a shell comment.
SHELL_WORD_BREAK = frozenset(" \t;&|()<>")


# Shell contexts open across a scan: quotes, a `$(...)` command substitution
# (DQ_SUBST when it opened inside double quotes), a `(` nested in one and a
# `${...}` parameter expansion. Code inside a substitution is shell code.
DQ_SUBST = '$("'
SHELL_CODE = frozenset({"$(", DQ_SUBST, "("})


def scan_shell_line(line, stack, boundary):
    """Drop a shell # comment from one line, given the contexts open at its start.

    `#` starts a comment only in shell code (outside quotes) and at the start
    of a word (after `boundary`, unquoted whitespace or an operator), so a `#`
    inside '...' or "..." is kept and never flips the quote state of later
    lines. A `$(...)` substitution is shell code with its own quotes, also
    inside "...": the kept code closes the double quote before it and reopens
    it after, so every quote in it is flat for the word splitter. Heredoc
    operators are found in the same pass, so a `<<` inside quotes is text.
    Returns the kept code, the contexts still open at the line's end (a
    tuple) and the offset in the kept code of each heredoc operator.

    Forms this scan and the word splitter may read differently return None
    (fail closed): ANSI-C quoting ($'...'), a backtick substitution, a quote,
    backtick, brace or substitution inside `${...}`, an unclosed `${...}`, and
    a comment or `case` inside a `$(...)` substitution.
    """
    stack, out, heredocs = list(stack), [], []
    i, n, dollar = 0, len(line), False
    while i < n:
        char, top = line[i], stack[-1] if stack else None
        code = top is None or top in SHELL_CODE
        boundary = boundary and code
        if top == "'":
            if char == "'":
                stack.pop()
        elif top in ('"', "${"):
            if char == "\\" and top == '"':
                out.append(line[i : i + 2])
                i += 2
                continue
            if line.startswith("$(", i):
                # Inside double quotes (directly or through `${...}`) the
                # substitution's own quotes are flattened out of them.
                quoted = next((c for c in reversed(stack) if c != "${"), None) == '"'
                out.append('"$(' if quoted else "$(")
                stack.append(DQ_SUBST if quoted else "$(")
                i += 2
                continue
            if line.startswith("${", i):
                stack.append("${")
                out.append("${")
                i += 2
                continue
            if char == "`" or (top == "${" and char in "'\"{\\"):
                return None
            if char == ('"' if top == '"' else "}"):
                stack.pop()
        elif char == "\\":
            out.append(line[i : i + 2])
            i += 2
            boundary = dollar = False
            continue
        elif char == "#" and boundary:
            if top is not None:
                return None
            break
        elif char == "`":
            return None
        elif char == "'":
            if dollar:
                return None
            stack.append("'")
        elif char == '"':
            stack.append('"')
        elif char == "{" and dollar:
            stack.append("${")
        elif char == "(" and (dollar or top is not None):
            stack.append("$(" if dollar else "(")
        elif char == ")" and top is not None:
            stack.pop()
            if top == DQ_SUBST:
                out.append(')"')
                i += 1
                boundary = dollar = False
                continue
        elif char == "<" and HEREDOC.match(line, i):
            heredocs.append(sum(map(len, out)))
        elif (
            top is not None and boundary and re.match(r"case(?![^\s;&|()<>])", line[i:])
        ):
            return None
        out.append(char)
        top = stack[-1] if stack else None
        code = top is None or top in SHELL_CODE
        boundary = code and char in SHELL_WORD_BREAK
        dollar = code and char == "$"
        i += 1
    if "${" in stack:
        return None
    return "".join(out), tuple(stack), heredocs


YAML_SOURCE = re.compile(r"\.ya?ml\Z")
YAML_KEY = re.compile(
    r"""(?P<key>[^\s#'"{\[\]}&*!|>%@`,?:-][^:#]*?|"[^"\\]*"|'[^']*')"""
    r"""[ \t]*:(?:[ \t]+(?P<value>.*?))?[ \t]*\Z"""
)
YAML_ANCHOR = re.compile(r"&[^\s,\[\]{}]+[ \t]*")
YAML_ALIAS = re.compile(r"\*([^\s,\[\]{}]+)\Z")
# Any anchor on a line (`&name` at its start or after a space or flow
# indicator); a redefinition drops what an earlier one recorded.
YAML_ANCHOR_NAMES = re.compile(r"(?:\A|(?<=[\s,\[{]))&([^\s,\[\]{}]+)")
# The workflow step whose command computes the candidate selection.
SELECTION_JOB = "changes"
SELECTION_STEP = "selection"
COMMAND_PREFIXES = {
    "!",
    "{",
    "(",
    "if",
    "then",
    "else",
    "elif",
    "do",
    "while",
    "until",
    "exec",
    "command",
    "time",
    "nohup",
    "builtin",
}
# `NAME=`, `NAME+=`, `NAME[i]=` and `NAME[i]+=`.
ASSIGNMENT = re.compile(r"[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=")
ASSIGNED_NAME = re.compile(r"[A-Za-z_]\w*")
# Variables that change which program or code Node runs: an assignment to one
# (in a command prefix, through env, export or declare, or in a workflow env
# map or $GITHUB_ENV) credits nothing. PATH=$PATH keeps the runner's PATH.
RUNTIME_VARIABLE = re.compile(r"(?:NODE_\w*|PATH|LD_\w*|DYLD_\w*)\Z")
KEPT_ASSIGNMENTS = frozenset({"PATH=$PATH"})
# The env options a credited command may carry; any other (-u, -C, -S, ...)
# runs nothing here.
ENV_OPTIONS = frozenset({"-i", "--ignore-environment"})
# Builtins that assign or export variables for later commands.
DECLARE_COMMANDS = frozenset({"export", "declare", "typeset", "readonly", "local"})
SHELL_OPERATORS = {";", "&&", "||", "|", "&", ";;", "(", ")", "|&"}
PIPES = frozenset({"|", "|&"})
# The only Node options a credited command line may carry (an allowlist: any
# other option, including test filters such as --test-only, --test-name-pattern,
# --test-skip-pattern and --test-shard, credits nothing). Value options take
# their value as `--name=value` or as the next word, which is a value, a
# module or a file Node loads, never a script or test it runs.
NODE_VALUE_OPTIONS = {
    "--import",
    "--require",
    "-r",
    "--conditions",
    "-C",
    "--input-type",
    "--test-reporter",
    "--test-reporter-destination",
    "--test-concurrency",
    "--test-timeout",
    "--experimental-test-isolation",
}
NODE_FLAG_OPTIONS = {
    "--test",
    "--experimental-strip-types",
    "--no-warnings",
    "--enable-source-maps",
}
# A heredoc operator (not a <<< here-string); heredoc_delimiter reads its word.
# An odd run of trailing backslashes: the line continues on the next one.
CONTINUED = re.compile(r"(?<!\\)(?:\\\\)*\\\Z")
HEREDOC = re.compile(r"(?<!<)<<(?!<)(-?)[ \t]*")
CHILD_PROCESS = r"""(?P<quote>["'])(?:node:)?child_process(?P=quote)"""
JS_IMPORTS = (
    re.compile(r"\bimport\s*\{([^}]*)\}\s*from\s*" + CHILD_PROCESS),
    re.compile(
        r"\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*"
        + CHILD_PROCESS
        + r"\s*\)"
    ),
)
JS_NAMESPACES = (
    re.compile(r"\bimport\s*\*\s*as\s+([\w$]+)\s+from\s*" + CHILD_PROCESS),
    re.compile(r"\bimport\s+([\w$]+)\s*(?:,\s*\{([^}]*)\})?\s*from\s*" + CHILD_PROCESS),
    re.compile(
        r"\b(?:const|let|var)\s+([\w$]+)\s*=\s*require\s*\(\s*"
        + CHILD_PROCESS
        + r"\s*\)"
    ),
)
JS_NAME_CHAR = re.compile(r"[\w$.]")
STATEMENT_END = re.compile(r"[;\n]")
JS_SPECIFIER = re.compile(r"([\w$]+)(?:\s*(?:as|:)\s*([\w$]+))?")
# The whole `{ ... }` list of an import (`name [as local]`) or a require
# destructuring (`name [: local]`): no defaults, strings or nested patterns.
JS_SPECIFIER_LISTS = (
    re.compile(r"\s*(?:[\w$]+(?:\s+as\s+[\w$]+)?\s*(?:,\s*|\Z))*"),
    re.compile(r"\s*(?:[\w$]+(?:\s*:\s*[\w$]+)?\s*(?:,\s*|\Z))*"),
)
# Child-process calls whose first argument is the program and second its argv.
JS_EXEC = {"execFile", "execFileSync", "spawn", "spawnSync"}
JS_FORK = "fork"
JS_LITERAL = re.compile(r"""\s*(?:"([^"\\\n]*)"|'([^'\\\n]*)'|`([^`\\$]*)`)\s*\Z""")
JS_EXEC_PATH = re.compile(r"\s*process\s*\.\s*execPath\s*\Z")
JS_OPEN = {"(": ")", "[": "]", "{": "}"}
# The token after a name, and a declaration keyword right before one.
JS_FOLLOW = re.compile(r"\s*(\?\.|[^\s]|\Z)")
JS_DECLARES = re.compile(
    r"(?:\bfunction\s*\*?|\b(?:const|let|var|class|async|get|set|static)|\*)\s*\Z"
)


def yaml_scalar(value, body):
    """Decode a scalar value and its continuation lines; None for an alias."""
    if value[:1] in ("|", ">"):
        if re.search(r"[1-9]", value):
            # An explicit indentation indicator sets the indent the common
            # indent below would misread, so the block runs nothing here.
            return ""
        # Strip only the block's common indent; relative indentation is kept,
        # so an indented line never reads as an unindented heredoc delimiter.
        widths = [len(line) - len(line.lstrip(" ")) for line in body if line.strip()]
        base = min(widths, default=0)
        # A whitespace-only line keeps the spaces past the block's indent.
        content = [line[base:] for line in body]
        if value[:1] == ">":
            # Folded: adjacent unindented lines join with a space, and k blank
            # lines between them leave k newlines (k - 1 blank lines). A line
            # break next to a more-indented line is kept.
            folded, previous, blanks = "", None, 0
            for line in content:
                if not line:
                    blanks += 1
                    continue
                if previous is None:
                    folded += "\n" * blanks
                elif previous[0].isspace() or line[0].isspace():
                    folded += "\n" * (blanks + 1)
                else:
                    folded += "\n" * blanks if blanks else " "
                folded += line
                previous, blanks = line, 0
            return folded + "\n" * blanks
        return "\n".join(content)
    if value[:1] in ("'", '"'):
        # A quoted scalar spanning lines folds blank lines into newlines, which
        # this parser does not model: it runs nothing (fail closed).
        if any(line.strip() for line in body):
            return ""
        return quoted_scalar(value)
    # A plain scalar ends at a ` #` comment; a comment on a continuation line
    # (or a value that is only a comment) leaves the scalar unreadable here.
    if value[:1] == "#" or any(PLAIN_COMMENT.search(line.strip()) for line in body):
        return ""
    value = PLAIN_COMMENT.sub("", value)
    return " ".join([value] + [line.strip() for line in body]).strip()


# A # comment in a plain scalar: at its start or after a space or tab.
PLAIN_COMMENT = re.compile(r"(?:\A|[ \t]+)#.*", re.DOTALL)
# Mappings, by path, whose every line this parser must read: the workflow
# root, `jobs`, defaults and env; a job's root, defaults, env, steps and
# container; a step's root and env. A line there that is not a plain key (a
# tag, an escaped or explicit `?` key, a flow collection, an alias), a `<<`
# merge and an env variable that changes what Node runs (RUNTIME_VARIABLE)
# make every step in that scope run nothing (fail closed).
WORKFLOW_SCOPES = ((), ("jobs",), ("defaults",), ("defaults", "run"), ("env",))
JOB_SCOPES = (
    (),
    ("defaults",),
    ("defaults", "run"),
    ("env",),
    ("steps",),
    ("container",),
    ("container", "env"),
)
STEP_SCOPES = ((), ("env",))


def safe_env(value, mappings):
    """Whether an `env:` value is a block mapping (read line by line) or an
    alias of an anchored block mapping that sets no runtime variable, has no
    `<<` merge and no line this parser cannot read."""
    if not value or value.startswith("#"):
        return True
    alias = YAML_ALIAS.match(PLAIN_COMMENT.sub("", value))
    keys = mappings.get(alias.group(1)) if alias else None
    return keys is not None and not any(
        key in ("<<", "?") or RUNTIME_VARIABLE.match(key) for key in keys
    )


def yaml_scope(stack):
    """The scope whose steps a line under `stack` can change, else None.

    Returns ("workflow", None), ("job", name) or ("step", fields).
    """
    path = tuple(entry[1] for entry in stack)
    if stack and stack[0][0] != 0:
        return None
    if path in WORKFLOW_SCOPES:
        return ("workflow", None)
    if path[:1] != ("jobs",):
        return None
    if path[2:] in JOB_SCOPES:
        return ("job", path[1])
    if len(stack) >= 4 and path[2:4] == ("steps", "-") and path[4:] in STEP_SCOPES:
        return ("step", stack[3][2])
    return None


# What may follow a quoted scalar's closing quote: spaces and a # comment.
YAML_QUOTED_TAIL = re.compile(r"(?:[ \t]+#.*)?[ \t]*\Z", re.DOTALL)


def quoted_scalar(text):
    """Decode a single- or double-quoted scalar up to its real closing quote.

    Only spaces and a # comment may follow the closing quote. An unterminated
    scalar, any other trailing text or a double-quoted escape (not decoded
    here) runs nothing ("", fail closed).
    """
    quote, out, i = text[0], [], 1
    while i < len(text):
        char = text[i]
        if quote == '"' and char == "\\":
            return ""
        if char == quote:
            if quote == "'" and text.startswith("''", i):
                out.append("'")
                i += 2
                continue
            if not YAML_QUOTED_TAIL.match(text, i + 1):
                return ""
            return "".join(out)
        out.append(char)
        i += 1
    return ""


@functools.lru_cache(maxsize=64)
def workflow_steps(source):
    """Each `jobs.<id>.steps[*]` mapping's scalar fields, parsed by indentation.

    Only these `run:` fields run; a `run` key under env, with, defaults or any
    other mapping is data. Scalar aliases resolve to the anchored value; an
    aliased or merged step is read where it is defined, so one defined outside
    a job's steps runs nothing here (fail closed). A step without its own
    `shell` takes its job's, then the workflow's `defaults.run.shell`; a shell
    alias that does not resolve reads as an unknown shell.
    """
    lines = source.split("\n")
    stack, steps, anchors, shells, unknown = [], [], {}, {}, set()
    poisoned, forced, mappings = set(), [], {}

    def poison(scope):
        if scope is None:
            return
        if scope[0] == "step":
            forced.append(scope[1])
        else:
            poisoned.add(scope[1])

    i = 0
    while i < len(lines):
        text = lines[i].rstrip()
        i += 1
        stripped = text.lstrip(" ")
        if not stripped or stripped.startswith("#") or stripped in ("---", "..."):
            continue
        indent = len(text) - len(stripped)
        item = stripped == "-" or stripped.startswith("- ")
        while stack and (
            stack[-1][0] > indent
            or (stack[-1][0] == indent and (not item or stack[-1][1] == "-"))
        ):
            stack.pop()
        # A redefined anchor (on a key, a sequence item, a flow node or a tag)
        # replaces the earlier one: drop what that one recorded, so an alias
        # resolves only to what this parser records below, else to nothing.
        for name in YAML_ANCHOR_NAMES.findall(stripped):
            mappings.pop(name, None)
            anchors.pop(name, None)
        while stripped == "-" or stripped.startswith("- "):
            path = [entry[1] for entry in stack]
            fields = {}
            if (
                len(path) == 3
                and path[0] == "jobs"
                and stack[0][0] == 0
                and path[2] == "steps"
            ):
                steps.append((path[1], fields))
            stack.append((indent, "-", fields))
            rest = stripped[1:].lstrip(" ")
            indent += len(stripped) - len(rest)
            stripped = YAML_ANCHOR.sub("", rest, count=1) if rest[:1] == "&" else rest
        match = YAML_KEY.match(stripped) if stripped else None
        # The keys of an anchored block mapping, so an aliased env is read.
        keys = stack[-1][2] if stack and isinstance(stack[-1][2], set) else None
        if not match:
            if stripped:
                poison(yaml_scope(stack))
                if keys is not None:
                    keys.add("?")
            continue
        key = match.group("key")
        if key[:1] in ("'", '"'):
            key = key[1:-1]
        if keys is not None:
            keys.add(key)
        value = match.group("value") or ""
        anchor = YAML_ANCHOR.match(value)
        if anchor:
            value = value[anchor.end() :]
        if value.startswith("#"):
            value = ""  # a comment-only value: a block (or nothing) follows
        scope = yaml_scope(stack)
        path = [entry[1] for entry in stack]
        if (
            scope is not None
            and (
                key == "<<"
                or (stack and stack[-1][1] == "env" and RUNTIME_VARIABLE.match(key))
                or (key == "env" and not safe_env(value, mappings))
                # A working directory resolves relative scripts elsewhere.
                or (
                    key == "working-directory"
                    and (path[-2:] == ["defaults", "run"] or scope[0] == "step")
                    and path[-1:] != ["env"]
                )
            )
        ):
            poison(scope)
        if value[:1] in ("|", ">"):
            value = strip_hash_comments(value).strip()
        body, scalar = [], ""
        if value:
            while i < len(lines) and (
                not lines[i].strip()
                or len(lines[i]) - len(lines[i].lstrip(" ")) > indent
            ):
                body.append(lines[i])
                i += 1
            # An anchor inside the value's continuation lines (a flow node)
            # may redefine one; it resolves to nothing here (fail closed).
            nested = {n for line in body for n in YAML_ANCHOR_NAMES.findall(line)}
            for name in nested:
                mappings.pop(name, None)
                anchors.pop(name, None)
            alias = YAML_ALIAS.match(value.strip())
            if alias:
                scalar = anchors.get(alias.group(1))
            else:
                scalar = yaml_scalar(value, body)
                name = anchor.group(0).strip()[1:] if anchor else None
                if name and name not in nested:
                    anchors[name] = scalar
        # A workflow or job `defaults` or `defaults.run` given inline (a flow
        # mapping, an alias, a tag) or through a `<<` merge key, and a merged
        # workflow or job, may set a shell this parser does not read: it reads
        # as an unknown shell (""), never as the default bash.
        path = [entry[1] for entry in stack]
        if not stack or stack[0][0] == 0:
            inline = bool(value) and not value.startswith("#")
            scopes = [(None, [])]
            if len(path) >= 2 and path[0] == "jobs":
                scopes.append((path[1], path[:2]))
            for name, prefix in scopes:
                rest = path[len(prefix) :]
                if (
                    (not rest and (key == "<<" or (key == "defaults" and inline)))
                    or (
                        rest == ["defaults"]
                        and (key == "<<" or (key == "run" and inline))
                    )
                    or (rest == ["defaults", "run"] and key == "<<")
                ):
                    unknown.add(name)
        # A `shell:` whose value starts on the next line reads as an unknown
        # shell (""), never as the default bash.
        if value or key == "shell":
            if key == "shell" and not isinstance(scalar, str):
                scalar = ""
            path = [entry[1] for entry in stack]
            if key == "shell" and stack and stack[0][0] == 0:
                if path == ["defaults", "run"]:
                    shells[None] = scalar
                elif len(path) == 4 and [path[0], path[2]] == ["jobs", "defaults"]:
                    if path[3] == "run":
                        shells[path[1]] = scalar
            parent = stack[-1] if stack else None
            if (
                parent
                and parent[1] == "-"
                and len(stack) == 4
                and stack[0][1] == "jobs"
                and stack[0][0] == 0
                and stack[2][1] == "steps"
                and isinstance(scalar, str)
            ):
                parent[2][key] = scalar
        keys = None
        if anchor and not value:
            keys = mappings[anchor.group(0).strip()[1:]] = set()
        stack.append((indent, key, keys))
    for scope in unknown:
        shells[scope] = ""
    for job, fields in steps:
        if "shell" not in fields and (job in shells or None in shells):
            fields["shell"] = shells.get(job, shells.get(None))
        run = fields.get("run")
        # A step writing a runtime variable to $GITHUB_ENV or $GITHUB_PATH
        # changes what Node runs in every later step of its job.
        if isinstance(run, str) and GITHUB_ENV_WRITE.search(run):
            if runtime_environment(run):
                poisoned.add(job)
    for job, fields in steps:
        if None in poisoned or job in poisoned or any(f is fields for f in forced):
            fields["shell"] = ""
    return tuple((job, dict(fields)) for job, fields in steps)


def posix_step(fields):
    """Whether a step's `run:` is shell code: no shell set, bash or sh."""
    shell = fields.get("shell")
    return shell is None or shell.strip() in ("bash", "sh")


def heredoc_delimiter(line, i):
    """The delimiter of the heredoc word starting at line[i], quotes removed.

    The whole POSIX word counts, so E'OF', E\\OF and ''EOF all read as EOF. An
    empty or unterminated word, a `$` (ANSI-C quoting or an expansion) or a
    backslash inside double quotes returns None (fail closed).
    """
    word, n = [], len(line)
    while i < n and line[i] not in SHELL_WORD_BREAK:
        char = line[i]
        if char in "'\"":
            end = line.find(char, i + 1)
            if end < 0 or (char == '"' and "\\" in line[i + 1 : end]):
                return None
            word.append(line[i + 1 : end])
            i = end + 1
        elif char in "$`":
            return None
        elif char == "\\":
            if i + 1 >= n:
                return None
            word.append(line[i + 1])
            i += 2
        else:
            word.append(char)
            i += 1
    return "".join(word) or None


def without_heredocs(script):
    """Join continued lines, drop # comments and drop each heredoc body.

    A heredoc body is data for a command, never a command. Its delimiter is
    matched against the raw body lines, before any comment stripping or
    backslash-newline joining, so a `#` line or a continued line in the body
    never ends it early. Comments are dropped (outside quotes, which may span
    lines) and continuations joined only on command lines. A continued line
    that also opens a heredoc, or a heredoc word that cannot be read, runs
    nothing (None), and so does an unterminated heredoc (fail closed).
    """
    kept, pending, line, stack, heredocs = [], [], "", (), []
    for raw in script.split("\n"):
        if pending:
            strip_tabs, delimiter = pending[0]
            if (raw.lstrip("\t") if strip_tabs else raw) == delimiter:
                pending.pop(0)
            continue
        boundary = not line or line[-1] in SHELL_WORD_BREAK
        scanned = scan_shell_line(raw, stack, boundary)
        if scanned is None:
            return None
        code, stack, found = scanned
        heredocs += [len(line) + at for at in found]
        line += code
        continued = CONTINUED.search(line)
        if continued and heredocs:
            return None
        if continued:
            line = line[:-1]  # a backslash-newline joins the next line
            continue
        if heredocs and stack and stack[-1] not in SHELL_CODE:
            return None  # a heredoc opened on a line whose quote stays open
        kept.append(line)
        for at in heredocs:
            match = HEREDOC.match(line, at)
            delimiter = heredoc_delimiter(line, match.end())
            if delimiter is None:
                return None
            pending.append((match.group(1) == "-", delimiter))
        line, heredocs = "", []
    if stack or pending:
        return None  # a quote, substitution or heredoc never closes
    kept.append(line)
    return "\n".join(kept)


def command_lines(code):
    """Turn each newline outside quotes into a `;` word; one in quotes stays put."""
    out, quote, i = [], None, 0
    while i < len(code):
        char = code[i]
        if quote != "'" and char == "\\":
            out.append(code[i : i + 2])
            i += 2
            continue
        if char == quote:
            quote = None
        elif quote is None and char in "'\"":
            quote = char
        elif quote is None and char == "\n":
            char = " ; "
        out.append(char)
        i += 1
    return "".join(out)


def shell_commands(script, piped=False):
    """Split shell code into simple commands of words; unparsable code runs nothing.

    A quoted word spans lines, so a multiline `node -e` string or other quoted
    text is one word, and heredoc bodies are dropped before splitting. With
    `piped`, each command comes with whether a pipe joins it to another.
    """
    code = without_heredocs(script)
    if code is None:
        return
    lexer = shlex.shlex(command_lines(code), posix=True, punctuation_chars=";&|()")
    lexer.whitespace_split = True
    lexer.commenters = ""
    try:
        words = list(lexer)
    except ValueError:
        return
    command, before = [], None
    for word in words + [";"]:
        if word in SHELL_OPERATORS:
            if command:
                joined = before in PIPES or word in PIPES
                yield (command, joined) if piped else command
            command, before = [], word
        else:
            command.append(word)


def program_args(words):
    """Drop assignments and prefixes such as env, exec and timeout from a command.

    An assignment that changes which program or code Node runs (NODE_*, PATH,
    LD_*, DYLD_*; PATH=$PATH alone keeps it) and an env option other than
    -i / --ignore-environment run nothing (None, fail closed).
    """
    i = 0
    while i < len(words):
        word = words[i]
        if ASSIGNMENT.match(word) or word in COMMAND_PREFIXES:
            if runtime_assignment(word):
                return None, []
            i += 1
        elif word == "env":
            i += 1
            while i < len(words) and (
                ASSIGNMENT.match(words[i]) or words[i].startswith("-")
            ):
                if words[i].startswith("-"):
                    if words[i] not in ENV_OPTIONS:
                        return None, []
                elif runtime_assignment(words[i]):
                    return None, []
                i += 1
        elif word == "timeout":
            i += 1
            while i < len(words) and words[i].startswith("-"):
                i += 1
            i += 1  # the duration
        else:
            return word, words[i + 1 :]
    return None, []


def runtime_assignment(word):
    """Whether `word` assigns (`=`, `+=`, `[i]=`) a variable that changes what
    Node runs."""
    name = ASSIGNED_NAME.match(word)
    return (
        name is not None
        and RUNTIME_VARIABLE.match(name.group(0)) is not None
        and word not in KEPT_ASSIGNMENTS
    )


def node_scripts(args):
    """The files a Node command line executes: its script, or each --test file.

    Only allowlisted options (NODE_FLAG_OPTIONS, NODE_VALUE_OPTIONS) may come
    before the script; any other option, inline code or a non-running mode
    runs no file here (fail closed). Words after the script are only that
    script's arguments.
    """
    test_mode, i = False, 0
    while i < len(args):
        arg = args[i]
        if arg == "--":
            i += 1
            break
        if not arg.startswith("-") or arg == "-":
            break
        name, has_value = arg.split("=", 1)[0], "=" in arg
        if name in NODE_FLAG_OPTIONS and not has_value:
            test_mode = test_mode or name == "--test"
        elif name in NODE_VALUE_OPTIONS:
            if not has_value:
                i += 1
        else:
            return ()
        i += 1
    positional = args[i:]
    if not positional:
        return ()
    if test_mode:
        return tuple(arg for arg in positional if not arg.startswith("-"))
    return (positional[0],)


# Text that may write a runtime variable to $GITHUB_ENV: one named outright
# (`NAME=` or `NAME<<`), or a name built from a format, an expansion, an
# escape or adjoining quotes (`%s=`, `${n}_X=`, `\x4e=`, `N""ODE=`).
GITHUB_ENV_WRITE = re.compile(r"\bGITHUB_(?:ENV|PATH)\b")
RUNTIME_TEXT = re.compile(
    r"(?<![\w$])(?:NODE_\w*|PATH|LD_\w*|DYLD_\w*)(?:\+?=|<<)"
    r"|(?:[%}$)\\]|[\w'\"]['\"])\w*(?:\+?=|<<)"
)
# The only $GITHUB_ENV write credited: `echo "NAME=value" >> "$GITHUB_ENV"` or
# `printf 'NAME=%s\n...' args >> "$GITHUB_ENV"`, not piped, each entry a
# literal plain name (no expansion, escape or format in it) that is not a
# RUNTIME_VARIABLE.
GITHUB_ENV_TARGETS = frozenset({"$GITHUB_ENV", "${GITHUB_ENV}"})
GITHUB_ENV_ENTRY = re.compile(r"([A-Za-z_]\w*)=[^\\%]*(?:%s[^\\%]*)*\Z")


def plain_env_write(words, joined):
    """Whether a command naming GITHUB_ENV is a credited literal write."""
    if joined or len(words) < 4 or words[-2:-1] != [">>"]:
        return False
    if words[-1] not in GITHUB_ENV_TARGETS:
        return False
    program, args = words[0], words[1:-2]
    if any(GITHUB_ENV_WRITE.search(word) or re.search(r"[<>]", word) for word in args):
        return False
    if program == "echo" and len(args) == 1 and not args[0].startswith("-"):
        entries = [args[0]]
    elif program == "printf" and args and not args[0].startswith("-"):
        fmt = args[0]
        if not fmt.endswith("\\n"):
            return False
        entries = fmt[:-2].split("\\n")
        if any("%" in arg or "\\" in arg for arg in args[1:]):
            return False
    else:
        return False
    for entry in entries:
        match = GITHUB_ENV_ENTRY.match(entry)
        if not match or RUNTIME_VARIABLE.match(match.group(1)):
            return False
        if program == "echo" and "%" in entry:
            return False
    return True


def runtime_environment(script):
    """Whether shell code may change, for itself or later steps, what Node runs.

    A declaration builtin (export, declare, ...) or an assignment (`=`, `+=`,
    `[i]=`) naming a RUNTIME_VARIABLE (other than PATH=$PATH) counts, also
    after command prefixes (if, {, !, builtin, command, ...) and other
    assignments. Any write to $GITHUB_PATH counts, and so does any reference
    to $GITHUB_ENV other than a direct, unpiped echo or printf of literal
    plain names (plain_env_write). Unparsable code counts (fail closed).
    """
    if "GITHUB_PATH" in GITHUB_ENV_WRITE.findall(script):
        return True
    if without_heredocs(script) is None:
        return True
    env_named = GITHUB_ENV_WRITE.search(script) is not None
    # A printf `\n` or `\t` separates entries; any other escape may build a name.
    flat = script.replace("\\n", " ").replace("\\t", " ")
    if env_named and RUNTIME_TEXT.search(flat):
        return True
    for words, joined in shell_commands(script, piped=True):
        if any(GITHUB_ENV_WRITE.search(word) for word in words):
            if not plain_env_write(words, joined):
                return True
        i = 0
        while i < len(words) and (
            words[i] in COMMAND_PREFIXES or ASSIGNMENT.match(words[i])
        ):
            if runtime_assignment(words[i]):
                return True
            i += 1
        if i < len(words) and words[i] in DECLARE_COMMANDS:
            for word in words[i + 1 :]:
                if word.startswith("-"):
                    continue
                name = ASSIGNED_NAME.match(word)
                if runtime_assignment(word) or (
                    "=" not in word
                    and name is not None
                    and RUNTIME_VARIABLE.match(name.group(0))
                ):
                    return True
    return False


def normal(path):
    while path.startswith("./"):
        path = path[2:]
    return path


@functools.lru_cache(maxsize=256)
def shell_invoked(script):
    """Every file a `node` command in shell code executes.

    A script that exports, declares or sets a variable changing what Node runs
    (RUNTIME_VARIABLE), or writes one to $GITHUB_ENV, runs nothing here.
    """
    if runtime_environment(script):
        return frozenset()
    found = set()
    for words in shell_commands(script):
        program, args = program_args(words)
        if program is not None and program.rsplit("/", 1)[-1] == "node":
            found.update(normal(arg) for arg in node_scripts(args))
    return frozenset(found)


def matching(masked, start):
    """The index of the bracket closing the one at `start` in masked code."""
    stack = [JS_OPEN[masked[start]]]
    for index in range(start + 1, len(masked)):
        char = masked[index]
        if char in JS_OPEN:
            stack.append(JS_OPEN[char])
        elif char in ")]}":
            if char != stack.pop():
                return None
            if not stack:
                return index
    return None


def split_top(masked, start, end):
    """Split masked[start:end] at its top-level commas into (start, end) ranges."""
    parts, depth, begin = [], 0, start
    for index in range(start, end):
        char = masked[index]
        if char in JS_OPEN:
            depth += 1
        elif char in ")]}":
            depth -= 1
        elif char == "," and depth == 0:
            parts.append((begin, index))
            begin = index + 1
    if masked[begin:end].strip():
        parts.append((begin, end))
    return parts


def js_literal(text):
    match = JS_LITERAL.match(text)
    if not match:
        return None
    return next(group for group in match.groups() if group is not None)


def literal_array(code, masked, begin, end):
    """The strings of an array literal of plain string literals, else None."""
    array = masked[begin:end]
    if array.strip()[:1] != "[":
        return None
    open_array = begin + len(array) - len(array.lstrip())
    close_array = matching(masked, open_array)
    if close_array is None or masked[close_array + 1 : end].strip():
        return None
    items = [
        js_literal(code[s:e]) for s, e in split_top(masked, open_array + 1, close_array)
    ]
    return items if all(isinstance(item, str) for item in items) else None


# A write to `process.execPath` (`=`, `+=`, `++`, `delete`), a working
# directory change (relative scripts resolve elsewhere), a path to `process`
# through the global object, and a `with` statement, which puts an object's
# members in scope.
PROCESS_WRITE = re.compile(
    r"(?<![\w$.])process\s*\??\.\s*execPath\s*"
    r"(?:(?:[-+*/%&|^]|\*\*|<<|>>>?|&&|\|\||\?\?)?=(?!=)|\+\+|--)"
    r"|\bdelete\s+process\s*\??\.\s*execPath\b"
    r"|(?<![\w$.])process\s*\??\.\s*chdir\b"
    r"|(?<![\w$.])process\s*(?:\?\.\s*)?\["
)
# A runtime variable named in code (`process.env.NODE_OPTIONS`, an object key)
# or as a whole string literal: the file may change what Node runs.
# These three patterns start with their literal text and check the character
# before it with a look-behind (`\b` before a word character is `(?<!\w)`), so
# the regex engine skips unrelated text in a large runner.
JS_RUNTIME_NAME = re.compile(
    r"NODE_(?<![\w$]NODE_)\w+(?![\w$])"
    r"|LD_(?<![\w$]LD_)\w+(?![\w$])"
    r"|DYLD_(?<![\w$]DYLD_)\w+(?![\w$])"
    r"|\.\s*PATH\b"
)
GLOBAL_PROCESS = re.compile(
    r"(?:globalThis(?<!\wglobalThis)|global(?<!\wglobal)|self(?<!\wself)"
    r"|window(?<!\wwindow))\s*(?:\[|\??\.\s*process\b)"
)
JS_WITH = re.compile(r"with(?<![\w$.]with)\s*\(")
# The options an execFile/spawn call may pass, each with a literal value:
# never shell, env, cwd, argv0 or execArgv, a spread or a computed key.
EXEC_OPTIONS = {
    "stdio": re.compile(r"""\s*(["'])(?:inherit|pipe|ignore)\1\s*\Z"""),
    "windowsHide": re.compile(r"\s*(?:true|false)\s*\Z"),
    "encoding": re.compile(r"""\s*(["'])[\w-]+\1\s*\Z"""),
}
EXEC_OPTION = re.compile(r"\s*([A-Za-z]\w*)\s*:(.*)\Z", re.DOTALL)


def exec_options(code, masked, begin, end):
    """Whether an options argument is a plain object literal of EXEC_OPTIONS."""
    text = masked[begin:end]
    if text.strip()[:1] != "{":
        return False
    start = begin + len(text) - len(text.lstrip())
    close = matching(masked, start)
    if close is None or masked[close + 1 : end].strip():
        return False
    keys = set()
    for s, e in split_top(masked, start + 1, close):
        entry = EXEC_OPTION.match(code[s:e])
        if not entry or entry.group(1) in keys:
            return False
        keys.add(entry.group(1))
        value = EXEC_OPTIONS.get(entry.group(1))
        if value is None or not value.match(entry.group(2)):
            return False
    return True


def shadowed(masked, local, use, bound):
    """Whether an imported name may be rebound anywhere outside its import.

    Scopes are not tracked, so any other binding-like use (a parameter, a
    declaration, an assignment, a method or function of the same name, a
    property key such as `{ name: ... }` in a `with` object or a reference
    passed on) withdraws credit for the whole file (fail closed). Only `use`
    (a call or member access) and a member of another object leave the import
    in force. A declaration keyword shadows even with a type (`const name: T`).
    """
    # Start with the literal so the regex engine can skip unrelated text.
    for hit in re.finditer(re.escape(local) + r"(?![\w$])", masked):
        if hit.start() and JS_NAME_CHAR.match(masked, hit.start() - 1):
            continue
        if any(start <= hit.start() < end for start, end in bound):
            continue
        before = masked[max(0, hit.start() - 64) : hit.start()]
        if JS_DECLARES.search(before):
            return True
        follow = JS_FOLLOW.match(masked, hit.end()).group(1)
        if follow != use:
            return True
        if use == "(":
            close = matching(masked, JS_FOLLOW.match(masked, hit.end()).end() - 1)
            # A body (`{`) or a return type (`:`) after the call's `)` makes
            # it a method or function definition of the same name.
            if close is None or masked[close + 1 :].lstrip()[:1] in ("{", ":"):
                return True
    return False


@functools.lru_cache(maxsize=256)
def js_invoked(source):
    """Every file a child-process call imported from node:child_process executes.

    Only executable positions count: the script or --test files in the argv
    array of execFile/execFileSync/spawn/spawnSync running Node, and the module
    of fork. Every argv entry must be a plain string literal; a computed entry,
    an options object (env, cwd) or any other call runs nothing here, and a
    file with a `/` that may be a division or a regex runs nothing (fail
    closed).
    """
    code, spans, ambiguous = scan_js(source)
    if ambiguous:
        return frozenset()
    pieces, position = [], 0
    for start, end in spans:
        if end - start > 2:
            inner = code[start + 1 : end - 1]
            pieces.append(code[position : start + 1])
            # Blank every character but a line break, line by line.
            pieces.append("\n".join(" " * len(line) for line in inner.split("\n")))
            position = end - 1
    pieces.append(code[position:])
    masked = "".join(pieces)

    def in_literal(position):
        return any(start <= position < end for start, end in spans)

    # Import statements end at a child_process specifier, so only the code just
    # before each one is searched, starting at a statement boundary.
    imports, at = {}, code.find("child_process")
    while at >= 0:
        begin = max(0, at - 4096)
        boundary = STATEMENT_END.search(code, begin, at) if begin else None
        begin = boundary.end() if boundary else begin
        for pattern in JS_IMPORTS + JS_NAMESPACES:
            for match in pattern.finditer(code, begin, at + 64):
                if not in_literal(match.start()):
                    imports[(pattern.pattern, match.start())] = (pattern, match)
        at = code.find("child_process", at + 1)

    # Only a binding whose whole grammar is accepted is exempt from the
    # shadowing scan; a rejected one (a default, string or nested pattern) is
    # read as a rebinding of every name in it (fail closed).
    def grammar_ok(pattern, match):
        if pattern in JS_IMPORTS:
            listed = match.group(1)
            if not JS_SPECIFIER_LISTS[JS_IMPORTS.index(pattern)].fullmatch(listed):
                return False
        elif pattern is JS_NAMESPACES[1] and match.group(2) is not None:
            # `import cp, { ... }`: the list must parse and bind neither
            # `process` nor `require`.
            listed = match.group(2)
            if not JS_SPECIFIER_LISTS[0].fullmatch(listed):
                return False
        else:
            return True
        bound_names = {
            spec.group(2) or spec.group(1) for spec in JS_SPECIFIER.finditer(listed)
        }
        return not bound_names & {"process", "require"}

    accepted = [
        (pattern, match)
        for pattern, match in imports.values()
        if grammar_ok(pattern, match)
    ]
    # A require() binding counts only while `require` is never rebound; only
    # the `require` call token of each accepted require(...) is exempt.
    require_calls = [
        (match.start() + at, match.start() + at + len("require"))
        for pattern, match in accepted
        if "require" in pattern.pattern
        for at in [match.group(0).rfind("require")]
    ]
    require_ok = not shadowed(masked, "require", "(", require_calls)
    accepted = [
        (pattern, match)
        for pattern, match in accepted
        if require_ok or "require" not in pattern.pattern
    ]
    bound = [(match.start(), match.end()) for _, match in accepted]
    names, spaces, seen, twice = {}, set(), set(), set()
    for pattern, match in accepted:
        if pattern in JS_IMPORTS:
            locals_ = [
                (spec.group(2) or spec.group(1), spec.group(1))
                for spec in JS_SPECIFIER.finditer(match.group(1))
            ]
        else:
            locals_ = [(match.group(1), None)]
        for local, name in locals_:
            # A name bound more than once (`var` redeclares) credits nothing.
            twice.update({local} & seen)
            seen.add(local)
            if name is None:
                spaces.add(local)
            else:
                names[local] = name
    callees = [
        (re.escape(local), name)
        for local, name in names.items()
        if local not in twice and not shadowed(masked, local, "(", bound)
    ]
    callees += [
        (re.escape(space) + r"\s*\.\s*" + name, name)
        for space in spaces
        if space not in twice and not shadowed(masked, space, ".", bound)
        for name in sorted(JS_EXEC | {JS_FORK})
    ]
    # `process` must stay the global object: a file that rebinds it (an import
    # or destructured name included), reaches it through the global object or
    # indexes it (`process[...]`) runs nothing here, as does one with a `with`
    # statement, which puts an object's members in scope.
    if (
        shadowed(masked, "process", ".", [])
        or GLOBAL_PROCESS.search(masked)
        or JS_WITH.search(masked)
        or any(
            PROCESS_WRITE.match(masked, hit.start())
            for hit in re.finditer("process|delete", masked)
        )
        or JS_RUNTIME_NAME.search(masked)
        or any(RUNTIME_VARIABLE.match(code[a + 1 : b - 1]) for a, b in spans)
    ):
        return frozenset()
    found = set()
    for callee, name in callees:
        if name not in JS_EXEC and name != JS_FORK:
            continue
        pattern = re.compile(callee + r"\s*\(")
        for call in pattern.finditer(masked):
            if call.start() and JS_NAME_CHAR.match(masked, call.start() - 1):
                continue  # part of a longer name or a member of another object
            open_at = call.end() - 1
            close = matching(masked, open_at)
            if close is None:
                continue
            args = split_top(masked, open_at + 1, close)
            if not args:
                continue
            first = code[args[0][0] : args[0][1]]
            if name == JS_FORK:
                # Only fork(module) or fork(module, [literal args]) counts: an
                # options object may carry execArgv (--check), so it runs nothing.
                module = js_literal(first)
                extra = args[1:]
                if module and (
                    len(extra) > 1
                    or (extra and literal_array(code, masked, *extra[0]) is None)
                ):
                    module = None
                if module:
                    found.add(normal(module))
                continue
            if (
                len(args) < 2
                or len(args) > 3
                or not (JS_EXEC_PATH.match(first) or js_literal(first) == "node")
                or (len(args) == 3 and not exec_options(code, masked, *args[2]))
            ):
                continue
            argv = literal_array(code, masked, *args[1])
            if argv is not None:
                found.update(normal(arg) for arg in node_scripts(argv))
    return frozenset(found)


@functools.lru_cache(maxsize=256)
def workflow_invoked(source):
    """Every file a Node command in a job step's `run:` script executes."""
    found = set()
    for _, fields in workflow_steps(source):
        if isinstance(fields.get("run"), str) and posix_step(fields):
            found |= shell_invoked(fields["run"])
    return frozenset(found)


@functools.lru_cache(maxsize=64)
def selection_invoked(source):
    """The files the `changes` job's `selection` step executes; one step only."""
    steps = [
        fields
        for job, fields in workflow_steps(source)
        if job == SELECTION_JOB and fields.get("id") == SELECTION_STEP
    ]
    if (
        len(steps) != 1
        or not isinstance(steps[0].get("run"), str)
        or not posix_step(steps[0])
    ):
        return frozenset()
    return shell_invoked(steps[0]["run"])


def invoked(path, source):
    """Every file `path` executes with Node, parsed once per distinct source.

    Workflows count only job step `run:` scripts; shell counts only the script
    or --test files of a `node` command; JavaScript counts only executable
    argument positions of a child-process call. Comments, names, messages,
    environment values and inline code run nothing.
    """
    if not isinstance(source, str):
        return frozenset()
    if JS_SOURCE.search(path or ""):
        return js_invoked(source)
    if YAML_SOURCE.search(path or ""):
        return workflow_invoked(source)
    return shell_invoked(source)


def invokes(path, source, file):
    return normal(file) in invoked(path, source)


def named(value):
    """A non-blank name without surrounding whitespace."""
    return isinstance(value, str) and bool(value.strip()) and value == value.strip()


def validate_policy(policy):
    """Return a list of schema errors for a plan.json object."""
    errors = []
    if not isinstance(policy, dict) or policy.get("schemaVersion") != 1:
        return ["plan schemaVersion must be 1"]
    for key in ("workflow", "gate"):
        if not isinstance(policy.get(key), str) or not policy[key]:
            errors.append(f"plan {key} must be a non-empty string")
    selection = policy.get("selection")
    if (
        not isinstance(selection, dict)
        or not isinstance(selection.get("selector"), str)
        or not strings(selection.get("outputs"))
        or "checks" not in selection["outputs"]
    ):
        errors.append("plan selection must name a selector and outputs with checks")
    elif (
        not strings(selection.get("lanes"))
        or len(set(selection["lanes"])) != len(selection["lanes"])
        or not set(lanes_of(policy)) <= set(selection["lanes"])
    ):
        errors.append(
            "plan selection lanes must list each selector lane once, "
            "including every output lane"
        )
    jobs = policy.get("jobs")
    if not isinstance(jobs, dict) or not jobs:
        errors.append("plan jobs must be a non-empty object")
        jobs = {}
    outputs = (
        set(selection.get("outputs", [])) if isinstance(selection, dict) else set()
    )
    legs_seen = set()
    for job, spec in jobs.items():
        if not isinstance(spec, dict):
            errors.append(f"plan job {job} must be an object")
            continue
        if job == CONFIRMATION and (
            spec.get("when") != "candidate-gate.needs_confirmation"
            or spec.get("legs") != [CONFIRMATION]
            or spec.get("pull_request") != "never"
            or spec.get("tier3") != "never"
        ):
            errors.append("confirmation needs the protected cost decision")
        pr_mode = spec.get("pull_request")
        if pr_mode not in JOB_MODES and pr_mode not in outputs:
            errors.append(f"plan job {job} has an unknown pull_request mode")
        if spec.get("tier3") not in JOB_MODES:
            errors.append(f"plan job {job} has an unknown tier3 mode")
        has_legs = "legs" in spec
        has_matrix = "matrixLegs" in spec
        if has_legs == has_matrix:
            errors.append(f"plan job {job} needs exactly one of legs or matrixLegs")
        elif has_legs:
            legs = spec["legs"]
            if not isinstance(legs, list) or not all(
                isinstance(leg, str) and leg for leg in legs
            ):
                errors.append(f"plan job {job} legs must be non-empty strings")
                continue
            if not legs and (pr_mode != "never" or spec.get("tier3") != "never"):
                errors.append(f"plan job {job} runs but declares no legs")
            for leg in legs:
                if leg in legs_seen:
                    errors.append(f"plan leg {leg} is declared twice")
                legs_seen.add(leg)
            steps = spec.get("executionSteps", {})
            if not isinstance(steps, dict) or not all(
                leg in legs and isinstance(step, str) and step
                for leg, step in steps.items()
            ):
                errors.append(f"plan job {job} executionSteps must name its legs")
        else:
            matrix = spec["matrixLegs"]
            inventory = matrix.get("inventory") if isinstance(matrix, dict) else None
            if (
                not isinstance(matrix, dict)
                or not all(
                    isinstance(matrix.get(key), str)
                    for key in ("output", "key", "prefix", "pendingSuffix")
                )
                or not isinstance(inventory, dict)
                or not all(
                    isinstance(inventory.get(key), str) and inventory[key]
                    for key in ("path", "key", "pendingWhen")
                )
                or not isinstance(inventory.get("additional"), list)
                or not all(isinstance(item, str) for item in inventory["additional"])
            ):
                errors.append(f"plan job {job} matrixLegs is malformed")
    auxiliary = policy.get("auxiliaryLegs")
    if not isinstance(auxiliary, list) or not all(
        isinstance(leg, str) and leg for leg in auxiliary
    ):
        errors.append("plan auxiliaryLegs must be a list of job names")
    elif set(auxiliary) & legs_seen or len(set(auxiliary)) != len(auxiliary):
        errors.append("plan auxiliaryLegs must not repeat a planned leg")
    selection_lanes = (
        selection.get("lanes")
        if isinstance(selection, dict) and strings(selection.get("lanes"))
        else []
    )
    inventory = policy.get("inventory")
    if not isinstance(inventory, dict):
        errors.append("plan inventory must be an object")
    else:
        for key in ("unitList", "config", "ownedTest", "trackedTest"):
            if not isinstance(inventory.get(key), str) or not inventory[key]:
                errors.append(f"plan inventory {key} must be a non-empty string")
        for key in ("ownedTest", "trackedTest"):
            try:
                re.compile(inventory.get(key) or "")
            except (re.error, TypeError):
                errors.append(f"plan inventory {key} is not a valid pattern")
        runners = inventory.get("runners")
        if not isinstance(runners, dict) or not runners:
            errors.append("plan inventory runners must be a non-empty object")
        elif not all(
            isinstance(entry, dict)
            and strings(entry.get("lanes"))
            and entry["lanes"]
            and set(entry["lanes"]) <= set(selection_lanes)
            and strings(entry.get("invokedBy"))
            and entry["invokedBy"]
            for entry in runners.values()
        ):
            errors.append(
                "plan inventory runners need selector lanes and invokedBy files"
            )
        executors = inventory.get("executors")
        if not isinstance(executors, dict) or not all(
            isinstance(entry, dict)
            and isinstance(entry.get("invokedBy"), str)
            and entry["invokedBy"]
            and isinstance(entry.get("reason"), str)
            and entry["reason"].strip()
            for entry in executors.values()
        ):
            errors.append("plan inventory executors need invokedBy and a reason")
    protected = policy.get("protectedPaths")
    if not isinstance(protected, list) or not protected:
        errors.append("plan protectedPaths must be a non-empty list")
    elif POLICY_PATH not in protected:
        errors.append(f"plan protectedPaths must include {POLICY_PATH}")
    return errors


def parse_unit_files(source):
    if not isinstance(source, str):
        raise EvidenceError("unit test list is unreadable")
    # A commented-out entry runs nothing, so it never counts as a unit test.
    match = UNIT_FILES.search(strip_js_comments(source))
    if not match:
        raise EvidenceError("unit test list must export unitFiles")
    return QUOTED.findall(match.group(1))


def read_inventory(raw, label):
    if not isinstance(raw, dict):
        raise EvidenceError(f"{label} test inventory is missing")
    config = raw.get("config")
    if (
        not isinstance(config, dict)
        or not isinstance(config.get("unitAllowlist"), dict)
        or not strings(config.get("excludedPatterns"))
    ):
        raise EvidenceError(
            f"{label} inventory config needs unitAllowlist and excludedPatterns"
        )
    return {"unitFiles": parse_unit_files(raw.get("unitList")), "config": config}


def owners(policy, tracked, unit_files, config):
    """Map every tracked owned test file to its execution owners and exclusions.

    Collection only imports a file, so it never owns one. A test needs exactly one
    execution owner: the unit plan, a named runner, or a protected executor.
    Results are cached by the content of every input.
    """
    key = (
        json.dumps(policy["inventory"], sort_keys=True),
        frozenset(tracked),
        tuple(unit_files),
        json.dumps(config, sort_keys=True),
    )
    if key not in OWNERS:
        OWNERS[key] = compute_owners(policy, tracked, unit_files, config)
    return {file: list(found) for file, found in OWNERS[key].items()}


OWNERS = {}


def compute_owners(policy, tracked, unit_files, config):
    inventory = policy["inventory"]
    owned_test = re.compile(inventory["ownedTest"])
    allowlist = config.get("unitAllowlist", {})
    excluded = config.get("excludedPatterns", [])
    executors = inventory.get("executors", {})
    unit = set(unit_files)
    result = {}
    for file in sorted(tracked):
        if not owned_test.search(file):
            continue
        found = []
        if file in unit:
            found.append("unit")
        if file in allowlist:
            found.append("runner:" + str((allowlist[file] or {}).get("runner")))
        if file in executors:
            found.append("executor:" + executors[file]["invokedBy"])
        found += ["excluded:" + pattern for pattern in matches(file, excluded)]
        result[file] = found
    return result


def execution(found):
    return [owner for owner in found if not owner.startswith("excluded:")]


def check_inventory(policy, tree, base_tree, candidate, base, invocations):
    """Check exact test ownership on the candidate tree against the base tree."""
    errors, deviations = [], []
    tracked = set(tree)
    owned_test = re.compile(policy["inventory"]["ownedTest"])
    unit_files = candidate["unitFiles"]
    config = candidate["config"]
    if not unit_files:
        errors.append("unit plan is empty")
    seen = set()
    for file in unit_files:
        if file in seen:
            errors.append(f"unit plan lists {file} more than once")
        seen.add(file)
        if file not in tracked:
            errors.append(f"unit plan lists untracked {file}")
        elif not owned_test.search(file):
            errors.append(f"unit plan lists {file}, which is not an owned test file")
    runners = policy["inventory"]["runners"]
    for file, entry in sorted(config["unitAllowlist"].items()):
        if file not in tracked:
            errors.append(f"runner allowlist names untracked {file}")
        if (
            not isinstance(entry, dict)
            or entry.get("runner") not in runners
            or not isinstance(entry.get("reason"), str)
            or not entry["reason"].strip()
        ):
            errors.append(
                f"runner allowlist entry for {file} needs a known runner and reason"
            )
            continue
        sources = runners[entry["runner"]]["invokedBy"]
        if not any(invokes(path, invocations.get(path), file) for path in sources):
            errors.append(
                f"{file} runner {entry['runner']} does not run it "
                f"(no invocation outside comments in {', '.join(sources)})"
            )
    current = owners(policy, tracked, unit_files, config)
    for file, found in current.items():
        planned = execution(found)
        if not planned:
            errors.append(f"{file} has no execution owner (collection only imports it)")
        elif len(planned) > 1:
            errors.append(f"{file} has more than one owner ({', '.join(planned)})")
        for owner in planned:
            if owner.startswith("executor:"):
                path = owner[len("executor:") :]
                if not invokes(path, invocations.get(path), file):
                    errors.append(f"{file} executor {path} does not run it")
    if base is None or base_tree is None:
        return errors, deviations
    previous = owners(policy, set(base_tree), base["unitFiles"], base["config"])
    # Every tracked test, not only owned Node tests: browser specs, PostgreSQL
    # checks, Python, Ruby and shell suites must not disappear either.
    tracked_test = re.compile(policy["inventory"]["trackedTest"])

    def is_test(file):
        return bool(tracked_test.search(file) or owned_test.search(file))

    def destinations(files):
        """New files by blob; a rename consumes one, so each new file explains one deletion."""
        pool = {}
        for file in sorted(files):
            pool.setdefault(tree[file], []).append(file)
        return pool

    added = destinations(
        file
        for file in current
        if file not in base_tree and len(execution(current[file])) == 1
    )
    moved = destinations(
        file
        for file in tree
        if file not in base_tree and file not in current and is_test(file)
    )

    def deleted(file, pool):
        candidates = pool.get(base_tree[file])
        if candidates:
            deviations.append(f"base test {file} moved to {candidates.pop(0)}")
        else:
            errors.append(f"base test {file} was deleted")

    for file in sorted(base_tree):
        if file in previous or file in tree or not is_test(file):
            continue
        deleted(file, moved)
    for file, before in previous.items():
        if file not in tree:
            deleted(file, added)
            continue
        after = current.get(file, [])
        was_excluded = any(owner.startswith("excluded:") for owner in before)
        now_excluded = any(owner.startswith("excluded:") for owner in after)
        if now_excluded and not was_excluded:
            errors.append(
                f"changed exclusion hides {file} (was {', '.join(before) or 'collection'})"
            )
            continue
        if "unit" in before and "unit" not in after:
            runner = [owner for owner in after if owner.startswith("runner:")]
            if runner:
                deviations.append(f"{file} moved from the unit plan to {runner[0]}")
            else:
                errors.append(f"unexplained removal of {file} from the unit plan")
    return errors, deviations


def image_matrix(spec, needs, protected):
    """Expected image legs: the matrix output must match the protected inventory."""
    raw = ((needs.get("changes") or {}).get("outputs") or {}).get(spec["output"])
    inventory = spec["inventory"]
    try:
        rows = json.loads(raw)["include"] if isinstance(raw, str) else None
        if not isinstance(rows, list) or not rows:
            raise ValueError("empty")
        images = [row[spec["key"]] for row in rows]
        pending = {row[spec["key"]]: row.get("pending") for row in rows}
    except (KeyError, TypeError, ValueError):
        raise EvidenceError("external matrix plan is missing, empty or malformed")
    if not all(named(image) for image in images):
        raise EvidenceError("external matrix plan has an unnamed leg")
    if not isinstance(protected, list) or not all(
        isinstance(row, dict) and named(row.get(inventory["key"])) for row in protected
    ):
        raise EvidenceError(
            f"protected image inventory {inventory['path']} is unreadable"
        )
    allowed = [row[inventory["key"]] for row in protected] + inventory["additional"]
    pendable = {
        row[inventory["key"]]
        for row in protected
        if row.get(inventory["pendingWhen"]) is True
    }
    if len(set(images)) != len(images):
        raise EvidenceError("external matrix plan has duplicate legs")
    if sorted(images) != sorted(allowed):
        missing = sorted(set(allowed) - set(images))
        extra = sorted(set(images) - set(allowed))
        raise EvidenceError(
            f"external matrix plan differs from {inventory['path']} (missing {missing}, extra {extra})"
        )
    legs = []
    for image in images:
        if pending[image] not in (True, False) or (
            pending[image] and image not in pendable
        ):
            raise EvidenceError(
                f"external matrix plan marks {image} pending without an add-on stage"
            )
        legs.append(
            spec["prefix"] + image + (spec["pendingSuffix"] if pending[image] else "")
        )
    return legs


def expected_legs(spec, needs, protected):
    if "legs" in spec:
        return list(spec["legs"])
    return image_matrix(spec["matrixLegs"], needs, protected)


def read_record(raw, policy):
    """Parse and strictly validate the base selector record. None when absent."""
    if raw is None or raw == "":
        return None
    try:
        record = json.loads(raw)
    except ValueError:
        raise EvidenceError("base selection record is not JSON")
    if not isinstance(record, dict) or set(record) != RECORD_KEYS:
        raise EvidenceError("base selection record has the wrong fields")
    if type(record["schema"]) is not int or record["schema"] != 1:
        raise EvidenceError("base selection record has an unknown schema")
    for key in ("base", "head", "selector"):
        if not is_sha(record[key]):
            raise EvidenceError(
                f"base selection record {key} is not a full commit or blob ID"
            )
    if not isinstance(record["full"], bool) or not isinstance(record["checks"], bool):
        raise EvidenceError("base selection record full and checks must be booleans")
    if not isinstance(record["reason"], str) or not record["reason"].strip():
        raise EvidenceError("base selection record has no reason")
    lanes = record["lanes"]
    if not isinstance(lanes, dict) or not all(
        isinstance(name, str) and isinstance(value, bool)
        for name, value in lanes.items()
    ):
        raise EvidenceError("base selection record lane map is malformed")
    expected = set(selector_lanes(policy))
    unexpected = sorted(set(lanes) - expected)
    if unexpected:
        raise EvidenceError(
            f"base selection record names unexpected lanes {unexpected}"
        )
    if record["full"]:
        if not record["checks"]:
            raise EvidenceError("base selection record is full without checks")
        # The selector records no lanes for a full plan; any partial map is malformed.
        if lanes and set(lanes) != expected:
            raise EvidenceError("base selection record lane map is incomplete")
    elif set(lanes) != expected:
        missing = sorted(expected - set(lanes))
        raise EvidenceError(f"base selection record lane map is incomplete {missing}")
    return record


def check_selection(
    policy, needs, tested, base_sha, base_selector_blob, record_policy=None
):
    """The candidate selection must cover the base selector's plan on this tree.

    The record comes from the base selector, so `record_policy` (the protected
    plan) defines its lanes. Returns (errors, values, checks_required).
    """
    errors = []
    outputs = (needs.get("changes") or {}).get("outputs") or {}
    names = ["full", *policy["selection"]["outputs"]]
    values = {name: outputs.get(name) for name in names}
    if any(value not in ("true", "false") for value in values.values()):
        return [f"candidate selection is missing or invalid ({values})"], values, True
    if not (outputs.get("reason") or "").strip():
        errors.append("candidate selection has no reason")
    if values["full"] == "true" and any(values[name] != "true" for name in names):
        errors.append("full candidate selection must select every PR lane")
    try:
        record = read_record(outputs.get("base-plan"), record_policy or policy)
    except EvidenceError as error:
        return errors + [str(error)], values, True
    if record is None:
        # Unknown base plan: only a full run satisfies it.
        if values["full"] != "true":
            errors.append(
                "base selection record is missing; the unknown plan requires run_all"
            )
        return errors, values, True
    for ok, problem in (
        (record["head"] == tested, "was computed for another tree"),
        (record["base"] == base_sha, "was computed against another base"),
        (
            is_sha(base_selector_blob) and record["selector"] == base_selector_blob,
            "did not run the protected base selector",
        ),
    ):
        if not ok:
            return errors + [f"base selection record {problem}"], values, True
    if record["full"] and values["full"] != "true":
        errors.append(
            f"candidate selection skips work the base selector requires (base: {record['reason']})"
        )
    if (record["full"] or record["checks"]) and values["checks"] != "true":
        errors.append("candidate selection skips checks the base selector requires")
    for name in lanes_of(policy):
        # A lane the base selector does not know is required.
        if (record["full"] or record["lanes"].get(name, True)) and values[
            name
        ] != "true":
            errors.append(
                f"candidate selection skips {name}, which the base selector requires"
            )
    checks_required = record["full"] or record["checks"] or values["checks"] == "true"
    return errors, values, checks_required


def job_required(spec, event, selection):
    mode = spec["pull_request" if event == "pull_request" else "tier3"]
    if mode in JOB_MODES:
        return mode == "always"
    return selection.get(mode) == "true"


def check_jobs(policy, other, evidence, selection, checks_required):
    """Every planned job and leg ran (or skipped) exactly as the plan requires.

    `other` is the second plan when a PR changes the plan: what it adds may also
    run, but nothing this plan requires is relaxed by it.
    """
    errors = []
    event = evidence["event"]
    needs = evidence["needs"]
    protected = evidence.get("imageInventory")
    by_name = {}
    for job in evidence["jobs"]:
        by_name.setdefault(job.get("name"), []).append(job)
    allowed = {}
    plans = [policy] + ([other] if other else [])
    for plan in plans:
        for name, spec in plan["jobs"].items():
            if (needs.get(name) or {}).get("result") != "success":
                continue
            try:
                for leg in expected_legs(spec, needs, protected):
                    allowed.setdefault(leg, name)
            except EvidenceError:
                pass
    for name, spec in policy["jobs"].items():
        required = job_required(spec, event, selection)
        if name == CONFIRMATION:
            # The static modes keep installation compatible with the previous plan.
            required = confirmation_flag(evidence) == "true"
            if len(by_name.get(name, [])) != 1:
                errors.append(f"{name}: missing or duplicate confirmation leg")
        also = bool(
            other
            and name in other["jobs"]
            and job_required(other["jobs"][name], event, selection)
        )
        if name not in needs:
            errors.append(f"{name}: missing from ci-gate needs")
            continue
        actual = (needs.get(name) or {}).get("result", "missing")
        if required and actual != "success":
            errors.append(f"{name}: expected success, got {actual}")
            continue
        if not required and actual != "skipped" and not (also and actual == "success"):
            errors.append(f"{name}: expected skipped, got {actual}")
            continue
        if not required:
            continue
        try:
            legs = expected_legs(spec, needs, protected)
        except EvidenceError as error:
            errors.append(f"{name}: {error}")
            continue
        steps = spec.get("executionSteps", {})
        for leg in legs:
            entries = by_name.get(leg, [])
            if not entries:
                errors.append(f"{name}: missing leg {leg}")
                continue
            if entries[0].get("conclusion") != "success":
                errors.append(
                    f"{name}: leg {leg} concluded {entries[0].get('conclusion')}"
                )
            if leg in steps and (event != "pull_request" or checks_required):
                ran = [
                    step
                    for step in entries[0].get("steps") or []
                    if isinstance(step, dict) and step.get("name") == steps[leg]
                ]
                if len(ran) != 1 or ran[0].get("conclusion") != "success":
                    found = (
                        ran[0].get("conclusion")
                        if len(ran) == 1
                        else f"{len(ran)} steps"
                    )
                    errors.append(
                        f"{name}: leg {leg} self-gated its required step {steps[leg]} ({found})"
                    )
    auxiliary = set(policy["auxiliaryLegs"]) | set(
        other["auxiliaryLegs"] if other else []
    )
    for leg, entries in sorted(by_name.items(), key=lambda item: str(item[0])):
        if leg in allowed or leg in auxiliary:
            if len(entries) > 1:
                errors.append(
                    f"{allowed.get(leg, 'auxiliary')}: leg {leg} ran {len(entries)} times"
                )
            continue
        extra = [
            entry.get("conclusion")
            for entry in entries
            if entry.get("conclusion") != "skipped"
        ]
        if extra:
            errors.append(f"unplanned leg {leg} concluded {', '.join(map(str, extra))}")
    planned = set(policy["jobs"]) | set(other["jobs"] if other else [])
    for name, need in needs.items():
        if name not in planned and (need or {}).get("result") != "skipped":
            errors.append(
                f"{name}: unplanned job concluded {(need or {}).get('result')}"
            )
    return errors


def confirmation_flag(evidence):
    return (
        evidence.get("needs", {})
        .get("candidate-gate", {})
        .get("outputs", {})
        .get("needs_confirmation")
    )


def check_provenance(policy, evidence):
    """Bind the run, attempt, workflow, tree and jobs to this repository and PR."""
    errors = []
    run = evidence.get("run") or {}
    api = evidence.get("apiRun") or {}
    tested = evidence.get("tested") or {}
    if not is_sha(tested.get("sha")):
        return ["tested tree SHA is missing"]
    attempt = run.get("attempt")
    if type(attempt) is not int or attempt < 1 or type(run.get("id")) is not int:
        return ["provenance mismatch: run identity is not a positive run and attempt"]
    checks = [
        (api.get("id") == run.get("id"), "run id"),
        (api.get("run_attempt") == attempt, "run attempt"),
        (api.get("repository") == evidence.get("repository"), "repository"),
        (api.get("event") == evidence.get("event"), "event"),
        (api.get("path") == policy["workflow"], "workflow path"),
    ]
    pr = evidence.get("pr")
    if evidence.get("event") == "pull_request":
        parents = tested.get("parents")
        if (
            not isinstance(pr, dict)
            or not is_sha(pr.get("base"))
            or not is_sha(pr.get("head"))
        ):
            return ["pull request identity is missing"]
        checks += [
            (api.get("head_sha") == pr.get("head"), "PR head"),
            (isinstance(parents, list) and len(parents) == 2, "tested merge parents"),
            (
                isinstance(parents, list) and parents[:1] == [pr.get("base")],
                "tested base",
            ),
            (
                isinstance(parents, list) and parents[1:] == [pr.get("head")],
                "tested head",
            ),
        ]
    else:
        checks += [
            (api.get("head_sha") == tested.get("sha"), "run commit"),
            (evidence.get("ref") == MAIN_REF, "Tier 3 ref"),
        ]
    for ok, label in checks:
        if not ok:
            errors.append(f"provenance mismatch: {label}")
    for job in evidence.get("jobs", []):
        name = job.get("name")
        job_attempt = job.get("run_attempt")
        if name == CONFIRMATION and "candidate-gate" in evidence.get("needs", {}):
            expected = {"true": "success", "false": "skipped"}.get(
                confirmation_flag(evidence)
            )
            if (
                not expected
                or job.get("status") != "completed"
                or job.get("conclusion") != expected
                or (expected == "success" and job_attempt != 1)
            ):
                errors.append(f"provenance mismatch: {name} expected {expected}")
        if job.get("run_id") != run.get("id") or job.get("head_sha") != api.get(
            "head_sha"
        ):
            errors.append(f"provenance mismatch: job {name} belongs to another run")
        elif type(job_attempt) is not int or not 1 <= job_attempt <= attempt:
            errors.append(f"provenance mismatch: job {name} has an invalid attempt")
        elif job_attempt < attempt and job.get("conclusion") not in INHERITED:
            # A verdict-only rerun inherits finished green jobs; anything else is stale.
            errors.append(
                f"provenance mismatch: job {name} is stale evidence from attempt {job_attempt}"
            )
    return errors


def check_protection(policy, globs, label):
    return [
        f"{label} critical paths do not protect {path}"
        for path in policy["protectedPaths"]
        if not (globs and any_glob(tuple(globs)).match(path))
    ]


def critical_globs(config):
    if not isinstance(config, dict) or not isinstance(config.get("classes"), dict):
        raise EvidenceError("critical-path configuration is unreadable")
    return [glob for paths in config["classes"].values() for glob in paths]


def evaluate_policy(policy, other, evidence, inputs, authority):
    """Evaluate one plan with its own inventory and invocation inputs."""
    selection, checks_required = {}, True
    errors = check_provenance(policy, evidence)
    errors += plan_paths(policy, evidence["tree"])
    errors += check_plan_sources(policy, evidence["tree"], inputs["invocations"])
    errors += check_job_limits(policy, inputs["invocations"].get(policy["workflow"]))
    if evidence["event"] == "pull_request":
        found, selection, checks_required = check_selection(
            policy,
            evidence["needs"],
            evidence["tested"]["sha"],
            evidence["pr"]["base"],
            evidence.get("baseSelectorBlob"),
            authority,
        )
        errors += found
    errors += check_jobs(policy, other, evidence, selection, checks_required)
    found, deviations = check_inventory(
        policy,
        evidence["tree"],
        evidence.get("baseTree"),
        inputs["candidate"],
        inputs["base"],
        inputs["invocations"],
    )
    return errors + found, deviations


def plan_paths(policy, tree):
    """A plan's selector, inventory and invocation files must exist on the tested tree."""
    inventory = policy["inventory"]
    named = [
        ("selector", policy["selection"]["selector"]),
        ("unit list", inventory["unitList"]),
        ("inventory config", inventory["config"]),
    ]
    named += [
        ("executor", entry["invokedBy"]) for entry in inventory["executors"].values()
    ]
    named += [
        ("runner", path)
        for entry in inventory["runners"].values()
        for path in entry["invokedBy"]
    ]
    named += [("workflow", policy["workflow"])]
    named += [("image inventory", path) for path in image_inventory_paths(policy)]
    return [
        f"plan {label} {path} is not tracked on the tested tree"
        for label, path in named
        if path not in tree
    ]


def image_inventory_paths(policy):
    return [
        spec["matrixLegs"]["inventory"]["path"]
        for spec in policy["jobs"].values()
        if "matrixLegs" in spec
    ]


def check_plan_sources(policy, tree, invocations):
    """The selector must be a Node module the plan's workflow runs, and each image
    inventory must parse into named rows; a tracked but unrelated file is neither."""
    errors = []
    selector = policy["selection"]["selector"]
    workflow = policy["workflow"]
    if not selector.endswith(".mjs"):
        errors.append(f"plan selector {selector} is not a Node selector module")
    elif selector in tree and normal(selector) not in selection_invoked(
        invocations.get(workflow) if isinstance(invocations.get(workflow), str) else ""
    ):
        errors.append(
            f"plan selector {selector} is not run by {workflow} "
            f"(job {SELECTION_JOB}, step {SELECTION_STEP})"
        )
    for spec in policy["jobs"].values():
        if "matrixLegs" not in spec:
            continue
        inventory = spec["matrixLegs"]["inventory"]
        path = inventory["path"]
        if path not in tree:
            continue  # plan_paths reports it
        try:
            rows = json.loads(invocations.get(path))
        except (TypeError, ValueError):
            errors.append(f"plan image inventory {path} is missing or not JSON")
            continue
        if (
            not isinstance(rows, list)
            or not rows
            or not all(
                isinstance(row, dict)
                and named(row.get(inventory["key"]))
                and row.get(inventory["pendingWhen"], False) in (True, False)
                for row in rows
            )
        ):
            errors.append(f"plan image inventory {path} has no named image rows")
    return errors


def plan_inputs(raw, label, pull, fallback_base=None):
    """Read one plan's gathered inventory and invocation sources."""
    if not isinstance(raw, dict):
        raise EvidenceError(f"{label} inputs are missing")
    inventory = raw.get("inventory") or {}
    invocations = raw.get("invocations")
    if not isinstance(invocations, dict):
        raise EvidenceError(f"{label} invocation sources are missing")
    base = None
    if pull:
        if inventory.get("base") is None and fallback_base is not None:
            # The plan names inventory files the base does not hold yet.
            base = fallback_base
        else:
            base = read_inventory(inventory.get("base"), f"{label} base")
    return {
        "candidate": read_inventory(inventory.get("candidate"), f"{label} candidate"),
        "base": base,
        "invocations": invocations,
    }


def plan_changes(base, candidate):
    changes = []
    for key in sorted(set(base) | set(candidate)):
        if key == "jobs":
            for job in sorted(set(base["jobs"]) | set(candidate["jobs"])):
                if base["jobs"].get(job) != candidate["jobs"].get(job):
                    changes.append(f"candidate plan changes job {job}")
        elif base.get(key) != candidate.get(key):
            changes.append(f"candidate plan changes {key}")
    return changes


def tree_of(evidence, key):
    tree = evidence.get(key)
    if (
        not isinstance(tree, dict)
        or not tree
        or set(map(type, tree)) != {str}
        or set(map(type, tree.values())) != {str}
        or not SHA_LINES.fullmatch("\n".join(tree.values()))
    ):
        raise EvidenceError(f"{key} must map every tracked path to its blob")
    return tree


def evaluate(evidence):
    """Evaluate one evidence object. Returns a JSON-serialisable report."""
    report = {"status": "pass", "errors": [], "deviations": [], "notes": []}
    try:
        if not isinstance(evidence, dict):
            raise EvidenceError("evidence must be an object")
        event = evidence.get("event")
        pull = event == "pull_request"
        if not pull and not (
            event in ("schedule", "workflow_dispatch") and evidence.get("tier3") is True
        ):
            raise EvidenceError(f"unexpected CI event {event}")
        if evidence.get("truncatedTree") is not False:
            raise EvidenceError("tracked file list is missing or truncated")
        tree_of(evidence, "tree")
        if pull:
            tree_of(evidence, "baseTree")
            if not isinstance(evidence.get("pr"), dict):
                raise EvidenceError("pull request identity is missing")
        base_policy = evidence.get("basePolicy")
        candidate_policy = evidence.get("candidatePolicy")
        if not pull:
            # Tier 3 runs on main, whose plan is the protected one.
            if base_policy is not None:
                raise EvidenceError("Tier 3 evidence has no base plan")
            base_policy = candidate_policy
        elif base_policy is None:
            if not (
                evidence.get("bootstrap") is True
                and evidence["pr"].get("base") == BOOTSTRAP_BASE
            ):
                raise EvidenceError("base plan is missing")
            base_policy = candidate_policy
            report["notes"].append(
                "verifier installation: the candidate plan is the authority on the pre-installation base"
            )
        elif evidence.get("bootstrap"):
            raise EvidenceError(
                "bootstrap evidence names a base that already has a plan"
            )
        schema = validate_policy(base_policy)
        if schema:
            raise EvidenceError("authority plan is invalid: " + "; ".join(schema))
        inventory = evidence.get("inventory") or {}
        inputs = {
            "candidate": read_inventory(inventory.get("candidate"), "candidate"),
            "base": read_inventory(inventory.get("base"), "base") if pull else None,
            "invocations": evidence.get("invocations") or {},
        }
        errors = []
        if VERIFIER_PATH not in evidence["tree"]:
            errors.append(f"candidate removes {VERIFIER_PATH}")
        errors += check_protection(
            base_policy, critical_globs(evidence.get("baseCritical")), "base"
        )
        errors += check_protection(
            base_policy, critical_globs(evidence.get("candidateCritical")), "candidate"
        )
        changed = candidate_policy is not None and candidate_policy != base_policy
        other = None
        deviations = []
        if changed:
            schema = validate_policy(candidate_policy)
            if schema:
                errors.append("candidate plan is invalid: " + "; ".join(schema))
            else:
                other = candidate_policy
        found, base_deviations = evaluate_policy(
            base_policy, other, evidence, inputs, base_policy
        )
        # Every protected-plan failure blocks, whatever the candidate plan says.
        errors += found
        deviations += base_deviations
        if other is not None:
            errors += check_protection(
                other, critical_globs(evidence.get("candidateCritical")), "candidate"
            )
            # The candidate plan is judged on its own inventory and invocation
            # files, gathered from the paths it names, never the base plan's.
            other_inputs = plan_inputs(
                evidence.get("candidateInputs"),
                "candidate plan",
                pull,
                inputs["base"],
            )
            shadow_errors, shadow_deviations = evaluate_policy(
                other, base_policy, evidence, other_inputs, base_policy
            )
            errors += [
                f"candidate plan: {error}"
                for error in shadow_errors
                if error not in found
            ]
            deviations += shadow_deviations + plan_changes(base_policy, other)
            report["notes"].append("candidate plan differs from base; both must pass")
        elif candidate_policy is None:
            errors.append(f"candidate removes {POLICY_PATH}")
        report["errors"] = sorted(set(errors))
        report["deviations"] = sorted(set(deviations))
        if report["errors"]:
            report["status"] = "fail"
    except (
        EvidenceError,
        KeyError,
        TypeError,
        ValueError,
        AttributeError,
        re.error,
    ) as error:
        report["status"] = "invalid"
        report["errors"] = [f"invalid evidence: {error}"]
    return report


EXIT = {"pass": 0, "fail": 1, "invalid": 2}


def assign(node, path, value, delete):
    """A copy of `node` with the object member at `path` set or deleted.

    Only the objects along the path are copied, so cases share every other value.
    """
    if not isinstance(node, dict) or not path:
        raise EvidenceError("batch change path does not name an object member")
    copy = dict(node)
    head, rest = path[0], path[1:]
    if rest:
        copy[head] = assign(node.get(head), rest, value, delete)
    elif delete:
        copy.pop(head, None)
    else:
        copy[head] = value
    return copy


def batch_evidence(batch):
    """Rebuild each case's evidence from its named base and its changes."""
    bases = batch["bases"]
    for case in batch["cases"]:
        evidence = bases[case["base"]]
        for path, value in case.get("set", []):
            evidence = assign(evidence, path, value, False)
        for path in case.get("delete", []):
            evidence = assign(evidence, path, None, True)
        yield evidence


# ---------------------------------------------------------------- live gathering


def unique_fields(pairs):
    if len(dict(pairs)) != len(pairs):
        raise EvidenceError("duplicate evidence field")
    return dict(pairs)


def read_native(context, name, job, artifacts, download):
    """Bind the archive to the actual producer, including inherited successes."""
    return read_archive(
        context, name, job, artifacts, download, "native", "evidence.json", "suites"
    )["suites"]


def read_walltime(context, name, job, artifacts, download):
    """Read the producer's full-file wall times from their own bound archive."""
    return read_archive(
        context,
        name,
        job,
        artifacts,
        download,
        "native-walltime",
        "walltime.json",
        "files",
        "test_timeouts_ms",
    )


def read_archive(context, name, job, artifacts, download, prefix, member, *fields):
    leg = job["name"]
    attempt = str(job["run_attempt"])
    slug = re.sub("[^a-zA-Z0-9-]", "_", leg)
    matches = [a for a in artifacts if a["name"] == f"{prefix}-{attempt}-{slug}"]
    if len(matches) != 1:
        raise EvidenceError(
            f"{leg}: expected one {prefix} artifact for attempt {attempt}"
        )
    artifact = matches[0]
    run = artifact["workflow_run"]
    key = artifact["id"]
    if not (
        type(key) is int
        and key > 0
        and 0 < artifact["size_in_bytes"] <= 16 * 1024 * 1024
        and artifact["expired"] is False
        and run["id"] == job["run_id"] == int(context["run_id"])
        and run["head_sha"] == job["head_sha"] == context["head_sha"]
        and job["conclusion"] == "success"
        and job["started_at"] <= artifact["created_at"] <= job["completed_at"]
        and re.fullmatch("sha256:[0-9a-f]{64}", artifact["digest"])
    ):
        raise EvidenceError(f"{leg}: invalid artifact binding")
    data = download(key)
    if (
        len(data) != artifact["size_in_bytes"]
        or "sha256:" + hashlib.sha256(data).hexdigest() != artifact["digest"]
    ):
        raise EvidenceError(f"{leg}: artifact digest mismatch")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if (
            archive.namelist() != [member]
            or archive.infolist()[0].file_size > 16 * 1024 * 1024
        ):
            raise EvidenceError(f"{leg}: unexpected archive contents")
        report = json.loads(archive.read(member), object_pairs_hook=unique_fields)
    if set(report) != {"provenance", *fields} or report["provenance"] != dict(
        context, job=name, leg=leg, run_attempt=attempt
    ):
        raise EvidenceError(f"{leg}: {prefix} provenance mismatch")
    return report


def validate_gap(config, gap, today):
    keys = {"scope", "id", "owner", "tracking", "due", "reason"}
    if (
        not isinstance(gap, dict)
        or set(gap) != keys
        or not all(isinstance(x, str) and x.strip() for x in gap.values())
        or gap["owner"] != config["gap_owner"]
        or gap["tracking"] != config["gap_tracking"]
        or not (
            (gap["scope"] == "unit" and gap["id"] == "baseline-comparison")
            or (gap["scope"] == "file" and valid_file(gap["id"]))
        )
    ):
        raise EvidenceError(f"invalid cost gap: {gap!r}")
    try:
        due = date.fromisoformat(gap["due"])
    except ValueError as error:
        raise EvidenceError(f"invalid gap due: {gap['id']}") from error
    if due.isoformat() != gap["due"] or due < today:
        raise EvidenceError(f"invalid or expired cost gap: {gap['id']}")


def valid_file(path):
    return (
        isinstance(path, str)
        and path.startswith("tests/")
        and all(part not in ("", ".", "..") for part in path.split("/"))
    )


# Runner attribution may only normalize by an untouched control cohort. These
# shared runner and harness inputs always invalidate it, and inert patterns may
# never cover code that a unit file can execute.
ATTRIBUTION_INVALIDATION = {
    ".github/actions/**",
    ".github/ci-evidence/**",
    "scripts/affected-unit-tests.mjs",
    "scripts/ci-selection.mjs",
    "scripts/hosted-ci*",
    "scripts/test-unit.mjs",
    "tests/helpers/**",
    "tests/hosted-ci-support.mjs",
}
EXECUTED_PROBES = (
    ".github/actions/ci-pnpm/action.yml",
    ".github/ci-evidence/verify.py",
    "app/page.tsx",
    "lib/example.ts",
    "package.json",
    "packages/core/src/example.ts",
    "patches/example.patch",
    "scripts/example.mjs",
    "services/control-api/src/example.ts",
    "tests/example-support.mjs",
    "tests/example.test.mjs",
    "tests/fixtures/example.json",
    "tests/helpers/example.mjs",
    "tsconfig.json",
    "vitest.config.ts",
)
# ci.yml and every local reusable workflow it calls are part of the runner
# toolchain whatever the ledger lists. They override inert patterns such as
# ".github/workflows/**", which stay valid for workflows CI never calls.
CI_WORKFLOW = ".github/workflows/ci.yml"
CI_WORKFLOWS = frozenset(
    {
        CI_WORKFLOW,
        ".github/workflows/branch-image.yml",
        ".github/workflows/clamav-runtime.yml",
        ".github/workflows/codeql.yml",
        ".github/workflows/privacy.yml",
        ".github/workflows/zammad-compatibility.yml",
    }
)
# Any mention counts as a call, so the closure can only over-approximate.
LOCAL_WORKFLOW = re.compile(r"\./(\.github/workflows/[A-Za-z0-9._/-]+\.ya?ml)\b")


def ci_workflows(read):
    """ci.yml and every local workflow reachable from it in the tested tree.

    read(path) returns the file text or None. A missing or unreadable file
    raises, so a graph that cannot be read never normalizes a workflow.
    """
    if read is None:
        raise EvidenceError("no reader for the CI workflow graph")
    seen, queue = {CI_WORKFLOW}, [CI_WORKFLOW]
    while queue:
        path = queue.pop()
        text = read(path)
        if not isinstance(text, str):
            raise EvidenceError(f"unreadable CI workflow {path}")
        for callee in LOCAL_WORKFLOW.findall(text):
            if callee not in seen:
                seen.add(callee)
                queue.append(callee)
    return seen


def validate_attribution(rules):
    numbers = (int, float)
    if (
        not isinstance(rules, dict)
        or set(rules)
        != {
            "method",
            "scope",
            "statistic",
            "clamp_min",
            "clamp_max",
            "min_control_files",
            "min_control_seconds",
            "inert_patterns",
            "global_invalidation_patterns",
        }
        or rules["method"] != "median_control_ratio"
        or rules["scope"] != "observation"
        or rules["statistic"] != "median"
        or type(rules["clamp_min"]) not in numbers
        or rules["clamp_min"] != 1
        or type(rules["clamp_max"]) not in numbers
        or not 1 < rules["clamp_max"] <= 1.5
        or type(rules["min_control_files"]) is not int
        or not 10 <= rules["min_control_files"] <= 100
        or type(rules["min_control_seconds"]) not in numbers
        or not 0.5 <= rules["min_control_seconds"] <= HARD_CEILING
        or not isinstance(rules["inert_patterns"], list)
        or not all(strings([p]) for p in rules["inert_patterns"])
        or not strings(rules["global_invalidation_patterns"])
        or any(
            len(set(rules[k])) != len(rules[k])
            for k in ("inert_patterns", "global_invalidation_patterns")
        )
        or not ATTRIBUTION_INVALIDATION <= set(rules["global_invalidation_patterns"])
        or any(matches(probe, rules["inert_patterns"]) for probe in EXECUTED_PROBES)
    ):
        raise EvidenceError("invalid runner attribution")


def validate_budget(config, today):
    limits = {
        "ceiling_seconds": HARD_CEILING,
        "noise_margin_seconds": 2,
        "noise_margin_ratio": 0.25,
        "max_history_age_days": 35,
    }
    if (
        not isinstance(config, dict)
        # Without runner attribution every observation keeps scale 1.0.
        or set(config) - {"runner_attribution"}
        != set(limits)
        | {
            "baseline_statistic",
            "toolchain_files",
            "history_runs",
            "confirmation",
            "gaps",
            "gap_owner",
            "gap_tracking",
        }
        or any(
            type(config[k]) not in (int, float) or not 0 < config[k] <= cap
            for k, cap in limits.items()
        )
        or type(config["max_history_age_days"]) is not int
        or type(config["history_runs"]) is not int
        or not 1 <= config["history_runs"] <= 10
        or config["baseline_statistic"] != "median"
        or not isinstance(config["gap_owner"], str)
        or not config["gap_owner"].strip()
        or not isinstance(config["gap_tracking"], str)
        or not re.fullmatch(r"https://[^/\s]+/\S+", config["gap_tracking"])
        or not isinstance(config["gaps"], list)
        or not strings(config["toolchain_files"])
        or not {
            "package.json",
            "pnpm-lock.yaml",
            ".github/actions/ci-pnpm/action.yml",
            ".github/actions/ci-pnpm/bootstrap.sh",
            ".github/workflows/ci.yml",
        }
        <= set(config["toolchain_files"])
        or len(set(config["toolchain_files"])) != len(config["toolchain_files"])
        or config["confirmation"]
        != dict(
            mode="sequential",
            observations=2,
            attempt=1,
            statistic="all",
            stop="fixed",
        )
        or type(config["confirmation"]["attempt"]) is not int
        or type(config["confirmation"]["observations"]) is not int
    ):
        raise EvidenceError("invalid cost budget")
    if "runner_attribution" in config:
        validate_attribution(config["runner_attribution"])
    seen = set()
    for gap in config["gaps"]:
        validate_gap(config, gap, today)
        if gap["id"] in seen:
            raise EvidenceError(f"duplicate cost gap: {gap['id']}")
        seen.add(gap["id"])


def conflict_gap(config, file, today, prior=None):
    gap = (
        prior
        if prior is not None
        else dict(
            scope="file",
            id=file,
            owner=config["gap_owner"],
            tracking=config["gap_tracking"],
            due=(today + timedelta(days=14)).isoformat(),
            reason="conflict_gap: missing or conflicting unit comparison",
        )
    )
    validate_gap(config, gap, today)
    if gap["id"] != file:
        raise EvidenceError("cost gap belongs to another file")
    return gap


def valid_seconds(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def noise_limit(config, baseline):
    return min(
        config["ceiling_seconds"],
        max(
            baseline * (1 + config["noise_margin_ratio"]),
            baseline + config["noise_margin_seconds"],
        ),
    )


def scaled_limit(config, limit, scale):
    """A budget on one runner. The 30-second ceiling always applies to raw seconds."""
    return min(config["ceiling_seconds"], limit * scale)


def attribution_scope(config, evidence, executed, read=None):
    """Paths whose blob is identical at the PR base and in the tested tree.

    None (scale 1.0) unless every changed path is inert or an executed unit
    file. Any toolchain, shared-harness, source or unknown change, and any
    run without both trusted trees, fails closed: the gate has no import
    closure for them, so untouched files could share the regression. An
    edited unit file is never a control. A file importing it can remain one,
    so the median over at least min_control_files bounds that effect.

    The toolchain override runs before inert patterns. It covers the ledger's
    toolchain files, CI_WORKFLOWS and every workflow ci.yml reaches in the
    tested tree through read(path), so a list omission cannot normalize one.
    """
    rules = config.get("runner_attribution")
    base, head = evidence.get("baseTree"), evidence.get("tree")
    if rules is None:
        return None, "runner attribution is not configured"
    if not evidence.get("pr") or not isinstance(base, dict) or not head:
        return None, "no trusted base and tested trees"
    changed = sorted(p for p in base.keys() | head.keys() if base.get(p) != head.get(p))
    workflows = None
    for path in changed:
        if (
            path in config["toolchain_files"]
            or path in CI_WORKFLOWS
            or matches(path, rules["global_invalidation_patterns"])
        ):
            return None, f"global change {path}"
        if path.startswith(".github/workflows/"):
            if workflows is None:
                try:
                    workflows = ci_workflows(read)
                except EvidenceError as error:
                    return None, f"{error} for changed {path}"
            if path in workflows:
                return None, f"global change {path}"
        if not (
            matches(path, rules["inert_patterns"])
            or (path in executed and path in head)
        ):
            return None, f"unattributed change {path}"
    stable = {p: b for p, b in head.items() if base.get(p) == b and is_sha(b)}
    return stable, f"all {len(changed)} changed paths are attributable"


def runner_scale(config, times, baselines, stable):
    """One observation's runner factor: the median ratio over its own controls.

    A control ran in this observation, has the same blob at base and head
    and a comparable baseline of at least min_control_seconds. Too few
    controls fail closed. The factor never tightens a budget and is capped.
    Returns (scale, control count, observed median or None).
    """
    rules = config.get("runner_attribution")
    if rules is None or stable is None:
        return 1.0, 0, None
    ratios = [
        times[f] / baselines[f]
        for f in sorted(times)
        if f in stable
        and baselines.get(f, 0) >= rules["min_control_seconds"]
        and valid_seconds(times[f])
    ]
    if len(ratios) < rules["min_control_files"]:
        return 1.0, len(ratios), None
    observed = median(ratios)
    scale = min(rules["clamp_max"], max(rules["clamp_min"], observed))
    return scale, len(ratios), observed


def leg_scale(config, leg, times, baselines, stable):
    scale, controls, observed = runner_scale(config, times, baselines, stable)
    print(f"runner attribution {leg}: scale {scale} from {controls} controls")
    if scale > 1 + config["noise_margin_ratio"]:
        cost_warning(
            "ci.runner_slowdown",
            "runner_slowdown",
            leg=leg,
            controls=controls,
            scale=scale,
            observed=observed,
        )
    return scale


def cost_decision(
    config,
    files,
    history,
    repo,
    workflow,
    toolchain,
    now,
    workload,
    previous=None,
    legs=None,
    stable=None,
):
    """Return (suspects with unscaled limits, gaps, comparable baselines).

    legs maps each runner observation to its files. Without legs or stable
    paths every observation keeps a runner scale of 1.0.
    """
    validate_budget(config, now.date())
    seen, cohort, suspects, gaps = set(), [], {}, {}
    prior = {g["id"]: g for g in config["gaps"] if g["scope"] == "file"}
    # History was validated at issuance. Only unresolved comparisons below
    # need to meet their original deadline on this run.
    for name, gap in (previous or {}).items():
        if name in files and (name not in prior or gap["due"] < prior[name]["due"]):
            prior[name] = gap
    for row in history:
        try:
            created = datetime.fromisoformat(row["created_at"].replace("Z", "+00:00"))
            trusted = (
                set(row)
                == {
                    "repository",
                    "workflow",
                    "branch",
                    "attempt",
                    "cached",
                    "conclusion",
                    "run_id",
                    "created_at",
                    "toolchain",
                    "files",
                    "workload",
                }
                and row["repository"] == repo
                and row["workflow"] == workflow
                and row["branch"] == "main"
                and row["conclusion"] == "success"
                and type(row["attempt"]) is int
                and row["attempt"] == 1
                and row["cached"] is False
                and type(row["run_id"]) is int
                and row["run_id"] > 0
                and row["run_id"] not in seen
                and created.utcoffset() == timedelta(0)
                and created <= now
                and re.fullmatch("[0-9a-f]{64}", row["toolchain"])
                and row["workload"] in ("fast", "full")
                and isinstance(row["files"], dict)
                and row["files"]
                and all(
                    valid_file(k) and valid_seconds(v) for k, v in row["files"].items()
                )
            )
        except (AttributeError, KeyError, TypeError, ValueError, OverflowError):
            trusted = False
        if not trusted:
            raise EvidenceError("untrusted or duplicate main cost sample")
        seen.add(row["run_id"])
        if (
            row["toolchain"] != toolchain
            or row["workload"] != workload
            or now - created > timedelta(days=config["max_history_age_days"])
        ):
            print(f"::warning::recent_gap: excluded incomparable run {row['run_id']}")
            continue
        cohort.append(row)
    baselines, limits = {}, {}
    for file, seconds in files.items():
        if not valid_seconds(seconds):
            raise EvidenceError(f"{file}: invalid wall time")
        samples = sorted(r["files"][file] for r in cohort if file in r["files"])
        # A split at the median leaves neither cluster with a majority.
        middle = len(samples) // 2
        conflict = (
            samples
            and len(samples) % 2 == 0
            and samples[middle] > noise_limit(config, samples[middle - 1])
        )
        if not samples or median(samples) == 0 or conflict:
            gap = conflict_gap(config, file, now.date(), prior.get(file))
            if file not in prior and history and not conflict:
                gap["reason"] = "recent_gap: no comparable nonzero file baseline"
            gaps[file] = gap
        else:
            baselines[file] = median(samples)
            limits[file] = noise_limit(config, baselines[file])
    # Each leg ran on its own runner, so each is normalized by its own controls.
    scales = {}
    if legs is not None:
        if {f for times in legs.values() for f in times} != set(files):
            raise EvidenceError("cost legs do not match the measured files")
        for leg, times in legs.items():
            scale = leg_scale(config, leg, times, baselines, stable)
            scales.update(dict.fromkeys(times, scale))
    for file, seconds in files.items():
        # Suspects keep the unscaled budget. Every observation scales it by
        # its own runner factor, and the ceiling is never scaled.
        limit = limits.get(file, config["ceiling_seconds"])
        if seconds > scaled_limit(config, limit, scales.get(file, 1.0)):
            suspects[file] = limit
    return suspects, gaps, baselines


def confirm_cost(config, limit, samples, scales=None):
    """Each observation is judged against the budget scaled by its own runner."""
    plan = config["confirmation"]
    scales = [1.0] * len(samples) if scales is None else scales
    cap = config.get("runner_attribution", {}).get("clamp_max", 1.0)
    if (
        len(samples) != plan["observations"]
        or len(scales) != len(samples)
        or any(not valid_seconds(s) or not 1 <= s <= cap for s in scales)
        or any(
            type(s["attempt"]) is not int
            or s["attempt"] != plan["attempt"]
            or type(s["job_id"]) is not int
            or s["job_id"] <= 0
            or not valid_seconds(s["seconds"])
            for s in samples
        )
        or len({s["job_id"] for s in samples}) != len(samples)
    ):
        raise EvidenceError("missing, repeated or invalid isolated cost observation")
    breaches = [
        s["seconds"] > scaled_limit(config, limit, scale)
        for s, scale in zip(samples, scales)
    ]
    if all(breaches):
        raise EvidenceError(f"unit cost exceeds {limit}s after confirmation: {samples}")
    return any(breaches)


def walltime_files(rows):
    """The files a leg executed: assigned unit files and Python test suites."""
    unit = {
        file for row in rows if row["suite"] == "unit-files" for file in row["selected"]
    }
    python = {row["suite"] for row in rows if row["suite"].endswith(".py")}
    return unit | python, unit


def check_walltime(leg, rows, report):
    """Every executed file has one finite, non-negative full-file wall time, and
    every unit file ran under a bounded per-test hang timeout."""
    expected, unit = walltime_files(rows)
    files, limits = report["files"], report["test_timeouts_ms"]
    if not isinstance(files, dict) or set(files) != expected:
        raise EvidenceError(f"{leg}: wall times do not match the executed files")
    for file, seconds in files.items():
        if not valid_seconds(seconds):
            raise EvidenceError(f"{leg}: invalid wall time for {file}")
    if not isinstance(limits, dict) or set(limits) != unit:
        raise EvidenceError(f"{leg}: unit files without a test timeout")
    for file, limit in limits.items():
        if type(limit) is not int or not 0 < limit <= UNIT_TEST_TIMEOUT_MAX_MS:
            raise EvidenceError(f"{leg}: unbounded test timeout for {file}")


def check_job_limits(policy, source):
    """Each planned job that runs steps sets a literal, bounded timeout-minutes.
    An expression, alias, zero, missing or excessive limit fails closed."""
    if not isinstance(source, str):
        return [f"plan workflow {policy['workflow']} is unreadable for job limits"]
    jobs, current, inside = {}, None, False
    for line in source.splitlines():
        if line and not line[0].isspace() and not line.startswith("#"):
            inside, current = line.rstrip() == "jobs:", None
            continue
        if not inside:
            continue
        key = JOB_KEY.fullmatch(line)
        if key:
            current = jobs.setdefault(key.group(1), {})
            continue
        field = JOB_FIELD.fullmatch(line)
        if current is not None and field:
            current.setdefault(field.group(1), []).append(field.group(2) or "")
    errors = []
    for name in policy["jobs"]:
        fields = jobs.get(name)
        if fields is None:
            errors.append(f"job {name} is missing from {policy['workflow']}")
            continue
        if "uses" in fields:
            continue  # A reusable workflow call sets limits in the called jobs.
        values = fields.get("timeout-minutes", [])
        literal = LITERAL_MINUTES.fullmatch(values[0]) if len(values) == 1 else None
        if not literal or int(literal.group(1)) > JOB_TIMEOUT_MAX_MINUTES:
            errors.append(
                f"job {name} needs one literal timeout-minutes from 1 to "
                f"{JOB_TIMEOUT_MAX_MINUTES}, not {values or 'none'}"
            )
    return errors


def reconcile(row, allowed, partition=False):
    suite = row["suite"]
    if (
        set(row) != {"suite", "discovered", "selected", "results", "errors", "filters"}
        or row["errors"] != []
        or row["filters"] != []
    ):
        raise EvidenceError(f"{suite}: collection error or filter")
    discovered, selected = row["discovered"], row["selected"]
    if not discovered or not isinstance(row["results"], list):
        raise EvidenceError(f"{suite}: empty discovery")
    for ids in (discovered, selected):
        if (
            not strings(ids)
            or (not ids and suite != "unit-files")
            or len(set(ids)) != len(ids)
        ):
            raise EvidenceError(f"{suite}: invalid, empty or duplicate inventory")
    if not set(selected) <= set(discovered) or (
        not partition and len(selected) != len(discovered)
    ):
        raise EvidenceError(f"{suite}: selection mismatch")
    remaining = set(selected)
    for result in row["results"]:
        if not strings(result) or len(result) != 2:
            raise EvidenceError(f"{suite}: invalid terminal result")
        key, status = result
        if key not in remaining or (status != "pass" and (key, status) not in allowed):
            raise EvidenceError(
                f"{suite}: unexpected, duplicate or non-passing terminal result"
            )
        remaining.remove(key)
    if remaining:
        raise EvidenceError(f"{suite}: incomplete execution")


def native_jobs(policy, needs, event):
    pull = event == "pull_request"
    selection = needs["changes"]["outputs"]
    for name, spec in policy["jobs"].items():
        if not job_required(spec, event, selection):
            continue
        for leg in spec.get("legs", []):
            suites = list(policy["nativeSuites"].get(leg, []))
            if leg == "Lint" and not pull:
                suites.append("tests/test_public_privacy.py")
            if leg.startswith("Unit ") and pull and selection["checks"] == "false":
                continue
            if name == "application-e2e":
                locale, roles = leg.split("(")[1].rstrip(")").split(", ")[:2]
                suites = [locale + "/" + role for role in roles.split(",")]
            if name == "platform-operator-e2e":
                suites = [name + "-" + leg.split("(")[1].rstrip(")")]
            if name in ("storybook", "keycloak-identity"):
                suites = [name]
            if name == "integration":
                suites = ["postgres"]
            if suites:
                yield name, leg, suites


def allowed_skips(policy, suite, ids):
    if "/" not in suite or suite.endswith(".py"):
        return set()
    locale, role = suite.split("/")
    allowed = set()
    for key in ids:
        project, file, _ = key.split("/", 2)
        for rule in policy["browserApplicability"]:
            if all(
                value in rule.get(field, [value])
                for field, value in (
                    ("roles", role),
                    ("projects", project),
                    ("locales", locale),
                )
            ):
                continue
            for site in rule["sites"]:
                if site.split(":")[0] == file:
                    allowed.add((key, "skip:tests/e2e/" + site))
    return allowed


def cost_history(repo, workflow, config, cutoff, now):
    """Only scheduled main runs produce protected full-workload history."""
    endpoint = f"repos/{repo}/actions"
    runs = github(
        f"{endpoint}/workflows/{workflow.split('/')[-1]}/runs"
        "?branch=main&event=schedule&status=success&per_page=30"
        f"&created=%3C%3D{now.strftime('%Y-%m-%dT%H:%M:%SZ')}"
    )["workflow_runs"]
    candidates = []
    seen = set()
    for run in runs:
        if (
            run["repository"]["full_name"] != repo
            or run["path"] != workflow
            or run["head_branch"] != "main"
            or run["event"] != "schedule"
            or run["conclusion"] != "success"
            or run["status"] != "completed"
            or not is_sha(run["head_sha"])
            or type(run["id"]) is not int
            or run["id"] <= 0
            or run["id"] in seen
            or type(run["run_attempt"]) is not int
            or run["run_attempt"] < 1
        ):
            raise EvidenceError("untrusted main history source")
        seen.add(run["id"])
        created = datetime.fromisoformat(run["created_at"].replace("Z", "+00:00"))
        if created.utcoffset() != timedelta(0):
            raise EvidenceError("invalid main history timestamp")
        if created > now:
            continue
        if now - created > timedelta(days=config["max_history_age_days"]):
            print(f"::warning::recent_gap: main run {run['id']} aged out")
            continue
        # A later completion cannot change a decision on a verdict-only rerun.
        if run["updated_at"] <= cutoff and run["run_attempt"] == 1:
            candidates.append(run)

    def fetch(run):
        key, sha = run["id"], run["head_sha"]
        artifacts = github(f"{endpoint}/runs/{key}/artifacts?name=unit-cost-1-ci-gate")[
            "artifacts"
        ]
        if not artifacts and BUDGET_PATH not in tree_blobs(repo, sha):
            return None  # Before the protected history producer was installed.
        jobs = [j for j in attempt_listing(repo, key, 1) if j["name"] == "ci-gate"]
        if len(jobs) != 1 or jobs[0]["run_attempt"] != 1:
            raise EvidenceError("missing or repeated history producer")
        context = dict(
            repository=repo,
            event_name="schedule",
            base_sha=sha,
            head_sha=sha,
            tested_sha=sha,
            workflow=workflow,
            run_id=str(key),
        )
        report = read_archive(
            context,
            "ci-gate",
            jobs[0],
            artifacts,
            lambda item: github(f"{endpoint}/artifacts/{item}/zip", binary=True),
            "unit-cost",
            "cost.json",
            "files",
            "toolchain",
            "cached",
            "gaps",
            "workload",
        )
        if report["workload"] != "full" or not isinstance(report["gaps"], dict):
            raise EvidenceError("invalid scheduled cost report")
        for name, gap in report["gaps"].items():
            # Older reports can already have resolved gaps. Validate them at issuance.
            issued = datetime.fromisoformat(run["created_at"].replace("Z", "+00:00"))
            conflict_gap(config, name, issued.date(), gap)
        return (
            dict(
                repository=repo,
                workflow=workflow,
                branch=run["head_branch"],
                attempt=run["run_attempt"],
                conclusion=run["conclusion"],
                run_id=key,
                created_at=run["created_at"],
                cached=report["cached"],
                files=report["files"],
                toolchain=report["toolchain"],
                workload=report["workload"],
            ),
            report["gaps"],
        )

    with ThreadPoolExecutor(max_workers=3) as pool:
        samples = [
            s for s in pool.map(fetch, candidates[: config["history_runs"]]) if s
        ]
    return [s[0] for s in samples], samples[0][1] if samples else {}


def verify_confirmation(
    config,
    context,
    evidence,
    artifacts,
    originals,
    suspects,
    baselines=None,
    stable=None,
):
    jobs = [j for j in evidence["jobs"] if j["name"] == CONFIRMATION]
    if len(jobs) != 1 or confirmation_flag(evidence) != str(bool(suspects)).lower():
        raise EvidenceError("missing or inconsistent cost confirmation decision")
    job = jobs[0]
    if not suspects:
        if job["status"] != "completed" or job["conclusion"] != "skipped":
            raise EvidenceError("unexpected unit confirmation execution")
        return {}
    if (
        job["status"] != "completed"
        or job["run_attempt"] != 1
        or job["conclusion"] != "success"
    ):
        raise EvidenceError("confirmation requires a successful first attempt")

    def download(key):
        return github(
            f"repos/{context['repository']}/actions/artifacts/{key}/zip", binary=True
        )

    rows = read_native(context, CONFIRMATION, job, artifacts, download)
    report = read_walltime(context, CONFIRMATION, job, artifacts, download)
    check_walltime(CONFIRMATION, rows, report)
    # Replay the same shards in sequence, including the same tests and assignment.
    expected = [row for leg in sorted(originals) for row in originals[leg][0]]
    if len(rows) != len(expected):
        raise EvidenceError("confirmation suite count mismatch")
    for row, original in zip(rows, expected):
        reconcile(row, set(), row["suite"] == "unit-files")
        if row["suite"] != original["suite"] or sorted(row["selected"]) != sorted(
            original["selected"]
        ):
            raise EvidenceError("confirmation changed the unit workload")
    gaps = {}
    baselines = baselines or {}
    for leg, (_, times, producer) in originals.items():
        if producer["completed_at"] > job["started_at"]:
            raise EvidenceError("confirmation overlapped its initial observation")
        if not set(times) <= set(report["files"]):
            raise EvidenceError(f"{leg}: confirmation is missing measured files")
        # The confirmation replays each shard in turn on another runner. Each
        # replay is its own observation, judged only by that shard's controls.
        repeats = {f: report["files"][f] for f in times}
        scales = [
            runner_scale(config, times, baselines, stable)[0],
            leg_scale(config, f"{CONFIRMATION} {leg}", repeats, baselines, stable),
        ]
        for file, seconds in times.items():
            repeat = repeats[file]
            samples = [
                dict(job_id=j["id"], attempt=j["run_attempt"], seconds=t)
                for j, t in ((producer, seconds), (job, repeat))
            ]
            try:
                disagreement = confirm_cost(
                    config,
                    suspects.get(file, config["ceiling_seconds"]),
                    samples,
                    scales,
                )
            except EvidenceError as error:
                raise EvidenceError(f"{leg}: {file}: {error}") from error
            if disagreement:
                print(f"cost disagreement {file}: {samples}")
                gaps[file] = samples
    return gaps


REQUIRED_RULES = {
    "ci.pr_feedback",
    "ci.job_wait",
    "ci.job_setup",
    "ci.tier3_wall_clock",
    "ci.job_limits",
    "ci.shard_skew",
    "ci.low_reduction_ratio",
}


def read_routes(raw, repo):
    routes = json.loads(raw, object_pairs_hook=unique_fields)
    if (
        routes["repo"] != repo
        or type(routes["schema_version"]) is not int
        or routes["schema_version"] != 1
        or not strings(routes["required"])
        or set(routes["required"]) != REQUIRED_RULES
        or len(routes["required"]) != len(REQUIRED_RULES)
        or not strings(routes["monitor"])
        or not {"ci.cache_mismatch", "ci.cost_drift", "ci.runner_slowdown"}
        <= set(routes["monitor"])
        or routes["primary"] != "synthetic:delivery"
        or routes["alternate"] != "synthetic:independent"
        or routes["max_age_hours"] != 24
        or routes["review_days"] != 30
        or set(routes["review_metrics"])
        != {
            "confirmed_defects",
            "escapes",
            "false_positives",
            "runner_minutes",
            "feedback_seconds",
        }
    ):
        raise EvidenceError("invalid monitor routes")
    reference = routes["reference"]
    if reference is not None and (
        not isinstance(reference, dict)
        or type(reference["run_id"]) is not int
        or reference["run_id"] <= 0
        or not re.fullmatch("[0-9a-f]{64}", reference["toolchain"])
        or not valid_seconds(reference["critical_seconds"])
        or not reference["critical_seconds"]
        or not isinstance(reference["files"], dict)
        or not isinstance(reference["controls"], dict)
        or not reference["controls"]
        or not reference["controls"].keys() < reference["files"].keys()
        or not all(
            valid_file(k) and valid_seconds(t) for k, t in reference["files"].items()
        )
        or not all(
            is_sha(blob) and reference["files"][k] > 0
            for k, blob in reference["controls"].items()
        )
    ):
        raise EvidenceError("invalid fixed drift reference")
    return routes


def fresh(timestamp, now, routes):
    if not isinstance(timestamp, str) or not re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z",
        timestamp,
    ):
        return False
    try:
        age = now - datetime.fromisoformat(timestamp[:-1] + "+00:00")
    except ValueError:
        return False
    return timedelta() <= age <= timedelta(hours=routes["max_age_hours"])


def feedback_condition(row):
    metrics = row["metrics"]
    count, expected = metrics["sample_count"], metrics["expected_count"]
    if (
        type(count) is not int
        or count < 0
        or (
            expected is not None
            and (type(expected) is not int or not count <= expected <= 150)
        )
    ):
        raise EvidenceError("invalid feedback sample")
    available = count == expected and count >= 30
    breaches = []
    for key in ("p50", "p95"):
        value = metrics[key + "_seconds"]
        if value is not None and not valid_seconds(value):
            raise EvidenceError("invalid feedback duration")
        breach = (
            None if value is None else (value >= 60 if key == "p50" else value > 120)
        )
        if metrics[key + "_breach"] is not breach:
            raise EvidenceError("incorrect feedback breach")
        if breach:
            breaches.append(key)
        available &= value is not None
    if row["complete"] and not available:
        raise EvidenceError("insufficient feedback evidence")
    if breaches and row["status"] == "PASS":
        raise EvidenceError("hidden feedback breach")
    return breaches


def machine_report(raw, code, routes, now):
    """Consume the compliance producer's single UTF-8 stdout object verbatim."""
    try:
        report = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_fields)
        json.dumps(report, allow_nan=False, ensure_ascii=False).encode("utf-8")
        if (
            type(report["schema_version"]) is not int
            or report["schema_version"] != 1
            or report["repo"] != routes["repo"]
            or not fresh(report["generated_at"], now, routes)
            or type(report["complete"]) is not bool
            or not isinstance(report["findings"], list)
        ):
            raise EvidenceError("invalid or stale machine report")
        seen = {}
        for row in report["findings"]:
            rule = row["id"]
            if (
                not re.fullmatch(r"[a-zA-Z0-9_.-]+", rule)
                or rule in seen
                or row["status"] not in ("PASS", "WARN", "FAIL", "DECLARED", "UNREAD")
                or type(row["complete"]) is not bool
                or row["status"] == "UNREAD"
                and row["complete"]
                or not isinstance(row["evidence"], str)
                or not isinstance(row["metrics"], dict)
            ):
                raise EvidenceError("invalid or duplicate finding")
            seen[rule] = row
        if not REQUIRED_RULES <= seen.keys():
            raise EvidenceError("missing required finding")
        feedback_condition(seen["ci.pr_feedback"])
        if report["complete"] and not all(seen[k]["complete"] for k in REQUIRED_RULES):
            raise EvidenceError("partial required evidence")
        expected = (
            2
            if not report["complete"]
            else int(any(r["status"] == "FAIL" for r in seen.values()))
        )
        if type(code) is not int or code != expected:
            raise EvidenceError("inconsistent machine exit")
        return report
    except (
        AttributeError,
        KeyError,
        TypeError,
        ValueError,
        OverflowError,
        RecursionError,
    ) as error:
        raise EvidenceError("malformed machine report") from error


def notify(routes, state, rule, condition, sink):
    key = json.dumps([routes["repo"], rule, condition], sort_keys=True)
    if key not in state["active"]:
        state["pending"][key] = sink
        state["active"][key] = rule
    return key


def deliver(state, sink, send):
    for key, destination in list(state["pending"].items()):
        if destination == sink:
            try:
                sent = send(sink, json.loads(key))
            except OSError:
                sent = False
            if sent is True:
                del state["pending"][key]


def watchdog(routes, state, now, send):
    """Independent of the producer. A missed run cannot check itself."""
    state.setdefault("pending", {})
    state.setdefault("active", {})
    faults = []
    if not fresh(state.get("heartbeat"), now, routes):
        faults.append("heartbeat")
    if routes["primary"] in state["pending"].values():
        faults.append("delivery")
    for fault in faults:
        notify(routes, state, "monitor." + fault, fault, routes["alternate"])
    deliver(state, routes["alternate"], send)
    if (
        not faults
        and state.get("complete")
        and fresh(state.get("generated"), now, routes)
    ):
        for key, rule in list(state["active"].items()):
            if (
                rule in ("monitor.heartbeat", "monitor.delivery")
                and key not in state["pending"]
            ):
                del state["active"][key]


def monitor(raw, code, routes, state, now, send):
    """State is caller-persisted JSON. Sinks acknowledge individual alerts."""
    state.setdefault("pending", {})
    state.setdefault("active", {})
    state["heartbeat"] = now.isoformat().replace("+00:00", "Z")
    state["complete"] = False
    current = set()
    recovered = {"monitor.report"}
    try:
        report = machine_report(raw, code, routes, now)
    except EvidenceError as error:
        notify(routes, state, "monitor.report", str(error), routes["primary"])
        report = None
    if report:
        state["generated"] = report["generated_at"]
        state["complete"] = report["complete"]
        for row in report["findings"]:
            rule, status = row["id"], row["status"]
            breaches = feedback_condition(row) if rule == "ci.pr_feedback" else []
            if row["complete"] and (
                status == "PASS"
                or status in ("WARN", "FAIL")
                and rule in routes["required"] + routes["monitor"]
            ):
                recovered.add(rule)
            if (
                status == "FAIL"
                or breaches
                or (status == "WARN" and rule in routes["required"] + routes["monitor"])
            ):
                condition = [
                    status,
                    breaches or row["metrics"].get("condition", row["metrics"]),
                ]
                current.add(notify(routes, state, rule, condition, routes["primary"]))
        if not report["complete"]:
            notify(routes, state, "monitor.report", "incomplete", routes["primary"])
    deliver(state, routes["primary"], send)
    if state["complete"]:
        for key, rule in list(state["active"].items()):
            if rule in recovered and key not in current and key not in state["pending"]:
                del state["active"][key]
    watchdog(routes, state, now, send)
    return report


def rule_review(routes, observations, now):
    start = now - timedelta(days=routes["review_days"])
    totals = {}
    for row in observations:
        if row["repo"] != routes["repo"] or not start < row["at"] <= now:
            continue
        values = totals.setdefault(
            row["id"],
            {
                k: set()
                if k in ("confirmed_defects", "escapes", "false_positives")
                else 0
                for k in routes["review_metrics"]
            },
        )
        for key, value in values.items():
            if isinstance(value, set):
                value.update(row[key])
            elif valid_seconds(row[key]):
                values[key] += row[key]
            else:
                raise EvidenceError("invalid rule cost")
    return {
        rule: {k: len(v) if isinstance(v, set) else v for k, v in values.items()}
        for rule, values in totals.items()
    }


def shard_skew(seconds):
    if (
        len(seconds) < 2
        or not all(valid_seconds(x) for x in seconds)
        or not sum(seconds)
    ):
        raise EvidenceError("missing shard times")
    ratio = max(seconds) * len(seconds) / sum(seconds)
    return dict(ratio=ratio, breach=ratio > 1.5)


def shard_costs(jobs):
    groups = {}
    for job in jobs:
        if job["conclusion"] != "success":
            continue
        name = job["name"]
        match = re.fullmatch(r"(.+ )([0-9]+)/([0-9]+)\)?", name)
        if match:
            label, index, count = match.groups()
        else:
            match = re.fullmatch(r"(.+\(browser-)([12])\)", name)
            if not match:
                continue
            label, index = match.groups()
            count = "2"
        group = groups.setdefault((label.strip(), int(count)), {})
        start, end = (
            datetime.fromisoformat(job[k].replace("Z", "+00:00"))
            for k in ("started_at", "completed_at")
        )
        if int(index) in group:
            raise EvidenceError("duplicate shard runtime")
        group[int(index)] = (end - start).total_seconds()
    results = {}
    for (label, count), group in groups.items():
        if set(group) != set(range(1, count + 1)):
            raise EvidenceError("missing shard runtime")
        results[label] = dict(
            seconds=list(group.values()), **shard_skew(list(group.values()))
        )
    return results


def drift(config, reference, files, previous, tree, critical):
    """Compare file work separately from elapsed critical path. Never train on the head."""
    base, controls = reference["files"], reference["controls"]
    if not controls or any(
        not is_sha(blob)
        or tree.get(name) != blob
        or not base.get(name)
        or not files.get(name)
        for name, blob in controls.items()
    ):
        raise EvidenceError("missing or changed drift controls")
    scale = median(files[k] / base[k] for k in controls)
    previous_scale = (
        median(previous[k] / base[k] for k in controls)
        if previous and all(previous.get(k) for k in controls)
        else None
    )

    def change(old, new):
        delta = new / scale - old
        ratio = delta / old if old else None
        return dict(
            seconds=delta,
            ratio=ratio,
            breach=(
                ratio is not None
                and delta > config["noise_margin_seconds"]
                and ratio > config["noise_margin_ratio"]
            ),
        )

    def work(sample):
        return sum(value for name, value in sample.items() if name not in controls)

    # Compare the entire residual cohort. Removed paths still cost their
    # reference amount, and every new split contributes even without an alias.
    fixed = change(work(base), work(files))
    individual = {
        name: change(base[name], files[name])
        for name in files.keys() & base.keys() - controls.keys()
    }
    changed = change(
        sum(base[k] for k in base.keys() - files.keys()),
        sum(files[k] for k in files.keys() - base.keys()),
    )
    path = change(reference["critical_seconds"], critical)
    return dict(
        reference_run=reference["run_id"],
        runner_factor=scale,
        runner_slowdown=scale > 1 + config["noise_margin_ratio"],
        cohort=fixed,
        layout=changed,
        critical=path,
        files=individual,
        previous=change(work(previous) / previous_scale, work(files))
        if previous_scale
        else None,
        breach=any(r["breach"] for r in [fixed, changed, path, *individual.values()]),
    )


def cost_warning(rule, condition, **metrics):
    event = dict(
        id=rule,
        status="WARN",
        complete=True,
        evidence=condition,
        metrics=dict(condition=condition, **metrics),
    )
    print("::warning::" + json.dumps(event))


def audit_costs(evidence, context, config, files, history, fingerprint, workload):
    jobs = evidence["jobs"]
    shards = shard_costs(jobs)
    for name, result in shards.items():
        if result["breach"]:
            cost_warning("ci.shard_skew", name, **result)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as stream:
        print("Shard wall time and slowest/mean", json.dumps(shards), file=stream)
    if workload != "full" or not files or evidence["run"]["attempt"] != 1:
        return
    repo = context["repository"]
    raw = github(
        f"repos/{repo}/contents/.github/ci-evidence/routes.json?ref={context['base_sha']}",
        raw=True,
    )
    reference = read_routes(raw, repo)["reference"]
    if not reference or reference["toolchain"] != fingerprint:
        cost_warning("ci.cost_drift", "no comparable reviewed reference")
        return
    if not all(
        evidence["tree"].get(k) == blob and files.get(k)
        for k, blob in reference["controls"].items()
    ):
        cost_warning("ci.cost_drift", "changed or unavailable control cohort")
        return
    previous = next(
        (
            r["files"]
            for r in history
            if r["workload"] == workload and r["toolchain"] == fingerprint
        ),
        None,
    )
    result = drift(
        config,
        reference,
        files,
        previous,
        evidence["tree"],
        max(shards["Unit"]["seconds"]),
    )
    for key, rule in (
        ("breach", "ci.cost_drift"),
        ("runner_slowdown", "ci.runner_slowdown"),
    ):
        if result[key]:
            cost_warning(rule, key, reference_run=reference["run_id"])
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as stream:
        print("Unit work and critical path", json.dumps(result), file=stream)


def cost_gate(evidence, context, artifacts, originals, shadow):
    repo, workflow = context["repository"], context["workflow"]
    # Both jobs use the same critical-review-protected ledger. A PR must
    # be able to close an expired base entry without an administrative bypass.
    ref = context["head_sha"]
    config = json.loads(
        github(f"repos/{repo}/contents/{BUDGET_PATH}?ref={ref}", raw=True),
        object_pairs_hook=unique_fields,
    )
    cutoff = evidence["apiRun"]["created_at"]
    now = datetime.fromisoformat(cutoff.replace("Z", "+00:00"))
    if now.utcoffset() != timedelta(0):
        raise EvidenceError("invalid workflow creation timestamp")
    validate_budget(config, now.date())
    fingerprint = hashlib.sha256(
        json.dumps(
            {path: evidence["tree"][path] for path in config["toolchain_files"]},
            sort_keys=True,
        ).encode()
    ).hexdigest()
    full = (
        not evidence["pr"] or evidence["needs"]["changes"]["outputs"]["full"] == "true"
    )
    workload = "full" if full else "fast"
    legs = {leg: times for leg, (_, times, _) in originals.items()}
    files = {f: t for times in legs.values() for f, t in times.items()}
    history, prior = (
        cost_history(repo, workflow, config, cutoff, now) if files else ([], {})
    )
    stable, scope = attribution_scope(
        config,
        evidence,
        files,
        lambda path: file_at(repo, evidence["tree"], path, evidence["tested"]["sha"]),
    )
    print(f"runner attribution: {scope}")
    suspects, gaps, baselines = cost_decision(
        config,
        files,
        history,
        repo,
        workflow,
        fingerprint,
        now,
        workload,
        prior,
        legs,
        stable,
    )
    if shadow:
        if suspects and any(
            need["result"] not in ("success", "skipped")
            for need in evidence["needs"].values()
        ):
            raise EvidenceError(
                "cost confirmation requires successful functional checks"
            )
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print(f"needs_confirmation={str(bool(suspects)).lower()}", file=output)
    else:
        if originals:
            audit_costs(
                evidence, context, config, files, history, fingerprint, workload
            )
        disagreements = verify_confirmation(
            config, context, evidence, artifacts, originals, suspects, baselines, stable
        )
        for file in disagreements:
            recorded = [g for g in config["gaps"] if g["id"] == file]
            if file in prior:
                recorded.append(prior[file])
            earliest = min(recorded, key=lambda gap: gap["due"], default=None)
            gaps[file] = conflict_gap(config, file, now.date(), earliest)
        if evidence["event"] == "schedule" and evidence["run"]["attempt"] == 1:
            provenance = dict(context, job="ci-gate", leg="ci-gate", run_attempt="1")
            with open(
                os.path.join(os.environ["RUNNER_TEMP"], "cost.json"),
                "w",
                encoding="utf-8",
            ) as stream:
                json.dump(
                    dict(
                        provenance=provenance,
                        files=files,
                        toolchain=fingerprint,
                        cached=False,
                        gaps=gaps,
                        workload=workload,
                    ),
                    stream,
                )
    if gaps:
        print(f"::warning::{len(gaps)} unit files have cost comparison gaps")
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as stream:
        print("Unit cost history (run, UTC, seconds by file)", file=stream)
        for sample in history:
            print(
                sample["run_id"],
                sample["created_at"],
                json.dumps(sample["files"]),
                file=stream,
            )
        for gap in [*config["gaps"], *gaps.values()]:
            print("-", json.dumps(gap), file=stream)


def native_gate(evidence, policy):
    repo = evidence["repository"]
    run_id = evidence["run"]["id"]
    tested = evidence["tested"]["sha"]
    pr = evidence["pr"] or {"base": tested, "head": tested}
    context = dict(
        repository=repo,
        event_name=evidence["event"],
        base_sha=pr["base"],
        head_sha=pr["head"],
        tested_sha=tested,
        workflow=policy["workflow"],
        run_id=str(run_id),
    )
    artifacts = []
    page = 1
    while True:
        listing = github(
            f"repos/{repo}/actions/runs/{run_id}/artifacts?per_page=100&page={page}"
        )
        artifacts.extend(listing["artifacts"])
        if len(artifacts) == listing["total_count"]:
            break
        if not listing["artifacts"] or len(artifacts) > listing["total_count"]:
            raise EvidenceError("incomplete artifact listing")
        page += 1

    def fetch(item):
        name, leg, suites = item
        jobs = [job for job in evidence["jobs"] if job["name"] == leg]
        if len(jobs) != 1:
            raise EvidenceError(f"{leg}: missing or duplicate producer")

        def download(key):
            return github(f"repos/{repo}/actions/artifacts/{key}/zip", binary=True)

        rows = read_native(context, name, jobs[0], artifacts, download)
        # A small affected selection can fit entirely on shard 2 because
        # shard 1 pays the serial setup cost. Both file reports are required.
        if (
            leg == "Unit 1/2"
            and evidence["event"] == "pull_request"
            and evidence["needs"]["changes"]["outputs"]["full"] == "false"
            and len(rows) == 1
            and rows[0]["suite"] == "unit-files"
            and rows[0]["selected"] == []
        ):
            suites = ["unit-files"]
        if sorted(row["suite"] for row in rows) != sorted(suites):
            raise EvidenceError(f"{leg}: missing or unexpected native suite")
        times = {}
        # A unit leg always seals a wall-time report, even an empty shard's,
        # so its archive is read and must list exactly the files it ran.
        if walltime_files(rows)[0] or any(row["suite"] == "unit-files" for row in rows):
            report = read_walltime(context, name, jobs[0], artifacts, download)
            check_walltime(leg, rows, report)
            if any(row["suite"] == "unit-files" for row in rows):
                times = report["files"]
        return name, leg, rows, times, jobs[0]

    originals = {}
    partitions = {}
    unit_ids = set()
    with ThreadPoolExecutor(max_workers=5) as pool:
        for name, leg, rows, times, producer in pool.map(
            fetch, native_jobs(policy, evidence["needs"], evidence["event"])
        ):
            for row in rows:
                suite = row["suite"]
                partition = (
                    name in ("application-e2e", "integration") or suite == "unit-files"
                )
                reconcile(row, allowed_skips(policy, suite, row["selected"]), partition)
                if suite == "unit-files":
                    originals[leg] = (rows, times, producer)
                if suite == "unit-files" and not row["selected"] and len(rows) != 1:
                    raise EvidenceError(f"{leg}: tests without assigned files")
                if suite == "unit":
                    if unit_ids.intersection(row["selected"]):
                        raise EvidenceError("duplicate unit test across shards")
                    unit_ids.update(row["selected"])
                if partition:
                    inventory, seen = partitions.setdefault(
                        suite, (set(row["discovered"]), set())
                    )
                    if inventory != set(row["discovered"]) or seen.intersection(
                        row["selected"]
                    ):
                        raise EvidenceError(
                            f"{leg}: inconsistent inventory or duplicate shard coverage"
                        )
                    seen.update(row["selected"])
    for suite, (inventory, seen) in partitions.items():
        if inventory != seen:
            raise EvidenceError(f"{suite}: missing shard coverage")
        if suite == "unit-files":
            files = set(
                parse_unit_files(evidence["inventory"]["candidate"]["unitList"])
            )
            full = (
                evidence["event"] != "pull_request"
                or evidence["needs"]["changes"]["outputs"]["full"] == "true"
            )
            if not inventory <= files or (full and inventory != files):
                raise EvidenceError("unit inventory differs from the plan")

    return context, artifacts, originals


def github(*args, raw=False, binary=False):
    """Read one GitHub API resource with a bounded timeout and one backoff retry."""
    command = ["gh", "api"]
    if raw:
        command += ["-H", "Accept: application/vnd.github.raw+json"]
    command += list(args)
    last = None
    for attempt, limit in enumerate((10, 20)):
        try:
            result = subprocess.run(
                command, check=True, stdout=subprocess.PIPE, timeout=limit
            )
            if binary:
                return result.stdout
            return result.stdout.decode("utf-8") if raw else json.loads(result.stdout)
        except (subprocess.SubprocessError, ValueError) as error:
            last = error
            print(f"GitHub API read failed ({args[-1]}): {error}", file=sys.stderr)
            if attempt == 0:
                time.sleep(1)
    raise EvidenceError(f"GitHub API read failed: {last}")


def tree_blobs(repo, ref):
    """Return {path: blob sha} for every file in a commit's complete tree."""
    tree = github(f"repos/{repo}/git/trees/{ref}?recursive=1")
    if tree.get("truncated") is not False:
        raise EvidenceError(f"tree for {ref} is truncated")
    return {
        entry["path"]: entry["sha"]
        for entry in tree["tree"]
        if entry.get("type") == "blob"
    }


def file_at(repo, blobs, path, ref, parse=False):
    """A file's content, or None only when the complete tree does not hold it."""
    if path not in blobs:
        return None
    text = github(f"repos/{repo}/contents/{path}?ref={ref}", raw=True)
    return json.loads(text) if parse else text


def attempt_listing(repo, run_id, attempt):
    """Every job GitHub lists for one attempt of a run, across all pages."""
    jobs, page = [], 1
    while True:
        listing = github(
            f"repos/{repo}/actions/runs/{run_id}/attempts/{attempt}/jobs"
            f"?per_page=100&page={page}"
        )
        jobs += listing["jobs"]
        if len(jobs) >= listing["total_count"] or not listing["jobs"]:
            return jobs
        page += 1


def attempt_jobs(repo, run_id, attempt):
    """The jobs of this attempt, with carried-forward jobs GitHub has not copied yet.

    On a rerun of failed jobs GitHub starts the gate while it is still copying
    the earlier attempts' green jobs into this attempt's listing. Each job name
    takes its records from the highest attempt listing that holds it, so a job
    that ran (or is still running) in this attempt is never shadowed by an
    older record. Older records keep their own run, commit, attempt and
    conclusion, and check_provenance rejects any that is not an inherited green
    job of this run.
    """
    jobs = attempt_listing(repo, run_id, attempt)
    seen = {job["name"] for job in jobs}
    for earlier in range(attempt - 1, 0, -1):
        previous = attempt_listing(repo, run_id, earlier)

        # A copied success gets a fresh API job ID and run_attempt, but keeps
        # both execution timestamps. Never fall back by name or digest alone.
        def execution(job):
            return tuple(
                job.get(k)
                for k in (
                    "name",
                    "run_id",
                    "head_sha",
                    "started_at",
                    "completed_at",
                    "conclusion",
                )
            )

        originals = {}
        for old in previous:
            if (
                old.get("started_at")
                and old.get("completed_at")
                and old.get("conclusion") == "success"
                and old.get("run_attempt") == earlier
            ):
                originals.setdefault(execution(old), []).append(old)
        for current in jobs:
            matched = originals.get(execution(current), [])
            if len(matched) > 1:
                raise EvidenceError("ambiguous copied execution")
            if matched:
                current["run_attempt"] = earlier
                if "id" in matched[0]:
                    current["id"] = matched[0]["id"]
        carried = [job for job in previous if job["name"] not in seen]
        seen |= {job["name"] for job in carried}
        jobs += carried
    return jobs


def gather(shadow=False):
    env = os.environ
    repo = env["GITHUB_REPOSITORY"]
    event = env["GITHUB_EVENT_NAME"]
    tested = env["GITHUB_SHA"]
    run_id = int(env["GITHUB_RUN_ID"])
    attempt = int(env["GITHUB_RUN_ATTEMPT"])
    with open(env["GITHUB_EVENT_PATH"], encoding="utf-8") as handle:
        payload = json.load(handle)
    pr = None
    if event == "pull_request":
        pull = payload["pull_request"]
        pr = {
            "number": pull["number"],
            "head": pull["head"]["sha"],
            "base": pull["base"]["sha"],
        }
    api_run = github(f"repos/{repo}/actions/runs/{run_id}")
    listed = attempt_jobs(repo, run_id, attempt)
    commit = github(f"repos/{repo}/git/commits/{tested}")
    tested_blobs = tree_blobs(repo, tested)
    base_ref = pr["base"] if pr else None
    base_blobs = tree_blobs(repo, base_ref) if base_ref else None
    base_policy = (
        file_at(repo, base_blobs, POLICY_PATH, base_ref, True) if base_ref else None
    )
    candidate_policy = file_at(repo, tested_blobs, POLICY_PATH, tested, True)
    authority = base_policy or candidate_policy
    if not isinstance(authority, dict):
        raise EvidenceError("no readable plan")
    # The gate job (its own verdict, still running) is named by the authority
    # plan; evaluate rejects a plan whose gate is not a string.
    gate = env.get("CI_PLAN_GATE_JOB", authority.get("gate", "ci-gate"))
    jobs = [
        {
            "id": job["id"],
            "status": job["status"],
            "started_at": job.get("started_at"),
            "completed_at": job.get("completed_at"),
            "name": job["name"],
            "conclusion": job["conclusion"],
            "run_id": job["run_id"],
            "run_attempt": job.get("run_attempt"),
            "head_sha": job["head_sha"],
            "steps": [
                {"name": step.get("name"), "conclusion": step.get("conclusion")}
                for step in job.get("steps") or []
            ],
        }
        for job in listed
        if job["name"] != gate
    ]
    authority_blobs, authority_ref = (
        (base_blobs, base_ref) if base_policy else (tested_blobs, tested)
    )

    def inputs_for(plan):
        """Gather a plan's own inventory and invocation files from the paths it names."""
        paths = plan.get("inventory", {})

        def inventory_at(blobs, ref):
            unit = file_at(repo, blobs, paths["unitList"], ref)
            config = file_at(repo, blobs, paths["config"], ref, True)
            if unit is None or config is None:
                return None
            return {"unitList": unit, "config": config}

        sources = [
            entry.get("invokedBy") for entry in paths.get("executors", {}).values()
        ]
        sources += [
            path
            for entry in paths.get("runners", {}).values()
            for path in entry.get("invokedBy", [])
        ]
        # The workflow that must run the selector, and each image inventory, read
        # as text so evaluate can reject an unrelated or unparsable file.
        sources.append(plan.get("workflow"))
        sources += [
            ((spec.get("matrixLegs") or {}).get("inventory") or {}).get("path")
            for spec in plan.get("jobs", {}).values()
        ]
        invocations = {}
        for path in sources:
            if isinstance(path, str) and path not in invocations:
                invocations[path] = file_at(repo, tested_blobs, path, tested)
        return {
            "inventory": {
                "candidate": inventory_at(tested_blobs, tested),
                "base": inventory_at(base_blobs, base_ref) if base_ref else None,
            },
            "invocations": invocations,
        }

    if shadow:
        # Native shadow verification needs the candidate unit inventory, and
        # the job-limit check needs the candidate workflow.
        unit_path = candidate_policy["inventory"]["unitList"]
        workflow = candidate_policy["workflow"]
        authority_inputs = {
            "inventory": {
                "candidate": {
                    "unitList": file_at(repo, tested_blobs, unit_path, tested)
                }
            },
            "invocations": {workflow: file_at(repo, tested_blobs, workflow, tested)},
        }
    else:
        authority_inputs = inputs_for(authority)
    candidate_inputs = None
    if (
        not shadow
        and isinstance(candidate_policy, dict)
        and candidate_policy != authority
    ):
        try:
            candidate_inputs = inputs_for(candidate_policy)
        except (AttributeError, KeyError, TypeError) as error:
            # A malformed candidate plan is reported by evaluate; its inputs stay unread.
            print(f"candidate plan inputs are unreadable: {error}", file=sys.stderr)
    image_inventory = None
    for spec in authority.get("jobs", {}).values():
        source = (spec.get("matrixLegs") or {}).get("inventory")
        if source and event != "pull_request":
            image_inventory = file_at(
                repo, authority_blobs, source["path"], authority_ref, True
            )
    base_selector_blob = None
    if base_ref:
        base_selector_blob = base_blobs.get(
            authority.get("selection", {}).get("selector", "")
        )
    return {
        "event": event,
        "tier3": env.get("TIER3") == "true",
        "ref": env.get("GITHUB_REF"),
        "repository": repo,
        "run": {"id": run_id, "attempt": attempt},
        "apiRun": {
            "id": api_run.get("id"),
            "created_at": api_run["created_at"],
            "run_attempt": api_run.get("run_attempt"),
            "repository": (api_run.get("repository") or {}).get("full_name"),
            "event": api_run.get("event"),
            "path": api_run.get("path"),
            "head_sha": api_run.get("head_sha"),
        },
        "pr": pr,
        "bootstrap": env.get("CI_PLAN_BOOTSTRAP") == "true",
        "tested": {
            "sha": tested,
            "parents": [parent["sha"] for parent in commit["parents"]],
        },
        "truncatedTree": False,
        "tree": tested_blobs,
        "baseTree": base_blobs,
        "needs": json.loads(env["REQUIRED_JOBS"]),
        "jobs": jobs,
        "basePolicy": base_policy,
        "candidatePolicy": candidate_policy,
        "baseCritical": file_at(
            repo, base_blobs or tested_blobs, CRITICAL_PATHS, base_ref or tested, True
        ),
        "candidateCritical": file_at(repo, tested_blobs, CRITICAL_PATHS, tested, True),
        "baseSelectorBlob": base_selector_blob,
        "imageInventory": image_inventory,
        "invocations": authority_inputs["invocations"],
        "inventory": authority_inputs["inventory"],
        "candidateInputs": candidate_inputs,
    }


def summary(report):
    lines = [f"CI plan verification: {report['status']}"]
    lines += [f"- error: {line}" for line in report["errors"]]
    lines += [f"- reviewed deviation: {line}" for line in report["deviations"]]
    lines += [f"- note: {line}" for line in report["notes"]]
    return "\n".join(lines) + "\n"


def main(argv):
    command = argv[1] if len(argv) > 1 else ""
    if command == "report":
        try:
            _, _, repo, code = argv
            with open(".github/ci-evidence/routes.json", "rb") as stream:
                routes = read_routes(stream.read(), repo)
            report = machine_report(
                sys.stdin.buffer.read(), int(code), routes, datetime.now(timezone.utc)
            )
            sys.stdout.buffer.write(
                (json.dumps(report, ensure_ascii=False) + "\n").encode("utf-8")
            )
            return int(code)
        except (EvidenceError, KeyError, TypeError, ValueError, OSError) as error:
            print(f"invalid compliance report: {error}", file=sys.stderr)
            return 2
    if command == "evaluate":
        report = evaluate(json.load(sys.stdin))
        print(json.dumps(report, sort_keys=True))
        return EXIT[report["status"]]
    if command == "evaluate-batch":
        batch = json.load(sys.stdin)
        reports = [evaluate(item) for item in batch_evidence(batch)]
        print(json.dumps(reports, sort_keys=True))
        return 0
    if command == "owners":
        data = json.load(sys.stdin)
        result = owners(
            data["policy"], set(data["tracked"]), data["unitFiles"], data["config"]
        )
        print(json.dumps(result, sort_keys=True))
        return 0
    if command == "selection":
        data = json.load(sys.stdin)
        errors, _, checks = check_selection(
            data["policy"],
            data["needs"],
            data["tested"],
            data["base"],
            data["baseSelectorBlob"],
        )
        print(json.dumps({"errors": errors, "checksRequired": checks}, sort_keys=True))
        return 1 if errors else 0
    if command in ("gate", "shadow"):
        try:
            shadow = command == "shadow"
            evidence = gather(shadow)
            policy = (
                evidence["candidatePolicy"]
                if shadow
                else evidence["basePolicy"] or evidence["candidatePolicy"]
            )
            report = (
                {
                    "status": "pass",
                    "notes": [],
                    "deviations": [],
                    "errors": check_provenance(policy, evidence)
                    + check_job_limits(
                        policy, evidence["invocations"].get(policy["workflow"])
                    ),
                }
                if shadow
                else evaluate(evidence)
            )
            if shadow and report["errors"]:
                report["status"] = "fail"
            elif report["status"] == "pass":
                cost_gate(evidence, *native_gate(evidence, policy), shadow)
                report["notes"].append("Native discovery and execution reconciled")
        except (
            EvidenceError,
            KeyError,
            TypeError,
            ValueError,
            OSError,
            zipfile.BadZipFile,
        ) as error:
            report = {
                "status": "invalid",
                "errors": [f"invalid evidence: {error}"],
                "deviations": [],
                "notes": [],
            }
        text = summary(report)
        sys.stderr.write(text)
        path = os.environ.get("GITHUB_STEP_SUMMARY")
        if path:
            with open(path, "a", encoding="utf-8") as handle:
                handle.write(text)
        for line in report["errors"]:
            print(f"::error::{line}", file=sys.stderr)
        return EXIT[report["status"]]
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
