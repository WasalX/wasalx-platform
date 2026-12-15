import { appendFileSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { spawnSync } from "node:child_process";

const env = process.env;
function filters() {
  const args = [
    ...process.execArgv,
    ...process.argv.slice(2),
    env.NODE_OPTIONS ?? "",
  ];
  return args.some((arg) =>
    /--(?:test[-_](?:only|name[-_]pattern|skip[-_]pattern|rerun[-_]failures)|grep|last-failed|only-changed|test-list)|^-g/u.test(
      arg,
    ),
  ) ||
    env.PWTEST_GREP ||
    env.PLAYWRIGHT_GREP
    ? ["filtered invocation"]
    : [];
}
export function writeSuite(suite, discovered, selected, results, errors = []) {
  appendFileSync(
    join(env.RUNNER_TEMP, "native.jsonl"),
    JSON.stringify({
      suite,
      discovered,
      selected,
      results,
      errors,
      filters: filters(),
    }) + "\n",
  );
}

// Enqueue is the native registration stream, independent of pass/fail events.
// File wrapper events have a path as their name and no matching test body.
export async function* nodeReporter(events) {
  const discovered = [],
    results = [],
    errors = [],
    files = [];
  // Node 24.13 groups events by entry and ends each group with its file
  // summary. Newer runners may interleave events and supply entryFile directly.
  const pending = [];
  function record(entry, type, data, file) {
    const id = JSON.stringify([
      relative(process.cwd(), entry),
      file,
      data.line,
      data.column,
      data.nesting,
      data.name,
    ]);
    if (type === "test:enqueue") discovered.push(id);
    else
      results.push([
        id,
        data.skip || data.todo
          ? "skip"
          : type === "test:pass"
            ? "pass"
            : data.details.error?.failureType === "cancelledByParent"
              ? "cancelled"
              : "fail",
      ]);
  }
  for await (const { type, data } of events) {
    if (type === "test:diagnostic" && data.message.includes("--test-only"))
      errors.push("focused test");
    if (type === "test:summary" && data.file) {
      for (const event of pending) record(data.file, ...event);
      pending.length = 0;
      files.push([
        relative(process.cwd(), data.file),
        data.success ? "pass" : "fail",
      ]);
    }
    if (type === "test:summary" && !data.success)
      errors.push("collection or execution failed");
    if (!["test:enqueue", "test:pass", "test:fail"].includes(type)) continue;
    const file = relative(process.cwd(), data.file);
    if (data.name === file || data.name === data.file) continue;
    if (data.entryFile) record(data.entryFile, type, data, file);
    else pending.push([type, data, file]);
  }
  if (pending.length) errors.push("missing entry file summary");
  const { candidates, selected } = JSON.parse(
    readFileSync(join(env.RUNNER_TEMP, "assigned.json")),
  );
  writeSuite("unit-files", candidates, selected, files);
  writeSuite("unit", discovered, discovered, results, errors);
  yield "";
}

function listCases() {
  const args = process.argv
    .slice(1)
    .filter(
      (arg) => !arg.startsWith("--reporter=") && !arg.startsWith("--shard="),
    );
  const child = spawnSync(
    process.execPath,
    [...args, "--list", "--forbid-only", "--reporter=json"],
    {
      env: { ...env, PW_TEST_REPORTER: "", PWTEST_SHARD_WEIGHTS: "" },
      encoding: "utf8",
      timeout: 45000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (child.status !== 0) throw Error("Playwright collection failed");
  const report = JSON.parse(child.stdout);
  if (report.errors.length) throw Error("Playwright import error");
  function ids(suite) {
    return [
      ...(suite.specs ?? []).flatMap((spec) =>
        spec.tests.map((t) =>
          [t.projectName, basename(spec.file), spec.id].join("/"),
        ),
      ),
      ...(suite.suites ?? []).flatMap(ids),
    ];
  }
  return ids(report);
}
const id = (test) =>
  [test.parent.project().name, basename(test.location.file), test.id].join("/");
export default class NativeBrowserReporter {
  results = [];
  errors = [];
  onBegin(_config, suite) {
    this.discovered = listCases();
    this.selected = suite.allTests().map(id);
  }
  onError() {
    this.errors.push("runner error");
  }
  onTestEnd(test, result) {
    let status =
      { passed: "pass", skipped: "skip", interrupted: "cancelled" }[
        result.status
      ] ?? "fail";
    const skip = test.annotations.find((a) => a.type === "skip")?.location;
    if (status === "skip" && skip)
      status = "skip:" + relative(process.cwd(), skip.file) + ":" + skip.line;
    this.results.push([id(test), status]);
  }
  onEnd(result) {
    if (result.status !== "passed") this.errors.push(result.status);
    const suite =
      env.GITHUB_JOB === "application-e2e"
        ? env.WASALX_E2E_LOCALE + "/" + env.WASALX_E2E_ROLE
        : env.GITHUB_JOB === "platform-operator-e2e"
          ? env.GITHUB_JOB + "-" + env.WASALX_E2E_LOCALE
          : env.GITHUB_JOB;
    writeSuite(
      suite,
      this.discovered,
      this.selected,
      this.results,
      this.errors,
    );
  }
}
