import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { mailboxOAuthTargets } from "../services/control-api/dist/mailbox-oauth-target.js";
import { PortalWorkspaceController } from "../services/control-api/dist/portal-workspace.controller.js";
import { WebhookSecretService } from "../services/control-api/dist/webhook-secret.service.js";

const now = Date.UTC(2026, 11, 1);
const tenantId = "10000000-0000-4000-8000-000000000001";
const actorId = "20000000-0000-4000-8000-000000000001";
const instanceId = "30000000-0000-4000-8000-000000000001";
const revision = "40000000-0000-4000-8000-000000000001";
const mailboxId = "42";
const teamId = "17";
const mailboxAddress = "support@example.test";
const portal = "https://portal.example.test";
const targetPath = `secret://tenants/${tenantId}/mailbox-oauth/targets/${instanceId}/42`;
const google = {
  provider: "google_workspace",
  accountId: "100000000000000000001",
  directoryId: "example.test",
  clientId: "synthetic.apps.googleusercontent.com",
  redirectUri: portal + "/api/mailbox-oauth/google_workspace/callback",
};
const microsoft = {
  provider: "microsoft_365",
  accountId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  directoryId: "11111111-2222-3333-4444-555555555555",
  clientId: "aaaaaaaa-1111-2222-3333-ffffffffffff",
  redirectUri: portal + "/api/mailbox-oauth/microsoft_365/callback",
};

function fixture(t, provider = google) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const env = {
    OIDC_ISSUER: "https://identity.example.test",
    OIDC_AUDIENCE: "synthetic",
    OIDC_PRIVILEGED_MFA_AMR_VALUES: "mfa",
    PUBLIC_PORTAL_BASE_URL: portal,
    SECRET_SIDECAR_URL: "https://secrets.example.test",
    SECRET_SIDECAR_TOKEN: "synthetic-read",
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const f = {
    request: {
      id: "synthetic-request",
      principal: {
        tenantId,
        userId: actorId,
        subject: "synthetic-subject",
        email: "owner@example.test",
        role: "tenant_owner",
        authenticationMethods: ["mfa"],
        authenticatedAt: now / 1000,
      },
      headers: { host: "other.example.test" },
      body: {
        tenantId: instanceId,
        userId: tenantId,
        teamId: "50",
        mailboxAddress: "other@example.test",
        ...microsoft,
      },
    },
    actor: {
      instance_id: instanceId,
      native_user_id: "3",
      revision: "7",
      base_url: "https://native.example.test",
      service_secret_reference: "synthetic",
    },
    mailbox: {
      id: mailboxId,
      version: "a".repeat(64),
      oauth_provider: provider.provider,
      editable: false,
      inbound_credential_configured: false,
      outbound_credential_configured: false,
      config: { team_id: teamId, email: mailboxAddress },
    },
    team: {
      id: teamId,
      active: true,
      can_manage: true,
      version: "b".repeat(64),
      members: [{ email: "private@example.test" }],
    },
    approval: {
      schema: 1,
      approved: true,
      revision,
      tenantId,
      instanceId,
      mailboxId,
      teamId,
      mailboxVersion: "a".repeat(64),
      ...provider,
    },
    client: { value: "synthetic-client-secret" },
    queries: [],
    native: [],
    reads: [],
    secrets: new WebhookSecretService(),
  };
  t.after(() => f.secrets.onModuleDestroy());
  f.workspace = new PortalWorkspaceController(
    {
      withTenant: async (tenant, run) => {
        assert.equal(tenant, tenantId);
        return run({
          query: async () => ({ rows: [{ privileged_reauth_minutes: 5 }] }),
        });
      },
      rows: async (tenant, sql, values) => {
        f.queries.push({ tenant, sql, values });
        return f.actor ? [{ ...f.actor }] : [];
      },
    },
    {
      resolveCredentials: async (reference, binding) => {
        assert.equal(reference, "synthetic");
        assert.deepEqual(binding, { tenantId, instanceId });
        return {
          jwtSecret: "synthetic-signature",
          apiToken: "synthetic-native",
        };
      },
    },
  );
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.href === "https://secrets.example.test/v1/resolve") {
      f.reads.push(body.reference);
      if (body.reference === targetPath)
        return Response.json(f.record ?? { value: JSON.stringify(f.approval) });
      return Response.json(f.client);
    }
    assert.equal(
      url.href,
      "https://native.example.test/api/v1/wasalx/portal-workspace",
    );
    f.native.push({ ...body, options });
    f.duringRead?.(body.operation);
    if (body.operation === f.deny) return Response.json({}, { status: 403 });
    return Response.json(
      body.operation === "MAILBOX_SHOW" ? f.mailbox : f.team,
    );
  });
  f.resolve = () => mailboxOAuthTargets(f).resolveTarget(mailboxId);
  return f;
}

for (const provider of [google, microsoft])
  test(`${provider.provider} uses signed native authority and exact, separate target and client records`, async (t) => {
    const f = fixture(t, provider);
    const { resolveTarget, clientSecret } = mailboxOAuthTargets(f);
    const target = await resolveTarget(mailboxId);
    assert.deepEqual(target, {
      scope: { tenantId, actorId, mailboxId, mailboxAddress, ...provider },
      instanceId,
      teamId,
      membershipRevision: 7,
      configurationRevision: `${f.mailbox.version}:${f.team.version}:${revision}`,
    });
    assert.deepEqual(f.reads, [targetPath]);
    assert.deepEqual(
      f.native.map(({ operation, input }) => [operation, input]),
      [
        ["MAILBOX_SHOW", { mailbox_id: mailboxId }],
        ["TEAM_SHOW", { team_id: teamId }],
      ],
    );
    assertNativeRead(f.native[0].options, "MAILBOX_SHOW", {
      mailbox_id: mailboxId,
    });
    assertNativeRead(f.native[1].options, "TEAM_SHOW", { team_id: teamId });
    for (const read of f.native) {
      assert.equal(read.tenant_id, tenantId);
      assert.equal(read.instance_id, instanceId);
      assert.deepEqual(read.actor, {
        user_id: actorId,
        subject: "synthetic-subject",
        revision: 7,
        native_user_id: "3",
      });
    }
    assert.equal(f.queries.length, 3);
    for (const { tenant, values, sql } of f.queries) {
      assert.equal(tenant, tenantId);
      assert.deepEqual(values, [
        tenantId,
        actorId,
        "synthetic-subject",
        "tenant_owner",
        "owner@example.test",
      ]);
      assert.match(sql, /p\.revision=p\.applied_revision/);
      assert.match(sql, /p\.requested_native_user_id=p\.native_user_id/);
    }
    assert.equal(await clientSecret(target.scope), f.client.value);
    assert.deepEqual(f.reads, [
      targetPath,
      targetPath,
      `secret://tenants/${tenantId}/mailbox-oauth/clients/${provider.provider}/${provider.clientId}`,
    ]);
    assert.equal(f.native.length, 4);
  });

function assertNativeRead(options, operation, input) {
  const purpose = "wasalx.portal-workspace.v1";
  const timestamp = String(now / 1000);
  const body = JSON.stringify({
    purpose,
    tenant_id: tenantId,
    instance_id: instanceId,
    source: { issuer: "https://identity.example.test", audience: "synthetic" },
    actor: {
      user_id: actorId,
      subject: "synthetic-subject",
      revision: 7,
      native_user_id: "3",
    },
    assurance: { auth_time: now / 1000, amr: ["mfa"], acr: null },
    operation,
    input,
  });
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "error");
  assert.equal(options.headers.authorization, "Token token=synthetic-native");
  assert.equal(options.body, body);
  assert.equal(options.headers["x-wasalx-timestamp"], timestamp);
  assert.equal(
    options.headers["x-wasalx-signature"],
    createHmac("sha256", "synthetic-signature")
      .update(
        `${purpose}\nPOST\n/api/v1/wasalx/portal-workspace\n${timestamp}\n${body}`,
      )
      .digest("hex"),
  );
}

test("the internal lookup projects only authorized fields and signs exact decimal IDs", async (t) => {
  const f = fixture(t);
  const id = "9007199254740993";
  const group = "9999999999999999";
  f.mailbox.id = id;
  f.mailbox.config.team_id = f.team.id = group;
  f.mailbox.config.inbound = { user: "private@example.test" };
  f.mailbox.config.input = { team_id: "123" };
  const source = await f.workspace.mailboxOAuthSource(f.request, id);
  assertNativeRead(f.native[0].options, "MAILBOX_SHOW", { mailbox_id: id });
  assertNativeRead(f.native[1].options, "TEAM_SHOW", { team_id: group });
  assert.deepEqual(source, {
    instanceId,
    membershipRevision: 7,
    provider: google.provider,
    mailboxAddress,
    mailboxVersion: f.mailbox.version,
    teamId: group,
    teamVersion: f.team.version,
  });
});

test("malformed lookups and read-only, stale or non-MFA actors never reach native or secret services", async (t) => {
  const f = fixture(t);
  for (const id of [
    null,
    42,
    "0",
    "01",
    "2/4",
    "12345678901234567",
    { mailbox_id: "42" },
  ]) {
    assert.equal(await mailboxOAuthTargets(f).resolveTarget(id), null);
    assert.equal(await f.workspace.mailboxOAuthSource(f.request, id), null);
  }
  const principal = f.request.principal;
  for (const changes of [
    ...["tenant_admin", "supervisor", "auditor", "agent"].map((role) => ({
      role,
    })),
    { authenticatedAt: now / 1000 - 301 },
    { authenticationMethods: ["pwd"] },
  ]) {
    f.request.principal = { ...principal, ...changes };
    await assert.rejects(f.resolve, (e) => e.getStatus() === 403);
  }
  assert.deepEqual([f.queries, f.native, f.reads], [[], [], []]);
});

test("native denial or a replaced membership on either signed read stops before configuration", async (t) => {
  const f = fixture(t);
  for (const operation of ["MAILBOX_SHOW", "TEAM_SHOW"]) {
    f.deny = operation;
    await assert.rejects(f.resolve, (e) => e.getStatus() === 403);
    f.deny = null;
    for (const patch of [
      { revision: "8" },
      { instance_id: actorId },
      { native_user_id: "9" },
    ]) {
      const saved = f.actor;
      f.duringRead = (op) => {
        if (op === operation) f.actor = { ...saved, ...patch };
      };
      await assert.rejects(f.resolve, /Workspace access changed/);
      f.actor = saved;
    }
    f.duringRead = null;
  }
  f.actor = null;
  await assert.rejects(f.resolve, /Workspace account access is unavailable/);
  assert.deepEqual(f.reads, []);
});

test("never infer OAuth from read-only, password-free or unrecognized native mailbox records", async (t) => {
  const f = fixture(t);
  const mailbox = f.mailbox;
  for (const patch of [
    { id: "41" },
    { editable: true },
    { editable: undefined },
    { oauth_provider: undefined },
    { oauth_provider: "imap" },
    { inbound_credential_configured: true },
    { outbound_credential_configured: true },
    { inbound_credential_configured: undefined },
    { version: "invalid" },
    { config: null },
    ...["", 0, 1, "0", "17/2", "017", "1".repeat(17), { id: "17" }].map(
      (team_id) => ({
        config: { team_id, email: mailboxAddress },
      }),
    ),
    ...["", "invalid", "user@local", "a@b@c.test", "<a@example.test>"].map(
      (email) => ({
        config: { team_id: teamId, email },
      }),
    ),
  ]) {
    f.mailbox = { ...mailbox, ...patch };
    assert.equal(await f.resolve(), null);
  }
  assert.ok(f.native.every((read) => read.operation === "MAILBOX_SHOW"));
  f.mailbox = mailbox;
  const team = f.team;
  for (const patch of [
    { id: "31" },
    { active: false },
    { active: 1 },
    { can_manage: false },
    { can_manage: undefined },
    { version: "" },
  ]) {
    f.team = { ...team, ...patch };
    assert.equal(await f.resolve(), null);
  }
  assert.deepEqual(f.reads, []);
});

test("a real change of team requires reapproval and changes the next leg's binding", async (t) => {
  const f = fixture(t);
  const start = mailboxOAuthTargets(f);
  const before = await start.resolveTarget(mailboxId);
  f.mailbox.config.team_id = f.team.id = "18";
  f.mailbox.version = "d".repeat(64);
  assert.equal(await f.resolve(), null);
  f.approval.teamId = "18";
  f.approval.mailboxVersion = f.mailbox.version;
  f.approval.revision = actorId;
  const next = await f.resolve();
  assert.equal(next.teamId, "18");
  assert.notEqual(next.configurationRevision, before.configurationRevision);
  assert.deepEqual(next.scope, before.scope);
  await assert.rejects(start.clientSecret(before.scope), /unavailable/);
  assert.deepEqual([...new Set(f.reads)], [targetPath]);
});

test("only explicit current tenant, instance, native configuration and registered application approvals work", async (t) => {
  const f = fixture(t);
  const approval = f.approval;
  for (const patch of [
    { schema: 2 },
    { approved: false },
    { approved: 1 },
    { revision: "" },
    { tenantId: actorId },
    { instanceId: tenantId },
    { mailboxId: "41" },
    { teamId: "18" },
    { mailboxVersion: "d".repeat(64) },
    { provider: "microsoft_365" },
    { accountId: mailboxAddress },
    { accountId: undefined },
    { clientId: "../other" },
    { directoryId: "common" },
    { redirectUri: microsoft.redirectUri },
    { redirectUri: "https://other.example.test/callback" },
    { clientSecret: "unexpected" },
    { secretReference: targetPath },
    { mailboxAddress },
  ]) {
    f.approval = { ...approval, ...patch };
    assert.equal(await f.resolve(), null, JSON.stringify(patch));
  }
  f.approval = approval;
  for (const record of [
    { value: "bad-json" },
    { value: "null" },
    { hmacKey: JSON.stringify(approval) },
    { value: JSON.stringify(approval), secret: "unexpected" },
  ]) {
    f.record = record;
    assert.equal(await f.resolve(), null);
  }
  f.record = null;
  for (const base of [
    "",
    "http://portal.example.test",
    "https://owner@portal.example.test",
    portal + "/other",
    portal + "?input",
  ]) {
    process.env.PUBLIC_PORTAL_BASE_URL = base;
    assert.equal(await f.resolve(), null);
  }
  assert.deepEqual([...new Set(f.reads)], [targetPath]);
});

test("fresh reads bind team, sender, approval and membership revisions through client-secret use", async (t) => {
  const f = fixture(t);
  const deps = mailboxOAuthTargets(f);
  const target = await deps.resolveTarget(mailboxId);
  const { scope } = target;
  await assert.rejects(
    mailboxOAuthTargets(f).clientSecret(scope),
    /unavailable/,
  );
  await assert.rejects(
    deps.clientSecret({ ...scope, accountId: "other" }),
    /unavailable/,
  );
  for (const [row, key, value] of [
    [f.actor, "revision", "8"],
    [f.team, "version", "d".repeat(64)],
    [f.team, "active", false],
    [f.mailbox.config, "email", "different@example.test"],
    [f.mailbox, "version", "c".repeat(64)],
    [f.approval, "revision", actorId],
    [f.approval, "accountId", "002"],
    [f.approval, "approved", false],
  ]) {
    const original = row[key];
    row[key] = value;
    assert.equal(await deps.resolveTarget(mailboxId), null, key);
    await assert.rejects(deps.clientSecret(scope), /unavailable/);
    row[key] = original;
  }
  assert.deepEqual([...new Set(f.reads)], [targetPath]);
  for (const client of [
    { value: "short" },
    { value: "bad value with spaces" },
    { value: "x".repeat(4097) },
    { hmacKey: "x".repeat(32) },
  ]) {
    f.client = client;
    await assert.rejects(deps.clientSecret(scope), {
      message: "Mailbox client credentials are unavailable",
    });
  }
});
