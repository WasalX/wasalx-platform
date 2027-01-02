import assert from "node:assert/strict";
import test from "node:test";
import { bindSlackOAuthAttempts as bind } from "../services/control-api/dist/messaging-oauth-attempts.js";
import { RequestMethod } from "../services/control-api/node_modules/@nestjs/common/index.js";
import { Reflector } from "../services/control-api/node_modules/@nestjs/core/index.js";
import { MessagingStageController } from "../services/control-api/dist/messaging-stage.controller.js";
import { PermissionGuard } from "../services/control-api/dist/permission.guard.js";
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
import { TELEGRAM_CHANNEL_CAPABILITIES } from "../services/connector-worker/dist/packages/connectors/src/telegram/index.js";
import { INSTAGRAM_CHANNEL_CAPABILITIES } from "../services/connector-worker/dist/packages/connectors/src/instagram/index.js";
import { MESSENGER_CHANNEL_CAPABILITIES } from "../services/connector-worker/dist/packages/connectors/src/messenger/index.js";
import { TIKTOK_CHANNEL_CAPABILITIES } from "../services/connector-worker/dist/packages/connectors/src/tiktok/index.js";
import {
  createXAdapter,
  xChannelCapabilities,
} from "../services/connector-worker/dist/packages/connectors/src/x/index.js";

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

test("X setup grants nothing and only the validated adapter projects account access", () => {
  const { channelType, capabilities: setup } = messagingProviderDescriptor({
    provider: "x",
  });
  assert.equal(channelType, "X");
  assert.deepEqual(ChannelCapabilitiesSchema.parse(setup), setup);
  assert.deepEqual(setup.authModes, ["OAUTH2"]);
  assert.equal(setup.choices, "NONE");
  assert.equal(Object.values(setup).includes(true), false);
  assert.ok(Object.isFrozen(setup) && Object.isFrozen(setup.authModes));

  const binding = {
    tenantId: owner.tenantId,
    connectionId: claim.connectionId,
    accountId: "10",
    signing: { kind: "oauth2", secret: "synthetic fixture" },
  };
  const restricted = {
    mode: "approved",
    meteredApproved: true,
    subscriptionVerified: true,
    scopes: ["tweet.read", "users.read"],
  };
  const approved = {
    ...restricted,
    scopes: [
      ...restricted.scopes,
      "dm.read",
      "dm.write",
      "tweet.write",
      "media",
    ],
  };
  const posts = { publicComments: true, publicCommentReplies: true };
  for (const [access, grants] of [
    [restricted, { publicComments: true }],
    [approved, { direct: true, media: true, ...posts }],
    [
      { ...approved, subscribedEventTypes: ["dm.received"] },
      { direct: true, media: true },
    ],
    [
      { ...approved, subscribedEventTypes: ["post.mention.create"] },
      { media: true, ...posts },
    ],
    [
      { ...approved, subscribedEventTypes: ["post.reply.create"] },
      { media: true, ...posts },
    ],
    [
      { mode: "simulation" },
      { media: true, direct: true, publicComments: true },
    ],
  ]) {
    const input = { ...binding, access };
    const actual = createXAdapter(input).capabilities;
    assert.deepEqual(actual, { ...setup, text: true, ...grants });
    assert.deepEqual(actual, xChannelCapabilities(input));
    assert.ok(Object.isFrozen(actual) && Object.isFrozen(actual.authModes));
  }
  for (const access of [
    { ...approved, meteredApproved: false },
    { ...approved, subscriptionVerified: false },
    { ...restricted, subscribedEventTypes: ["dm.received"] },
    { mode: "simulation", scopes: approved.scopes },
  ]) {
    assert.throws(() => xChannelCapabilities({ ...binding, access }), {
      code: "X_ACCESS_DENIED",
    });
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
    ...[
      { channelType: "X" },
      { scopes: ["dm.read", "dm.write"] },
      { subscribedEventTypes: ["dm.received"] },
      { access: { mode: "simulation" } },
      { meteredApproved: true },
      { subscriptionVerified: true },
      { capabilities: { direct: true } },
      { capabilitySnapshot: { text: true } },
    ].map((override) => ({ provider: "x", ...override })),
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
  const live = { current, membership, revision: null };
  let stored;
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
            return { rows: [{ role: live.current }] };
          }
          if (sql.includes("FROM tenant_memberships")) {
            assert.deepEqual(args, [tenant, owner.userId, owner.role]);
            authorization.push("membership");
            return { rows: live.membership ? [{ id: live.membership }] : [] };
          }
          if (sql.includes("privileged_reauth_minutes"))
            return { rows: [{ privileged_reauth_minutes: 5 }] };
          if (sql.includes("FOR SHARE OF t,a")) return { rows: [catalog] };
          if (/INSERT INTO|UPDATE messaging|FOR UPDATE/u.test(sql))
            writes.push({ sql, args });
          if (sql.includes("SELECT active_revision_id"))
            return { rows: [{ active_revision_id: live.revision }] };
          if (sql.includes("UNION ALL")) return { rowCount: 0 };
          if (sql.includes("AS installation"))
            return { rows: [{ installation: live.previous }] };
          if (sql.includes("INSERT INTO messaging_oauth_attempts")) {
            stored = args;
            return { rowCount: 1 };
          }
          if (sql.includes("UPDATE messaging_oauth_attempts")) {
            assert.equal(args[5], null);
            if (
              !stored ||
              !args.slice(0, 5).every((value, i) => stored[i] === value)
            )
              return { rows: [] };
            const expires_at = stored[5];
            stored = undefined;
            return { rows: [{ expires_at }] };
          }
          if (sql.includes("FOR UPDATE")) return { rowCount: 1 };
          if (sql.includes("RETURNING version"))
            return { rows: [{ version: sql.includes("INSERT") ? "1" : "2" }] };
          return { rows: [] };
        },
      });
    },
  };
  return { db, writes, authorization, live };
}

test("POST stage requires an authenticated tenant writer", () => {
  const reflector = new Reflector();
  const permissions = new PermissionGuard(reflector);
  const handler = MessagingStageController.prototype.stage;
  const targets = [handler, MessagingStageController];
  assert.equal(
    Reflect.getMetadata("path", MessagingStageController),
    "v1/messaging/connections",
  );
  assert.equal(Reflect.getMetadata("path", handler), "stage");
  assert.equal(Reflect.getMetadata("method", handler), RequestMethod.POST);
  assert.equal(
    reflector.getAllAndOverride("wasalx:public", targets),
    undefined,
  );
  assert.equal(
    reflector.getAllAndOverride("wasalx:api-key-scope", targets),
    undefined,
  );
  assert.equal(
    reflector.getAllAndOverride("wasalx:permission", targets),
    "connection:write",
  );
  const allowed = (principal) =>
    permissions.canActivate({
      getClass: () => MessagingStageController,
      getHandler: () => handler,
      switchToHttp: () => ({ getRequest: () => ({ principal }) }),
    });
  for (const role of ["tenant_owner", "tenant_admin"])
    assert.equal(allowed({ ...owner, role }), true);
  assert.throws(() => allowed(undefined), status(403));
  for (const role of ["supervisor", "agent", "auditor"])
    assert.throws(() => allowed({ ...owner, role }), status(403));
});

test("the stage route returns only the new ID and version and audits the authenticated request", async (t) => {
  const { db, writes } = fixture(t);
  const controller = new MessagingStageController(db);
  const request = { principal: owner, id: "test-stage", query: {} };
  const receipt = await controller.stage(request, body);
  const insert = writes.find(({ sql }) =>
    sql.includes("INSERT INTO messaging_connections"),
  );
  const connectionId = insert.args[1];
  assert.equal(insert.args[0], owner.tenantId);
  assert.equal(insert.args[5], body.name);
  assert.deepEqual(receipt, { connectionId, version: 1 });
  assert.deepEqual(
    writes
      .filter(({ sql }) => sql.includes("audit_events"))
      .map(({ args }) => args),
    [
      [
        owner.tenantId,
        owner.userId,
        "messaging.connection.staged",
        "messaging_connection",
        connectionId,
        null,
        {
          ...receipt,
          provider: "slack",
          channelType: "SLACK",
          state: "PROVISIONING",
        },
        request.id,
      ],
    ],
  );
});

test("stage rejects caller authority, stale authentication and missing MFA before writing", async (t) => {
  const { db, writes } = fixture(t);
  const controller = new MessagingStageController(db);
  const request = { principal: owner, id: "test-stage", query: {} };
  for (const change of [
    { tenantId: owner.tenantId },
    { actorId: owner.userId },
    { connectionId: claim.connectionId },
    { secretReference: "secret://foreign" },
    { capabilities: {} },
    { expectedVersion: 1 },
    { permissions: ["connection:write"] },
    { extra: true },
  ])
    await assert.rejects(
      controller.stage(request, { ...body, ...change }),
      status(400),
    );
  await assert.rejects(
    controller.stage({ ...request, query: { tenantId: "other" } }, body),
    status(400),
  );
  for (const change of [
    { role: "agent" },
    { authenticatedAt: now - 301 },
    { authenticationMethods: [] },
  ])
    await assert.rejects(
      controller.stage(
        { ...request, principal: { ...owner, ...change } },
        body,
      ),
      status(403),
    );
  assert.deepEqual(writes, []);
});

test("X staging writes only the setup snapshot and reserves an unactivated connection", async (t) => {
  const { db, writes } = fixture(t);
  const staged = await stage(db, owner, "test", { ...body, provider: "x" });
  const context = await reserve(db, owner, "test", {
    provider: "x",
    connectionId: staged.connectionId,
    expectedVersion: staged.version,
  });
  const catalog = writes.find(({ sql }) =>
    sql.includes("INSERT INTO messaging_provider_adapters"),
  );
  assert.deepEqual(catalog.args, [
    owner.tenantId,
    "X",
    "x",
    providerCapabilities.x,
  ]);
  assert.deepEqual(context, {
    provider: "x",
    channelType: "X",
    connectionId: staged.connectionId,
    actorId: owner.userId,
    tenantId: owner.tenantId,
    state: "PROVISIONING",
    version: 2,
  });
});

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
  await assert.rejects(
    new MessagingStageController(db).stage(
      { principal: owner, id: "test-stage", query: {} },
      body,
    ),
    status(403),
  );
  await assert.rejects(stage(db, owner, "test", body), status(403));
  await assert.rejects(reserve(db, owner, "test", claim), status(403));
  assert.deepEqual(authorization, ["lock", "lock", "lock"]);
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

const target = { connectionId: claim.connectionId, expectedVersion: 2 };
const app = {
  appId: "A12345",
  clientId: "12345.6789",
  clientSecretReference: "secret://platform/slack/oauth",
  redirectUri: "https://portal.example/oauth/slack/callback",
};

test("SlackOAuthV2 consumes the durable tag before attempting a single exchange", async (t) => {
  const { db, writes } = fixture(t);
  const start = await bind(db, owner, "begin", target);
  const { authorizationUrl } = await new SlackOAuthV2(app, start).start(
    start.context,
  );
  const state = new URL(authorizationUrl).searchParams.get("state");
  const callback = new URLSearchParams({ state, code: "synthetic-code" });
  const exchangeAfterConsume = [];
  const finish = await bind(db, owner, "callback", target);
  const installer = new SlackOAuthV2(app, {
    ...finish,
    resolveDns: async () => [{ address: "1.1.1.1", family: 4 }],
    secrets: {
      async resolveHmac() {
        exchangeAfterConsume.push(
          writes.some(({ args }) => args.includes("messaging.oauth.consumed")),
        );
        throw new Error("synthetic-no-network");
      },
    },
  });
  for (const code of ["SLACK_OAUTH_EXCHANGE", "SLACK_OAUTH_STATE"])
    await assert.rejects(installer.complete(finish.context, callback), {
      code,
    });
  assert.deepEqual(exchangeAfterConsume, [true]);
  const stored = writes.find(({ sql }) =>
    sql.includes("INSERT INTO messaging_oauth_attempts"),
  ).args;
  assert.match(stored[4], /^[a-f0-9]{64}$/u);
  for (const value of [
    state,
    "synthetic-code",
    app.redirectUri,
    app.clientSecretReference,
    owner.email,
  ])
    assert.ok(!JSON.stringify(writes).includes(value));
});

test("OAuth rejects stale authorization, membership, context and invalid windows on both legs", async (t) => {
  const { db, live, writes } = fixture(t);
  for (const extra of [
    { tenantId: owner.tenantId },
    { previous: null },
    { provider: "slack" },
  ])
    await assert.rejects(
      bind(db, owner, "test", { ...target, ...extra }),
      status(400),
    );
  await assert.rejects(
    bind(db, { ...owner, role: "agent" }, "test", target),
    status(403),
  );
  live.revision = owner.tenantId;
  live.previous = { appId: app.appId, teamId: "T123", botUserId: "U123" };
  const bound = await bind(db, owner, "test", target);
  const attempt = { ...bound.context, stateHash: "a".repeat(64) };
  const expiresAt = now * 1000 + 600000;
  const denied = async (code, change = {}) => {
    await assert.rejects(
      bound.issue({ ...attempt, ...change, expiresAt }),
      status(code),
    );
    await assert.rejects(
      bound.consume({ ...attempt, ...change }),
      status(code),
    );
  };
  for (const change of [
    { previous: null },
    { actorId: owner.tenantId },
    { tenantId: owner.userId },
    { connectionId: owner.userId },
  ])
    await denied(409, change);
  for (const expiry of [now * 1000, expiresAt + 1, NaN, "invalid", undefined])
    await assert.rejects(
      bound.issue({ ...attempt, expiresAt: expiry }),
      status(409),
    );
  assert.equal(
    await bound.consume({ ...attempt, stateHash: "raw-state" }),
    null,
  );
  live.current = "agent";
  await denied(403);
  live.current = owner.role;
  live.membership = "replacement";
  await denied(409);
  live.membership = "membership";
  live.revision = owner.userId;
  await denied(409);
  live.revision = owner.tenantId;
  t.mock.timers.tick(301000);
  await denied(403);
  assert.ok(
    !writes.some(({ sql }) => sql.includes("messaging_oauth_attempts")),
  );
});
