"""Record unittest discovery before execution and seal one job's native reports."""

import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import unittest


def test_ids(suite):
    for case in suite:
        if isinstance(case, unittest.TestSuite):
            yield from test_ids(case)
        else:
            yield case.id()


class Result(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.rows = []

    def addSuccess(self, test):
        self.rows.append([test.id(), "pass"])
        super().addSuccess(test)

    def addSkip(self, test, reason):
        self.rows.append([test.id(), "skip"])
        super().addSkip(test, reason)

    def addFailure(self, test, err):
        self.rows.append([test.id(), "fail"])
        super().addFailure(test, err)

    def addError(self, test, err):
        self.rows.append([test.id(), "fail"])
        super().addError(test, err)


def python_suite(path):
    spec = importlib.util.spec_from_file_location(Path(path).stem, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    suite = unittest.defaultTestLoader.loadTestsFromModule(module)
    ids = list(test_ids(suite))
    result = unittest.TextTestRunner(verbosity=2, resultclass=Result).run(suite)
    with reports.open("a") as stream:
        print(
            json.dumps(
                dict(
                    suite=path,
                    discovered=ids,
                    selected=ids,
                    results=result.rows,
                    errors=[] if result.wasSuccessful() else ["failure"],
                    filters=[],
                )
            ),
            file=stream,
        )
    return not result.wasSuccessful()


def seal():
    env = os.environ
    pr = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text()).get("pull_request")
    sha = env["GITHUB_SHA"]
    leg = env["NATIVE_LEG"]
    provenance = dict(
        repository=env["GITHUB_REPOSITORY"],
        event_name=env["GITHUB_EVENT_NAME"],
        base_sha=pr["base"]["sha"] if pr else sha,
        head_sha=pr["head"]["sha"] if pr else sha,
        tested_sha=sha,
        workflow=env["GITHUB_WORKFLOW_REF"].split("/", 2)[2].split("@")[0],
        run_id=env["GITHUB_RUN_ID"],
        run_attempt=env["GITHUB_RUN_ATTEMPT"],
        job=env["GITHUB_JOB"],
        leg=leg,
    )
    suites = [json.loads(line) for line in reports.read_text().splitlines()]
    reports.with_name("evidence.json").write_text(
        json.dumps(dict(provenance=provenance, suites=suites))
    )
    slug = re.sub("[^a-zA-Z0-9-]", "_", leg)
    with open(env["GITHUB_OUTPUT"], "a") as out:
        print(f"name=native-{provenance['run_attempt']}-{slug}", file=out)


if __name__ == "__main__":
    reports = Path(os.environ["RUNNER_TEMP"]) / "native.jsonl"
    if sys.argv[1:] == ["seal"]:
        seal()
    else:
        (filename,) = sys.argv[1:]
        sys.exit(python_suite(filename))
