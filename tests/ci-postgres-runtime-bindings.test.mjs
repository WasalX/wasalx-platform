import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

export const postgresLifecycleCases = [
  "PostgresLifecycle.test_invalid_port_bindings_do_not_launch_payload_and_clean_only_owned_container",
  "PostgresLifecycle.test_invalid_database_urls_do_not_launch_payload_or_print_credentials",
];

test("owned PostgreSQL runtime enforces bindings and database URL validation", () => {
  const result = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    ["tests/ci-postgres-runtime.py", ...postgresLifecycleCases],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});
