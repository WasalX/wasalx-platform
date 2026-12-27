import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

export const postgresCancelCases = [
  "PostgresLifecycle.test_payload_deadline_and_kill_grace_preserve_owned_cleanup",
  "PostgresLifecycle.test_external_step_pid_int_and_term_settle_live_payload",
  "PostgresLifecycle.test_sigint_waits_for_gated_cleanup_past_old_watchdog",
  "PostgresLifecycle.test_external_cancel_cleanup_deadline_is_bounded_and_unknown_fails",
  "PostgresLifecycle.test_external_cancel_rejects_every_changed_identity_field",
  "PostgresLifecycle.test_external_cancel_during_create_recovers_only_exact_owned_cid",
];

test("owned PostgreSQL runtime preserves bounded cleanup on deadlines and external cancellation", () => {
  const result = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    ["tests/ci-postgres-runtime.py", ...postgresCancelCases],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});
