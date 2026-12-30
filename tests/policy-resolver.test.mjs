import assert from "node:assert/strict";
import test from "node:test";
import { PolicyResolverService } from "../services/control-api/dist/policy-resolver.service.js";

test("policy resolver passes the complete hierarchy to the database function", async () => {
  const calls = [];
  const resolver = new PolicyResolverService({
    rows: async (...args) => {
      calls.push(args);
      return [
        {
          value: { enabled: true },
          source_scope_type: "USER",
          source_scope_id: "user-1",
          version: "2",
        },
      ];
    },
  });
  const result = await resolver.resolve("tenant-1", "routing.policy", {
    planId: "plan-1",
    teamId: "team-1",
    mailboxId: "mailbox-1",
    userId: "user-1",
  });
  assert.deepEqual(result.value, { enabled: true });
  assert.equal(result.source_scope_type, "USER");
  assert.deepEqual(calls, [
    [
      "tenant-1",
      `SELECT value,source_scope_type,source_scope_id,version
           FROM app.resolve_policy_configuration($1,$2,$3,$4,$5,$6)`,
      ["routing.policy", "plan-1", "tenant-1", "team-1", "mailbox-1", "user-1"],
    ],
  ]);
});
