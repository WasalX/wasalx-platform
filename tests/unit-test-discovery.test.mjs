import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  discoverUnitTests,
  nonUnitTestFiles,
} from "../scripts/unit-test-discovery.mjs";
import { shardFiles, validateTimings } from "../scripts/hosted-ci.mjs";

const testPattern = /^tests\/.*\.test\.(?:mjs|cjs|js|ts|mts|cts|tsx)$/u;

test("discovery has one-to-one parity with tracked unit tests", () => {
  const tracked = execFileSync("git", ["ls-files", "-z", "--", "tests"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  const expected = tracked
    .filter((file) => testPattern.test(file))
    .filter((file) => !nonUnitTestFiles.has(file))
    .filter((file) => !file.startsWith("tests/zammad-sidebar-component/"))
    .toSorted();
  assert.deepEqual(discoverUnitTests(process.cwd(), tracked), expected);
  assert.equal(new Set(expected).size, expected.length);
});

test("new filesystem tests are discovered and deterministically sharded with defaultMs", () => {
  const cwd = mkdtempSync(join(tmpdir(), "unit-discovery-"));
  try {
    mkdirSync(join(cwd, "tests"));
    writeFileSync(
      join(cwd, "tests/foo.test.mjs"),
      'import test from "node:test"; test("synthetic", () => {});\n',
    );
    const files = discoverUnitTests(cwd);
    assert.deepEqual(files, ["tests/foo.test.mjs"]);
    const durations = {};
    const first = [1, 2, 3].map((shard) =>
      shardFiles(files, shard, 3, durations, 0),
    );
    const second = [1, 2, 3].map((shard) =>
      shardFiles(files.toReversed(), shard, 3, durations, 0),
    );
    assert.deepEqual(first, second);
    assert.deepEqual(first.flat(), files);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("malformed timing overrides fail closed", () => {
  const profile = {
    source: "Fixture",
    defaultMs: 10,
    firstShardSetupMs: 0,
    filesMs: { "tests/foo.test.mjs": 20 },
    maxSkew: 1.5,
  };
  assert.doesNotThrow(() => validateTimings(profile));
  for (const value of [0, -1, NaN, Infinity, 1.5, "10", null]) {
    assert.throws(
      () =>
        validateTimings({
          ...profile,
          filesMs: { "tests/foo.test.mjs": value },
        }),
      /positive safe integer/u,
    );
  }
  assert.throws(
    () => validateTimings({ ...profile, filesMs: { "": 10 } }),
    /non-empty string/u,
  );
});
