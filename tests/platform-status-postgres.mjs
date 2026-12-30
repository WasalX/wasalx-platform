import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

const tenantA = "10000000-0000-4000-8000-0000000000a1";
const tenantB = "20000000-0000-4000-8000-0000000000b2";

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
