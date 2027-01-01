import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const migration = await readFile(
  new URL(
    "../services/control-api/migrations/0296_tenant_lifecycle_closure.sql",
    import.meta.url,
  ),
  "utf8",
);

test("access approval and decline are explicit idempotent transitions", () => {
  assert.match(migration, /operator_begin_access_request_approval/);
  assert.match(migration, /operator_complete_access_request_approval/);
  assert.match(migration, /operator_decline_access_request/);
  assert.match(migration, /state='APPROVING'/);
  assert.match(migration, /decision_key/);
  assert.match(migration, /tenant\.provisioning_linked/);
  assert.match(migration, /Use the explicit access request decision action/);
  assert.match(migration, /state_value NOT IN \('CONTACTED'\)/);
  assert.match(
    migration,
    /current\.state='APPROVING'[\s\S]*Use the explicit access request decision action/,
  );
  assert.match(migration, /current\.version<>expected_version/);
  assert.match(
    migration,
    /provisioning_operator_requests[\s\S]*tenant_id IS NOT NULL/,
  );
  assert.doesNotMatch(
    migration,
    /state_value NOT IN \('CONTACTED','ACCEPTED','DECLINED'\)/,
  );
  assert.match(
    migration,
    /CREATE OR REPLACE FUNCTION app\.advance_workspace_closures/,
  );
});

test("workspace closure fails closed until provider removal is complete", () => {
  assert.match(migration, /STORAGE_REMOVAL_BLOCKED/);
  assert.match(migration, /closure\.state='REMOVING' AND EXISTS/);
  assert.doesNotMatch(
    migration,
    /STOPPING' AND tenant_state='SUSPENDED' AND NOT remove_storage[\s\S]{0,500}state='CLOSED'/,
  );
});

test("access_requests enforces forced tenant RLS while remaining closed to direct role access", async () => {
  const rlsMigration = await readFile(
    new URL(
      "../services/control-api/migrations/20270101001000_privacy_extension_actor_guard.sql",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(
    rlsMigration,
    /ALTER TABLE public\.access_requests ENABLE ROW LEVEL SECURITY;/u,
  );
  assert.match(
    rlsMigration,
    /ALTER TABLE public\.access_requests FORCE ROW LEVEL SECURITY;/u,
  );
  assert.match(
    rlsMigration,
    /CREATE POLICY tenant_isolation ON public\.access_requests[\s\S]*USING \(tenant_id = app\.current_tenant_id\(\)\)[\s\S]*WITH CHECK \(tenant_id = app\.current_tenant_id\(\)\);/u,
  );
});
