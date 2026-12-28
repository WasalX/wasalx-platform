import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "../services/control-api/node_modules/@nestjs/common/index.js";
import { Client } from "pg";
import { TenantAdministrationController } from "../services/control-api/dist/tenant-administration.controller.js";
import { pollFor } from "./support/poll-for.mjs";

const BLOCKED_CHAIN_SQL = `WITH RECURSIVE blocked(pid) AS (
  SELECT pid
    FROM pg_stat_activity
   WHERE $1::int = ANY(pg_blocking_pids(pid))
  UNION
  SELECT next.pid
    FROM pg_stat_activity next
    JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(next.pid))
)
SELECT count(*)::int AS blocked FROM blocked`;

/**
 * Verifies concurrent owner suspension, demotion, removal, number-only edits,
 * invitation administration, and the PostgreSQL last-owner trigger guard.
 */
export async function verifyLastOwnerConcurrency(
  adminUrl,
  appUrl,
  { Controller = TenantAdministrationController } = {},
) {
  const admin = new Client({
    connectionString: adminUrl,
    statement_timeout: 15_000,
    application_name: "wasalx-last-owner-admin",
  });
  const barrier = new Client({
    connectionString: adminUrl,
    statement_timeout: 15_000,
    application_name: "wasalx-last-owner-barrier",
  });
  const writerA = new Client({
    connectionString: appUrl,
    statement_timeout: 15_000,
    application_name: "wasalx-last-owner-writer-a",
  });
  const writerB = new Client({
    connectionString: appUrl,
    statement_timeout: 15_000,
    application_name: "wasalx-last-owner-writer-b",
  });
  const clients = [admin, barrier, writerA, writerB];
  const connected = new Set();

  const withTenant = async (client, tenantId, work) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [
        tenantId,
      ]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  };

  const tokens = {
    issue: () => ({
      tokenHash: randomBytes(32).toString("hex"),
      ciphertext: Buffer.alloc(256, 1),
      keyVersion: "v1",
    }),
  };

  const controllerFor = (client) =>
    new Controller(
      {
        withTenant: (tenantId, work) => withTenant(client, tenantId, work),
        rows: (tenantId, sql, values) =>
          withTenant(
            client,
            tenantId,
            async (tx) => (await tx.query(sql, values)).rows,
          ),
      },
      tokens,
      null,
      { wake: () => {} },
    );

  const fixture = async (ownerCount = 2) => {
    const tenantId = randomUUID();
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Last-owner concurrency fixture',$2,'ACTIVE')",
      [tenantId, `last-owner-${tenantId}`],
    );
    const now = Math.floor(Date.now() / 1_000);
    const owners = [];
    for (let index = 0; index < ownerCount; index += 1) {
      const userId = randomUUID();
      const subject = `last-owner-${index}-${userId}`;
      const email = `owner-${index}-${userId}@example.invalid`;
      await admin.query(
        "INSERT INTO users(id,oidc_subject,email,display_name) VALUES($1,$2,$3,$4)",
        [userId, subject, email, `Synthetic Owner ${index + 1}`],
      );
      const {
        rows: [membership],
      } = await admin.query(
        "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES($1,$2,'tenant_owner') RETURNING id,version::int AS version",
        [tenantId, userId],
      );
      owners.push({
        userId,
        memberId: membership.id,
        version: membership.version,
        request: {
          id: `req-${index}-${randomUUID()}`,
          principal: {
            subject,
            userId,
            tenantId,
            email,
            displayName: `Synthetic Owner ${index + 1}`,
            role: "tenant_owner",
            authenticatedAt: now,
            authenticationMethods: ["pwd", "mfa"],
            authenticationContext: "urn:wasalx:mfa",
          },
        },
      });
    }
    return { tenantId, owners };
  };

  const blockedBehind = async (barrierPid) => {
    const {
      rows: [{ blocked }],
    } = await admin.query(BLOCKED_CHAIN_SQL, [barrierPid]);
    return blocked;
  };

  const readMembers = async (tenantId) =>
    (
      await admin.query(
        "SELECT id,user_id,role,state,version::int AS version FROM tenant_memberships WHERE tenant_id=$1 ORDER BY id",
        [tenantId],
      )
    ).rows;

  const assertActiveOwners = async (tenantId, expected, label) => {
    const rows = await readMembers(tenantId);
    const activeOwners = rows.filter(
      (row) => row.role === "tenant_owner" && row.state === "ACTIVE",
    );
    assert.equal(
      activeOwners.length,
      expected,
      `${label}: expected ${expected} active owner(s), found ${activeOwners.length} (${JSON.stringify(rows)})`,
    );
    return { rows, activeOwners };
  };

  const runOverlappingRace = async ({
    label,
    tenantId,
    barrierPid,
    barrierSql = "SELECT 1 FROM tenants WHERE id=$1 FOR SHARE",
    barrierValues = [tenantId],
    ordered,
    first,
    second,
  }) => {
    await barrier.query("BEGIN");
    let barrierOpen = true;
    try {
      await barrier.query(barrierSql, barrierValues);
      const p1 = first().then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error }),
      );
      let blockedCount = 0;
      let settledEarly = false;
      const trackEarly = (promise) =>
        promise.then(() => {
          settledEarly = true;
        });

      let p2;
      if (ordered) {
        const earlyFirst = trackEarly(p1);
        await Promise.race([
          pollFor(
            async () => {
              if (settledEarly) return true;
              blockedCount = await blockedBehind(barrierPid);
              return blockedCount >= 1;
            },
            `${label}: first transaction did not reach the lock barrier`,
            10_000,
            25,
          ),
          earlyFirst,
        ]);
        p2 = second().then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error }),
        );
      } else {
        p2 = second().then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error }),
        );
      }

      const earlyAny = Promise.race([trackEarly(p1), trackEarly(p2)]);
      await Promise.race([
        pollFor(
          async () => {
            if (settledEarly) return true;
            blockedCount = await blockedBehind(barrierPid);
            return blockedCount === 2;
          },
          `${label}: both concurrent transactions did not overlap at the lock barrier`,
          10_000,
          25,
        ),
        earlyAny,
      ]);

      await barrier.query("COMMIT");
      barrierOpen = false;
      const [firstOutcome, secondOutcome] = await Promise.all([p1, p2]);
      return { firstOutcome, secondOutcome, blockedCount };
    } finally {
      if (barrierOpen) await barrier.query("ROLLBACK").catch(() => undefined);
    }
  };

  try {
    for (const client of clients) {
      await client.connect();
      connected.add(client);
    }
    const {
      rows: [{ pid: barrierPid }],
    } = await barrier.query("SELECT pg_backend_pid()::int AS pid");
    const teamA = controllerFor(writerA);
    const teamB = controllerFor(writerB);
    const passed = [];

    // 1. Direct database last-owner trigger guard (updated_by = NULL):
    //    proves app.preserve_last_active_tenant_owner() leaves 1 active owner and raises
    //    WASALX_LAST_ACTIVE_OWNER (disabling the trigger leaves 0 active owners).
    {
      const {
        tenantId,
        owners: [a, b],
      } = await fixture(2);
      const directSuspend = (client, memberId) =>
        withTenant(client, tenantId, (tx) =>
          tx.query(
            "UPDATE tenant_memberships SET state='SUSPENDED',version=version+1,updated_by=NULL,updated_at=now() WHERE tenant_id=$1 AND id=$2",
            [tenantId, memberId],
          ),
        );
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "db-trigger-last-owner-guard",
          tenantId,
          barrierPid,
          ordered: false,
          first: () => directSuspend(writerA, b.memberId),
          second: () => directSuspend(writerB, a.memberId),
        });
      await assertActiveOwners(tenantId, 1, "db-trigger-last-owner-guard");
      const outcomes = [firstOutcome, secondOutcome];
      const accepted = outcomes.filter((item) => item.ok);
      const rejected = outcomes.filter((item) => !item.ok);
      assert.equal(accepted.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal(rejected[0].error?.code, "P0001");
      assert.match(
        String(rejected[0].error?.message),
        /WASALX_LAST_ACTIVE_OWNER/u,
      );
      assert.equal(
        blockedCount,
        2,
        "db-trigger-last-owner-guard must overlap on lock",
      );
      passed.push("db-trigger-last-owner-guard");
    }

    // 2. Symmetric suspend-vs-suspend: 1 accepted, 1 rejected with 403, 1 active owner.
    {
      const {
        tenantId,
        owners: [a, b],
      } = await fixture(2);
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "suspend-vs-suspend",
          tenantId,
          barrierPid,
          ordered: false,
          first: () =>
            teamA.updateMember(a.request, b.memberId, {
              role: "tenant_owner",
              state: "SUSPENDED",
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.updateMember(b.request, a.memberId, {
              role: "tenant_owner",
              state: "SUSPENDED",
              expectedVersion: a.version,
            }),
        });
      await assertActiveOwners(tenantId, 1, "suspend-vs-suspend");
      const outcomes = [firstOutcome, secondOutcome];
      const accepted = outcomes.filter((item) => item.ok);
      const rejected = outcomes.filter((item) => !item.ok);
      assert.equal(
        accepted.length,
        1,
        `suspend-vs-suspend: expected 1 accepted update, got ${JSON.stringify(outcomes)}`,
      );
      assert.equal(rejected.length, 1);
      assert.ok(
        rejected[0].error instanceof ForbiddenException &&
          /active tenant membership is required/u.test(
            rejected[0].error.message,
          ),
        `suspend-vs-suspend: expected ForbiddenException for suspended actor, got ${rejected[0].error}`,
      );
      assert.equal(blockedCount, 2, "suspend-vs-suspend must overlap on lock");
      assert.equal(
        (
          await admin.query(
            "SELECT count(*)::int AS count FROM audit_events WHERE tenant_id=$1 AND action='team.membership_updated'",
            [tenantId],
          )
        ).rows[0].count,
        1,
      );
      passed.push("suspend-vs-suspend");
    }

    // 2a. Suspend wins vs remove loses: 1 active owner remains, loser gets 403.
    {
      const {
        tenantId,
        owners: [a, b],
      } = await fixture(2);
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "suspend-wins-vs-remove",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.updateMember(a.request, b.memberId, {
              role: "tenant_owner",
              state: "SUSPENDED",
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.removeMember(b.request, a.memberId, {
              expectedVersion: a.version,
            }),
        });
      await assertActiveOwners(tenantId, 1, "suspend-wins-vs-remove");
      assert.equal(
        firstOutcome.ok,
        true,
        `suspend should succeed: ${firstOutcome.error}`,
      );
      assert.equal(
        secondOutcome.ok,
        false,
        "remove by suspended owner must fail",
      );
      assert.ok(
        secondOutcome.error instanceof ForbiddenException &&
          /active tenant membership is required/u.test(
            secondOutcome.error.message,
          ),
        `suspend-wins-vs-remove: expected ForbiddenException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "suspend-wins-vs-remove must overlap on lock",
      );
      passed.push("suspend-wins-vs-remove");
    }

    // 2b. Remove wins vs suspend loses: 1 active owner remains, loser gets 403 (never 23503/500).
    {
      const {
        tenantId,
        owners: [a, b],
      } = await fixture(2);
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "remove-wins-vs-suspend",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.removeMember(a.request, b.memberId, {
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.updateMember(b.request, a.memberId, {
              role: "tenant_owner",
              state: "SUSPENDED",
              expectedVersion: a.version,
            }),
        });
      await assertActiveOwners(tenantId, 1, "remove-wins-vs-suspend");
      assert.equal(
        firstOutcome.ok,
        true,
        `remove should succeed: ${firstOutcome.error}`,
      );
      assert.equal(
        secondOutcome.ok,
        false,
        "suspend by removed owner must fail",
      );
      assert.ok(
        secondOutcome.error instanceof ForbiddenException &&
          /active tenant membership is required/u.test(
            secondOutcome.error.message,
          ),
        `remove-wins-vs-suspend: expected ForbiddenException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "remove-wins-vs-suspend must overlap on lock",
      );
      passed.push("remove-wins-vs-suspend");
    }

    // 3a. Demote wins vs suspend loses: 1 active owner remains, demoted owner gets 403.
    {
      const {
        tenantId,
        owners: [a, b],
      } = await fixture(2);
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "demote-wins-vs-suspend",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.updateMember(a.request, b.memberId, {
              role: "tenant_admin",
              state: "ACTIVE",
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.updateMember(b.request, a.memberId, {
              role: "tenant_owner",
              state: "SUSPENDED",
              expectedVersion: a.version,
            }),
        });
      await assertActiveOwners(tenantId, 1, "demote-wins-vs-suspend");
      assert.equal(
        firstOutcome.ok,
        true,
        `demote should succeed: ${firstOutcome.error}`,
      );
      assert.equal(
        secondOutcome.ok,
        false,
        "suspend by demoted owner must fail",
      );
      assert.ok(
        secondOutcome.error instanceof ForbiddenException &&
          /cannot change owner access/u.test(secondOutcome.error.message),
        `demote-wins-vs-suspend: expected ForbiddenException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "demote-wins-vs-suspend must overlap on lock",
      );
      passed.push("demote-wins-vs-suspend");
    }

    // 3b. Suspend wins vs demote loses: 1 active owner remains, suspended owner gets 403 (never 23503/500).
    {
      const {
        tenantId,
        owners: [a, b],
      } = await fixture(2);
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "suspend-wins-vs-demote",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.updateMember(a.request, b.memberId, {
              role: "tenant_owner",
              state: "SUSPENDED",
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.updateMember(b.request, a.memberId, {
              role: "tenant_admin",
              state: "ACTIVE",
              expectedVersion: a.version,
            }),
        });
      await assertActiveOwners(tenantId, 1, "suspend-wins-vs-demote");
      assert.equal(
        firstOutcome.ok,
        true,
        `suspend should succeed: ${firstOutcome.error}`,
      );
      assert.equal(
        secondOutcome.ok,
        false,
        "demote by suspended owner must fail",
      );
      assert.ok(
        secondOutcome.error instanceof ForbiddenException &&
          /active tenant membership is required/u.test(
            secondOutcome.error.message,
          ),
        `suspend-wins-vs-demote: expected ForbiddenException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "suspend-wins-vs-demote must overlap on lock",
      );
      passed.push("suspend-wins-vs-demote");
    }

    // 4. Three-owner demote-vs-suspend: a concurrently demoted owner cannot suspend a third owner.
    {
      const {
        tenantId,
        owners: [a, b, c],
      } = await fixture(3);
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "three-owner-demote-vs-suspend",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.updateMember(a.request, b.memberId, {
              role: "tenant_admin",
              state: "ACTIVE",
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.updateMember(b.request, c.memberId, {
              role: "tenant_owner",
              state: "SUSPENDED",
              expectedVersion: c.version,
            }),
        });
      await assertActiveOwners(tenantId, 2, "three-owner-demote-vs-suspend");
      assert.equal(
        firstOutcome.ok,
        true,
        `demote should succeed: ${firstOutcome.error}`,
      );
      assert.equal(
        secondOutcome.ok,
        false,
        "demoted owner must not suspend a third owner",
      );
      assert.ok(
        secondOutcome.error instanceof ForbiddenException &&
          /cannot change owner access/u.test(secondOutcome.error.message),
        `three-owner-demote-vs-suspend: expected ForbiddenException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "three-owner-demote-vs-suspend must overlap on lock",
      );
      passed.push("three-owner-demote-vs-suspend");
    }

    // 5a. Number-only edit vs suspend of the same member (suspend wins):
    //     serialized on the advisory lock -> 409 version conflict, never 40P01/500.
    {
      const {
        tenantId,
        owners: [a, b, c],
      } = await fixture(3);
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "number-edit-vs-suspend-same-member",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.updateMember(c.request, b.memberId, {
              role: "tenant_owner",
              state: "SUSPENDED",
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.updateMember(a.request, b.memberId, {
              role: "tenant_owner",
              state: "ACTIVE",
              expectedVersion: b.version,
              whatsappNumbers: ["+12025550132"],
            }),
        });
      await assertActiveOwners(
        tenantId,
        2,
        "number-edit-vs-suspend-same-member",
      );
      assert.equal(
        firstOutcome.ok,
        true,
        `suspend should succeed: ${firstOutcome.error}`,
      );
      assert.equal(secondOutcome.ok, false);
      assert.ok(
        secondOutcome.error instanceof ConflictException,
        `number-edit-vs-suspend-same-member: expected ConflictException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "number-edit-vs-suspend-same-member must overlap on lock",
      );
      passed.push("number-edit-vs-suspend-same-member");
    }

    // 5b. Number-only edit wins vs suspend of the same member:
    //     barrier holds FOR SHARE on target member row so number edit holds advisory lock
    //     while waiting on row lock, and suspend waits on advisory lock -> 409, never 40P01/500.
    {
      const {
        tenantId,
        owners: [a, b, c],
      } = await fixture(3);
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "number-edit-wins-vs-suspend-same-member",
          tenantId,
          barrierPid,
          barrierSql:
            "SELECT 1 FROM tenant_memberships WHERE tenant_id=$1 AND id=$2 FOR SHARE",
          barrierValues: [tenantId, b.memberId],
          ordered: true,
          first: () =>
            teamA.updateMember(a.request, b.memberId, {
              role: "tenant_owner",
              state: "ACTIVE",
              expectedVersion: b.version,
              whatsappNumbers: ["+12025550132"],
            }),
          second: () =>
            teamB.updateMember(c.request, b.memberId, {
              role: "tenant_owner",
              state: "SUSPENDED",
              expectedVersion: b.version,
            }),
        });
      await assertActiveOwners(
        tenantId,
        3,
        "number-edit-wins-vs-suspend-same-member",
      );
      assert.equal(
        firstOutcome.ok,
        true,
        `number edit should succeed: ${firstOutcome.error}`,
      );
      assert.deepEqual(firstOutcome.value.whatsapp_numbers, ["+12025550132"]);
      assert.equal(secondOutcome.ok, false);
      assert.ok(
        secondOutcome.error instanceof ConflictException,
        `number-edit-wins-vs-suspend-same-member: expected ConflictException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "number-edit-wins-vs-suspend-same-member must overlap on lock",
      );
      passed.push("number-edit-wins-vs-suspend-same-member");
    }

    // 5c. Number-only edit vs demote of the same member: 409 version conflict, never 40P01/500.
    {
      const {
        tenantId,
        owners: [a, b, c],
      } = await fixture(3);
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "number-edit-vs-demote-same-member",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.updateMember(c.request, b.memberId, {
              role: "tenant_admin",
              state: "ACTIVE",
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.updateMember(a.request, b.memberId, {
              role: "tenant_owner",
              state: "ACTIVE",
              expectedVersion: b.version,
              whatsappNumbers: ["+12025550132"],
            }),
        });
      await assertActiveOwners(
        tenantId,
        2,
        "number-edit-vs-demote-same-member",
      );
      assert.equal(
        firstOutcome.ok,
        true,
        `demote should succeed: ${firstOutcome.error}`,
      );
      assert.equal(secondOutcome.ok, false);
      assert.ok(
        secondOutcome.error instanceof ConflictException,
        `number-edit-vs-demote-same-member: expected ConflictException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "number-edit-vs-demote-same-member must overlap on lock",
      );
      passed.push("number-edit-vs-demote-same-member");
    }

    // 5d. Number-only edit vs remove of the same member: 404 NotFoundException, never 40P01/500.
    {
      const {
        tenantId,
        owners: [a, b, c],
      } = await fixture(3);
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "number-edit-vs-remove-same-member",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.removeMember(c.request, b.memberId, {
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.updateMember(a.request, b.memberId, {
              role: "tenant_owner",
              state: "ACTIVE",
              expectedVersion: b.version,
              whatsappNumbers: ["+12025550132"],
            }),
        });
      await assertActiveOwners(
        tenantId,
        2,
        "number-edit-vs-remove-same-member",
      );
      assert.equal(
        firstOutcome.ok,
        true,
        `remove should succeed: ${firstOutcome.error}`,
      );
      assert.equal(secondOutcome.ok, false);
      assert.ok(
        secondOutcome.error instanceof NotFoundException,
        `number-edit-vs-remove-same-member: expected NotFoundException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "number-edit-vs-remove-same-member must overlap on lock",
      );
      passed.push("number-edit-vs-remove-same-member");
    }

    // 5e. Number-only edit vs suspension of the acting owner: 403 ForbiddenException, never 23503/500.
    {
      const {
        tenantId,
        owners: [a, b, c],
      } = await fixture(3);
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "number-edit-vs-suspend-acting-owner",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.updateMember(c.request, a.memberId, {
              role: "tenant_owner",
              state: "SUSPENDED",
              expectedVersion: a.version,
            }),
          second: () =>
            teamB.updateMember(a.request, b.memberId, {
              role: "tenant_owner",
              state: "ACTIVE",
              expectedVersion: b.version,
              whatsappNumbers: ["+12025550132"],
            }),
        });
      await assertActiveOwners(
        tenantId,
        2,
        "number-edit-vs-suspend-acting-owner",
      );
      assert.equal(
        firstOutcome.ok,
        true,
        `suspend should succeed: ${firstOutcome.error}`,
      );
      assert.equal(secondOutcome.ok, false);
      assert.ok(
        secondOutcome.error instanceof ForbiddenException &&
          /active tenant membership is required/u.test(
            secondOutcome.error.message,
          ),
        `number-edit-vs-suspend-acting-owner: expected ForbiddenException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "number-edit-vs-suspend-acting-owner must overlap on lock",
      );
      passed.push("number-edit-vs-suspend-acting-owner");
    }

    // 6a. Invite (tenant_owner) vs demote of acting owner: demoted owner gets 403, 0 invitations created.
    {
      const {
        tenantId,
        owners: [a, b],
      } = await fixture(2);
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "invite-owner-vs-demote-actor",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.updateMember(a.request, b.memberId, {
              role: "tenant_admin",
              state: "ACTIVE",
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.invite(b.request, `invite-demote-${randomUUID()}`, {
              email: `invited-owner-${randomUUID()}@example.invalid`,
              role: "tenant_owner",
              expiresInDays: 7,
            }),
        });
      await assertActiveOwners(tenantId, 1, "invite-owner-vs-demote-actor");
      assert.equal(
        firstOutcome.ok,
        true,
        `demote should succeed: ${firstOutcome.error}`,
      );
      assert.equal(secondOutcome.ok, false);
      assert.ok(
        secondOutcome.error instanceof ForbiddenException &&
          /cannot invite owners/u.test(secondOutcome.error.message),
        `invite-owner-vs-demote-actor: expected ForbiddenException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "invite-owner-vs-demote-actor must overlap on lock",
      );
      assert.equal(
        (
          await admin.query(
            "SELECT count(*)::int AS count FROM tenant_invitations WHERE tenant_id=$1",
            [tenantId],
          )
        ).rows[0].count,
        0,
      );
      passed.push("invite-owner-vs-demote-actor");
    }

    // 6b. Invite vs suspend of acting owner: suspended owner gets 403 (never 23503/500).
    {
      const {
        tenantId,
        owners: [a, b],
      } = await fixture(2);
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "invite-vs-suspend-actor",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.updateMember(a.request, b.memberId, {
              role: "tenant_owner",
              state: "SUSPENDED",
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.invite(b.request, `invite-suspend-${randomUUID()}`, {
              email: `invited-agent-${randomUUID()}@example.invalid`,
              role: "agent",
              expiresInDays: 7,
            }),
        });
      await assertActiveOwners(tenantId, 1, "invite-vs-suspend-actor");
      assert.equal(
        firstOutcome.ok,
        true,
        `suspend should succeed: ${firstOutcome.error}`,
      );
      assert.equal(secondOutcome.ok, false);
      assert.ok(
        secondOutcome.error instanceof ForbiddenException &&
          /active tenant membership is required/u.test(
            secondOutcome.error.message,
          ),
        `invite-vs-suspend-actor: expected ForbiddenException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "invite-vs-suspend-actor must overlap on lock",
      );
      assert.equal(
        (
          await admin.query(
            "SELECT count(*)::int AS count FROM tenant_invitations WHERE tenant_id=$1",
            [tenantId],
          )
        ).rows[0].count,
        0,
      );
      passed.push("invite-vs-suspend-actor");
    }

    // 6c. Resend of pending owner invitation vs demote of acting owner: gets 403, invitation untouched.
    {
      const {
        tenantId,
        owners: [a, b],
      } = await fixture(2);
      const created = await teamA.invite(
        a.request,
        `seed-resend-${randomUUID()}`,
        {
          email: `resend-owner-${randomUUID()}@example.invalid`,
          role: "tenant_owner",
          expiresInDays: 7,
        },
      );
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "resend-owner-invite-vs-demote-actor",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.updateMember(a.request, b.memberId, {
              role: "tenant_admin",
              state: "ACTIVE",
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.resend(b.request, created.id, `resend-${randomUUID()}`, {
              expiresInDays: 7,
            }),
        });
      await assertActiveOwners(
        tenantId,
        1,
        "resend-owner-invite-vs-demote-actor",
      );
      assert.equal(
        firstOutcome.ok,
        true,
        `demote should succeed: ${firstOutcome.error}`,
      );
      assert.equal(secondOutcome.ok, false);
      assert.ok(
        secondOutcome.error instanceof ForbiddenException &&
          /cannot manage owner invitations/u.test(secondOutcome.error.message),
        `resend-owner-invite-vs-demote-actor: expected ForbiddenException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "resend-owner-invite-vs-demote-actor must overlap on lock",
      );
      assert.equal(
        (
          await admin.query(
            "SELECT version::int AS version FROM tenant_invitations WHERE tenant_id=$1 AND id=$2",
            [tenantId, created.id],
          )
        ).rows[0].version,
        1,
      );
      passed.push("resend-owner-invite-vs-demote-actor");
    }

    // 6d. Revoke of pending owner invitation vs demote of acting owner: gets 403, invitation stays PENDING.
    {
      const {
        tenantId,
        owners: [a, b],
      } = await fixture(2);
      const created = await teamA.invite(
        a.request,
        `seed-revoke-${randomUUID()}`,
        {
          email: `revoke-owner-${randomUUID()}@example.invalid`,
          role: "tenant_owner",
          expiresInDays: 7,
        },
      );
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "revoke-owner-invite-vs-demote-actor",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.updateMember(a.request, b.memberId, {
              role: "tenant_admin",
              state: "ACTIVE",
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.revoke(b.request, created.id, {
              expectedVersion: created.version,
            }),
        });
      await assertActiveOwners(
        tenantId,
        1,
        "revoke-owner-invite-vs-demote-actor",
      );
      assert.equal(
        firstOutcome.ok,
        true,
        `demote should succeed: ${firstOutcome.error}`,
      );
      assert.equal(secondOutcome.ok, false);
      assert.ok(
        secondOutcome.error instanceof ForbiddenException &&
          /cannot manage owner invitations/u.test(secondOutcome.error.message),
        `revoke-owner-invite-vs-demote-actor: expected ForbiddenException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "revoke-owner-invite-vs-demote-actor must overlap on lock",
      );
      assert.equal(
        (
          await admin.query(
            "SELECT state FROM tenant_invitations WHERE tenant_id=$1 AND id=$2",
            [tenantId, created.id],
          )
        ).rows[0].state,
        "PENDING",
      );
      passed.push("revoke-owner-invite-vs-demote-actor");
    }

    // 6e. Revoke vs suspend of acting owner: gets 403 (never 23503/500), invitation stays PENDING.
    {
      const {
        tenantId,
        owners: [a, b],
      } = await fixture(2);
      const created = await teamA.invite(
        a.request,
        `seed-revoke-suspend-${randomUUID()}`,
        {
          email: `revoke-agent-${randomUUID()}@example.invalid`,
          role: "agent",
          expiresInDays: 7,
        },
      );
      const { firstOutcome, secondOutcome, blockedCount } =
        await runOverlappingRace({
          label: "revoke-vs-suspend-actor",
          tenantId,
          barrierPid,
          ordered: true,
          first: () =>
            teamA.updateMember(a.request, b.memberId, {
              role: "tenant_owner",
              state: "SUSPENDED",
              expectedVersion: b.version,
            }),
          second: () =>
            teamB.revoke(b.request, created.id, {
              expectedVersion: created.version,
            }),
        });
      await assertActiveOwners(tenantId, 1, "revoke-vs-suspend-actor");
      assert.equal(
        firstOutcome.ok,
        true,
        `suspend should succeed: ${firstOutcome.error}`,
      );
      assert.equal(secondOutcome.ok, false);
      assert.ok(
        secondOutcome.error instanceof ForbiddenException &&
          /active tenant membership is required/u.test(
            secondOutcome.error.message,
          ),
        `revoke-vs-suspend-actor: expected ForbiddenException, got ${secondOutcome.error}`,
      );
      assert.equal(
        blockedCount,
        2,
        "revoke-vs-suspend-actor must overlap on lock",
      );
      assert.equal(
        (
          await admin.query(
            "SELECT state FROM tenant_invitations WHERE tenant_id=$1 AND id=$2",
            [tenantId, created.id],
          )
        ).rows[0].state,
        "PENDING",
      );
      passed.push("revoke-vs-suspend-actor");
    }
    return {
      cases: passed.length,
      scenarios: passed,
    };
  } finally {
    for (const client of clients) {
      if (connected.has(client)) await client.end().catch(() => undefined);
    }
  }
}
