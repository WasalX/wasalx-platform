import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, privateDecrypt, constants } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { canonicalCss } from "./helpers/css-source.mjs";
import { readTenantPortalSource } from "./helpers/tenant-portal-source.mjs";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
} from "../services/control-api/node_modules/@nestjs/common/index.js";
import { TenantAdministrationController } from "../services/control-api/dist/tenant-administration.controller.js";
import { InvitationTokenService } from "../services/control-api/dist/invitation-token.service.js";
import { can } from "../services/control-api/dist/rbac.js";
import { readableTextOn } from "../packages/core/dist/workspace-profile.js";

const migration = await readFile(new URL("../services/control-api/migrations/0019_tenant_administration.sql", import.meta.url), "utf8");
const app = await readTenantPortalSource();
const tenantMessages = await readFile(new URL("../lib/i18n/messages/en/tenant.ts", import.meta.url), "utf8");
const invitationMessages = await readFile(new URL("../lib/i18n/messages/en/invitation.ts", import.meta.url), "utf8");
const styles = canonicalCss(await readFile(new URL("../app/globals.css", import.meta.url), "utf8"));
const settingsRoute = await readFile(new URL("../app/api/settings/route.ts", import.meta.url), "utf8");
const teamRoute = await readFile(new URL("../app/api/team/route.ts", import.meta.url), "utf8");

test("member WhatsApp numbers reject invalid input before database access", async () => {
  const controller = new TenantAdministrationController({ withTenant: () => { throw new Error("unexpected database access"); } }, {}, {});
  for (const whatsappNumbers of ["", "0551234567", "+0123456", "+1234567890123456", 123, {}, null, ["invalid"], ["+12025550132", "+12025550132"]]) {
    await assert.rejects(() => controller.updateMember({}, "30000000-0000-4000-8000-000000000003", {
      role: "agent", state: "ACTIVE", expectedVersion: 1, whatsappNumbers,
    }), BadRequestException);
  }
});
const inviteRoute = await readFile(new URL("../app/api/team/invitations/route.ts", import.meta.url), "utf8");

const ownerRequest = {
  id: "request-admin-test",
  principal: {
    subject: "oidc-owner",
    userId: "10000000-0000-4000-8000-000000000001",
    tenantId: "20000000-0000-4000-8000-000000000002",
    email: "owner@example.test",
    displayName: "Owner",
    role: "tenant_owner",
    authenticatedAt: Math.floor(Date.now() / 1_000),
    authenticationMethods: ["mfa"],
  },
};
const reauthenticationPolicy = { rows: [{ privileged_reauth_minutes: 15 }] };
const readsReauthenticationPolicy = (sql) => sql.startsWith("SELECT privileged_reauth_minutes FROM tenant_settings");
const staleOwnerRequest = {
  ...ownerRequest,
  principal: { ...ownerRequest.principal, authenticatedAt: ownerRequest.principal.authenticatedAt - 16 * 60 },
};
const needsReauthentication = (error) => error instanceof ForbiddenException && error.getResponse().code === "REAUTHENTICATION_REQUIRED";

test("tenant administration schema is forced-RLS, audited, token-safe, and delivery-role separated", () => {
  for (const table of ["tenant_settings", "tenant_invitations", "tenant_invitation_email_outbox"]) {
    assert.match(migration, new RegExp(`CREATE TABLE ${table} \\(`));
  }
  assert.match(migration, /FORCE ROW LEVEL SECURITY/);
  assert.match(migration, /tenant_id=app\.current_tenant_id\(\)/);
  assert.match(migration, /token_hash text NOT NULL UNIQUE/);
  assert.match(migration, /token_ciphertext bytea NOT NULL/);
  assert.doesNotMatch(migration, /token_plaintext|invitation_url text/i);
  assert.match(migration, /wasalx_invitation_mailer NOLOGIN NOBYPASSRLS/);
  assert.match(migration, /REVOKE ALL ON FUNCTION app\.claim_invitation_email_jobs\(uuid,integer\) FROM wasalx_app/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION app\.claim_invitation_email_jobs\(uuid,integer\)[\s\S]*TO wasalx_invitation_mailer/);
  assert.match(migration, /sso_enforcement_state IN \('DISABLED','REQUESTED','ACTIVE'\)/);
  assert.match(migration, /security_policy_state IN \('REQUESTED','ACTIVE'\)/);
  assert.match(migration, /activate_tenant_identity_policy/);
  assert.match(migration, /policy_verification_evidence_sha256/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION app\.activate_tenant_identity_policy[\s\S]*TO wasalx_provisioning_client/);
  assert.match(migration, /audit_events/);
  assert.match(migration, /m\.state='ACTIVE'/);
});

test("single-use invitation tokens are SHA-256 bound and RSA-OAEP encrypted for a separate mailer", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const previous = process.env.INVITATION_TOKEN_ENCRYPTION_PUBLIC_KEY;
  process.env.INVITATION_TOKEN_ENCRYPTION_PUBLIC_KEY = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  try {
    const envelope = new InvitationTokenService().issue();
    assert.match(envelope.tokenHash, /^[0-9a-f]{64}$/);
    assert.notEqual(envelope.ciphertext.toString("utf8"), envelope.token);
    const payload = JSON.parse(privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, envelope.ciphertext).toString("utf8"));
    assert.equal(payload.token, envelope.token);
  } finally {
    if (previous === undefined) delete process.env.INVITATION_TOKEN_ENCRYPTION_PUBLIC_KEY;
    else process.env.INVITATION_TOKEN_ENCRYPTION_PUBLIC_KEY = previous;
  }
});

test("RBAC grants owner administration, limits tenant administrators, and keeps other roles read-only", () => {
  assert.equal(can("tenant_owner", "settings:write"), true);
  assert.equal(can("tenant_owner", "team:write"), true);
  assert.equal(can("tenant_admin", "team:write"), true);
  assert.equal(can("tenant_admin", "settings:write"), false);
  assert.equal(can("supervisor", "team:read"), true);
  assert.equal(can("supervisor", "team:write"), false);
  assert.equal(can("auditor", "team:read"), true);
  assert.equal(can("agent", "team:read"), false);
});

test("workspace updates use optimistic concurrency and append immutable audit evidence", async () => {
  const calls = [];
  const database = {
    withTenant: async (tenantId, operation) => {
      assert.equal(tenantId, ownerRequest.principal.tenantId);
      return operation({
        async query(sql, values) {
          if (readsReauthenticationPolicy(sql)) return reauthenticationPolicy;
          if (sql.includes("FROM tenants t JOIN tenant_settings")) return { rows: [{ name: "Before", slug: "before", time_zone: "Asia/Riyadh", contact_email: null, version: 4 }] };
          if (sql.includes("app.save_tenant_workspace")) {
            assert.deepEqual(values.slice(11, 14), [null, "Asia/Riyadh", "help@example.test"], "a field left out keeps its saved value");
            return { rows: [{ tenant_id: tenantId, name: "After", slug: "before", time_zone: "Asia/Riyadh", contact_email: "help@example.test", version: 5 }] };
          }
          if (sql.includes("AS pending")) return { rows: [{ pending: true, policy: {} }] };
          if (sql.includes("INSERT INTO audit_events")) { calls.push(values); return { rows: [] }; }
          throw new Error(`Unexpected SQL ${sql}`);
        },
      });
    },
  };
  const woken = [];
  const controller = new TenantAdministrationController(database, {}, {}, {}, { wake: tenantId => woken.push(tenantId) });
  const result = await controller.updateWorkspace(ownerRequest, {
    expectedVersion: 4,
    name: "After",
    slug: "after",
    accentColor: "#5B5BD6",
    defaultTheme: "DARK",
    groupDisclosureEnabled: true,
    groupDisclosureMessage: "Matched operational references are tracked as cases.",
    mfaRequiredRoles: ["tenant_owner", "tenant_admin"],
    sessionTimeoutMinutes: 480,
    privilegedReauthMinutes: 15,
    supportAccessRequiresApproval: true,
    contactEmail: " Help@Example.test ",
  });
  assert.equal(result.version, 5);
  assert.deepEqual(woken, [ownerRequest.principal.tenantId], "a time zone the help desk lacks is sent at once");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(5, 7), [
    { name: "Before", contact_email: null, version: 4 },
    { name: "After", contact_email: "help@example.test", version: 5 },
  ], "the audit entry holds only what changed");
});

test("workspace profile rejects an unknown language, a made-up time zone and a bad contact email", async () => {
  const controller = new TenantAdministrationController({ withTenant: async () => assert.fail("database must not be called") }, {}, {});
  const base = {
    expectedVersion: 1,name: "Workspace",slug: "workspace",accentColor: "#5B5BD6",defaultTheme: "DARK",
    groupDisclosureEnabled: true,groupDisclosureMessage: "Disclosure",mfaRequiredRoles: ["tenant_owner"],
    sessionTimeoutMinutes: 480,privilegedReauthMinutes: 15,supportAccessRequiresApproval: true,
  };
  for (const change of [
    { defaultLocale: "fr" }, { defaultLocale: 1 },
    { timeZone: "Mars/Base" }, { timeZone: "+03:00" }, { timeZone: 3 },
    { contactEmail: "not-an-email" },
  ]) await assert.rejects(() => controller.updateWorkspace(ownerRequest, { ...base, ...change }), BadRequestException, JSON.stringify(change));
});

test("text on the workspace color always reads at 4.5:1 or better", () => {
  const luminance = (hex) => {
    const [r, g, b] = [1, 3, 5].map((start) => {
      const value = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (let value = 0; value <= 0xffffff; value += 0x010305) {
    const color = `#${value.toString(16).padStart(6, "0")}`;
    const [dark, light] = [luminance(color), luminance(readableTextOn(color))].sort((a, b) => a - b);
    assert.ok((light + 0.05) / (dark + 0.05) >= 4.5, color);
  }
});

test("security policy changes need a fresh sign-in but branding does not", async () => {
  const stored = {
    name: "Workspace", slug: "workspace", accent_color: "#5B5BD6", default_theme: "DARK",
    group_disclosure_enabled: true, group_disclosure_message: "Disclosure",
    mfa_required_roles: ["tenant_owner", "tenant_admin"], session_timeout_minutes: "480", privileged_reauth_minutes: 15,
    support_access_requires_approval: true, version: 1,
  };
  const body = {
    expectedVersion: 1, name: "Renamed", slug: "workspace", accentColor: "#112233", defaultTheme: "LIGHT",
    groupDisclosureEnabled: true, groupDisclosureMessage: "Disclosure",
    mfaRequiredRoles: ["tenant_admin", "tenant_owner"], sessionTimeoutMinutes: 480, privilegedReauthMinutes: 15,
    supportAccessRequiresApproval: true,
  };
  let writes = 0;
  const controller = new TenantAdministrationController({ withTenant: async (_tenantId, operation) => operation({ query: async (sql) => {
    if (readsReauthenticationPolicy(sql)) return reauthenticationPolicy;
    if (sql.includes("FROM tenants t JOIN tenant_settings")) return { rows: [stored] };
    if (sql.includes("app.save_tenant_workspace")) { writes += 1; return { rows: [{ version: 2 }] }; }
    if (sql.includes("AS pending")) return { rows: [{ pending: false, policy: {} }] };
    if (sql.includes("INSERT INTO audit_events")) return { rows: [] };
    assert.fail(`Unexpected SQL ${sql}`);
  } }) }, {}, {});
  await controller.updateWorkspace(staleOwnerRequest, body);
  assert.equal(writes, 1);
  for (const change of [
    { privilegedReauthMinutes: 120 }, { sessionTimeoutMinutes: 1440 }, { mfaRequiredRoles: ["tenant_owner"] },
  ]) await assert.rejects(() => controller.updateWorkspace(staleOwnerRequest, { ...body, ...change }), needsReauthentication, JSON.stringify(change));
  assert.equal(writes, 1);
  await controller.updateWorkspace(ownerRequest, { ...body, privilegedReauthMinutes: 120 });
  assert.equal(writes, 2);
});

test("giving, changing and removing workspace access needs a fresh sign-in", async () => {
  const member = { id: "30000000-0000-4000-8000-000000000005", user_id: "40000000-0000-4000-8000-000000000005",
    role: "agent", state: "ACTIVE", version: 1, whatsapp_numbers: [] };
  let writes = 0;
  const controller = new TenantAdministrationController({ withTenant: async (_tenantId, operation) => operation({ query: async (sql) => {
    if (readsReauthenticationPolicy(sql)) return reauthenticationPolicy;
    if (sql.includes("lock_tenant_membership_writes") || sql.includes("pg_advisory_xact_lock") || sql.includes("idempotency_key=$2")) return { rows: [] };
    if (sql.includes("FROM tenant_invitations") && sql.includes("expires_at<=now()")) return { rows: [] };
    if (sql.includes("FROM tenant_invitations WHERE tenant_id=$1 AND id=$2 FOR UPDATE")) return { rows: [{ id: member.id, role: "agent", state: "PENDING", version: 1 }] };
    if (sql.includes("WHERE tenant_id=$1 AND user_id=$2")) return { rows: [{ role: ownerRequest.principal.role, state: "ACTIVE" }] };
    if (sql.includes("FOR UPDATE OF m")) return { rows: [member] };
    if (sql.startsWith("UPDATE tenant_memberships")) { writes += 1; return { rows: [{ ...member, version: 2 }] }; }
    if (sql.includes("INSERT INTO audit_events")) return { rows: [] };
    assert.fail(`Unexpected SQL ${sql}`);
  } }) }, { issue: () => assert.fail("no invitation token before a fresh sign-in") }, {});
  const singleFactorOwnerRequest = { ...ownerRequest, principal: { ...ownerRequest.principal, authenticationMethods: ["pwd"] } };
  for (const request of [staleOwnerRequest, singleFactorOwnerRequest]) {
    await assert.rejects(() => controller.invite(request, "stale-invite", { email: "next@example.test", role: "agent", expiresInDays: 7 }), needsReauthentication);
    await assert.rejects(() => controller.resend(request, member.id, "stale-resend", { expiresInDays: 7 }), needsReauthentication);
    await assert.rejects(() => controller.updateMember(request, member.id, { role: "tenant_owner", state: "ACTIVE", expectedVersion: 1 }), needsReauthentication);
    await assert.rejects(() => controller.updateMember(request, member.id, { role: "agent", state: "SUSPENDED", expectedVersion: 1 }), needsReauthentication);
    await assert.rejects(() => controller.removeMember(request, member.id, { expectedVersion: 1 }), needsReauthentication);
  }
  assert.equal(writes, 0);
  // Saving phone numbers alone does not change access.
  await controller.updateMember(staleOwnerRequest, member.id, { role: "agent", state: "ACTIVE", expectedVersion: 1, whatsappNumbers: [] });
  assert.equal(writes, 1);
});

test("tenant administrators cannot invite or mutate owner access", async () => {
  const request = { ...ownerRequest, principal: { ...ownerRequest.principal, role: "tenant_admin" } };
  const controller = new TenantAdministrationController({ withTenant: async () => assert.fail("database must not be called") }, {}, {});
  await assert.rejects(
    () => controller.invite(request, "invite-owner", { email: "next@example.test", role: "tenant_owner", expiresInDays: 7 }),
    (error) => error instanceof ForbiddenException && /cannot invite owners/.test(error.message),
  );
});

test("invitation addresses reject lists and display-name forms before database access", async () => {
  const controller = new TenantAdministrationController({ withTenant: async () => assert.fail("database must not be called") }, {}, {});
  for (const email of ["fixture-0011@example.test,invalid", "fixture-0011@example.test;fixture-0037@example.test", "Victim <fixture-0011@example.test>"]) {
    await assert.rejects(
      () => controller.invite(ownerRequest, `invalid-${email.length}`, { email, role: "agent", expiresInDays: 7 }),
      (error) => error instanceof BadRequestException && /valid invitation email/.test(error.message),
    );
  }
});

test("invitation rejections identify the email or role field by code", async () => {
  const controller = new TenantAdministrationController({ withTenant: async () => assert.fail("database must not be called") }, {}, {});
  const longEmail = `${"a".repeat(64)}@${Array(4).fill("b".repeat(63)).join(".")}.test`;
  for (const [code, body] of [
    ["INVITATION_EMAIL_INVALID", { email: longEmail, role: "agent" }],
    ["WORKSPACE_ROLE_INVALID", { email: "invitee@example.test", role: "unknown_role" }],
  ]) {
    await assert.rejects(
      () => controller.invite(ownerRequest, `invalid-${code}`, { ...body, expiresInDays: 7 }),
      (error) => error instanceof BadRequestException && error.getResponse().code === code,
      code,
    );
  }
});

test("the Team invite form checks the control API's own invitation rule", async () => {
  // #1510: the form keeps Send enabled and checks before it sends, so it must reject exactly what the server rejects.
  const contract = await import("../packages/core/src/operator-field-rules.ts");
  const controller = new TenantAdministrationController({ withTenant: async () => { throw new Error("accepted"); } }, {}, {});
  const outcome = (body) => controller.invite(ownerRequest, "invite-contract", { role: "agent", ...body }).then(
    () => "accepted",
    (error) => (error instanceof BadRequestException ? error.getResponse().code : "accepted"),
  );
  const longEmail = `${"a".repeat(64)}@${Array(4).fill("b".repeat(63)).join(".")}.test`;
  for (const email of [
    "invitee@example.test", " Invitee@Example.Test ", "name+team@sub.example.test", "name@support_team.example",
    "name@example", "name@-example.test", "name@example.test.", "in\u0007vitee@example.test", "", "  ", longEmail,
  ]) {
    const server = await outcome({ email, expiresInDays: 7 });
    assert.equal(contract.invitationEmailValid(email), server === "accepted", `email ${JSON.stringify(email)}`);
    if (server !== "accepted") assert.equal(server, "INVITATION_EMAIL_INVALID");
  }
  for (const typed of ["7", "1", "30", "1e1", "0", "31", "1.5", "-1", "", "abc"]) {
    // The form sends Number(typed); the server reads that number.
    const server = await outcome({ email: "invitee@example.test", expiresInDays: Number(typed) });
    assert.equal(contract.invitationExpiryValid(typed), server === "accepted", `expiry ${JSON.stringify(typed)}`);
    if (server !== "accepted") assert.equal(server, "INVITATION_EXPIRY_INVALID");
  }
  for (const typed of ["Jane Doe", " Jane ", "", "   ", "\t", "Jane\tDoe", "Jane\u0007Doe", "x".repeat(120), "x".repeat(121)]) {
    // The form sends the trimmed name, or nothing when it is empty.
    const server = await outcome({ email: "invitee@example.test", displayName: typed.trim() || undefined, expiresInDays: 7 });
    assert.equal(contract.invitationDisplayNameProblem(typed) === null, server === "accepted", `display name ${JSON.stringify(typed)}`);
    if (server !== "accepted") assert.equal(server, "INVITATION_DISPLAY_NAME_INVALID");
  }
  assert.equal(contract.invitationDisplayNameProblem("Jane\tDoe"), "control");
  assert.equal(contract.invitationDisplayNameProblem("x".repeat(121)), "long");
  assert.equal(contract.invitationEmailValid("name@support_team.example"), false);
  assert.equal(contract.invitationExpiryValid("1.5"), false);
  assert.deepEqual(contract.INVITATION_EXPIRY_DAYS, { min: 1, max: 30, default: 7 });
  // The form imports the same rule and maps each named rejection to its field.
  assert.match(app, /from "\.\.\/packages\/core\/src\/operator-field-rules\.ts"/u);
  assert.match(app, /invitationEmailValid\(email\)/u);
  assert.match(app, /invitationExpiryValid\(expires\)/u);
  assert.match(app, /code\s*===\s*"INVITATION_EXPIRY_INVALID"\s*\?\s*"expiry"/u);
  assert.match(app, /invitationDisplayNameProblem\(displayName\)/u);
  assert.match(app, /code\s*===\s*"INVITATION_DISPLAY_NAME_INVALID"\s*\?\s*"name"/u);
});

test("an invitation takes support teams only for roles that use them and people who manage teams", async () => {
  const invitation = { id: "30000000-0000-4000-8000-000000000007", email: "next@example.test", state: "PENDING", version: 1 };
  const saved = [];
  let activeRole = "tenant_owner";
  const database = { withTenant: async (_tenantId, operation) => operation({ query: async (sql, values) => {
    if (readsReauthenticationPolicy(sql)) return reauthenticationPolicy;
    if (sql.includes("WHERE tenant_id=$1 AND user_id=$2")) return { rows: [{ role: activeRole, state: "ACTIVE" }] };
    if (sql.includes("INSERT INTO tenant_invitations")) { saved.push({ teams: JSON.parse(values[9]), hash: values[8] }); return { rows: [invitation] }; }
    if (sql.includes("INSERT INTO tenant_invitation_email_outbox")) return { rows: [{ state: "PENDING" }] };
    if (sql.includes("INSERT INTO audit_events")) { saved.at(-1).audit = values[6].teams; return { rows: [] }; }
    return { rows: [] };
  } }) };
  const tokens = { issue: () => ({ tokenHash: "a".repeat(64), ciphertext: Buffer.alloc(256), keyVersion: "v1" }) };
  const controller = new TenantAdministrationController(database, tokens, {});
  const body = { email: "next@example.test", role: "agent", expiresInDays: 7 };
  const teams = [{ team_id: "3", access: ["change", "read", "create", "overview"] }, { team_id: "4", access: ["full"] }];
  const stored = [{ team_id: "3", access: ["read", "create", "change", "overview"] }, { team_id: "4", access: ["full"] }];
  for (const [actor, role] of [["tenant_owner", "agent"], ["tenant_admin", "supervisor"]]) {
    activeRole = actor;
    await controller.invite({ ...ownerRequest, principal: { ...ownerRequest.principal, role: actor } }, `teams-${actor}`, { ...body, role, teams });
    assert.deepEqual([saved.at(-1).teams, saved.at(-1).audit], [stored, stored]);
  }
  activeRole = "tenant_owner";
  // An older portal sends no teams; its request keeps the fingerprint earlier versions stored.
  await controller.invite(ownerRequest, "teams-none", body);
  assert.deepEqual([saved.at(-1).teams, saved.at(-1).audit], [[], undefined]);
  assert.equal(saved.at(-1).hash, createHash("sha256").update(JSON.stringify({ action: "INVITE", email: body.email, displayName: null, role: "agent", expiresInDays: 7 })).digest("hex"));
  assert.equal(saved.length, 3);
  for (const role of ["supervisor", "agent", "auditor"])
    await assert.rejects(() => controller.invite({ ...ownerRequest, principal: { ...ownerRequest.principal, role } }, `teams-${role}`, { ...body, teams }), ForbiddenException);
  for (const change of [
    { role: "auditor" }, { role: "tenant_admin" }, { role: "tenant_owner" }, { teams: "3" }, { teams: null }, { teams: [null] },
    { teams: [{ team_id: 3, access: ["read"] }] }, { teams: [{ team_id: "0", access: ["read"] }] }, { teams: [{ team_id: "3" }] },
    { teams: [{ team_id: "3", access: [] }] }, { teams: [{ team_id: "3", access: ["admin"] }] }, { teams: [{ team_id: "3", access: ["full", "read"] }] },
    { teams: [{ team_id: "3", access: ["read", "read"] }] }, { teams: [teams[0], teams[0]] }, { teams: [{ ...teams[0], name: "Support" }] },
    { teams: Array.from({ length: 21 }, (_, index) => ({ team_id: String(index + 1), access: ["read"] })) },
  ]) await assert.rejects(() => controller.invite(ownerRequest, "teams-invalid", { ...body, teams, ...change }),
    (error) => error instanceof BadRequestException && error.getResponse().code === "INVITATION_TEAMS_INVALID", JSON.stringify(change));
  assert.equal(saved.length, 3);
});

test("resend and revoke never mutate an invitation while any delivery is sending", async () => {
  let tokenIssues = 0;
  const invitation = {
    id: "30000000-0000-4000-8000-000000000005", email: "fixture-0038@example.test", display_name: "Invitee",
    role: "agent", state: "PENDING", expires_at: "2026-09-12T00:00:00.000Z", version: 1,
    created_at: "2026-09-04T00:00:00.000Z", updated_at: "2026-09-04T00:00:00.000Z",
  };
  const database = { withTenant: async (_tenantId, operation) => operation({ query: async (sql) => {
    if (readsReauthenticationPolicy(sql)) return reauthenticationPolicy;
    if (sql.includes("lock_tenant_membership_writes") || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (sql.includes("idempotency_key=$2")) return { rows: [] };
    if (sql.includes("WHERE tenant_id=$1 AND user_id=$2")) return { rows: [{ role: "tenant_owner", state: "ACTIVE" }] };
    if (sql.includes("FROM tenant_invitations WHERE")) return { rows: [invitation] };
    if (sql.includes("state IN ('PENDING','SENDING','FAILED_RETRYABLE')")) return { rows: [{ state: "SENDING" }] };
    assert.fail(`Unexpected SQL ${sql}`);
  } }) };
  const controller = new TenantAdministrationController(database, { issue: () => { tokenIssues += 1; } }, {});
  await assert.rejects(
    () => controller.resend(ownerRequest, invitation.id, "resend-sending", { expiresInDays: 7 }),
    (error) => error instanceof ConflictException && /already in progress/.test(error.message),
  );
  await assert.rejects(
    () => controller.revoke(ownerRequest, invitation.id, { expectedVersion: 1 }),
    (error) => error instanceof ConflictException && /already in progress/.test(error.message),
  );
  assert.equal(tokenIssues, 0);
});

test("unknown invitation delivery requires explicit verification before resend", async () => {
  for (const code of ["EMAIL_PROVIDER_SMTP_OUTCOME_UNKNOWN", "EMAIL_PROVIDER_RECEIPT_PERSISTENCE_UNKNOWN"]) {
    let tokenIssues = 0;
    const invitation = {
      id: "30000000-0000-4000-8000-000000000006", email: "fixture-0038@example.test", display_name: "Invitee",
      role: "agent", state: "PENDING", expires_at: "2026-09-12T00:00:00.000Z", version: 1,
      created_at: "2026-09-04T00:00:00.000Z", updated_at: "2026-09-04T00:00:00.000Z",
    };
    const database = { withTenant: async (_tenantId, operation) => operation({ query: async (sql) => {
      if (readsReauthenticationPolicy(sql)) return reauthenticationPolicy;
      if (sql.includes("lock_tenant_membership_writes") || sql.includes("pg_advisory_xact_lock") || sql.includes("idempotency_key=$2")) return { rows: [] };
      if (sql.includes("WHERE tenant_id=$1 AND user_id=$2")) return { rows: [{ role: "tenant_owner", state: "ACTIVE" }] };
      if (sql.includes("FROM tenant_invitations WHERE")) return { rows: [invitation] };
      if (sql.includes("state IN ('PENDING','SENDING','FAILED_RETRYABLE')")) return { rows: [] };
      if (sql.includes("SELECT state,error_code")) return { rows: [{ state: "FAILED_TERMINAL", error_code: code }] };
      assert.fail(`Unexpected SQL ${sql}`);
    } }) };
    const controller = new TenantAdministrationController(database, { issue: () => { tokenIssues += 1; } }, {});
    await assert.rejects(
      () => controller.resend(ownerRequest, invitation.id, `unknown-${code}`, { expiresInDays: 7 }),
      (error) => error instanceof ConflictException && /Check the destination mailbox/.test(error.message),
    );
    assert.equal(tokenIssues, 0);
  }
});

test("verified unknown resend records the decision and queues exactly one replacement", async () => {
  const invitation = {
    id: "30000000-0000-4000-8000-0000000000ab", email: "fixture-0038@example.test", display_name: "Invitee",
    role: "agent", state: "PENDING", expires_at: "2026-09-12T00:00:00.000Z", version: 1,
    created_at: "2026-09-04T00:00:00.000Z", updated_at: "2026-09-04T00:00:00.000Z",
  };
  let inserted = 0;
  let audit;
  let receipt;
  const database = { withTenant: async (_tenantId, operation) => operation({ query: async (sql, values) => {
    if (readsReauthenticationPolicy(sql)) return reauthenticationPolicy;
    if (sql.includes("lock_tenant_membership_writes") || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (sql.includes("idempotency_key=$2")) return { rows: receipt ? [receipt] : [] };
    if (sql.includes("WHERE tenant_id=$1 AND user_id=$2")) return { rows: [{ role: "tenant_owner", state: "ACTIVE" }] };
    if (sql.includes("FROM tenant_invitations WHERE")) return { rows: [invitation] };
    if (sql.includes("state IN ('PENDING','SENDING','FAILED_RETRYABLE')") && sql.includes("SELECT state")) return { rows: [] };
    if (sql.includes("SELECT state,error_code")) return { rows: [{ state: "FAILED_TERMINAL", error_code: "EMAIL_PROVIDER_SMTP_OUTCOME_UNKNOWN" }] };
    if (sql.startsWith("UPDATE tenant_invitations")) return { rows: [{ ...invitation, state: "PENDING", version: 2 }] };
    if (sql.startsWith("UPDATE tenant_invitation_email_outbox")) return { rows: [] };
    if (sql.startsWith("INSERT INTO tenant_invitation_email_outbox")) {
      inserted += 1;
      receipt = { ...invitation, version: 2, delivery_state: "PENDING", request_sha256: values[6] };
      return { rows: [{ state: "PENDING" }] };
    }
    if (sql.startsWith("INSERT INTO audit_events")) { audit = values; return { rows: [] }; }
    assert.fail(`Unexpected SQL ${sql}`);
  } }) };
  const tokens = { issue: () => ({ tokenHash: "a".repeat(64), ciphertext: Buffer.alloc(256), keyVersion: "v1" }) };
  const controller = new TenantAdministrationController(database, tokens, {});
  const input = { expiresInDays: 7, confirmUnknownDelivery: true };
  const result = await controller.resend(ownerRequest, invitation.id, "verified-unknown-resend", input);
  const replay = await controller.resend(ownerRequest, invitation.id.toUpperCase(), "verified-unknown-resend", input);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.id, invitation.id);
  const mixedId = invitation.id.replace("ab", "aB");
  receipt.request_sha256 = createHash("sha256").update(JSON.stringify({
    action: "RESEND", invitationId: mixedId, ...input,
  })).digest("hex");
  assert.deepEqual(
    await controller.resend(ownerRequest, mixedId, "verified-unknown-resend", input),
    replay,
  );
  assert.equal(inserted, 1);
  assert.equal(result.delivery_state, "PENDING");
  assert.equal(result.delivery_error_code, null);
  assert.equal(audit[5].delivery_error_code, "EMAIL_PROVIDER_SMTP_OUTCOME_UNKNOWN");
  assert.equal(audit[6].unknown_delivery_confirmed, true);
});

test("team lists page independently past 200 and keep invitations restricted", async () => {
  const tenant = ownerRequest.principal.tenantId;
  const records = Object.fromEntries(["members", "invitations"].map((kind, stream) => [kind,
    Array.from({ length: stream ? 202 : 200 }, (_, index) => ({
      id: "30000000-0000-4000-8000-" + String(stream * 1000 + index).padStart(12, "0"),
      user_id: "40000000-0000-4000-8000-" + String(index).padStart(12, "0"),
      version: "1",
    })),
  ]));
  let calls = 0;
  const database = { rows: async (tenantId, sql, [, cursor, fetchSize]) => {
    calls += 1;
    assert.equal(tenantId, tenant);
    assert.match(sql, /LIMIT \$3/u);
    const kind = sql.includes("FROM tenant_invitations") ? "invitations" : "members";
    const offset = cursor ? records[kind].findIndex(row => row.id === cursor) + 1 : 0;
    return records[kind].slice(offset, offset + fetchSize);
  } };
  const controller = new TenantAdministrationController(database, {}, {});
  const ids = items => items.map(row => row.id);
  const first = await controller.team(ownerRequest);
  assert.deepEqual(ids(first.members), ids(records.members));
  assert.equal(first.members_next_cursor, null);
  assert.deepEqual(ids(first.invitations), ids(records.invitations.slice(0, 200)));
  assert.equal(first.invitations_next_cursor, records.invitations[199].id);

  const next = await controller.team(ownerRequest, { invitation_cursor: first.invitations_next_cursor });
  assert.deepEqual(next.members, []);
  assert.deepEqual(ids(next.invitations), ids(records.invitations.slice(200)));
  assert.equal(next.invitations_next_cursor, null);

  const ownerAtTwo = await controller.team(ownerRequest, { limit: "2" });
  const role = { ...ownerRequest, principal: { ...ownerRequest.principal, role: "supervisor" } };
  const readOnly = await controller.team(role, { limit: "2", member_cursor: ownerAtTwo.members_next_cursor,
    invitation_cursor: first.invitations_next_cursor });
  assert.deepEqual(ids(readOnly.members), ids(records.members.slice(2, 4)));
  assert.equal(readOnly.members_next_cursor, records.members[3].id);
  assert.deepEqual(readOnly.invitations, []);
  assert.equal(readOnly.invitations_next_cursor, null);

  for (const query of [{ limit: "201" }, { member_cursor: "bad" }, { invitation_cursor: [first.invitations_next_cursor] }]) {
    await assert.rejects(() => controller.team(ownerRequest, query), BadRequestException);
  }
  assert.equal(calls, 6);
});

test("team responses expose only normalized invitation delivery codes", async () => {
  let calls = 0;
  const database = { rows: async () => {
    calls += 1;
    if (calls === 1) return [];
    return [{
      id: "30000000-0000-4000-8000-000000000008", email: "fixture-0038@example.test", display_name: null,
      role: "agent", state: "PENDING", expires_at: "2026-09-12T00:00:00.000Z", version: 1,
      created_at: "2026-09-04T00:00:00.000Z", updated_at: "2026-09-04T00:00:00.000Z",
      delivery_state: "FAILED_TERMINAL", delivery_error_code: "PRIVATE_PROVIDER_DIAGNOSTIC",
    }];
  } };
  const result = await new TenantAdministrationController(database, {}, {}).team(ownerRequest);
  assert.equal(result.invitations[0].delivery_error_code, "INVITATION_DELIVERY_FAILED");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PROVIDER_DIAGNOSTIC/);
});

test("invitation acceptance proves the same verified subject before database mutation", async () => {
  let accepts=0;
  const database={acceptTenantInvitation:async()=>{accepts+=1;return{tenant_id:"20000000-0000-4000-8000-000000000002"}}};
  const auth={authenticateInvitationIdentity:async()=>({subject:"verified-subject",email:"owner@example.test",displayName:"Owner"})};
  const controller=new TenantAdministrationController(database,{},auth);
  await assert.rejects(
    ()=>controller.acceptInvitation("Bearer token",{token:"A".repeat(43),expectedSubject:"different-subject"}),
    error=>error instanceof UnauthorizedException,
  );
  assert.equal(accepts,0);
  await controller.acceptInvitation("Bearer token",{token:"A".repeat(43),expectedSubject:"verified-subject"});
  assert.equal(accepts,1);
});

test("owner and admin can register their own team numbers without changing access", async () => {
  for (const role of ["tenant_owner", "tenant_admin"]) {
    const request = { ...ownerRequest, principal: { ...ownerRequest.principal, role } };
    const member = { id: "30000000-0000-4000-8000-000000000003", user_id: request.principal.userId,
      role, state: "ACTIVE", version: 1, whatsapp_numbers: [] };
    const database = { withTenant: async (_tenant, run) => run({ query: async (sql, values) => {
      if (sql.includes("lock_tenant_membership_writes") || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
      if (sql.includes("WHERE tenant_id=$1 AND user_id=$2")) return { rows: [{ role, state: "ACTIVE" }] };
      if (sql.includes("FOR UPDATE OF m")) return { rows: [member] };
      if (sql.includes("UPDATE tenant_memberships")) {
        assert.equal(values[5], true);
        assert.deepEqual(values[6], ["+12025550132", "+12025550141"]);
        return { rows: [{ ...member, version: 2, whatsapp_numbers: values[6] }] };
      }
      if (sql.includes("INSERT INTO audit_events")) return { rows: [] };
      assert.fail(`Unexpected SQL ${sql}`);
    } }) };
    const result = await new TenantAdministrationController(database, {}, {}).updateMember(request, member.id,
      { role, state: "ACTIVE", expectedVersion: 1, whatsappNumbers: ["+12025550132", "+12025550141"] });
    assert.equal(result.is_current_user, true);
    assert.deepEqual(result.whatsapp_numbers, ["+12025550132", "+12025550141"]);
  }
});

test("member number updates distinguish omission from clearing and reject stale versions", async () => {
  const member = { id: "30000000-0000-4000-8000-000000000005", user_id: "40000000-0000-4000-8000-000000000005",
    role: "agent", state: "ACTIVE", version: 2, whatsapp_numbers: ["+12025550132", "+12025550141"] };
  let writes = 0;
  const database = { withTenant: async (_tenant, run) => run({ query: async (sql, values) => {
    if (sql.includes("lock_tenant_membership_writes") || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (sql.includes("WHERE tenant_id=$1 AND user_id=$2")) return { rows: [{ role: "tenant_owner", state: "ACTIVE" }] };
    if (sql.includes("FOR UPDATE OF m")) return { rows: [member] };
    if (sql.includes("UPDATE tenant_memberships")) {
      writes++;
      return { rows: [{ ...member, version: 3, whatsapp_numbers: values[5] ? values[6] : member.whatsapp_numbers }] };
    }
    if (sql.includes("INSERT INTO audit_events")) return { rows: [] };
    assert.fail(`Unexpected SQL ${sql}`);
  } }) };
  const controller = new TenantAdministrationController(database, {}, {});
  const body = { role: "agent", state: "ACTIVE", expectedVersion: 2 };
  assert.deepEqual((await controller.updateMember(ownerRequest, member.id, body)).whatsapp_numbers, member.whatsapp_numbers);
  assert.deepEqual((await controller.updateMember(ownerRequest, member.id, { ...body, whatsappNumbers: [] })).whatsapp_numbers, []);
  assert.deepEqual((await controller.updateMember(ownerRequest, member.id, { ...body, whatsappNumbers: ["+12025550141"] })).whatsapp_numbers, ["+12025550141"]);
  await assert.rejects(() => controller.updateMember(ownerRequest, member.id, { ...body, expectedVersion: 1, whatsappNumbers: [] }), ConflictException);
  assert.equal(writes, 3);
});

test("member mutations prevent self-lockout and removal of the last active owner", async () => {
  const selfDatabase = { withTenant: async (_tenantId, operation) => operation({ query: async (sql) => {
    if (sql.includes("lock_tenant_membership_writes") || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (sql.includes("WHERE tenant_id=$1 AND user_id=$2")) return { rows: [{ role: "tenant_owner", state: "ACTIVE" }] };
    if (sql.includes("FOR UPDATE OF m")) return { rows: [{ id: "30000000-0000-4000-8000-000000000003", user_id: ownerRequest.principal.userId, email: ownerRequest.principal.email, display_name: "Owner", role: "tenant_owner", state: "ACTIVE", version: 1 }] };
    assert.fail(`Unexpected SQL ${sql}`);
  } }) };
  await assert.rejects(
    () => new TenantAdministrationController(selfDatabase, {}, {}).updateMember(ownerRequest, "30000000-0000-4000-8000-000000000003", { role: "tenant_admin", state: "ACTIVE", expectedVersion: 1 }),
    (error) => error instanceof ForbiddenException && /own workspace access/.test(error.message),
  );

  const lastOwnerDatabase = { withTenant: async (_tenantId, operation) => operation({ query: async (sql) => {
    if (readsReauthenticationPolicy(sql)) return reauthenticationPolicy;
    if (sql.includes("lock_tenant_membership_writes") || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (sql.includes("WHERE tenant_id=$1 AND user_id=$2")) return { rows: [{ role: "tenant_owner", state: "ACTIVE" }] };
    if (sql.includes("FOR UPDATE OF m")) return { rows: [{ id: "30000000-0000-4000-8000-000000000004", user_id: "40000000-0000-4000-8000-000000000004", email: "last@example.test", display_name: "Last", role: "tenant_owner", state: "ACTIVE", version: 1 }] };
    if (sql.startsWith("DELETE FROM tenant_memberships")) throw new Error("WASALX_LAST_ACTIVE_OWNER");
    throw new Error(`Unexpected SQL ${sql}`);
  } }) };
  await assert.rejects(
    () => new TenantAdministrationController(lastOwnerDatabase, {}, {}).removeMember(ownerRequest, "30000000-0000-4000-8000-000000000004", { expectedVersion: 1 }),
    (error) => error instanceof ConflictException && /at least one active owner/.test(error.message),
  );
});

test("member and invitation writes serialize on the tenant membership lock and re-check live actor access", async () => {
  const target = {
    id: "30000000-0000-4000-8000-000000000006",
    user_id: "40000000-0000-4000-8000-000000000006",
    email: "peer-owner@example.test",
    display_name: "Peer Owner",
    role: "tenant_owner",
    state: "ACTIVE",
    version: 1,
    whatsapp_numbers: [],
  };
  const ownerInvitation = {
    id: "30000000-0000-4000-8000-000000000009",
    email: "invited-owner@example.test",
    display_name: "Invited Owner",
    role: "tenant_owner",
    state: "PENDING",
    expires_at: "2026-09-12T00:00:00.000Z",
    version: 1,
    created_at: "2026-09-04T00:00:00.000Z",
    updated_at: "2026-09-04T00:00:00.000Z",
  };
  for (const [label, actorRow, expectedMessage, action, expectsTargetLock] of [
    ["suspended actor on access update", { role: "tenant_owner", state: "SUSPENDED" }, /active tenant membership is required/, (c) => c.updateMember(ownerRequest, target.id, { role: "tenant_owner", state: "SUSPENDED", expectedVersion: 1 }), false],
    ["removed actor on access update", null, /active tenant membership is required/, (c) => c.updateMember(ownerRequest, target.id, { role: "tenant_owner", state: "SUSPENDED", expectedVersion: 1 }), false],
    ["suspended actor on number-only update", { role: "tenant_owner", state: "SUSPENDED" }, /active tenant membership is required/, (c) => c.updateMember(ownerRequest, target.id, { role: "tenant_owner", state: "ACTIVE", expectedVersion: 1, whatsappNumbers: ["+12025550132"] }), false],
    ["demoted actor on update", { role: "tenant_admin", state: "ACTIVE" }, /cannot change owner access/, (c) => c.updateMember(ownerRequest, target.id, { role: "tenant_owner", state: "SUSPENDED", expectedVersion: 1 }), true],
    ["suspended actor on remove", { role: "tenant_owner", state: "SUSPENDED" }, /active tenant membership is required/, (c) => c.removeMember(ownerRequest, target.id, { expectedVersion: 1 }), false],
    ["demoted actor on remove", { role: "tenant_admin", state: "ACTIVE" }, /cannot change owner access/, (c) => c.removeMember(ownerRequest, target.id, { expectedVersion: 1 }), true],
  ]) {
    const order = [];
    const controller = new TenantAdministrationController({
      withTenant: async (_tenantId, operation) => operation({
        query: async (sql) => {
          if (sql.includes("lock_tenant_membership_writes")) { order.push("advisory"); return { rows: [] }; }
          if (sql.includes("WHERE tenant_id=$1 AND user_id=$2")) { order.push("actor"); return { rows: actorRow ? [actorRow] : [] }; }
          if (sql.includes("FOR UPDATE OF m")) { order.push("for_update"); return { rows: [target] }; }
          assert.fail(`Unexpected SQL during ${label}: ${sql}`);
        },
      }),
    }, {}, {});
    await assert.rejects(() => action(controller), (error) => error instanceof ForbiddenException && expectedMessage.test(error.message), label);
    assert.equal(order[0], "advisory", `${label}: tenant membership advisory lock must run first (${order.join(" -> ")})`);
    assert.equal(order[1], "actor", `${label}: live actor check must run immediately under lock (${order.join(" -> ")})`);
    if (expectsTargetLock) assert.equal(order[2], "for_update", `${label}: target lock must follow advisory lock (${order.join(" -> ")})`);
  }

  // Number-only updates take the tenant membership advisory lock BEFORE FOR UPDATE OF m, matching the trigger's lock order.
  const numberOnlyOrder = [];
  const numberController = new TenantAdministrationController({
    withTenant: async (_tenantId, operation) => operation({
      query: async (sql) => {
        if (sql.includes("lock_tenant_membership_writes")) { numberOnlyOrder.push("advisory"); return { rows: [] }; }
        if (sql.includes("WHERE tenant_id=$1 AND user_id=$2")) { numberOnlyOrder.push("actor"); return { rows: [{ role: "tenant_owner", state: "ACTIVE" }] }; }
        if (sql.includes("FOR UPDATE OF m")) { numberOnlyOrder.push("for_update"); return { rows: [target] }; }
        if (sql.includes("UPDATE tenant_memberships")) { numberOnlyOrder.push("update"); return { rows: [{ ...target, version: 2, whatsapp_numbers: ["+12025550132"] }] }; }
        if (sql.includes("INSERT INTO audit_events")) { numberOnlyOrder.push("audit"); return { rows: [] }; }
        assert.fail(`Unexpected SQL: ${sql}`);
      },
    }),
  }, {}, {});
  await numberController.updateMember(ownerRequest, target.id, { role: "tenant_owner", state: "ACTIVE", expectedVersion: 1, whatsappNumbers: ["+12025550132"] });
  assert.deepEqual(numberOnlyOrder, ["advisory", "actor", "for_update", "update", "audit"]);

  // invite, resend, and revoke lock membership before tenant_invitations and re-check live actor access.
  for (const [label, actorRow, expectedMessage, action, expectedOrder] of [
    ["demoted actor on owner invite", { role: "tenant_admin", state: "ACTIVE" }, /cannot invite owners/, (c) => c.invite(ownerRequest, "invite-demoted", { email: "new-owner@example.test", role: "tenant_owner", expiresInDays: 7 }), ["idempotency", "advisory", "invitation_lock", "actor"]],
    ["suspended actor on invite", { role: "tenant_owner", state: "SUSPENDED" }, /active tenant membership is required/, (c) => c.invite(ownerRequest, "invite-suspended", { email: "new-agent@example.test", role: "agent", expiresInDays: 7 }), ["idempotency", "advisory", "invitation_lock", "actor"]],
    ["demoted actor on owner resend", { role: "tenant_admin", state: "ACTIVE" }, /cannot manage owner invitations/, (c) => c.resend(ownerRequest, ownerInvitation.id, "resend-demoted", { expiresInDays: 7 }), ["idempotency", "advisory", "invitation_lock", "actor"]],
    ["suspended actor on resend", { role: "tenant_owner", state: "SUSPENDED" }, /active tenant membership is required/, (c) => c.resend(ownerRequest, ownerInvitation.id, "resend-suspended", { expiresInDays: 7 }), ["idempotency", "advisory", "invitation_lock", "actor"]],
    ["demoted actor on owner revoke", { role: "tenant_admin", state: "ACTIVE" }, /cannot manage owner invitations/, (c) => c.revoke(ownerRequest, ownerInvitation.id, { expectedVersion: 1 }), ["advisory", "invitation_lock", "actor"]],
    ["suspended actor on revoke", { role: "tenant_owner", state: "SUSPENDED" }, /active tenant membership is required/, (c) => c.revoke(ownerRequest, ownerInvitation.id, { expectedVersion: 1 }), ["advisory", "invitation_lock", "actor"]],
  ]) {
    const order = [];
    const controller = new TenantAdministrationController({
      withTenant: async (_tenantId, operation) => operation({
        query: async (sql) => {
          if (sql.includes("lock_tenant_membership_writes")) { order.push("advisory"); return { rows: [] }; }
          if (sql.includes("pg_advisory_xact_lock")) { order.push("idempotency"); return { rows: [] }; }
          if (sql.includes("idempotency_key=$2")) return { rows: [] };
          if (sql.includes("FROM tenant_invitations") && sql.includes("FOR UPDATE")) {
            order.push("invitation_lock");
            return { rows: sql.includes("expires_at<=now()") ? [] : [ownerInvitation] };
          }
          if (sql.includes("WHERE tenant_id=$1 AND user_id=$2")) { order.push("actor"); return { rows: actorRow ? [actorRow] : [] }; }
          assert.fail(`Unexpected SQL during ${label}: ${sql}`);
        },
      }),
    }, { issue: () => assert.fail("token must not be issued for rejected actor") }, {});
    await assert.rejects(() => action(controller), (error) => error instanceof ForbiddenException && expectedMessage.test(error.message), label);
    assert.deepEqual(order, expectedOrder, `${label}: unexpected lock/check order`);
  }
});

test("portal tenant administration has full states, recovery, accessibility, and no-store BFFs", async () => {
  for (const key of [
    "shell.settings.people", "tenant.settings.errors.unavailable", "tenant.settings.actions.reload",
    "tenant.settings.actions.discard", "companySignIn.require",
    "tenant.team.invite.title", "tenant.team.member.removeTitle", "people.member.self", "tenant.settings.readOnly.title",
    "tenant.settings.general.disclosureHelp",
  ]) assert.match(app, new RegExp(key.replaceAll(".", "\\.")));
  for (const evidence of ["workspace-disclosure", "company-domain", "session-timeout", "beforeunload"])
    assert.match(app, new RegExp(evidence));
  for (const copy of [
    "Settings unavailable", "Require it for company addresses",
    "Invite someone", "If you change the text, each group gets the new one once",
    "Turning a group on does not send it",
  ]) assert.match(tenantMessages, new RegExp(copy));
  // Nobody changes their own role or access, and an administrator never opens an owner.
  assert.match(app, /disabled=\{member\.is_current_user\}\s*id="member-role"/);
  assert.equal(app.match(/disabled=\{member\.is_current_user \|\| saving\}/g)?.length, 3);
  assert.match(app, /role === "tenant_admin" && personRole === "tenant_owner"/);
  assert.match(app, /ownerOnly\(member\.role\)/);
  assert.match(app, /disabled=\{resendText !== "RESEND"\}/);
  assert.match(app, /confirmUnknownDelivery/);
  assert.match(app, /delivery_state === "SENDING"/);
  assert.doesNotMatch(app, /EMAIL_PROVIDER_(?:SMTP_OUTCOME|RECEIPT_PERSISTENCE)_UNKNOWN/);
  assert.match(tenantMessages, /first email may have arrived/);
  assert.match(invitationMessages, /This invitation has expired or was already used/);
  assert.match(styles, /\.settings-feedback\.error/);
  assert.match(styles, /@media\(max-width:760px\).*\.team-dialog-grid/s);
  for (const route of [settingsRoute, teamRoute, inviteRoute]) assert.match(route, /private, no-store/);
  assert.match(settingsRoute, /settings:write/);
  assert.match(teamRoute, /team:read/);
  assert.match(inviteRoute, /team:invite/);
  assert.doesNotMatch(app, /query-string role|searchParams.*role/i);
  const controllerSource = await readFile(new URL("../services/control-api/src/tenant-administration.controller.ts", import.meta.url), "utf8");
  assert.match(controllerSource, /state IN \('PENDING','SENDING','FAILED_RETRYABLE'\)[\s\S]*FOR UPDATE/u);
  assert.doesNotMatch(controllerSource, /SET state='CANCELLED'[\s\S]{0,240}state IN \([^)]*'SENDING'/u);
  assert.match(controllerSource, /canonicalHash\(\{ action: "RESEND", invitationId, expiresInDays, confirmUnknownDelivery \}\);\n\s*const legacyHash = digest\(id\);\n\s*id = id\.toLowerCase\(\);\n\s*const requestHash = digest\(id\);/u);
  assert.match(controllerSource, /INVITATION_DELIVERY_OUTCOME_UNKNOWN/u);
});
