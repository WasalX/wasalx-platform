import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

export const postgresLifecycleCases = [
  "PostgresLifecycle.test_guard_precedes_create_start_and_unchanged_gate",
  "PostgresLifecycle.test_denied_phases_and_collision_do_not_launch_payload",
  "PostgresLifecycle.test_failures_and_interrupt_cleanup_only_owned_container",
  "PostgresLifecycle.test_invalid_port_bindings_do_not_launch_payload_and_clean_only_owned_container",
  "PostgresLifecycle.test_invalid_database_urls_do_not_launch_payload_or_print_credentials",
];

test("owned PostgreSQL runtime enforces phase guards, bindings and database URL validation", () => {
  const result = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    ["tests/ci-postgres-runtime.py", ...postgresLifecycleCases],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});
