import assert from "node:assert/strict";
import test from "node:test";
import { mailboxOAuthAttempts } from "../services/control-api/dist/mailbox-oauth-attempts.js";
import { mailboxOAuthConfiguration } from "../services/control-api/dist/mailbox-oauth.js";
import {
  mailboxOAuthGrants,
  mailboxOAuthSlot,
} from "../services/control-api/dist/mailbox-oauth-grants.js";
import {
  assertRedacted,
  mailboxGrant,
} from "./support/mailbox-grant.fixture.mjs";

const issuedAt = Date.UTC(2026, 11, 1);
const scope = {
  tenantId: "10000000-0000-4000-8000-000000000001",
  actorId: "20000000-0000-4000-8000-000000000001",
  mailboxId: "42",
  provider: "google_workspace",
  redirectUri: "https://portal.example.test/oauth/google",
  clientId: "synthetic.apps.googleusercontent.com",
  directoryId: "example.test",
  accountId: "1234567890123",
  mailboxAddress: "support@example.test",
};
const state = {
  scope,
  issuedAt,
  expiresAt: issuedAt + 300_000,
  stateDigest: "s".repeat(43),
  nonce: "n".repeat(43),
  verifier: "v".repeat(43),
};
const instanceId = "30000000-0000-4000-8000-000000000001";
const membershipId = "40000000-0000-4000-8000-000000000001";
const slotVersion = "50000000-0000-4000-8000-000000000001";
const key = Buffer.alloc(32, 12).toString("base64url");

function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: issuedAt });
  const f = {
    principal: {
      tenantId: scope.tenantId,
      userId: scope.actorId,
      role: "tenant_owner",
      authenticatedAt: issuedAt / 1000,
      authenticationMethods: ["mfa"],
    },
    requestId: "attempt-test",
    replaces: null,
    membershipId,
    membershipVersion: "3",
    slotVersion,
    currentVersion: slotVersion,
    retentionDays: 30,
    retentionMs: 86400000,
    actor: {
      role: "tenant_owner",
      instance_id: instanceId,
      native_user_id: "123",
      revision: "7",
      membership_id: membershipId,
      version: "3",
    },
    target: {
      scope,
      instanceId,
      teamId: "51",
      membershipRevision: 7,
      configurationRevision: "revision-1",
    },
    resolveTarget: async (id) => (id === scope.mailboxId ? f.target : null),
    secrets: {
      resolveHmac: async (...args) => {
        f.lookups.push(args);
        return key;
      },
    },
    lookups: [],
    audits: [],
    writes: [],
    reads: [],
    database: {
      withTenant: async (tenantId, work) => {
        assert.equal(tenantId, scope.tenantId);
        const result = await work({
          query: async (sql, values) => {
            if (sql.includes("FROM native_membership_projections"))
              return { rows: [{ ...f.actor }] };
            if (sql.includes("UPDATE mailbox_oauth_slots")) {
              const [tenant, instance, mailbox, expected] = values;
              assert.deepEqual(
                [tenant, instance, mailbox],
                [scope.tenantId, instanceId, scope.mailboxId],
              );
              return { rowCount: Number(expected === f.currentVersion) };
            }
            if (sql.includes("mailbox_oauth_grants")) {
              f.writes.push(values);
              const [, , , , grantId, , sealed_grant, expires_at] = f.writes[0];
              const retain_until = new Date(issuedAt + f.retentionMs);
              const claim_until = new Date(Date.now() + 60000);
              const row = {
                sealed_grant,
                expires_at,
                grantId,
                generation: 1,
                retain_until,
                claim_until,
              };
              return { rows: [row], rowCount: 1 };
            }
            if (sql.includes("INSERT INTO audit_events") && f.auditDelay)
              t.mock.timers.tick(f.auditDelay);
            if (sql.includes("lock_current_operator_principal"))
              return { rows: [{ current_role: "tenant_owner" }] };
            if (sql.includes("privileged_reauth_minutes"))
              return { rows: [{ privileged_reauth_minutes: 5 }] };
            if (sql.includes("lock_current_working_zammad_instance"))
              return { rows: [{ working: true }] };
            if (sql.includes("INSERT INTO audit_events"))
              return f.audits.push(values);
            if (sql.includes("INSERT INTO mailbox_oauth_attempts"))
              return f.writes.push(values);
            if (sql.includes("SELECT sealed_state")) {
              f.reads.push(values);
              const [, , , , , issued_at, expires_at, sealed_state] =
                f.writes[0];
              return { rows: [{ issued_at, expires_at, sealed_state }] };
            }
            if (sql.includes("UPDATE mailbox_oauth_attempts"))
              return { rowCount: 1 };
            throw new Error("Unexpected statement");
          },
        });
        if (f.commitDelay) t.mock.timers.tick(f.commitDelay);
        return result;
      },
    },
  };
  return f;
}

test("only the server-authorized binding can open the protected pair across replicas", async (t) => {
  const f = fixture(t);
  await mailboxOAuthAttempts(f).issue(state);
  const consume = () =>
    mailboxOAuthAttempts(f).consume(f.target.scope, state.stateDigest);
  const original = f.target;
  for (const change of [
    { teamId: "52" },
    { configurationRevision: "revision-2" },
    ...Object.keys(scope)
      .filter((k) => !["tenantId", "actorId", "mailboxId"].includes(k))
      .map((k) => ({
        scope: {
          ...scope,
          [k]: k === "provider" ? "microsoft_365" : scope[k] + "x",
        },
      })),
  ]) {
    f.target = { ...original, ...change };
    const before = f.reads.length;
    assert.equal(await consume(), null);
    assert.equal(f.reads.length, before + 1);
    assert.notDeepEqual(f.reads.at(-1)[4], f.writes[0][4]);
  }
  f.target = original;
  assert.deepEqual(await consume(), state);
  assert.deepEqual(f.reads.at(-1), f.writes[0].slice(0, 5));
  const reference = `secret://tenants/${scope.tenantId}/mailbox-oauth/attempts`;
  for (const read of f.lookups)
    assert.deepEqual(read, [
      reference,
      { kind: "exact", expectedReference: reference },
    ]);
  assert.deepEqual(
    f.audits.map((a) => a[2]),
    ["workspace_email.oauth_issued", "workspace_email.oauth_consumed"],
  );
  const persisted = JSON.stringify([f.writes, f.reads, f.audits]);
  for (const value of [
    key,
    state.verifier,
    state.nonce,
    scope.mailboxAddress,
    scope.accountId,
    scope.clientId,
    scope.redirectUri,
  ])
    assert.equal(persisted.includes(value), false);
});

test("permission, privileged auth, ownership and current target are mandatory on both legs", async (t) => {
  const f = fixture(t);
  for (const change of [
    { principal: { ...f.principal, role: "tenant_admin" } },
    { principal: { ...f.principal, authenticationMethods: [] } },
    { principal: { ...f.principal, authenticatedAt: issuedAt / 1000 - 301 } },
    { principal: { ...f.principal, userId: "other" } },
    { principal: { ...f.principal, tenantId: "other" } },
    ...[
      null,
      { ...f.target, instanceId: "other" },
      { ...f.target, teamId: "" },
      { ...f.target, configurationRevision: "" },
      { ...f.target, membershipRevision: 6 },
      { ...f.target, scope: { ...scope, accountId: "other" } },
    ].map((value) => ({ resolveTarget: async () => value })),
  ]) {
    const store = mailboxOAuthAttempts({ ...f, ...change });
    await assert.rejects(store.issue(state), {
      message: "Mailbox authorization is unavailable",
    });
    assert.equal(await store.consume(scope, state.stateDigest), null);
  }
  assert.deepEqual([f.lookups, f.writes, f.reads, f.audits], [[], [], [], []]);
});

test("failed secret reads, identity changes during I/O and ciphertext substitution fail closed", async (t) => {
  const f = fixture(t);
  const unavailable = mailboxOAuthAttempts({
    ...f,
    secrets: {
      resolveHmac: async () => {
        throw new Error(scope.mailboxAddress);
      },
    },
  });
  await assert.rejects(unavailable.issue(state), {
    message: "Mailbox authorization is unavailable",
  });
  const changed = mailboxOAuthAttempts({
    ...f,
    secrets: {
      resolveHmac: async () => {
        f.actor.version = "4";
        return key;
      },
    },
  });
  await assert.rejects(changed.issue(state));
  assert.deepEqual(f.writes, []);
  const store = mailboxOAuthAttempts(f);
  await store.issue(state);
  assert.equal(await store.consume(scope, "x".repeat(43)), null);
  f.writes[0][7] += "corrupt";
  assert.equal(await store.consume(scope, state.stateDigest), null);
  assert.equal(f.audits.length, 1);
});

test("Microsoft 365 attempts fail closed on key rotation and on actor changes before commit", async (t) => {
  const f = fixture(t);
  const binding = {
    ...scope,
    provider: "microsoft_365",
    clientId: "11111111-2222-3333-4444-555555555555",
    directoryId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    accountId: "12345678-1234-1234-1234-123456789abc",
  };
  f.target.scope = binding;
  const attempt = { ...state, scope: binding };
  await mailboxOAuthAttempts(f).issue(attempt);
  const rotated = mailboxOAuthAttempts({
    ...f,
    secrets: {
      resolveHmac: async () => Buffer.alloc(32, 42).toString("base64url"),
    },
  });
  assert.equal(await rotated.consume(binding, state.stateDigest), null);
  const changed = mailboxOAuthAttempts({
    ...f,
    secrets: {
      resolveHmac: async () => {
        f.actor.version = "4";
        return key;
      },
    },
  });
  assert.equal(await changed.consume(binding, state.stateDigest), null);
  assert.equal(f.reads.length, 1);
  assert.equal(f.audits.length, 1);
  f.actor.version = "3";
  assert.deepEqual(
    await mailboxOAuthAttempts(f).consume(binding, state.stateDigest),
    attempt,
  );
});

const grant = mailboxGrant(issuedAt);
const error = { message: "Mailbox grant is unavailable" };
function grantFixture(t) {
  const options = fixture(t);
  options.resolveTarget = async () => options.target;
  const store = () => mailboxOAuthGrants(options);
  return { options, store, persisted: options.writes, ...options };
}
test("grant scope exposes only immutable validated binding fields", () => {
  const input = { ...scope, clientSecret: "synthetic" };
  const { scope: view, mail } = mailboxOAuthConfiguration(input);
  assert.ok(Object.isFrozen(mail));
  assert.deepEqual(view, scope);
  assert.ok(Object.isFrozen(view));
  const password = { ...scope, provider: "password" };
  assert.throws(() => mailboxOAuthConfiguration(password));
});

test("only the original scope and exact generation can unseal a durable grant", async (t) => {
  const { store, options, persisted, lookups, actor } = grantFixture(t);
  await store().saveGrant(scope, grant);
  const stored = persisted[0];
  const expected = { grantId: stored[4], generation: 1 };
  const target = options.target;
  const load = (version = expected) =>
    store().loadGrant(options.target.scope, version);
  for (const change of [
    { teamId: "52" },
    { configurationRevision: "revision-2" },
    { membershipRevision: 8 },
    { instanceId: scope.tenantId },
    ...Object.keys(scope)
      .filter((k) => !["tenantId", "actorId", "provider"].includes(k))
      .map((field) => ({
        scope: { ...scope, [field]: scope[field] + "1" },
      })),
  ]) {
    options.target = { ...target, ...change };
    await assert.rejects(load(), error);
  }
  options.target = target;
  actor.version = "4";
  await assert.rejects(load(), error);
  actor.version = "3";
  await assert.rejects(load({ ...expected, generation: 2 }), error);
  await assert.rejects(load({ ...expected, grantId: scope.actorId }), error);
  const ciphertext = stored[6];
  stored[6] = ciphertext.slice(0, -7) + "broken!";
  await assert.rejects(load(), error);
  stored[6] = ciphertext;
  stored[7] = new Date(grant.expiresAt + 1);
  await assert.rejects(load(), error);
  stored[7] = new Date(grant.expiresAt);
  const result = await load();
  const { refreshToken } = grant;
  assert.deepEqual(result, { ...expected, scope, refreshToken });
  assert.notEqual(result.scope, scope);
  const reference = `secret://tenants/${scope.tenantId}/mailbox-oauth/grants`;
  for (const args of lookups)
    assert.deepEqual(args, [
      reference,
      { kind: "exact", expectedReference: reference },
    ]);
  assert.ok(lookups.length > 0);
  assertRedacted([...persisted, ...options.audits], key, scope, grant);
});

test("authorization is rechecked around external I/O and errors never propagate secret material", async (t) => {
  const { options, store, actor, persisted, lookups } = grantFixture(t);
  const principal = options.principal;
  const save = () => store().saveGrant(scope, grant);
  for (const change of [
    { role: "agent" },
    { tenantId: scope.actorId },
    { userId: scope.tenantId },
    { authenticationMethods: [] },
    { authenticatedAt: 1 },
  ]) {
    options.principal = { ...principal, ...change };
    await assert.rejects(save(), error);
  }
  assert.equal(lookups.length, 0);
  options.principal = principal;
  const original = options.resolveTarget;
  options.resolveTarget = async () => null;
  await assert.rejects(save(), error);
  options.resolveTarget = async () => {
    actor.version = "4";
    return options.target;
  };
  await assert.rejects(save(), error);
  options.resolveTarget = original;
  actor.version = "3";
  await assert.rejects(
    store().saveGrant(scope, { ...grant, accessToken: "" }),
    error,
  );
  options.secrets.resolveHmac = async () => key + "=";
  await assert.rejects(save(), error);
  options.secrets.resolveHmac = async () => {
    throw new Error(grant.refreshToken);
  };
  await assert.rejects(save(), error);
  assert.deepEqual(persisted, []);
});

test("an Entra grant binds to its verified directory and account, including after secret rotation", async (t) => {
  const { options, store, persisted } = grantFixture(t);
  const microsoft = {
    ...scope,
    provider: "microsoft_365",
    directoryId: "40000000-0000-4000-8000-000000000001",
    accountId: "50000000-0000-4000-8000-000000000001",
    clientId: "60000000-0000-4000-8000-000000000001",
  };
  options.target = { ...options.target, scope: microsoft };
  await store().saveGrant(microsoft, grant);
  const version = { grantId: persisted[0][4], generation: 1 };
  const other = { ...microsoft, accountId: microsoft.directoryId };
  options.target = { ...options.target, scope: other };
  await assert.rejects(store().loadGrant(other, version), error);
  options.target = { ...options.target, scope: microsoft };
  assert.equal(
    (await store().loadGrant(microsoft, version)).refreshToken,
    grant.refreshToken,
  );
  options.secrets.resolveHmac = async () =>
    Buffer.alloc(32, 44).toString("base64url");
  await assert.rejects(store().loadGrant(microsoft, version), error);
});

test("service lookup requires fresh matching proof and cannot perform operator changes", async (t) => {
  const { options, store, persisted } = grantFixture(t);
  await store().saveGrant(scope, grant);
  delete options.principal;
  const service = store();
  const proof = { target: options.target, expiresAt: issuedAt + 60000 };
  const access = (change) =>
    service.resolveAccess(async () => ({ ...proof, ...change }));
  assert.equal(await access({ expiresAt: issuedAt }), null);
  assert.equal(
    await access({ target: { ...options.target, teamId: "2" } }),
    null,
  );
  assert.deepEqual(await access(), {
    status: "active",
    accessToken: grant.accessToken,
    expiresAt: grant.expiresAt,
  });
  await assert.rejects(service.saveGrant(scope, grant), error);
  await assert.rejects(
    service.disconnect(scope, { grantId: persisted[0][4], generation: 1 }),
    error,
  );
  t.mock.timers.setTime(grant.expiresAt);
  assert.deepEqual(await access({ expiresAt: grant.expiresAt + 1 }), {
    status: "refresh_required",
  });
});

test("audit contention cannot release tokens past retention or claim expiry", async (t) => {
  const { options, store, persisted } = grantFixture(t);
  await store().saveGrant(scope, grant);
  const version = { grantId: persisted[0][4], generation: 1 };
  options.retentionMs = 1000;
  options.auditDelay = 1000;
  assert.equal(await store().loadGrant(scope, version), null);
  const proof = { target: options.target, expiresAt: issuedAt + 90000 };
  options.retentionMs = 2000;
  assert.equal(await store().resolveAccess(async () => proof), null);
  options.retentionMs = 86400000;
  options.auditDelay = 59999;
  options.commitDelay = 1;
  assert.equal(await store().loadGrant(scope, version), null);
  assert.equal(options.audits.length, 4);
});

test("slot snapshot exposes only the exact grant and membership pins and fresh retention", async (t) => {
  const { target } = grantFixture(t);
  const row = {
    connection_operation_days: 19,
    membership_id: membershipId,
    membership_version: "9007199254740993",
    grant_id: null,
    generation: null,
    slot_version: slotVersion,
    sealed_grant: "private",
  };
  const read = (change) =>
    mailboxOAuthSlot(
      {
        async rows(tenant, _sql, params) {
          assert.equal(tenant, scope.tenantId);
          assert.deepEqual(params, [
            tenant,
            instanceId,
            scope.mailboxId,
            scope.actorId,
          ]);
          return change === null ? [] : [{ ...row, ...change }];
        },
      },
      target,
    );
  const empty = {
    retentionDays: 19,
    membershipId,
    membershipVersion: row.membership_version,
    slotVersion,
    replaces: null,
  };
  assert.deepEqual(await read(), empty);
  assert.deepEqual(await read({ grant_id: instanceId, generation: 8 }), {
    ...empty,
    replaces: { grantId: instanceId, generation: 8 },
  });
  for (const invalid of [
    null,
    { connection_operation_days: null },
    { connection_operation_days: 3651 },
    { membership_id: "" },
    { membership_version: 1 },
    { membership_version: "0" },
    { slot_version: null },
    { grant_id: instanceId },
    { generation: 1 },
    { grant_id: instanceId, generation: 0 },
  ])
    await assert.rejects(read(invalid), error);
});

for (const provider of ["google_workspace", "microsoft_365"]) {
  test(
    provider +
      " refuses stale or missing redirect pins even when the native revision is unchanged",
    async (t) => {
      const { options, persisted, actor, store } = grantFixture(t);
      const binding =
        provider === "google_workspace"
          ? scope
          : {
              ...scope,
              provider,
              directoryId: instanceId,
              accountId: membershipId,
              clientId: slotVersion,
            };
      options.target = { ...options.target, scope: binding };
      for (const pins of [
        { slotVersion: instanceId },
        { membershipId: undefined },
        { membershipVersion: undefined },
        { slotVersion: undefined },
        { membershipId: instanceId },
        { membershipVersion: "2" },
      ]) {
        await assert.rejects(
          mailboxOAuthGrants({ ...options, ...pins }).saveGrant(binding, grant),
          error,
        );
      }
      const stale = store();
      actor.role = "agent";
      await assert.rejects(stale.saveGrant(binding, grant), error);
      actor.role = "tenant_owner";
      actor.version = "4";
      options.membershipVersion = "4";
      await assert.rejects(stale.saveGrant(binding, grant), error);
      const oldSlot = store();
      options.currentVersion = instanceId;
      options.slotVersion = instanceId;
      await assert.rejects(oldSlot.saveGrant(binding, grant), error);
      assert.deepEqual(persisted, []);
      assert.deepEqual(options.audits, []);
      await store().saveGrant(binding, grant);
      assert.equal(persisted.length, 1);
    },
  );
}
