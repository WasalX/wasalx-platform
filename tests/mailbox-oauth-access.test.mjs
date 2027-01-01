import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { SignJWT } from "jose";
import { MailboxOAuthAccessController } from "../services/control-api/dist/mailbox-oauth-access.controller.js";
import { mailboxOAuthGrants } from "../services/control-api/dist/mailbox-oauth-grants.js";
import { ServiceAuthService } from "../services/control-api/dist/service-auth.service.js";
import { ZammadServiceSecretService } from "../services/control-api/dist/zammad-service-secret.service.js";

const now = Date.UTC(2026, 11, 1);
const tenantId = "10000000-0000-4000-8000-000000000001";
const actorId = "20000000-0000-4000-8000-000000000001";
const instanceId = "30000000-0000-4000-8000-000000000001";
const revision = "40000000-0000-4000-8000-000000000001";
const portal = "https://portal.example.test";
const path = "/internal/v1/zammad/mailbox-oauth/access";
const reference = `secret://tenants/${tenantId}/zammad/service`;
const binding = {
  tenant_id: tenantId,
  instance_id: instanceId,
  mailbox_id: "42",
  team_id: "17",
  mailbox_address: "help@example.test",
  configuration_revision: "a".repeat(64),
  protocol: "imap",
  provider: "google_workspace",
};
const denied = { message: "Mailbox access unavailable", status: 503 };
const unauthorized = { status: 401 };

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const [name, value] of Object.entries({
    PUBLIC_PORTAL_BASE_URL: portal,
    SECRET_SIDECAR_URL: "https://sidecar.example.test",
    SECRET_SIDECAR_TOKEN: "synthetic-sidecar",
  })) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
  const nativeSecrets = new ZammadServiceSecretService();
  t.after(() => nativeSecrets.onModuleDestroy());
  const actor = { user_id: actorId, native_user_id: "3", revision: 7 };
  const team = {
    id: "17",
    active: true,
    can_manage: true,
    version: "b".repeat(64),
  };
  const provider = {
    provider: binding.provider,
    clientId: "synthetic.apps.googleusercontent.com",
    accountId: "123456789",
    directoryId: "example.test",
    redirectUri: portal + "/api/mailbox-oauth/google_workspace/callback",
  };
  const scope = {
    tenantId,
    actorId,
    mailboxId: "42",
    mailboxAddress: binding.mailbox_address,
    ...provider,
  };
  const target = {
    scope,
    instanceId,
    teamId: "17",
    membershipRevision: 7,
    configurationRevision: [
      binding.configuration_revision,
      team.version,
      revision,
    ].join(":"),
  };
  const slot = {
    base_url: "https://native.example.test",
    service_secret_reference: reference,
    actor_id: actorId,
    role: "tenant_owner",
    native_user_id: "3",
    revision: "7",
    connection_operation_days: 14,
    generation: 1,
    retain_until: new Date(now + 86400000),
  };
  const f = {
    key: "synthetic-signing-key".repeat(2),
    cachedKey: () =>
      nativeSecrets.resolveSigningSecret(reference, { tenantId, instanceId }),
    slot,
    actor,
    team,
    approval: {
      schema: 1,
      approved: true,
      revision,
      tenantId,
      instanceId,
      mailboxId: "42",
      teamId: "17",
      mailboxVersion: binding.configuration_revision,
      ...provider,
    },
    native: [],
    audits: [],
    exchanges: [],
    claims: 0,
    slotReads: 0,
    used: new Set(),
    grant: {
      accessToken: "first-access",
      refreshToken: "first-refresh",
      expiresAt: now + 60000,
    },
  };
  const secrets = {
    resolveHmac: async () => Buffer.alloc(32, 12).toString("base64url"),
    resolveMailboxOAuthValue: async (owner) => {
      if (owner.instanceId) return JSON.stringify(f.approval);
      f.onClient?.();
      return "synthetic-client-secret";
    },
  };
  const database = {
    rows: async (tenant, sql, args) => {
      assert.equal(tenant, tenantId);
      if (sql.includes("FROM zammad_instances"))
        return [
          {
            id: instanceId,
            tenant_id: tenantId,
            service_secret_reference: reference,
          },
        ];
      assert.deepEqual(args.slice(0, 2), [tenantId, instanceId]);
      f.slotReads++;
      f.onSlot?.();
      return args[2] === "42" && f.row.sealed_grant ? [{ ...slot }] : [];
    },
    withTenant: async (tenant, run) => {
      assert.equal(tenant, tenantId);
      return run({
        query: async (sql, v) => {
          if (sql.includes("zammad_service_assertion_jtis")) {
            const jti = v[2];
            if (f.used.has(jti)) return { rows: [] };
            f.used.add(jti);
            return { rows: [{ jti }] };
          }
          if (sql.includes("FROM native_membership_projections"))
            return {
              rows: [
                {
                  role: slot.role,
                  native_user_id: "3",
                  version: "2",
                  membership_id: actorId,
                },
              ],
            };
          if (sql.includes("privileged_reauth_minutes"))
            return { rows: [{ privileged_reauth_minutes: 5 }] };
          if (sql.includes("INSERT INTO audit_events")) {
            f.audits.push(v);
            f.onAudit?.(v[3]);
            return { rowCount: 1 };
          }
          if (sql.includes("UPDATE mailbox_oauth_slots"))
            return { rowCount: Number(v[3] === revision) };
          if (sql.includes("INSERT INTO mailbox_oauth_grants")) {
            slot.grant_id = v[4];
            f.digest = v[5];
            f.row = {
              grantId: v[4],
              generation: 1,
              retain_until: slot.retain_until,
              sealed_grant: v[6],
              expires_at: v[7],
            };
            return { rowCount: 1 };
          }
          if (sql.includes("SELECT sealed_grant")) {
            const matched = f.digest.equals(v.at(-1));
            return { rows: matched ? [{ ...f.row }] : [] };
          }
          if (sql.includes("SET sealed_grant=NULL")) {
            f.claims++;
            f.claim = v[6];
            f.row.sealed_grant = null;
            return {
              rows: [
                {
                  retain_until: slot.retain_until,
                  claim_until: new Date(Date.now() + 60000),
                },
              ],
            };
          }
          if (sql.includes("SET generation=generation+1")) {
            assert.deepEqual(v.slice(3, 7), [
              slot.grant_id,
              1,
              f.digest,
              f.claim,
            ]);
            assert.equal(v[9], 14);
            if (f.stale) return { rowCount: 0 };
            f.row = {
              ...f.row,
              generation: ++slot.generation,
              sealed_grant: v[7],
              expires_at: v[8],
            };
            return { rowCount: 1 };
          }
          throw new Error("Unexpected query");
        },
      });
    },
  };
  // Seal a real grant through the separate interactive save path.
  await mailboxOAuthGrants({
    database,
    secrets,
    requestId: "seed",
    target,
    resolveTarget: async () => target,
    principal: {
      tenantId,
      userId: actorId,
      role: "tenant_owner",
      authenticatedAt: now / 1000,
      authenticationMethods: ["mfa"],
    },
    retentionDays: 14,
    membershipId: actorId,
    membershipVersion: "2",
    slotVersion: revision,
    replaces: null,
  }).saveGrant(scope, f.grant);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url) === "https://sidecar.example.test/v1/resolve") {
      assert.deepEqual(JSON.parse(options.body), { reference });
      f.onCredentials?.();
      return Response.json({
        token: "synthetic-api-token",
        jwt_secret: f.key,
        instance_id: instanceId,
      });
    }
    if (String(url) === "https://oauth2.googleapis.com/token") {
      f.exchanges.push(Object.fromEntries(new URLSearchParams(options.body)));
      await f.onExchange?.();
      return Response.json({
        access_token: "next-access",
        refresh_token: "next-refresh",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    assert.equal(
      String(url),
      slot.base_url + "/api/v1/wasalx/mailbox-oauth/target",
    );
    assert.equal(options.redirect, "error");
    const input = JSON.parse(options.body);
    const timestamp = options.headers["x-wasalx-timestamp"];
    assert.equal(
      options.headers["x-wasalx-signature"],
      createHmac("sha256", f.key)
        .update(
          [input.purpose, "POST", url.pathname, timestamp, options.body].join(
            "\n",
          ),
        )
        .digest("hex"),
    );
    f.native.push(input);
    f.onNative?.();
    return Response.json(
      f.proof ?? {
        actor,
        team,
        binding: { ...binding, protocol: input.protocol },
      },
    );
  });
  const controller = new MailboxOAuthAccessController(
    database,
    new ServiceAuthService(database, nativeSecrets),
    secrets,
    nativeSecrets,
  );
  f.signed = async (change = {}, claims = {}) => {
    const rawBody = Buffer.from(JSON.stringify({ ...binding, ...change }));
    const issued = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      iss: "wasalx-zammad",
      aud: "wasalx-control",
      sub: instanceId,
      tenant_id: tenantId,
      instance_id: instanceId,
      scope: "zammad:mailbox-oauth",
      jti: randomUUID(),
      iat: issued,
      exp: issued + 30,
      http_method: "POST",
      http_target: path,
      http_body_sha256: createHash("sha256").update(rawBody).digest("hex"),
      ...claims,
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(Buffer.from(f.key));
    const request = {
      method: "POST",
      url: path,
      id: "request",
      rawBody,
      headers: {},
    };
    return (overrides = {}) =>
      controller.access("Bearer " + token, { ...request, ...overrides });
  };
  f.run = async (change, claims) => (await f.signed(change, claims))();
  return f;
}

test("one signed POST yields the exact native response and cannot be replayed", async (t) => {
  const f = await fixture(t);
  const request = await f.signed();
  await assert.rejects(
    request({
      rawBody: Buffer.from(JSON.stringify({ ...binding, protocol: "smtp" })),
    }),
    unauthorized,
  );
  await assert.rejects(request({ headers: { origin: portal } }), unauthorized);
  await assert.rejects(request({ url: path + "?mailbox_id=42" }), unauthorized);
  await assert.rejects(
    f.run({}, { scope: "zammad:ticket-state" }),
    unauthorized,
  );
  await assert.rejects(f.run({}, { zammad_group_admin: true }), unauthorized);
  assert.equal(f.slotReads, 0);
  assert.deepEqual(await request(), {
    binding,
    access_token: "first-access",
    expires_at: f.grant.expiresAt,
  });
  assert.deepEqual(f.native[0], {
    purpose: "wasalx.mailbox-oauth-target.v1",
    tenant_id: tenantId,
    instance_id: instanceId,
    actor: f.actor,
    mailbox_id: "42",
    protocol: "imap",
  });
  await assert.rejects(request(), unauthorized);
  assert.deepEqual(await f.run({ protocol: "smtp" }), {
    binding: { ...binding, protocol: "smtp" },
    access_token: "first-access",
    expires_at: f.grant.expiresAt,
  });
  assert.equal(f.claims, 0);
  assert.doesNotMatch(
    JSON.stringify(f.audits),
    /first-access|first-refresh|help@|synthetic-client-secret/u,
  );
});

test("a warm service cache cannot authorize a rotated signing key", async (t) => {
  const f = await fixture(t);
  const old = await f.cachedKey();
  const stale = await f.signed();
  f.key = "rotated-synthetic-key".repeat(2);
  assert.equal(await f.cachedKey(), old);
  await assert.rejects(stale(), unauthorized);
  assert.equal(f.used.size, 0);
  assert.equal(f.slotReads, 0);
  assert.equal(f.native.length, 0);
  assert.equal((await f.run()).access_token, "first-access");
});

test("invalid selectors, user-supplied scope and cross-tenant requests cannot select grants", async (t) => {
  const f = await fixture(t);
  for (const change of [
    { tenant_id: actorId },
    { instance_id: tenantId },
    { mailbox_id: "01" },
    { team_id: 17 },
    { protocol: "pop3" },
    { provider: "custom" },
    { configuration_revision: "v1" },
    { actor_id: actorId },
    { retentionDays: 1 },
  ]) {
    await assert.rejects(f.run(change), denied);
  }
  assert.equal(f.slotReads, 0);
  await assert.rejects(f.run({ mailbox_id: "43" }), denied);
  assert.equal(f.slotReads, 1);
  assert.equal(f.native.length, 0);
});

test("independent sender, actor, protocol, team and approval checks fail closed", async (t) => {
  const f = await fixture(t);
  for (const change of [
    { team_id: "18" },
    { configuration_revision: "c".repeat(64) },
    { provider: "microsoft_365" },
    { mailbox_address: "other@example.test" },
  ])
    await assert.rejects(f.run(change), denied);
  const proof = { binding, actor: f.actor, team: f.team };
  for (const change of [
    { binding: { ...binding, mailbox_id: "43" } },
    { binding: { ...binding, protocol: "smtp" } },
    { actor: { ...f.actor, user_id: tenantId } },
    { actor: { ...f.actor, revision: 8 } },
    { team: { ...f.team, active: false } },
    { team: { ...f.team, can_manage: false } },
    { team: { ...f.team, version: "v1" } },
    { team: { ...f.team, version: "c".repeat(64) } },
  ]) {
    f.proof = { ...proof, ...change };
    await assert.rejects(f.run(), denied);
  }
  f.proof = proof;
  f.approval.approved = false;
  await assert.rejects(f.run(), denied);
  f.approval.approved = true;
  f.approval.revision = actorId;
  await assert.rejects(f.run(), denied);
  assert.equal(f.audits.length, 1);
  assert.equal(f.claims, 0);
});

test("rotation is claimed once, committed with current retention and read back before release", async (t) => {
  const f = await fixture(t);
  t.mock.timers.tick(60000);
  const request = await f.signed();
  f.onExchange = () => assert.rejects(f.run(), denied);
  assert.deepEqual(await request(), {
    binding,
    access_token: "next-access",
    expires_at: Date.now() + 3600000,
  });
  await assert.rejects(request(), unauthorized);
  assert.equal(f.claims, 1);
  assert.equal(f.exchanges.length, 1);
  assert.equal(f.exchanges[0].refresh_token, "first-refresh");
  assert.deepEqual(
    f.audits.map((v) => v[3]),
    ["connected", "refresh_claimed", "refreshed", "accessed"].map(
      (e) => "workspace_email.oauth_" + e,
    ),
  );
  assert.doesNotMatch(
    JSON.stringify(f.audits),
    /first-refresh|next-refresh|next-access|synthetic-client-secret/u,
  );
});

test("a stale refresh commit cannot release the provider response or replay the claim", async (t) => {
  const f = await fixture(t);
  t.mock.timers.tick(60000);
  f.stale = true;
  await assert.rejects(f.run(), denied);
  await assert.rejects(f.run(), denied);
  assert.equal(f.claims, 1);
  assert.equal(f.exchanges.length, 1);
});

test("service expiry during client credential I/O prevents the claim and provider exchange", async (t) => {
  const f = await fixture(t);
  t.mock.timers.tick(60000);
  f.onClient = () => t.mock.timers.tick(30000);
  await assert.rejects(f.run(), denied);
  assert.equal(f.claims, 0);
  assert.equal(f.exchanges.length, 0);
});

test("expiry during refresh claim audit prevents outgoing credential use", async (t) => {
  const f = await fixture(t);
  t.mock.timers.tick(60000);
  f.onAudit = () => t.mock.timers.tick(30000);
  await assert.rejects(f.run(), denied);
  assert.equal(f.claims, 1);
  assert.equal(f.exchanges.length, 0);
});

test("expiry during the last slot lookup prevents token release", async (t) => {
  const f = await fixture(t);
  f.onSlot = () => {
    if (f.slotReads === 2) t.mock.timers.tick(30000);
  };
  await assert.rejects(f.run(), denied);
  assert.equal(f.slotReads, 2);
});

test("audit and final native I/O cannot outlive service or access deadlines", async (t) => {
  const f = await fixture(t);
  f.onAudit = () => t.mock.timers.tick(30000);
  await assert.rejects(f.run(), denied);
  f.onAudit = () => {
    f.onNative = () => t.mock.timers.tick(30000);
  };
  await assert.rejects(f.run({}, { exp: now / 1000 + 120 }), denied);
  assert.equal(f.exchanges.length, 0);
  assert.equal(f.audits.length, 3);
});

test("late grant replacement, retention expiry and internal errors return only a safe failure", async (t) => {
  const f = await fixture(t);
  f.onAudit = () => {
    f.slot.grant_id = randomUUID();
  };
  await assert.rejects(f.run(), denied);
  f.onAudit = () => {
    f.slot.retain_until = new Date(Date.now());
  };
  await assert.rejects(f.run(), denied);
  f.slot.retain_until = new Date(now + 60000);
  f.onSlot = () => {
    f.onCredentials = () => {
      throw new Error("first-refresh help@example.test");
    };
  };
  await assert.rejects(
    f.run(),
    (e) =>
      e.message === denied.message &&
      !e.cause &&
      !/first-refresh|help@/u.test(JSON.stringify(e)),
  );
});
