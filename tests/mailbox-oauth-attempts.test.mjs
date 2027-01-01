import assert from "node:assert/strict";
import test from "node:test";
import { mailboxOAuthAttempts } from "../services/control-api/dist/mailbox-oauth-attempts.js";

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
    actor: {
      instance_id: instanceId,
      native_user_id: "123",
      revision: "7",
      membership_id: "member",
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
        return work({
          query: async (sql, values) => {
            if (sql.includes("lock_current_operator_principal"))
              return { rows: [{ current_role: "tenant_owner" }] };
            if (sql.includes("privileged_reauth_minutes"))
              return { rows: [{ privileged_reauth_minutes: 5 }] };
            if (sql.includes("native_membership_projections"))
              return { rows: [{ ...f.actor }] };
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
