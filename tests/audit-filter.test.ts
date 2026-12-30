import assert from "node:assert/strict";
import test from "node:test";
import { matchesAuditFilter, parseAuditFilter } from "../lib/audit-filter.ts";

test("audit filter parses exact action, outcome and target fields", () => {
  const filter = parseAuditFilter(
    new URLSearchParams({
      action: "auth.denied",
      outcome: "DENIED",
      targetType: "authorization",
      targetId: "member-1",
    }),
  );
  assert.deepEqual(filter, {
    action: "auth.denied",
    outcome: "DENIED",
    targetType: "authorization",
    targetId: "member-1",
  });
  const row = {
    action: "auth.denied",
    outcome: "DENIED",
    target_type: "authorization",
    target_id: "member-1",
    created_at: "2026-08-01T00:00:00Z",
  };
  assert.equal(matchesAuditFilter(row, filter), true);
  assert.equal(
    matchesAuditFilter({ ...row, action: "auth.denied.extra" }, filter),
    false,
  );
  assert.equal(
    matchesAuditFilter({ ...row, target_id: "member-10" }, filter),
    false,
  );
});

test("audit filter rejects unsafe exact values and unknown outcomes", () => {
  for (const query of [
    new URLSearchParams({ action: "auth.denied\u0000" }),
    new URLSearchParams({ targetType: "" }),
    new URLSearchParams({ outcome: "denied" }),
  ])
    assert.throws(
      () => parseAuditFilter(query),
      /Audit (action|targetType|outcome) is invalid/u,
    );
});
