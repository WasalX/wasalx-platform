import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TenantAdministrationController } from "../services/control-api/dist/tenant-administration.controller.js";

// Share the routing scenario's current subscription and isolated owners. The
// controller runs as wasalx_app, including the name-only save and audit write.
export async function verifyWorkspacePolicy(
  client,
  database,
  tenant,
  other,
  planId,
) {
  const controller = new TenantAdministrationController(database);
  const { tenantId, userId } = tenant;
  const teamId = randomUUID();
  const mailboxId = randomUUID();
  const supplied = { planId, teamId, mailboxId };
  const request = (principal) => ({
    id: randomUUID(),
    principal: { ...principal, ...supplied },
    query: { ...supplied, userId: other.userId },
  });
  const save = (scope, id, value, owner = tenant) =>
    database.rows(
      owner.tenantId,
      `SELECT * FROM app.save_policy_configuration('workspace.settings',$1,$2,$3,$4,
         COALESCE((SELECT version FROM policy_configuration_heads
                    WHERE policy_key='workspace.settings' AND scope_type=$1 AND scope_id=$2),0),
         $5,$6)`,
      [scope, id, owner.tenantId, value, owner.userId, randomUUID()],
    );
  const check = async (principal, expected) => {
    const settings = await controller.workspace(request(principal));
    assert.deepEqual(settings.presentation, expected);
    assert.deepEqual(await controller.presentation(request(principal)), {
      name: settings.name,
      ...expected,
      default_locale: settings.default_locale,
      time_zone: settings.time_zone,
      contact_email: settings.contact_email,
      logo_sha256: settings.logo_sha256,
    });
    return settings;
  };
  await client.query("SAVEPOINT workspace_policy");
  try {
    const initial = await controller.workspace(request(tenant));
    const stored = {
      accent_color: initial.accent_color,
      default_theme: initial.default_theme,
    };
    // Leave room for a forged plan to affect the result if it is ever trusted.
    await save("TENANT", other.tenantId, {}, other);
    const foreign = await controller.workspace(request(other));
    const plan = { accent_color: "#146A62", default_theme: "LIGHT" };
    await client.query(
      `SELECT * FROM app.save_policy_configuration('workspace.settings','PLAN',$1,NULL,$2,0,'workspace-fixture',$3)`,
      [planId, plan, randomUUID()],
    );
    await save("TEAM", teamId, { default_theme: "DARK" });
    await save("MAILBOX", mailboxId, { accent_color: "#112233" });
    // A freshly initialized tenant has a complete compatibility policy.
    await check(tenant, stored);
    await save("TENANT", tenantId, {});
    await check(tenant, plan);
    const partial = { accent_color: "#345678" };
    await save("TENANT", tenantId, partial);
    await check(tenant, { ...plan, ...partial });
    const member = { accent_color: "#AABBCC", default_theme: "DARK" };
    await save("USER", userId, {
      ...member,
      support_access_requires_approval: false,
      session_timeout_minutes: 1,
      mfa_required_roles: [],
      contact_email: "ignored@example.invalid",
    });
    const settings = await check(tenant, member);
    assert.deepEqual(settings, { ...initial, presentation: member });
    for (const invalid of [
      { ...other, tenantId },
      { ...tenant, subject: other.subject },
    ]) {
      for (const method of ["workspace", "presentation"])
        await assert.rejects(
          controller[method](request(invalid)),
          (error) => error.getStatus() === 403,
        );
    }

    // Even a valid membership of the same person in a second workspace
    // cannot carry over the first workspace's user or subscription policy.
    const second = {
      ...tenant,
      tenantId: other.tenantId,
      role: "tenant_admin",
    };
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      other.tenantId,
    ]);
    await client.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES($1,$2,'tenant_admin','ACTIVE')",
      [other.tenantId, userId],
    );
    await check(second, foreign.presentation);
    await client.query(
      "UPDATE tenant_memberships SET state='SUSPENDED' WHERE tenant_id=$1 AND user_id=$2",
      [other.tenantId, userId],
    );
    await assert.rejects(
      controller.presentation(request(second)),
      (error) => error.getStatus() === 403,
    );

    const saved = await controller.updateWorkspace(request(tenant), {
      expectedVersion: settings.version,
      name: "Renamed workspace",
      slug: settings.slug,
      accentColor: settings.accent_color,
      defaultTheme: settings.default_theme,
      groupDisclosureEnabled: settings.group_disclosure_enabled,
      groupDisclosureMessage: settings.group_disclosure_message,
      mfaRequiredRoles: settings.mfa_required_roles,
      sessionTimeoutMinutes: settings.session_timeout_minutes,
      privilegedReauthMinutes: settings.privileged_reauth_minutes,
      supportAccessRequiresApproval: settings.support_access_requires_approval,
    });
    assert.deepEqual(saved.presentation, member);
    const reloaded = await check(tenant, member);
    assert.equal(reloaded.name, "Renamed workspace");
    assert.equal(reloaded.accent_color, stored.accent_color);
    assert.equal(reloaded.default_theme, stored.default_theme);
    assert.deepEqual(await controller.workspace(request(other)), foreign);

    await save("USER", userId, {});
    await save("TENANT", tenantId, {});
    await check(tenant, plan);
    await client.query(
      "UPDATE tenant_subscriptions SET state='CANCELLED' WHERE tenant_id=$1",
      [tenantId],
    );
    await check(tenant, stored);
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT workspace_policy");
    await client.query("RELEASE SAVEPOINT workspace_policy");
  }
}
