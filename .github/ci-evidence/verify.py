"""Verify a CI run against the protected plan (engineering standard r63).

ci-gate downloads this file and .github/ci-evidence/plan.json from the PR base,
never from the candidate, and evaluates the run under the base policy. A PR that
changes the plan is also evaluated under its own plan in parallel (shadow); base
deviations it introduces are listed for the critical-path review, which every
plan path requires.

Commands:
  gate                 gather evidence from the GitHub API and evaluate it
  evaluate             read one evidence object on stdin, print a JSON report
  evaluate-batch       read a JSON array of evidence objects, print reports
  owners               read {"policy", "tracked", "unitFiles", "config"} on
                       stdin and print each tracked test file's owner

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
SHA = re.compile(r"[0-9a-f]{40}")
UNIT_FILES = re.compile(r"export const unitFiles = (\[[\s\S]*?\]);")
QUOTED = re.compile(r"""["']([^"']+)["']""")
JOB_MODES = {"always", "never"}
RESULTS = {"success", "skipped", "failure", "cancelled"}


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
        or not isinstance(selection.get("outputs"), list)
        or not all(isinstance(name, str) for name in selection["outputs"])
    ):
        errors.append("plan selection must name a selector and outputs")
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
        else:
            matrix = spec["matrixLegs"]
            if not isinstance(matrix, dict) or not all(
                isinstance(matrix.get(key), str)
                for key in ("output", "key", "prefix", "pendingSuffix")
            ):
                errors.append(f"plan job {job} matrixLegs is malformed")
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


def owners(policy, tracked, unit_files, config):
    """Map every tracked owned test file to its owners (independent of the selector)."""
    inventory = policy["inventory"]
    owned_test = re.compile(inventory["ownedTest"])
    allowlist = config.get("unitAllowlist", {})
    excluded = config.get("excludedPatterns", [])
    unit = set(unit_files)
    result = {}
    for file in sorted(tracked):
        if not owned_test.search(file):
            continue
        found = []
        if file in unit:
            found.append("unit")
        if file in allowlist:
            found.append("runner:" + str(allowlist[file].get("runner")))
        for pattern in matches(file, excluded):
            found.append("excluded:" + pattern)
        if not found:
            found.append("collection")
        result[file] = found
    return result


def check_inventory(policy, tracked, candidate, base):
    """Check the tracked-file plan: exact ownership and no unexplained removals."""
    errors, deviations = [], []
    unit_files = candidate["unitFiles"]
    config = candidate["config"]
    if not isinstance(config, dict):
        return ["inventory config is not an object"], []
    allowlist = config.get("unitAllowlist")
    excluded = config.get("excludedPatterns")
    if not isinstance(allowlist, dict) or not isinstance(excluded, list):
        return ["inventory config needs unitAllowlist and excludedPatterns"], []
    if not unit_files:
        errors.append("unit plan is empty")
    seen = set()
    for file in unit_files:
        if file in seen:
            errors.append(f"unit plan lists {file} more than once")
        seen.add(file)
        if file not in tracked:
            errors.append(f"unit plan lists untracked {file}")
    runners = policy["inventory"]["runners"]
    for file, entry in sorted(allowlist.items()):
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
        planned = [owner for owner in found if not owner.startswith("excluded:")]
        if len(planned) > 1:
            errors.append(f"{file} has more than one owner ({', '.join(planned)})")
    if base is None:
        return errors, deviations
    previous = owners(policy, tracked, base["unitFiles"], base["config"])
    for file, before in previous.items():
        after = current.get(file, [])
        was_excluded = any(owner.startswith("excluded:") for owner in before)
        now_excluded = any(owner.startswith("excluded:") for owner in after)
        if now_excluded and not was_excluded:
            errors.append(f"changed exclusion hides {file} (was {', '.join(before)})")
            continue
        if "unit" in before and "unit" not in after:
            moved = [owner for owner in after if owner.startswith("runner:")]
            if moved:
                deviations.append(f"{file} moved from the unit plan to {moved[0]}")
            else:
                errors.append(f"unexplained removal of {file} from the unit plan")
    return errors, deviations


def expected_legs(spec, needs):
    if "legs" in spec:
        return list(spec["legs"])
    matrix_spec = spec["matrixLegs"]
    raw = ((needs.get("changes") or {}).get("outputs") or {}).get(matrix_spec["output"])
    try:
        matrix = json.loads(raw) if isinstance(raw, str) else None
        include = matrix["include"]
        legs = []
        for row in include:
            name = matrix_spec["prefix"] + str(row[matrix_spec["key"]])
            if row.get("pending") is True:
                name += matrix_spec["pendingSuffix"]
            legs.append(name)
    except (KeyError, TypeError, ValueError):
        raise EvidenceError("external matrix plan is missing or malformed")
    if not legs or len(set(legs)) != len(legs):
        raise EvidenceError("external matrix plan is empty or has duplicate legs")
    return legs


def check_selection(policy, needs, tested, base_sha, base_selector_blob):
    """The candidate selection must cover the base selector's plan on this tree."""
    errors = []
    outputs = (needs.get("changes") or {}).get("outputs") or {}
    names = ["full", *policy["selection"]["outputs"]]
    values = {name: outputs.get(name) for name in names}
    if any(value not in ("true", "false") for value in values.values()):
        return [f"candidate selection is missing or invalid ({values})"], values
    if not (outputs.get("reason") or "").strip():
        errors.append("candidate selection has no reason")
    if values["full"] == "true" and any(values[name] != "true" for name in names):
        errors.append("full candidate selection must select every PR lane")
    raw = outputs.get("base-plan")
    try:
        record = json.loads(raw) if raw else None
    except ValueError:
        record = None
    problem = None
    if not isinstance(record, dict) or record.get("schema") != 1:
        problem = "base selection record is missing or malformed"
    elif record.get("head") != tested:
        problem = "base selection record was computed for another tree"
    elif record.get("base") != base_sha:
        problem = "base selection record was computed against another base"
    elif record.get("selector") != base_selector_blob or not base_selector_blob:
        problem = "base selection record did not run the protected base selector"
    elif not isinstance(record.get("full"), bool) or not isinstance(
        record.get("checks"), bool
    ):
        problem = "base selection record is incomplete"
    if problem:
        # Unknown base plan: only a full run satisfies it.
        if values["full"] != "true":
            errors.append(f"{problem}; the unknown plan requires run_all")
        return errors, values
    lanes = record.get("lanes") if isinstance(record.get("lanes"), dict) else {}
    if record["full"] and values["full"] != "true":
        errors.append(
            f"candidate selection skips work the base selector requires (base: {record.get('reason')})"
        )
    if record["checks"] and values["checks"] != "true":
        errors.append("candidate selection skips checks the base selector requires")
    for name in policy["selection"]["outputs"]:
        if name != "checks" and lanes.get(name) is True and values[name] != "true":
            errors.append(
                f"candidate selection skips {name}, which the base selector requires"
            )
    return errors, values


def check_jobs(policy, evidence, selection):
    """Every planned job and leg ran (or skipped) exactly as the plan requires."""
    errors = []
    event = evidence["event"]
    needs = evidence["needs"]
    mode_key = "pull_request" if event == "pull_request" else "tier3"
    jobs = evidence["jobs"]
    by_name = {}
    for job in jobs:
        by_name.setdefault(job.get("name"), []).append(job)
    for name, spec in policy["jobs"].items():
        mode = spec[mode_key]
        if mode == "always":
            required = True
        elif mode == "never":
            required = False
        else:
            required = selection.get(mode) == "true"
        expected = "success" if required else "skipped"
        if name not in needs:
            errors.append(f"{name}: missing from ci-gate needs")
            continue
        actual = (needs.get(name) or {}).get("result", "missing")
        if actual != expected:
            errors.append(f"{name}: expected {expected}, got {actual}")
            continue
        if not required:
            continue
        try:
            legs = expected_legs(spec, needs)
        except EvidenceError as error:
            errors.append(f"{name}: {error}")
            continue
        for leg in legs:
            entries = by_name.get(leg, [])
            if not entries:
                errors.append(f"{name}: missing leg {leg}")
            elif len(entries) > 1:
                errors.append(f"{name}: leg {leg} ran {len(entries)} times")
            elif entries[0].get("conclusion") != "success":
                errors.append(
                    f"{name}: leg {leg} concluded {entries[0].get('conclusion')}"
                )
    planned = set(policy["jobs"])
    for name, need in needs.items():
        if name not in planned and (need or {}).get("result") not in (
            "success",
            "skipped",
        ):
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
    if not SHA.fullmatch(str(tested.get("sha"))):
        return ["tested tree SHA is missing"]
    checks = [
        (api.get("id") == run.get("id"), "run id"),
        (api.get("run_attempt") == run.get("attempt"), "run attempt"),
        (api.get("repository") == evidence.get("repository"), "repository"),
        (api.get("event") == evidence.get("event"), "event"),
        (api.get("path") == policy["workflow"], "workflow path"),
    ]
    pr = evidence.get("pr")
    if evidence.get("event") == "pull_request":
        parents = tested.get("parents")
        if not isinstance(pr, dict):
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
        checks.append((api.get("head_sha") == tested.get("sha"), "run commit"))
    for ok, label in checks:
        if not ok:
            errors.append(f"provenance mismatch: {label}")
    for job in evidence.get("jobs", []):
        if job.get("run_id") != run.get("id") or job.get("head_sha") != api.get(
            "head_sha"
        ):
            errors.append(
                f"provenance mismatch: job {job.get('name')} belongs to another run"
            )
        elif not isinstance(job.get("run_attempt"), int) or job["run_attempt"] > (
            run.get("attempt") or 0
        ):
            errors.append(
                f"provenance mismatch: job {job.get('name')} has an invalid attempt"
            )
    return errors


def check_protection(policy, globs, label):
    errors = []
    for path in policy["protectedPaths"]:
        if not matches(path, globs):
            errors.append(f"{label} critical paths do not protect {path}")
    return errors


def critical_globs(config):
    if not isinstance(config, dict) or not isinstance(config.get("classes"), dict):
        raise EvidenceError("critical-path configuration is unreadable")
    return [glob for paths in config["classes"].values() for glob in paths]


def evaluate_policy(policy, evidence, inventory_base):
    selection = {}
    errors = check_provenance(policy, evidence)
    if evidence["event"] == "pull_request":
        found, selection = check_selection(
            policy,
            evidence["needs"],
            evidence["tested"]["sha"],
            evidence["pr"]["base"],
            evidence.get("baseSelectorBlob"),
        )
        errors += found
    errors += check_jobs(policy, evidence, selection)
    inventory = evidence["inventory"]
    tracked = set(evidence["tracked"])
    candidate = {
        "unitFiles": parse_unit_files(inventory["candidate"]["unitList"]),
        "config": inventory["candidate"]["config"],
    }
    found, deviations = check_inventory(policy, tracked, candidate, inventory_base)
    errors += found
    return errors, deviations


def evaluate(evidence):
    """Evaluate one evidence object. Returns a JSON-serialisable report."""
    report = {"status": "pass", "errors": [], "deviations": [], "notes": []}
    try:
        if not isinstance(evidence, dict):
            raise EvidenceError("evidence must be an object")
        event = evidence.get("event")
        if event == "pull_request":
            pass
        elif (
            event in ("schedule", "workflow_dispatch") and evidence.get("tier3") is True
        ):
            pass
        else:
            raise EvidenceError(f"unexpected CI event {event}")
        if evidence.get("truncatedTree") is not False:
            raise EvidenceError("tracked file list is missing or truncated")
        if not isinstance(evidence.get("tracked"), list) or not evidence["tracked"]:
            raise EvidenceError("tracked file list is empty")
        base_policy = evidence.get("basePolicy")
        candidate_policy = evidence.get("candidatePolicy")
        bootstrap = base_policy is None
        if bootstrap:
            if event == "pull_request" and not evidence.get("bootstrap"):
                raise EvidenceError("base plan is missing")
            base_policy = candidate_policy
            report["notes"].append(
                "no base plan: the run commit's plan is the authority"
            )
        schema = validate_policy(base_policy)
        if schema:
            raise EvidenceError("authority plan is invalid: " + "; ".join(schema))
        inventory = evidence.get("inventory") or {}
        base_inventory = None
        if inventory.get("base") is not None:
            base_inventory = {
                "unitFiles": parse_unit_files(inventory["base"]["unitList"]),
                "config": inventory["base"]["config"],
            }
        errors = check_protection(
            base_policy, critical_globs(evidence.get("baseCritical")), "base"
        )
        errors += check_protection(
            base_policy, critical_globs(evidence.get("candidateCritical")), "candidate"
        )
        base_errors, deviations = evaluate_policy(base_policy, evidence, base_inventory)
        if candidate_policy is not None and candidate_policy != base_policy:
            schema = validate_policy(candidate_policy)
            if schema:
                errors += ["candidate plan is invalid: " + "; ".join(schema)]
            else:
                errors += check_protection(
                    candidate_policy,
                    critical_globs(evidence.get("candidateCritical")),
                    "candidate",
                )
                shadow_errors, shadow_deviations = evaluate_policy(
                    candidate_policy, evidence, base_inventory
                )
                errors += shadow_errors
                deviations += shadow_deviations
                # The plan change itself needs the critical-path review verdict.
                deviations += [
                    f"base plan: {error}"
                    for error in base_errors
                    if error not in shadow_errors
                ]
                report["notes"].append(
                    "candidate plan differs from base; evaluated both"
                )
        else:
            if candidate_policy is None and not bootstrap:
                errors.append(f"candidate removes {POLICY_PATH}")
            errors += base_errors
        report["errors"] = sorted(set(errors))
        report["deviations"] = sorted(set(deviations))
        if report["errors"]:
            report["status"] = "fail"
    except (EvidenceError, KeyError, TypeError, ValueError, re.error) as error:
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
    inventory_paths = authority.get("inventory", {})

    def inventory_at(blobs, ref):
        unit = file_at(repo, blobs, inventory_paths["unitList"], ref)
        config = file_at(repo, blobs, inventory_paths["config"], ref, True)
        if unit is None or config is None:
            return None
        return {"unitList": unit, "config": config}

    base_selector_blob = None
    if base_ref:
        selector = authority.get("selection", {}).get("selector", "")
        base_selector_blob = base_blobs.get(selector)
    needs = json.loads(env["REQUIRED_JOBS"])
    return {
        "event": event,
        "tier3": env.get("TIER3") == "true",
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
        "bootstrap": base_policy is None and env.get("CI_PLAN_BOOTSTRAP") == "true",
        "tested": {
            "sha": tested,
            "parents": [parent["sha"] for parent in commit["parents"]],
        },
        "truncatedTree": False,
        "tracked": sorted(tested_blobs),
        "needs": needs,
        "jobs": jobs,
        "basePolicy": base_policy,
        "candidatePolicy": candidate_policy,
        "baseCritical": file_at(
            repo, base_blobs or tested_blobs, CRITICAL_PATHS, base_ref or tested, True
        ),
        "candidateCritical": file_at(repo, tested_blobs, CRITICAL_PATHS, tested, True),
        "baseSelectorBlob": base_selector_blob,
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
        print(
            json.dumps(
                owners(
                    data["policy"],
                    set(data["tracked"]),
                    data["unitFiles"],
                    data["config"],
                ),
                sort_keys=True,
            )
        )
        return 0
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
