import assert from "node:assert/strict";
import test from "node:test";
import { ChannelCapabilitiesSchema } from "../packages/core/dist/messaging-contract.js";
import {
  messagingProviderDescriptor,
  providerCapabilities,
} from "../packages/core/dist/messaging-providers.js";
import {
  stageMessagingConnection as stage,
  reserveMessagingConnection as reserve,
} from "../services/control-api/dist/messaging-provisioning.js";
import {
  SlackOAuthV2,
  SLACK_CHANNEL_CAPABILITIES,
} from "../services/connector-worker/dist/packages/connectors/src/slack/index.js";
import { stageMessagingCredentials } from "../services/control-api/dist/messaging-credentials.js";
import { TELEGRAM_CHANNEL_CAPABILITIES } from "../services/connector-worker/dist/packages/connectors/src/telegram/index.js";
import { INSTAGRAM_CHANNEL_CAPABILITIES } from "../services/connector-worker/dist/packages/connectors/src/instagram/index.js";
import { MESSENGER_CHANNEL_CAPABILITIES } from "../services/connector-worker/dist/packages/connectors/src/messenger/index.js";
import { TIKTOK_CHANNEL_CAPABILITIES } from "../services/connector-worker/dist/packages/connectors/src/tiktok/index.js";

const now = 1_800_000_000;
const owner = {
  tenantId: "10000000-0000-4000-8000-000000000001",
  userId: "20000000-0000-4000-8000-000000000002",
  email: "owner@example.invalid",
  subject: "synthetic-operator",
  role: "tenant_owner",
  authenticatedAt: now,
  authenticationMethods: ["mfa"],
};
const body = { provider: "slack", name: "Synthetic setup" };
const claim = {
  provider: "slack",
  connectionId: "30000000-0000-4000-8000-000000000003",
  expectedVersion: 1,
};
const status = (code) => (error) => error.getStatus?.() === code;

test("only complete server snapshots are shared with the actual adapters", () => {
  for (const [provider, expected] of Object.entries({
    slack: SLACK_CHANNEL_CAPABILITIES,
    telegram: TELEGRAM_CHANNEL_CAPABILITIES,
    instagram: INSTAGRAM_CHANNEL_CAPABILITIES,
    messenger: MESSENGER_CHANNEL_CAPABILITIES,
    tiktok: TIKTOK_CHANNEL_CAPABILITIES,
  })) {
    const descriptor = messagingProviderDescriptor({ provider });
    assert.equal(descriptor.channelType, provider.toUpperCase());
    assert.deepEqual(descriptor.capabilities, expected);
    assert.deepEqual(ChannelCapabilitiesSchema.parse(expected), expected);
    assert.throws(() => {
      descriptor.capabilities.authModes.length = 0;
    });
  }
  assert.deepEqual(providerCapabilities.slack.authModes, ["OAUTH2"]);
  assert.deepEqual(providerCapabilities.telegram.authModes, ["BOT_TOKEN"]);
  for (const channelType of ["SMS", "VOICE", "CHAT", "SOCIAL", "WHATSAPP"]) {
    const descriptor = messagingProviderDescriptor({
      provider: "custom_http",
      channelType,
    });
    assert.equal(descriptor.channelType, channelType);
    assert.deepEqual(descriptor.capabilities.authModes, ["CUSTOM_HTTP"]);
    assert.equal(Object.values(descriptor.capabilities).includes(true), false);
  }
});

test("reject scope overrides, unknown or legacy providers and malformed IDs before SQL", async () => {
  const invalid = [
    ...["waha", "meta", "Slack", "constructor", "__proto__", "custom_http"].map(
      (provider) => ({ provider }),
    ),
    { channelType: "CHAT" },
    { provider: "custom_http", channelType: "SLACK" },
    { capabilities: {} },
    { configuration: {} },
    { secretReference: "secret://foreign" },
    { tenantId: owner.tenantId },
    { actorId: owner.userId },
    { permissions: ["connection:write"] },
    { providerConnectionId: "spoof" },
    { providerAdapterId: claim.connectionId },
  ];
  const invalidStage = (change) =>
    stage({}, owner, "test", { ...body, ...change });
  const invalidClaim = (change) =>
    reserve({}, owner, "test", { ...claim, ...change });
  for (const change of invalid) {
    await assert.rejects(invalidStage(change), status(400));
    await assert.rejects(invalidClaim(change), status(400));
  }
  await assert.rejects(
    invalidStage({ connectionId: claim.connectionId }),
    status(400),
  );
  for (const name of [" ", "secret://foreign", "x\n"])
    await assert.rejects(invalidStage({ name }), status(400));
  await assert.rejects(invalidClaim({ connectionId: "bad" }), status(400));
  await assert.rejects(invalidClaim({ name: "x" }), status(400));
  for (const expectedVersion of [0, 1.1, "1", Number.MAX_SAFE_INTEGER])
    await assert.rejects(invalidClaim({ expectedVersion }), status(400));
});

function fixture(t, current = owner.role, membership = "membership") {
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const writes = [];
  const authorization = [];
  const catalog = {
    channel_id: "channel",
    channel_version: "1",
    adapter_id: "adapter",
    adapter_version: "1",
  };
  const db = {
    async withTenant(tenant, work) {
      assert.equal(tenant, owner.tenantId);
      return work({
        async query(sql, args) {
          if (sql.includes("lock_current_operator_principal")) {
            const { userId, subject, email, role } = owner;
            assert.doesNotMatch(sql, /tenant_memberships/u);
            assert.deepEqual(args, [userId, subject, email, role]);
            authorization.push("lock");
            return { rows: [{ role: current }] };
          }
          if (sql.includes("FROM tenant_memberships")) {
            assert.deepEqual(args, [tenant, owner.userId, owner.role]);
            authorization.push("membership");
            return { rows: membership ? [{ id: membership }] : [] };
          }
          if (sql.includes("privileged_reauth_minutes"))
            return { rows: [{ privileged_reauth_minutes: 5 }] };
          if (sql.includes("FOR SHARE OF t,a")) return { rows: [catalog] };
          if (/INSERT INTO|UPDATE messaging|FOR UPDATE/u.test(sql))
            writes.push({ sql, args });
          if (sql.includes("FOR UPDATE")) return { rowCount: 1 };
          if (sql.includes("RETURNING version"))
            return { rows: [{ version: sql.includes("INSERT") ? "1" : "2" }] };
          return { rows: [] };
        },
      });
    },
  };
  return { db, writes, authorization };
}

test("both operations enforce the live role and recent authoritative MFA", async (t) => {
  const { db, writes } = fixture(t);
  for (const actor of [
    null,
    ...["supervisor", "agent", "auditor", "platform_owner"].map((role) => ({
      ...owner,
      role,
    })),
    { ...owner, authenticatedAt: now - 301 },
    { ...owner, authenticationMethods: ["pwd"] },
    { ...owner, authenticatedAt: undefined },
  ]) {
    await assert.rejects(stage(db, actor, "test", body), status(403));
    await assert.rejects(reserve(db, actor, "test", claim), status(403));
  }
  assert.deepEqual(writes, []);
});

test("membership changed since sign-in", async (t) => {
  const { db, writes, authorization } = fixture(t, "agent");
  await assert.rejects(stage(db, owner, "test", body), status(403));
  await assert.rejects(reserve(db, owner, "test", claim), status(403));
  assert.deepEqual(authorization, ["lock", "lock"]);
  assert.deepEqual(writes, []);
});

test("stage and reserve require a membership read after locking the principal", async (t) => {
  const { db, writes, authorization } = fixture(t, owner.role, null);
  await assert.rejects(stage(db, owner, "test", body), status(403));
  await assert.rejects(reserve(db, owner, "test", claim), status(403));
  assert.deepEqual(authorization, ["lock", "membership", "lock", "membership"]);
  assert.deepEqual(writes, []);
});

test("the setup context starts the Slack installer without a credential or activation", async (t) => {
  const { db, writes } = fixture(t);
  const staged = await stage(db, owner, "test", body);
  const context = await reserve(db, owner, "test", {
    ...claim,
    connectionId: staged.connectionId,
    expectedVersion: staged.version,
  });
  const { actorId, tenantId, connectionId } = context;
  const [insert, lock, update] = writes.filter(({ sql }) =>
    sql.includes("messaging_connections"),
  );
  assert.deepEqual(lock.args, [...insert.args.slice(0, 5), staged.version]);
  assert.deepEqual(update.args, [tenantId, connectionId]);
  assert.deepEqual(context, {
    ...staged,
    version: 2,
    actorId: owner.userId,
    tenantId: owner.tenantId,
  });
  const issued = [];
  const installer = new SlackOAuthV2(
    {
      appId: "A12345",
      clientId: "12345.6789",
      clientSecretReference: "secret://platform/slack/oauth",
      redirectUri: "https://portal.example/oauth/slack/callback",
    },
    { now: () => now * 1000, issue: async (attempt) => issued.push(attempt) },
  );
  await installer.start({ actorId, tenantId, connectionId, previous: null });
  assert.equal(issued.length, 1);
  assert.equal(issued[0].connectionId, staged.connectionId);
  assert.equal(issued[0].actorId, owner.userId);
  assert.equal(issued[0].tenantId, owner.tenantId);
  assert.doesNotMatch(
    JSON.stringify(context),
    /secret|configuration|capability|Synthetic/iu,
  );
});

test("only committed reservation metadata reaches SQL, each field gets its own sidecar write", async (t) => {
  const { db, writes } = fixture(t);
  const custom = { ...claim, provider: "custom_http", channelType: "SMS" };
  const receipt = await reserve(db, owner, "test", custom);
  const binding = writes.find(({ sql }) => sql.includes("FOR UPDATE")).args[4];
  const reservation = { ...custom, expectedVersion: receipt.version };
  const id = "40000000-0000-4000-8000-000000000001";
  const deadline = new Date((now + 60) * 1000);
  const ids = [1, 2, 3].map((n) => `50000000-0000-4000-8000-00000000000${n}`);
  const values = {
    primary: { value: "synthetic-token-for-testing" },
    username: { value: "synthetic-username-for-testing" },
    webhook: { hmacKey: "synthetic-signing-key" },
  };
  const sqlArgs = [],
    stored = [];
  let commits = 0;
  const database = {
    async withTenant(tenant, operation) {
      const result = await db.withTenant(tenant, (client) =>
        operation({
          async query(sql, args) {
            sqlArgs.push(args);
            if (sql.includes("INSERT INTO messaging_credential_stages")) {
              assert.deepEqual(args, [
                tenant,
                custom.connectionId,
                receipt.version,
                custom.provider,
                binding,
                Object.keys(values),
              ]);
              return { rows: [{ id }] };
            }
            if (sql.includes("FROM messaging_credential_stages"))
              return {
                rows: [
                  {
                    id,
                    tenant_id: tenant,
                    connection_id: custom.connectionId,
                    provider: custom.provider,
                    credential_ids: ids,
                    write_before: deadline,
                    fields: Object.keys(values),
                  },
                ],
              };
            if (sql.includes("UPDATE messaging_credential_stages")) {
              assert.deepEqual(args, [id, "READY"]);
              return { rowCount: 1 };
            }
            if (sql.includes("SELECT 1 WHERE NOT EXISTS"))
              return { rowCount: 1 };
            return client.query(sql, args);
          },
        }),
      );
      commits++;
      return result;
    },
  };
  const writer = {
    async storeMessagingCredential(ref, value, writeBefore) {
      stored.push({ commits, ref, value, writeBefore });
    },
  };
  assert.deepEqual(
    await stageMessagingCredentials(
      database,
      writer,
      owner,
      "test",
      reservation,
      values,
    ),
    { stageId: id, version: receipt.version },
  );
  assert.equal(commits, 2);
  assert.deepEqual(
    stored,
    Object.values(values).map((value, i) => ({
      commits: 1,
      writeBefore: deadline,
      ref: `secret://${owner.tenantId}/connections/${custom.connectionId}/custom_http/${ids[i]}`,
      value,
    })),
  );
  assert.doesNotMatch(
    JSON.stringify(sqlArgs),
    /synthetic-token|synthetic-username|synthetic-signing|secret:\/\//u,
  );
});
