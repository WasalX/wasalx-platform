import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ForbiddenException } from "../services/control-api/node_modules/@nestjs/common/index.js";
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
 * Verifies concurrent owner suspension, demotion, and removal races through
 * TenantAdministrationController and the PostgreSQL last-owner trigger.
 */
export async function verifyLastOwnerConcurrency(adminUrl, appUrl) {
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

  const controllerFor = (client) =>
    new TenantAdministrationController(
      {
        withTenant: (tenantId, work) => withTenant(client, tenantId, work),
        rows: (tenantId, sql, values) =>
          withTenant(
            client,
            tenantId,
            async (tx) => (await tx.query(sql, values)).rows,
          ),
      },
      null,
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
    ordered,
    first,
    second,
  }) => {
    await barrier.query("BEGIN");
    let barrierOpen = true;
    try {
      await barrier.query("SELECT 1 FROM tenants WHERE id=$1 FOR SHARE", [
        tenantId,
      ]);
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
            `${label}: first transaction did not reach the tenant barrier`,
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

    // 1. Symmetric suspend-vs-suspend: 1 accepted, 1 rejected with 403, 1 active owner.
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
    }

    // 5. WhatsApp-number-only updates do not wait on the tenant-wide membership advisory lock.
    {
      const {
        tenantId,
        owners: [a, b],
      } = await fixture(2);
      await barrier.query("BEGIN");
      let barrierOpen = true;
      try {
        await barrier.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('native-membership:'||$1::text,0))",
          [tenantId.toLowerCase()],
        );
        const updated = await teamA.updateMember(a.request, b.memberId, {
          role: "tenant_owner",
          state: "ACTIVE",
          expectedVersion: b.version,
          whatsappNumbers: ["+12025550132"],
        });
        assert.deepEqual(updated.whatsapp_numbers, ["+12025550132"]);
        await barrier.query("ROLLBACK");
        barrierOpen = false;
      } finally {
        if (barrierOpen) await barrier.query("ROLLBACK").catch(() => undefined);
      }
    }

    // 6. Direct database last-owner trigger guard (updated_by = NULL):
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
    }
  } finally {
    for (const client of clients) {
      if (connected.has(client)) await client.end().catch(() => undefined);
    }
  }
}
