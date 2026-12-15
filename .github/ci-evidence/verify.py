"""Verify a CI run against the protected plan (engineering standard r63).

ci-gate downloads this file from the PR base, never from the candidate, and
evaluates the run under the base plan (.github/ci-evidence/plan.json). Every
base-plan failure blocks. A PR that changes the plan is also evaluated under
its own plan; those failures block too, and the plan differences are listed
for the critical-path review, which every plan path requires. Only the PR that
installs the verifier on BOOTSTRAP_BASE runs the candidate copy.

Commands:
  gate                 gather evidence from the GitHub API and evaluate it
  evaluate             read one evidence object on stdin, print a JSON report
  evaluate-batch       read a JSON array of evidence objects, print reports
  owners               read {"policy", "tracked", "unitFiles", "config"} on
                       stdin and print each owned test file's owners
  selection            read {"policy", "needs", "tested", "base",
                       "baseSelectorBlob"} on stdin and print selection errors

Exit status: 0 pass, 1 plan failure, 2 invalid or unreadable evidence.
"""

import functools
import json
import os
import re
import subprocess
import sys
import time


POLICY_PATH = ".github/ci-evidence/plan.json"
CRITICAL_PATHS = ".github/critical-paths.json"
# The only base without a verifier that may install one (live main before this PR).
BOOTSTRAP_BASE = "4a24e11fdef46d3fe6b152e0c2a91dd132993045"
MAIN_REF = "refs/heads/main"
SHA = re.compile(r"[0-9a-f]{40}")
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


def matches(path, patterns):
    return [pattern for pattern in patterns if glob_regex(pattern).match(path)]


def is_sha(value):
    return isinstance(value, str) and SHA.fullmatch(value) is not None


def strings(value):
    return isinstance(value, list) and all(
        isinstance(item, str) and item for item in value
    )


def lanes_of(policy):
    return [name for name in policy["selection"]["outputs"] if name != "checks"]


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
    inventory = policy.get("inventory")
    if not isinstance(inventory, dict):
        errors.append("plan inventory must be an object")
    else:
        for key in ("unitList", "config", "ownedTest"):
            if not isinstance(inventory.get(key), str) or not inventory[key]:
                errors.append(f"plan inventory {key} must be a non-empty string")
        try:
            re.compile(inventory.get("ownedTest") or "")
        except re.error:
            errors.append("plan inventory ownedTest is not a valid pattern")
        runners = inventory.get("runners")
        if not isinstance(runners, dict) or not runners:
            errors.append("plan inventory runners must be a non-empty object")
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
    match = UNIT_FILES.search(source)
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
    """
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
    current = owners(policy, tracked, unit_files, config)
    for file, found in current.items():
        planned = execution(found)
        if not planned:
            errors.append(f"{file} has no execution owner (collection only imports it)")
        elif len(planned) > 1:
            errors.append(f"{file} has more than one owner ({', '.join(planned)})")
        for owner in planned:
            if owner.startswith("executor:"):
                source = invocations.get(owner[len("executor:") :])
                if not isinstance(source, str) or file not in source:
                    errors.append(f"{file} executor {owner[9:]} does not run it")
    if base is None or base_tree is None:
        return errors, deviations
    previous = owners(policy, set(base_tree), base["unitFiles"], base["config"])
    added = {
        tree[file]: file
        for file in current
        if file not in base_tree and len(execution(current[file])) == 1
    }
    for file, before in previous.items():
        if file not in tree:
            renamed = added.get(base_tree[file])
            if renamed:
                deviations.append(f"base test {file} moved to {renamed}")
            else:
                errors.append(f"base test {file} was deleted")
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
            moved = [owner for owner in after if owner.startswith("runner:")]
            if moved:
                deviations.append(f"{file} moved from the unit plan to {moved[0]}")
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
    if not all(isinstance(image, str) and image for image in images):
        raise EvidenceError("external matrix plan has an unnamed leg")
    if not isinstance(protected, list) or not all(
        isinstance(row, dict) and isinstance(row.get(inventory["key"]), str)
        for row in protected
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
    if record["schema"] != 1:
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
    if record["full"]:
        if not record["checks"]:
            raise EvidenceError("base selection record is full without checks")
    elif any(lane not in lanes for lane in lanes_of(policy)):
        raise EvidenceError("base selection record lane map is incomplete")
    return record


def check_selection(policy, needs, tested, base_sha, base_selector_blob):
    """The candidate selection must cover the base selector's plan on this tree.

    Returns (errors, values, checks_required).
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
        record = read_record(outputs.get("base-plan"), policy)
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
        if (record["full"] or record["lanes"][name]) and values[name] != "true":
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
        if not matches(path, globs)
    ]


def critical_globs(config):
    if not isinstance(config, dict) or not isinstance(config.get("classes"), dict):
        raise EvidenceError("critical-path configuration is unreadable")
    return [glob for paths in config["classes"].values() for glob in paths]


def evaluate_policy(policy, other, evidence, inventories):
    selection, checks_required = {}, True
    errors = check_provenance(policy, evidence)
    if evidence["event"] == "pull_request":
        found, selection, checks_required = check_selection(
            policy,
            evidence["needs"],
            evidence["tested"]["sha"],
            evidence["pr"]["base"],
            evidence.get("baseSelectorBlob"),
        )
        errors += found
    errors += check_jobs(policy, other, evidence, selection, checks_required)
    found, deviations = check_inventory(
        policy,
        evidence["tree"],
        evidence.get("baseTree"),
        inventories["candidate"],
        inventories["base"],
        evidence.get("invocations") or {},
    )
    return errors + found, deviations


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
        or not all(
            isinstance(path, str) and is_sha(blob) for path, blob in tree.items()
        )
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
        inventories = {
            "candidate": read_inventory(inventory.get("candidate"), "candidate"),
            "base": read_inventory(inventory.get("base"), "base") if pull else None,
        }
        errors = check_protection(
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
            base_policy, other, evidence, inventories
        )
        # Every protected-plan failure blocks, whatever the candidate plan says.
        errors += found
        deviations += base_deviations
        if other is not None:
            errors += check_protection(
                other, critical_globs(evidence.get("candidateCritical")), "candidate"
            )
            shadow_errors, shadow_deviations = evaluate_policy(
                other, base_policy, evidence, inventories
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


# ---------------------------------------------------------------- live gathering


def github(*args, raw=False):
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


def gather():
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
    jobs, page = [], 1
    while True:
        listing = github(
            f"repos/{repo}/actions/runs/{run_id}/jobs?filter=latest&per_page=100&page={page}"
        )
        jobs += listing["jobs"]
        if len(jobs) >= listing["total_count"] or not listing["jobs"]:
            break
        page += 1
    gate = env.get("CI_PLAN_GATE_JOB", "ci-gate")
    jobs = [
        {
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
        for job in jobs
        if job["name"] != gate
    ]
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
    authority_blobs, authority_ref = (
        (base_blobs, base_ref) if base_policy else (tested_blobs, tested)
    )
    paths = authority.get("inventory", {})

    def inventory_at(blobs, ref):
        unit = file_at(repo, blobs, paths["unitList"], ref)
        config = file_at(repo, blobs, paths["config"], ref, True)
        if unit is None or config is None:
            return None
        return {"unitList": unit, "config": config}

    invocations = {}
    for entry in paths.get("executors", {}).values():
        path = entry.get("invokedBy")
        if path not in invocations:
            invocations[path] = file_at(repo, tested_blobs, path, tested)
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
        "invocations": invocations,
        "inventory": {
            "candidate": inventory_at(tested_blobs, tested),
            "base": inventory_at(base_blobs, base_ref) if base_ref else None,
        },
    }


def summary(report):
    lines = [f"CI plan verification: {report['status']}"]
    lines += [f"- error: {line}" for line in report["errors"]]
    lines += [f"- reviewed deviation: {line}" for line in report["deviations"]]
    lines += [f"- note: {line}" for line in report["notes"]]
    return "\n".join(lines) + "\n"


def main(argv):
    command = argv[1] if len(argv) > 1 else ""
    if command == "evaluate":
        report = evaluate(json.load(sys.stdin))
        print(json.dumps(report, sort_keys=True))
        return EXIT[report["status"]]
    if command == "evaluate-batch":
        print(
            json.dumps(
                [evaluate(item) for item in json.load(sys.stdin)], sort_keys=True
            )
        )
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
    if command == "gate":
        try:
            report = evaluate(gather())
        except (EvidenceError, KeyError, TypeError, ValueError, OSError) as error:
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
