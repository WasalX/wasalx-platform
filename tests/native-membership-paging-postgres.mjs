import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NativeMembershipController } from "../services/control-api/dist/native-membership.controller.js";
import { NativeMembershipService } from "../services/control-api/dist/native-membership.service.js";

const memberPageSize = 100;
const candidatePageSize = 20;

// Verifies bounded keyset paging and stable order for workspace access status and adoption candidates under RLS.
export async function verifyNativeMembershipPaging(admin, appClient) {
  const tenantId = randomUUID();
  const foreignTenantId = randomUUID();
  const ownerId = randomUUID();
  const foreignOwnerId = randomUUID();
  const instanceId = randomUUID();
  const secretRef = `secret://tenants/${tenantId}/zammad/service`;

  const runAsApp = async (activeTenant, work) => {
    await appClient.query("BEGIN");
    try {
      const setTenant = "SELECT set_config('app.tenant_id', $1, true)";
      await appClient.query(setTenant, [activeTenant]);
      await appClient.query("SET LOCAL ROLE wasalx_app");
      const value = await work(appClient);
      await appClient.query("COMMIT");
      return value;
    } catch (error) {
      await appClient.query("ROLLBACK");
      throw error;
    }
  };
  const database = {
    rows: (activeTenant, sql, values) => {
      return runAsApp(activeTenant, async (client) => {
        return (await client.query(sql, values)).rows;
      });
    },
    withTenant: (activeTenant, work) => runAsApp(activeTenant, work),
  };

  const slug = `paging-${tenantId}`;
  const foreignSlug = `paging-${foreignTenantId}`;
  await admin.query(
    `INSERT INTO tenants (id, name, slug, state)
     VALUES ($1, 'Paging workspace', $2, 'ACTIVE'), ($3, 'Foreign paging workspace', $4, 'ACTIVE')`,
    [tenantId, slug, foreignTenantId, foreignSlug],
  );
  const memberIds = Array.from({ length: 104 }, () => randomUUID());
  const allUsers = [ownerId, foreignOwnerId, ...memberIds];
  await admin.query(
    `INSERT INTO users (id, oidc_subject, email, display_name)
     SELECT u, 'paging-sub-' || u::text, u::text || '@paging.invalid', 'Paging member'
     FROM unnest($1::uuid[]) AS u`,
    [allUsers],
  );
  await admin.query(
    `INSERT INTO tenant_memberships (tenant_id, user_id, role)
     VALUES ($1, $2, 'tenant_owner'), ($3, $4, 'tenant_owner')`,
    [tenantId, ownerId, foreignTenantId, foreignOwnerId],
  );
  await admin.query(
    `INSERT INTO tenant_memberships (tenant_id, user_id, role)
     SELECT $1, u, 'agent' FROM unnest($2::uuid[]) AS u`,
    [tenantId, memberIds],
  );
  await runAsApp(tenantId, async (client) => {
    const enableSql = "SELECT app.enable_native_membership_sync($1)";
    await client.query(enableSql, [ownerId]);
  });
  const privacyRef = `secret://tenants/${tenantId}/zammad/privacy`;
  await admin.query(
    `INSERT INTO zammad_instances
      (id, tenant_id, base_url, version, state, database_reference, search_namespace, storage_prefix, service_secret_reference, privacy_secret_reference)
     VALUES ($1, $2, 'https://native-paging.invalid', '6.5.0', 'WORKING', 'fixture://paging', $3, $3, $4, $5)`,
    [instanceId, tenantId, slug, secretRef, privacyRef],
  );
  const targetId = memberIds[0];
  await admin.query(
    `UPDATE native_membership_projections
     SET sync_state = CASE WHEN user_id = $2 THEN 'ADOPTION_REQUIRED' ELSE 'PROTECTED' END
     WHERE tenant_id = $1`,
    [tenantId, targetId],
  );

  const orderResult = await admin.query(
    `SELECT user_id FROM native_membership_projections
     WHERE tenant_id = $1 ORDER BY user_id`,
    [tenantId],
  );
  const expectedUsers = orderResult.rows.map((row) => row.user_id);
  assert.equal(expectedUsers.length, 105);

  const secrets = {
    resolveCredentials: async (ref, owner) => {
      assert.equal(ref, secretRef);
      assert.deepEqual(owner, { tenantId, instanceId });
      return { jwtSecret: "paging-secret", apiToken: "paging-token" };
    },
  };
  const service = new NativeMembershipService(database, secrets);
  const controller = new NativeMembershipController(database, service);
  const req = {
    principal: { tenantId, userId: ownerId, role: "tenant_owner" },
  };

  const first = await controller.status(req);
  assert.equal(first.enabled, true);
  const firstIds = first.members.map((member) => member.user_id);
  assert.deepEqual(firstIds, expectedUsers.slice(0, memberPageSize));
  assert.equal(first.next_cursor, expectedUsers[memberPageSize - 1]);

  const second = await controller.status(req, first.next_cursor);
  const secondIds = second.members.map((member) => member.user_id);
  assert.deepEqual(secondIds, expectedUsers.slice(memberPageSize));
  assert.equal(second.next_cursor, null);

  const walked = [];
  let cursor;
  let memberPages = 0;
  do {
    const page = await controller.status(req, cursor, "25");
    assert.ok(page.members.length > 0 && page.members.length <= 25);
    walked.push(...page.members.map((member) => member.user_id));
    cursor = page.next_cursor ?? undefined;
    memberPages += 1;
  } while (cursor);
  assert.equal(memberPages, 5);
  assert.deepEqual(walked, expectedUsers);

  const isBadRequest = (error) => error.getStatus?.() === 400;
  const isForbidden = (error) => error.getStatus?.() === 403;
  await assert.rejects(() => controller.status(req, "bad"), isBadRequest);
  for (const lim of ["0", "201", "bad"]) {
    const call = () => controller.status(req, undefined, lim);
    await assert.rejects(call, isBadRequest);
  }

  const foreignReq = {
    principal: {
      tenantId: foreignTenantId,
      userId: foreignOwnerId,
      role: "tenant_owner",
    },
  };
  const foreignPage = await controller.status(foreignReq, first.next_cursor);
  assert.deepEqual(foreignPage, {
    enabled: false,
    members: [],
    next_cursor: null,
  });

  // Unsorted IDs (including 2, 10, 105) prove numeric ordering rather than lexicographic order.
  const rawIds = [
    "105",
    "2",
    "10",
    "100",
    "3",
    "21",
    "19",
    "8",
    "14",
    "1",
    "99",
    "11",
    "7",
    "55",
    "4",
    "18",
    "12",
    "6",
    "9",
    "5",
    "20",
  ];
  const unsorted = rawIds.map((id) => ({
    id,
    name: `Account ${id}`,
    email: `account-${id}@paging.invalid`,
    active: true,
  }));
  const byNumericId = (a, b) => Number(a) - Number(b);
  const expectedCandIds = [...rawIds].sort(byNumericId);
  const payload = { state: "ADOPTION_REQUIRED", candidates: unsorted };
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(payload);
  try {
    const cFirst = await controller.candidates(req, targetId);
    const cFirstIds = cFirst.candidates.map((row) => row.id);
    const firstExpected = expectedCandIds.slice(0, candidatePageSize);
    assert.deepEqual(cFirstIds, firstExpected);
    assert.equal(cFirst.next_cursor, expectedCandIds[candidatePageSize - 1]);

    const nextCand = cFirst.next_cursor;
    const cLast = await controller.candidates(req, targetId, nextCand);
    const cLastIds = cLast.candidates.map((row) => row.id);
    assert.deepEqual(cLastIds, expectedCandIds.slice(candidatePageSize));
    assert.equal(cLast.next_cursor, null);

    const walkedCandidates = [];
    let cCursor;
    let cPages = 0;
    do {
      const page = await controller.candidates(req, targetId, cCursor, "7");
      assert.equal(page.candidates.length, 7);
      walkedCandidates.push(...page.candidates.map((row) => row.id));
      cCursor = page.next_cursor ?? undefined;
      cPages += 1;
    } while (cCursor);
    assert.equal(cPages, 3);
    assert.deepEqual(walkedCandidates, expectedCandIds);

    for (const bad of ["bad", "0", "-1", randomUUID()]) {
      const call = () => controller.candidates(req, targetId, bad);
      await assert.rejects(call, isBadRequest);
    }
    for (const lim of ["0", "201", "bad"]) {
      const call = () => controller.candidates(req, targetId, undefined, lim);
      await assert.rejects(call, isBadRequest);
    }
    const adminReq = {
      principal: { tenantId, userId: ownerId, role: "tenant_admin" },
    };
    const asAdmin = () => controller.candidates(adminReq, targetId);
    await assert.rejects(asAdmin, isForbidden);
  } finally {
    globalThis.fetch = previousFetch;
  }

  return {
    members: expectedUsers.length,
    memberPages,
    candidates: expectedCandIds.length,
    candidatePages: 3,
  };
}
