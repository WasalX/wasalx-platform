import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";

const executionLimitMs = 60_000;

export function criticalBrowserArgs(project, env = process.env) {
  const { CI_CRITICAL_JOURNEYS: selected, CI_CRITICAL_EXECUTIONS: executions } =
    env;
  if (selected === undefined) return null;
  const tags = JSON.parse(selected);
  assert(
    Array.isArray(tags) &&
      tags.length > 0 &&
      tags.every((tag) => /^J\d{2}$/u.test(tag)) &&
      new Set(tags).size === tags.length,
    "Invalid critical journey selection",
  );
  const expected = Number(executions);
  assert(
    Number.isSafeInteger(expected) && expected >= tags.length,
    "Invalid critical execution count",
  );
  const grep = `(?=.*(?:^|\\s)@critical(?:\\s|$))(?=.*(?:^|\\s)@(?:${tags.join("|")})(?:\\s|$))`;
  return {
    tags,
    expected,
    args: [
      "--grep",
      grep,
      ...(project
        ? ["--project", project]
        : ["--timeout", String(executionLimitMs)]),
    ],
  };
}

export function browserCases(report) {
  function collect(suite) {
    return [
      ...(suite.specs ?? []).flatMap((spec) =>
        spec.tests.map((test) => ({ spec, test })),
      ),
      ...(suite.suites ?? []).flatMap(collect),
    ];
  }
  return report.suites.flatMap(collect);
}

export function verifyCriticalBrowser(report, { tags, expected }) {
  assert.deepEqual(
    report.errors,
    [],
    "Playwright reported collection or runner errors",
  );
  const cases = browserCases(report);
  const seen = new Set();
  for (const { spec, test } of cases) {
    const tag = spec.tags.find((entry) => tags.includes(entry.slice(1)));
    assert(
      tag && spec.tags.includes("@critical"),
      "Unexpected test in critical shard: " + spec.title,
    );
    seen.add(tag.slice(1));
    const [result] = test.results;
    assert.equal(test.expectedStatus, "passed", spec.title);
    assert.equal(test.results.length, 1, spec.title + " execution count");
    console.log(
      JSON.stringify({
        journey: tag,
        title: spec.title,
        status: result.status,
        durationMs: result.duration,
      }),
    );
    assert.equal(result.status, "passed", spec.title);
    assert(
      result.duration <= executionLimitMs,
      spec.title + " exceeded 60 seconds",
    );
  }
  assert.equal(cases.length, expected, "Incomplete critical browser shard");
  assert.deepEqual(
    [...seen].sort(),
    [...tags].sort(),
    "Missing critical journey",
  );
}

if (import.meta.main) {
  const project = process.argv[2];
  const selection = criticalBrowserArgs(project);
  assert(
    selection && project,
    "A critical selection and a Playwright project are required",
  );
  const { chromium } = await import("@playwright/test");
  const output = mkdtempSync(join(tmpdir(), "wasalx-critical-browser-"));
  try {
    const args = [
      "node_modules/@playwright/test/cli.js",
      "test",
      "--config",
      "playwright.application.config.ts",
      ...selection.args,
      "--reporter=json",
      "--output",
      output,
    ];
    let json;
    try {
      json = execFileSync(process.execPath, args, {
        encoding: "utf8",
        env: {
          ...process.env,
          WASALX_E2E_BROWSER_PATH: chromium.executablePath(),
        },
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch (error) {
      if (error.stdout)
        verifyCriticalBrowser(JSON.parse(error.stdout), selection);
      throw error;
    }
    verifyCriticalBrowser(JSON.parse(json), selection);
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}
