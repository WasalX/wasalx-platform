"""Classify saved evidence for one red-main check without contacting external services."""

import argparse
import hashlib
import json
from pathlib import Path
import re

SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
WORKFLOW = re.compile(r"\.github/workflows/[\w.-]+\.ya?ml", re.ASCII)
IDENTITY = ("workflow", "workflowSha", "codeSha", "subjectSha", "job", "step")
PUBLICATION_WORKFLOWS = {
    ".github/workflows/main-image-aliases.yml",
    ".github/workflows/nightly-install.yml",
}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def positive_integer(value):
    return type(value) is int and value > 0


def sha256(contents):
    return "sha256:" + hashlib.sha256(contents).hexdigest()


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "Duplicate JSON field")
        result[key] = value
    return result


def read_object(contents):
    value = json.loads(contents, object_pairs_hook=unique_fields)
    require(isinstance(value, dict), "Expected a JSON object")
    return value


def validate_publication(expected, observed, subject, files):
    require(
        isinstance(expected, dict) and isinstance(observed, dict),
        "Missing publication identity",
    )
    fields = ("run", "attempt", "artifact")
    hashes = ("manifestSha256", "receiptSha256")
    require(
        set(expected) == set(fields + hashes)
        and all(
            positive_integer(record.get(field))
            for record in (expected, observed)
            for field in fields
        )
        and all(matches(DIGEST, expected[field]) for field in hashes)
        and expected == observed,
        "Publication identity differs from the expected artifact",
    )
    require(
        len(files) == 2, "Publication manifest and producing-attempt receipt required"
    )
    manifest_bytes, receipt_bytes = (path.read_bytes() for path in files)
    require(
        (sha256(manifest_bytes), sha256(receipt_bytes))
        == tuple(expected[field] for field in hashes),
        "Publication manifest or receipt bytes differ",
    )
    manifest, receipt = read_object(manifest_bytes), read_object(receipt_bytes)
    require(
        manifest.get("commit") == subject
        and receipt.get("runId") == str(expected["run"])
        and receipt.get("runAttempt") == str(expected["attempt"])
        and receipt.get("manifestSha256") == expected["manifestSha256"],
        "Publication receipt does not bind the subject and producing attempt",
    )
    images = manifest.get("images")
    require(
        isinstance(images, dict)
        and images
        and all(
            isinstance(row, dict) and matches(DIGEST, row.get("digest"))
            for row in images.values()
        ),
        "Invalid published image digest set",
    )
    return images


def analysis_ids(snapshot, expected, subject):
    require(
        isinstance(snapshot.get("analyses"), list), "Missing CodeQL analysis snapshot"
    )
    categories = expected["categories"]
    rows = [
        row
        for row in snapshot["analyses"]
        if isinstance(row, dict)
        and row.get("analysis_key") == expected["analysisKey"]
        and row.get("category") in categories
        and row.get("ref") == expected["ref"]
    ]
    require(
        len(rows) == len(categories)
        and len({row["category"] for row in rows}) == len(categories)
        and all(
            row.get("commit_sha") == subject
            and row.get("error") == ""
            and isinstance(row.get("tool"), dict)
            and row["tool"].get("name") == "CodeQL"
            and positive_integer(row.get("id"))
            for row in rows
        )
        and len({row["id"] for row in rows}) == len(categories),
        "CodeQL analyses do not uniquely cover the expected categories and revision",
    )
    return {row["category"]: row["id"] for row in rows}


def blocking_alert(alert):
    rule = alert.get("rule") if isinstance(alert, dict) else None
    require(
        isinstance(rule, dict)
        and positive_integer(alert.get("number"))
        and isinstance(rule.get("id"), str)
        and rule["id"].strip(),
        "Invalid CodeQL alert metadata",
    )
    security, severity = rule.get("security_severity_level"), rule.get("severity")
    require(
        all(value is None or isinstance(value, str) for value in (security, severity)),
        "Invalid CodeQL alert severity",
    )
    return (security or "").lower() in {"high", "critical"} or (
        severity or ""
    ).lower() == "error"


def classify_scan(expected, observed, subject, outcome):
    require(
        isinstance(expected, dict) and isinstance(observed, dict),
        "Missing CodeQL scan evidence",
    )
    ref, key, categories = (
        expected.get(field) for field in ("ref", "analysisKey", "categories")
    )
    require(
        isinstance(ref, str)
        and ref.startswith("refs/heads/")
        and observed.get("alertRef") == ref
        and isinstance(key, str)
        and key.strip()
        and isinstance(categories, list)
        and categories
        and all(
            isinstance(category, str) and category.strip() for category in categories
        )
        and len(set(categories)) == len(categories),
        "Alert query or required analysis identity is missing or differs",
    )
    before, after = observed.get("before"), observed.get("after")
    require(
        all(
            isinstance(row, dict)
            and row.get("ref") == ref
            and matches(SHA, row.get("commit"))
            for row in (before, after)
        ),
        "Missing CodeQL ref readback",
    )
    if before["commit"] != subject or after["commit"] != subject:
        return {
            "result": "superseded",
            "reason": "The CodeQL ref points to a different revision",
            "scan": {"ref": ref, "before": before["commit"], "after": after["commit"]},
        }
    before_ids = analysis_ids(before, expected, subject)
    after_ids = analysis_ids(after, expected, subject)
    if before_ids != after_ids:
        return {
            "result": "superseded",
            "reason": "The CodeQL analysis IDs changed during the alert read",
            "scan": {"ref": ref, "before": before_ids, "after": after_ids},
        }
    alerts = observed.get("alerts")
    require(isinstance(alerts, list), "Missing CodeQL alert response")
    blockers = sum(blocking_alert(alert) for alert in alerts)
    require(
        (blockers > 0) == (outcome == "failure"),
        "Step result disagrees with bound CodeQL alerts",
    )
    return {
        "scan": {
            "ref": ref,
            "analysisKey": key,
            "analysisIds": before_ids,
            "blockingAlerts": blockers,
        }
    }


def observed_step(expected, observed):
    run, job = observed.get("runRecord"), observed.get("jobRecord")
    require(
        isinstance(run, dict) and isinstance(job, dict),
        "Missing run attempt or job record",
    )
    require(
        all(
            positive_integer(value)
            for value in (
                run.get("id"),
                run.get("run_attempt"),
                job.get("id"),
                job.get("run_id"),
                job.get("run_attempt"),
            )
        )
        and run.get("path") == expected["workflow"]
        and matches(SHA, run.get("head_sha"))
        and run["head_sha"] == job.get("head_sha")
        and (run["id"], run["run_attempt"]) == (job["run_id"], job["run_attempt"])
        and run.get("status") == job.get("status") == "completed"
        and job.get("name") == expected["job"],
        "Job does not belong to the completed workflow attempt",
    )
    steps = job.get("steps")
    require(isinstance(steps, list), "Missing job steps")
    matching_steps = [
        step
        for step in steps
        if isinstance(step, dict) and step.get("name") == expected["step"]
    ]
    require(
        len(matching_steps) == 1
        and matching_steps[0].get("status") == "completed"
        and matching_steps[0].get("conclusion") in ("success", "failure"),
        "The affected step has no unique, usable outcome",
    )
    return {
        "run": run["id"],
        "attempt": run["run_attempt"],
        "jobId": job["id"],
        "outcome": matching_steps[0]["conclusion"],
    }


def classify(expected, observed, files):
    require(
        matches(WORKFLOW, expected.get("workflow"))
        and all(matches(SHA, expected.get(field)) for field in IDENTITY[1:4])
        and all(
            isinstance(expected.get(field), str) and expected[field].strip()
            for field in ("job", "step")
        ),
        "Expected a workflow path, full revisions, job and step",
    )
    for field in IDENTITY:
        require(
            observed.get(field) == expected[field],
            f"Observed {field} differs from the target",
        )
    result_step = observed_step(expected, observed)
    outcome = result_step["outcome"]
    evidence = {field: observed[field] for field in IDENTITY} | result_step
    workflow, subject = expected["workflow"], expected["subjectSha"]
    if workflow in PUBLICATION_WORKFLOWS or "publication" in expected:
        images = validate_publication(
            expected.get("publication"), observed.get("publication"), subject, files
        )
        evidence["publication"] = observed["publication"]
        if workflow == ".github/workflows/main-image-aliases.yml":
            intended, effect = expected.get("alias"), observed.get("alias")
            require(
                isinstance(intended, dict) and isinstance(effect, dict),
                "Missing alias effect evidence",
            )
            image, operation = intended.get("image"), intended.get("operation")
            allowed = {"read": ("verified", "advanced"), "write": ("advanced",)}
            require(
                isinstance(image, str)
                and image in images
                and isinstance(operation, str)
                and operation in allowed
                and effect.get("image") == image
                and effect.get("revision") == subject
                and effect.get("digest") == images[image]["digest"],
                "Alias evidence differs from the affected image, revision or digest",
            )
            effects = allowed[operation] if outcome == "success" else ("failed",)
            require(
                effect.get("effect") in effects,
                "Alias step did not prove the required effect for the expected digest and revision",
            )
            evidence["alias"] = {
                field: effect[field]
                for field in ("image", "revision", "digest", "effect")
            }
    else:
        require(not files, "Unexpected publication files")
    result = {
        "result": "passed" if outcome == "success" else "failed",
        "evidence": evidence,
    }
    if (
        workflow == ".github/workflows/codeql.yml"
        or (
            workflow == ".github/workflows/ci.yml"
            and expected["job"] == "code-scanning-gate"
        )
        or "scan" in expected
    ):
        result.update(
            classify_scan(expected.get("scan"), observed.get("scan"), subject, outcome)
        )
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("expected", type=Path)
    parser.add_argument("observed", type=Path)
    parser.add_argument(
        "publication_files", type=Path, nargs="*", metavar="PUBLICATION_FILE"
    )
    args = parser.parse_args()
    try:
        result = classify(
            read_object(args.expected.read_bytes()),
            read_object(args.observed.read_bytes()),
            args.publication_files,
        )
    except (OSError, UnicodeError):
        result = {"result": "unverified", "reason": "Could not read saved evidence"}
    except json.JSONDecodeError:
        result = {
            "result": "unverified",
            "reason": "Saved evidence contains invalid JSON",
        }
    except ValueError as error:
        result = {"result": "unverified", "reason": str(error)}
    print(json.dumps(result))
    return 0 if result["result"] in ("passed", "failed") else 1


if __name__ == "__main__":
    raise SystemExit(main())
