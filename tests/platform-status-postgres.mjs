import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { parsePublicStatus } from "../packages/core/src/platform-status.ts";
import { pollFor } from "./support/poll-for.mjs";

const tenantA = "10000000-0000-4000-8000-0000000000a1";
const tenantB = "20000000-0000-4000-8000-0000000000b2";

async function verifyOperatorStatus(admin, noticeId) {
  const id = randomUUID();
  const save = (version, state) =>
    admin.query(
      "SELECT app.operator_save_status_record('component',$1,$2,$3,$4,$5) AS result",
      [
        id,
        version,
        {
          key: `fixture-${id}`,
          nameEn: "Inbox",
          nameAr: "الوارد",
          descriptionEn: "Messages",
          descriptionAr: "الرسائل",
          state,
          position: 1,
        },
        "fixture-operator",
        "fixture-request",
      ],
    );
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL ROLE wasalx_platform_operations_client");
    assert.deepEqual((await save(null, "OPERATIONAL")).rows[0].result, {
      id,
      kind: "component",
      version: 1,
    });
    assert.deepEqual((await save(1, "DEGRADED")).rows[0].result, {
      id,
      kind: "component",
      version: 2,
    });
    const { snapshot } = (
      await admin.query("SELECT app.operator_status_snapshot() AS snapshot")
    ).rows[0];
    assert.deepEqual(Object.keys(snapshot).sort(), [
      "components",
      "incidents",
      "maintenance",
      "notices",
    ]);
    const row = snapshot.components.find((item) => item.id === id);
    assert.ok(Number.isFinite(Date.parse(row.updated_at)));
    assert.deepEqual(row, {
      id,
      key: `fixture-${id}`,
      version: 2,
      name_en: "Inbox",
      name_ar: "الوارد",
      description_en: "Messages",
      description_ar: "الرسائل",
      state: "DEGRADED",
      position: 1,
      updated_at: row.updated_at,
    });
    const notice = snapshot.notices.find((item) => item.id === noticeId);
    assert.equal(notice.tenant_id, tenantA);
    assert.deepEqual(Object.keys(notice).sort(), [
      "acknowledgement_required",
      "auto_clear_at",
      "body_ar",
      "body_en",
      "ends_at",
      "id",
      "scope",
      "starts_at",
      "tenant_id",
      "title_ar",
      "title_en",
      "updated_at",
      "version",
    ]);
    await assert.rejects(save(1, "OUTAGE"), { code: "40001" });
  } finally {
    await admin.query("ROLLBACK");
  }
}

async function verifyNoticeAcknowledgementUpdateRace(
  admin,
  adminUrl,
  appUrl,
  noticeId,
  userId,
) {
  const updateClient = new Client({ connectionString: adminUrl });
  const acknowledgementClient = new Client({ connectionString: appUrl });
  const suffix = randomUUID().replaceAll("-", "");
  const pauseFunction = `platform_notice_race_pause_${suffix}`;
  const pauseTrigger = `platform_notice_race_pause_${suffix}`;
  const lockKey = Number.parseInt(suffix.slice(0, 8), 16) & 0x7fffffff;
  const lockKey2 = Number.parseInt(suffix.slice(8, 16), 16) & 0x7fffffff;
  let updatePending;
  let acknowledgementPending;
  try {
    await Promise.all([
      updateClient.connect(),
      acknowledgementClient.connect(),
    ]);
    await updateClient.query(
      "SET application_name='platform-notice-race-update'",
    );
    await acknowledgementClient.query(
      "SET application_name='platform-notice-race-acknowledgement'",
    );

    // Pause after the tenant-update guard has run. This makes the formerly
    // unsafe check/insert interleaving deterministic without adding a product
    // hook or changing any production data model.
    await admin.query("SELECT pg_advisory_lock($1,$2)", [lockKey, lockKey2]);
    await admin.query(`
      CREATE FUNCTION public.${pauseFunction}() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_lock(${lockKey},${lockKey2});
        RETURN NEW;
      END
      $$;
      CREATE TRIGGER ${pauseTrigger}
      BEFORE UPDATE OF tenant_id ON public.platform_notices
      FOR EACH ROW EXECUTE FUNCTION public.${pauseFunction}();
    `);

    await updateClient.query("BEGIN");
    const updatePid = (
      await updateClient.query("SELECT pg_backend_pid() AS pid")
    ).rows[0].pid;
    updatePending = updateClient
      .query(
        `UPDATE public.platform_notices
            SET tenant_id=$2,scope='TENANT',updated_at=now()
          WHERE id=$1`,
        [noticeId, tenantB],
      )
      .then(
        async () => {
          await updateClient.query("COMMIT");
          return null;
        },
        async (error) => {
          await updateClient.query("ROLLBACK").catch(() => {});
          return error;
        },
      );
    await pollFor(
      async () =>
        (
          await admin.query(
            `SELECT wait_event_type='Lock' AND lower(wait_event)='advisory' AS waiting
               FROM pg_stat_activity WHERE pid=$1`,
            [updatePid],
          )
        ).rows[0]?.waiting === true,
      "notice update must reach the deterministic post-guard pause",
      10_000,
      10,
    );

    await acknowledgementClient.query("BEGIN");
    await acknowledgementClient.query(
      "SELECT set_config('app.tenant_id',$1,true)",
      [tenantA],
    );
    const acknowledgementPid = (
      await acknowledgementClient.query("SELECT pg_backend_pid() AS pid")
    ).rows[0].pid;
    let acknowledgementSettled = false;
    acknowledgementPending = acknowledgementClient
      .query(
        `INSERT INTO public.platform_notice_acknowledgements(notice_id,tenant_id,user_id)
         VALUES ($1,$2,$3)`,
        [noticeId, tenantA, userId],
      )
      .then(
        async () => {
          await acknowledgementClient.query("COMMIT");
          acknowledgementSettled = true;
          return null;
        },
        async (error) => {
          await acknowledgementClient.query("ROLLBACK").catch(() => {});
          acknowledgementSettled = true;
          return error;
        },
      );
    await pollFor(
      async () => {
        if (acknowledgementSettled) return true;
        const row = (
          await admin.query(
            `SELECT wait_event_type='Lock' AS waiting
               FROM pg_stat_activity WHERE pid=$1`,
            [acknowledgementPid],
          )
        ).rows[0];
        return row?.waiting === true;
      },
      "acknowledgement must either commit or wait on the notice row",
      10_000,
      10,
    );

    const acknowledgementError = acknowledgementSettled
      ? await acknowledgementPending
      : undefined;
    await admin.query("SELECT pg_advisory_unlock($1,$2)", [lockKey, lockKey2]);
    const updateError = await updatePending;
    const finalAcknowledgementError = acknowledgementSettled
      ? acknowledgementError
      : await acknowledgementPending;

    assert.equal(updateError, null, "the notice update should remain valid");
    assert.equal(
      finalAcknowledgementError?.code,
      "23514",
      "the concurrent acknowledgement must be rejected after the tenant changes",
    );
    const mismatch = await admin.query(
      `SELECT 1
         FROM public.platform_notices notice
         JOIN public.platform_notice_acknowledgements acknowledgement
           ON acknowledgement.notice_id=notice.id
        WHERE notice.id=$1
          AND acknowledgement.tenant_id IS DISTINCT FROM notice.tenant_id`,
      [noticeId],
    );
    assert.equal(
      mismatch.rowCount,
      0,
      "concurrent notice updates cannot leave a cross-tenant acknowledgement",
    );
  } finally {
    await admin.query("SELECT pg_advisory_unlock($1,$2)", [lockKey, lockKey2]);
    if (updatePending) await updatePending.catch(() => {});
    if (acknowledgementPending) await acknowledgementPending.catch(() => {});
    await admin.query(
      `DROP TRIGGER IF EXISTS ${pauseTrigger} ON public.platform_notices`,
    );
    await admin.query(`DROP FUNCTION IF EXISTS public.${pauseFunction}()`);
    await admin.query(
      `DELETE FROM public.platform_notice_acknowledgements
        WHERE notice_id=$1 AND tenant_id=$2`,
      [noticeId, tenantA],
    );
    await admin.query(
      `UPDATE public.platform_notices
          SET scope='TENANT',tenant_id=$2,updated_at=now()
        WHERE id=$1`,
      [noticeId, tenantA],
    );
    await Promise.all([
      updateClient.end().catch(() => {}),
      acknowledgementClient.end().catch(() => {}),
    ]);
  }
}

/** Verifies acknowledgement identity and conflict handling stay tenant-scoped. */
export async function verifyPlatformStatus(adminUrl, appUrl) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl });
  const userId = randomUUID();
  const noticeId = randomUUID();
  const tenantNoticeId = randomUUID();
  await Promise.all([admin.connect(), app.connect()]);
  const acknowledge = async (tenantId, id = noticeId) => {
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      const result = await app.query(
        "SELECT app.acknowledge_status_notice($1,$2) AS result",
        [id, userId],
      );
      await app.query("COMMIT");
      return result.rows[0].result;
    } catch (error) {
      await app.query("ROLLBACK");
      throw error;
    }
  };
  try {
    await admin.query(
      `INSERT INTO tenants(id,name,slug,state)
       VALUES ($1,'Synthetic status tenant A','synthetic-status-a','ACTIVE'),
              ($2,'Synthetic status tenant B','synthetic-status-b','ACTIVE')`,
      [tenantA, tenantB],
    );
    await admin.query(
      `INSERT INTO users(id,oidc_subject,email,display_name)
       VALUES ($1,$2,$3,'Synthetic status user')`,
      [userId, `status-${userId}`, `status-${userId}@example.invalid`],
    );
    await admin.query(
      `INSERT INTO tenant_memberships(tenant_id,user_id,role,state,updated_by)
       VALUES ($1,$3,'agent','ACTIVE',$3),($2,$3,'agent','ACTIVE',$3)`,
      [tenantA, tenantB, userId],
    );
    await admin.query(
      `INSERT INTO platform_notices(
         id,scope,tenant_id,title_en,title_ar,body_en,body_ar,starts_at,
         acknowledgement_required,updated_by
       ) VALUES ($1,'GLOBAL',NULL,'Synthetic status notice','إشعار حالة تجريبي',
         'Synthetic notice','إشعار تجريبي',now(),true,'synthetic-status')`,
      [noticeId],
    );
    await admin.query(
      `INSERT INTO platform_notices(
         id,scope,tenant_id,title_en,title_ar,body_en,body_ar,starts_at,
         acknowledgement_required,updated_by
       ) VALUES ($1,'TENANT',$2,'Synthetic tenant notice','إشعار مساحة تجريبي',
         'Synthetic tenant notice','إشعار مساحة تجريبي',now(),true,'synthetic-status')`,
      [tenantNoticeId, tenantA],
    );

    const { rows } = await app.query(
      "SELECT app.public_status_overview() AS overview",
    );
    const { notices } = parsePublicStatus(rows[0].overview);
    const published = notices.find((notice) => notice.id === noticeId);
    assert.equal(published?.scope, "GLOBAL");
    assert.equal(published.tenantId, null);
    assert.equal(published.acknowledgedAt, null);
    assert.deepEqual(published.title, {
      en: "Synthetic status notice",
      ar: "إشعار حالة تجريبي",
    });
    assert.equal(
      notices.some((notice) => notice.id === tenantNoticeId),
      false,
    );

    await verifyOperatorStatus(admin, tenantNoticeId);
    await acknowledge(tenantA);
    await acknowledge(tenantA);
    await acknowledge(tenantB);
    const acknowledgements = await admin.query(
      `SELECT notice_id,tenant_id,user_id
         FROM platform_notice_acknowledgements
        WHERE notice_id=$1
        ORDER BY tenant_id`,
      [noticeId],
    );
    assert.deepEqual(
      acknowledgements.rows,
      [
        { notice_id: noticeId, tenant_id: tenantA, user_id: userId },
        { notice_id: noticeId, tenant_id: tenantB, user_id: userId },
      ],
      "the same user can acknowledge a global notice independently per tenant",
    );

    await assert.rejects(
      acknowledge(tenantB, tenantNoticeId),
      (error) => error?.code === "P0002",
      "tenant-specific notices cannot be acknowledged from another tenant",
    );
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('app.tenant_id',$1,true)", [tenantB]);
      await assert.rejects(
        app.query(
          `INSERT INTO platform_notice_acknowledgements(notice_id,tenant_id,user_id)
           VALUES ($1,$2,$3)`,
          [noticeId, tenantA, userId],
        ),
        (error) => error?.code === "42501",
        "RLS rejects a cross-tenant acknowledgement insert",
      );
    } finally {
      await app.query("ROLLBACK");
    }
    await verifyNoticeAcknowledgementUpdateRace(
      admin,
      adminUrl,
      appUrl,
      tenantNoticeId,
      userId,
    );
    return { tenantScopedAcknowledgements: true };
  } finally {
    // Acknowledgements append audit rows. The disposable integration database
    // uses the admin role, so bypass mutation triggers only during teardown to
    // remove those synthetic append-only rows without weakening production
    // behavior or hiding assertion failures.
    await admin.query("SET session_replication_role = replica");
    await admin.query("DELETE FROM platform_notices WHERE id=ANY($1::uuid[])", [
      [noticeId, tenantNoticeId],
    ]);
    await admin.query(
      "DELETE FROM tenant_memberships WHERE user_id=$1 AND tenant_id=ANY($2::uuid[])",
      [userId, [tenantA, tenantB]],
    );
    await admin.query("DELETE FROM users WHERE id=$1", [userId]);
    await admin.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      [tenantA, tenantB],
    ]);
    await Promise.all([admin.end(), app.end()]);
  }
}
