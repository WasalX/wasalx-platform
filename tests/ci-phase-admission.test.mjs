import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import "yaml";
import "./helpers/quality-workflow-fixture.mjs";

test("filesystem admission denies unsafe phase starts", () => {
  const result = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    ["tests/ci-phase-guard.py"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});

test("split PostgreSQL runtime suites cover every PostgresLifecycle test method", async () => {
  const [pySource, lifecycleSource, bindingSource, cancelSource] =
    await Promise.all([
      readFile(new URL("./ci-postgres-runtime.py", import.meta.url), "utf8"),
      readFile(
        new URL("./ci-postgres-runtime.test.mjs", import.meta.url),
        "utf8",
      ),
      readFile(
        new URL("./ci-postgres-runtime-bindings.test.mjs", import.meta.url),
        "utf8",
      ),
      readFile(
        new URL("./ci-postgres-runtime-cancel.test.mjs", import.meta.url),
        "utf8",
      ),
    ]);
  const expected = [...pySource.matchAll(/^\s{4}def (test_\w+)\(/gmu)]
    .map(([, name]) => `PostgresLifecycle.${name}`)
    .sort();
  assert(
    expected.length > 0,
    "tests/ci-postgres-runtime.py must define PostgresLifecycle tests",
  );
  const covered = [
    ...lifecycleSource.matchAll(/"(PostgresLifecycle\.test_\w+)"/gu),
    ...bindingSource.matchAll(/"(PostgresLifecycle\.test_\w+)"/gu),
    ...cancelSource.matchAll(/"(PostgresLifecycle\.test_\w+)"/gu),
  ]
    .map(([, name]) => name)
    .sort();
  assert.deepEqual(covered, expected);
});
