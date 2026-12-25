import assert from "node:assert/strict";

const SAVE = `SELECT * FROM app.save_tenant_workspace(
  $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`;

// Existing isolated PostgreSQL gate owns the connection; leave no fixture changes.
export async function verifyWorkspaceProfile(
  client,
  { tenantId, userId, foreignTenantId },
) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      tenantId,
    ]);
    const evidence = "e".repeat(64);
    await client.query(
      `UPDATE tenant_settings SET security_policy_state='ACTIVE',policy_verified_at=now(),
         policy_verification_evidence_sha256=$2,sso_enforcement_state='DISABLED'
        WHERE tenant_id=$1`,
      [tenantId, evidence],
    );
    const read = async (id) =>
      (
        await client.query(
          `SELECT t.name,t.slug,s.* FROM tenants t
             JOIN tenant_settings s ON s.tenant_id=t.id WHERE t.id=$1`,
          [id],
        )
      ).rows[0];
    const before = await read(tenantId);
    const foreign = await read(foreignTenantId);
    const save = (row, changes = {}) => {
      const next = { ...row, ...changes };
      return client.query(SAVE, [
        next.version,
        next.name,
        next.slug,
        next.accent_color,
        next.default_theme,
        next.group_disclosure_enabled,
        next.group_disclosure_message,
        next.sso_enforcement_state !== "DISABLED",
        next.sso_provider_name,
        next.sso_issuer,
        next.sso_email_domains,
        next.mfa_required_roles,
        next.session_timeout_minutes,
        next.privileged_reauth_minutes,
        next.support_access_requires_approval,
        next.default_locale,
        next.time_zone,
        next.contact_email,
        userId,
      ]);
    };

    await client.query("SET LOCAL ROLE wasalx_app");
    const profile = {
      name: "Profile check",
      accent_color: "#123456",
      default_locale: "ar",
      time_zone: "Asia/Riyadh",
      contact_email: "help@example.test",
    };
    const saved = (await save(before, profile)).rows[0];
    for (const [key, value] of Object.entries(profile))
      assert.equal(saved[key], value, key);
    assert.equal(Number(saved.version), Number(before.version) + 1);
    // A profile change is not a sign-in policy change, so the verified policy stays verified.
    assert.equal(saved.security_policy_state, "ACTIVE");
    assert.equal(saved.policy_verification_evidence_sha256, evidence);

    const rejects = async (row, changes, code) => {
      await client.query("SAVEPOINT rejected");
      await assert.rejects(save(row, changes), { code });
      await client.query("ROLLBACK TO SAVEPOINT rejected");
    };
    await rejects(before, {}, "40001");
    await rejects(saved, { default_locale: "fr" }, "23514");
    await rejects(saved, { time_zone: "Not a zone" }, "23514");
    await rejects(saved, { contact_email: "a b@example.test" }, "23514");

    const policy = (
      await save(saved, {
        session_timeout_minutes: saved.session_timeout_minutes === 60 ? 30 : 60,
      })
    ).rows[0];
    assert.equal(policy.security_policy_state, "REQUESTED");
    assert.equal(policy.policy_verified_at, null);
    assert.equal(policy.policy_verification_evidence_sha256, null);

    await client.query("RESET ROLE");
    assert.deepEqual(await read(foreignTenantId), foreign);
  } finally {
    await client.query("ROLLBACK");
  }
}
