import assert from "node:assert/strict";
import test from "node:test";
import { messagingProviderDescriptor } from "../packages/core/dist/messaging-providers.js";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import {
  admitEmailArticle,
  createEmailAdapter,
  emailArticleId,
} from "../services/connector-worker/dist/packages/connectors/src/email/index.js";

const at = "2026-12-31T23:59:58.123456Z";
const now = Date.parse("2027-01-01T00:00:00Z");
const tenantId = "10000000-0000-4000-8000-000000000001";
const instanceId = "20000000-0000-4000-8000-000000000002";
const connectionId = "30000000-0000-4000-8000-000000000003";
const revisionId = "50000000-0000-4000-8000-000000000005";
const connectionVersion = "9007199254740993";
const other = "40000000-0000-4000-8000-000000000004";
const conversationId = "native:case:42";
const ref = { ticketId: "42", articleId: "98" };
const mailboxEmail = "desk@example.invalid";
const customer = "customer@example.invalid";
const body = "Hello\nمرحباً، كيف أساعدك؟ 👋";
const binding = {
  tenantId,
  instanceId,
  connectionId,
  revisionId,
  connectionVersion,
  conversationId,
  mailboxId: "17",
  mailboxEmail,
  teamId: "5",
  requesterId: "77",
  requesterEmail: customer,
  ...ref,
};
const admission = {
  ticketId: ref.ticketId,
  connectionId,
  revisionId,
  connectionVersion,
  mailboxId: binding.mailboxId,
  teamId: binding.teamId,
};
const claims = {
  tenantId,
  instanceId,
  subject: instanceId,
  expiresAt: now / 1000 + 60,
  groupIds: [],
  groupAdmin: false,
};
const native = {
  tenantId,
  instanceId,
  connectionId,
  revisionId,
  connectionVersion,
  conversationId,
  instanceState: "WORKING",
  connectionState: "WORKING",
  handoffState: "OPEN",
  teamActive: true,
  mailbox: { id: "17", active: true, email: mailboxEmail, team_id: "5" },
  ticket: {
    id: "42",
    channel: "email",
    team_id: "5",
    closed: false,
    customer_id: "77",
    customer_email: customer,
  },
  article: {
    id: "98",
    ticket_id: "42",
    type: "email",
    internal: false,
    sender: "Customer",
    from: "Customer@EXAMPLE.invalid",
    to: mailboxEmail,
    content_type: "text/plain",
    body_complete: true,
    body,
    created_at: at,
    attachments: [],
    delivery: null,
  },
};
const headers = new Headers();
const denied = { message: "Verified email article unavailable" };
const id = emailArticleId(binding);
const expected = {
  id,
  externalId: id,
  conversationId,
  provider: "email",
  direction: "INBOUND",
  type: "TEXT",
  sender: { type: "EMAIL", value: customer },
  recipients: [{ type: "EMAIL", value: mailboxEmail }],
  text: body,
  sentAt: at,
};

function register(
  read = async () => native,
  scope = binding,
  verified = claims,
) {
  const registry = new MessagingAdapterRegistry();
  registry.registerCanonicalAdapter(createEmailAdapter(scope, verified, read));
  return registry.require("email", "EMAIL");
}
const normalize = (adapter, payload = ref) =>
  adapter.normalizeWebhookEvents(payload, headers);
async function rejectsArticle(evidence) {
  const adapter = register(async () => evidence);
  assert.equal(await adapter.verifyWebhook(ref, headers), false);
  await assert.rejects(normalize(adapter), denied);
}

test.beforeEach((t) => t.mock.timers.enable({ apis: ["Date"], now }));

test("admission pins the verified claims and native ticket across the read and returns the storage replay decision", async () => {
  const db = {};
  const scope = { ...binding };
  const auth = { ...claims };
  const read = async () => {
    auth.tenantId = other;
    scope.ticketId = "43";
    return native;
  };
  const writes = [];
  const admit = async (...args) => {
    writes.push(args);
    return { inserted: writes.length === 1 };
  };
  assert.deepEqual(await admitEmailArticle(db, auth, scope, read, admit), {
    inserted: true,
  });
  assert.deepEqual(await admitEmailArticle(db, claims, binding, read, admit), {
    inserted: false,
  });
  const args = [
    db,
    { tenantId, instanceId, subject: instanceId, expiresAt: claims.expiresAt },
    admission,
    expected,
  ];
  assert.deepEqual(writes, [args, args]);
  await assert.rejects(
    admitEmailArticle(
      db,
      claims,
      binding,
      async () => ({ ...native, tenantId: other }),
      admit,
    ),
    denied,
  );
  assert.equal(writes.length, 2);
  await assert.rejects(
    admitEmailArticle(db, claims, binding, read, async () => {
      throw new Error("Canonical intake unavailable");
    }),
    /Canonical intake unavailable/u,
  );
});

test("matching ticket and conversation IDs cannot authorize a reassigned or reconfigured connection, mailbox or team", async () => {
  for (const change of [
    { connectionId: other },
    { revisionId: other },
    { connectionVersion: "9007199254740992" },
    { mailboxId: "18" },
    { teamId: "6" },
  ]) {
    const scope = { ...binding };
    const read = async () => {
      Object.assign(scope, change);
      return native;
    };
    const admit = async (_db, _claims, verified, message) => {
      assert.equal(message.conversationId, conversationId);
      assert.deepEqual(verified, admission);
      assert.equal(Object.isFrozen(verified), true);
      if (Object.keys(admission).some((key) => scope[key] !== verified[key]))
        throw new Error("Canonical intake unavailable");
      assert.fail("reassigned handoff reached persistence");
    };
    await assert.rejects(
      admitEmailArticle({}, claims, scope, read, admit),
      /Canonical intake unavailable/u,
    );
  }
});

test("registry uses catalog identity and native mailbox auth modes, preserving bilingual text and provider time on replay", async () => {
  const reads = [];
  const adapter = register(async (scope) => {
    reads.push(scope);
    return native;
  });
  const { provider, channelType, capabilities } = adapter;
  assert.deepEqual(
    { provider, channelType, capabilities },
    messagingProviderDescriptor({ provider: "email" }),
  );
  assert.deepEqual(adapter.capabilities.authModes, ["IMAP_SMTP", "OAUTH2"]);
  assert.equal(adapter.capabilities.direct, true);
  assert.equal(adapter.capabilities.groups, false);
  assert.equal(await adapter.verifyWebhook(ref, headers), true);
  const first = await normalize(adapter);
  assert.deepEqual(first, [{ type: "MESSAGE", message: expected }]);
  assert.deepEqual(await normalize(adapter), first);
  assert.deepEqual(reads, [binding, binding, binding]);
  assert.equal(Object.isFrozen(reads[0]), true);
  assert.equal(JSON.stringify(adapter).includes(mailboxEmail), false);
  assert.match(id, /^[0-9a-f]{64}$/u);
  for (const change of [
    { tenantId: other },
    { instanceId: other },
    { connectionId: other },
    { ticketId: "43" },
    { articleId: "99" },
  ]) {
    assert.notEqual(emailArticleId({ ...binding, ...change }), id);
  }
  assert.equal(emailArticleId({ ...binding, teamId: "22" }), id);
  assert.equal(emailArticleId({ ...binding, revisionId: other }), id);
});

test("neither raw registry fields nor headers select an article, authorize a tenant or supply content", async () => {
  let reads = 0;
  const adapter = register(async () => {
    reads++;
    return native;
  });
  for (const payload of [
    null,
    {},
    native,
    { ...ref, ticketId: "43" },
    { ...ref, articleId: "99" },
    { ...ref, articleId: 98 },
    { ...ref, articleId: "098" },
    { ...ref, tenantId },
    { ...ref, claims },
    { ...ref, body: "forged" },
    { ...ref, internal: false },
    { ...ref, article: native.article },
    { ...ref, to: customer },
  ]) {
    assert.equal(
      await adapter.verifyWebhook(
        payload,
        new Headers({ "x-tenant-id": tenantId }),
      ),
      false,
    );
    await assert.rejects(normalize(adapter, payload), denied);
  }
  assert.equal(reads, 0);
});

test("invalid service identity and malformed bindings are rejected without native access", () => {
  for (const change of [
    { tenantId: other },
    { instanceId: other },
    { subject: other },
    { expiresAt: undefined },
    { expiresAt: 1.5 },
  ]) {
    assert.throws(
      () => register(undefined, binding, { ...claims, ...change }),
      denied,
    );
  }
  for (const change of [
    { tenantId: other },
    { teamId: "" },
    { mailboxId: "-1" },
    { requesterId: undefined },
    { requesterEmail: undefined },
    { articleId: "01" },
    { ticketId: "9007199254740992" },
    { connectionId: "" },
    { revisionId: undefined },
    ...[undefined, 1, "0", "01", "1.5", "invalid", "9223372036854775808"].map(
      (connectionVersion) => ({ connectionVersion }),
    ),
    { conversationId: " native:case:42" },
    { mailboxEmail: "bad" },
    { password: "do-not-copy" },
    { accessToken: "secret" },
  ]) {
    assert.throws(() => register(undefined, { ...binding, ...change }), denied);
  }
});

test("authorization is rechecked on normalization and after native work, including expiry at the exact second", async (t) => {
  let current = native;
  const adapter = register(async () => current);
  assert.equal(await adapter.verifyWebhook(ref, headers), true);
  current = { ...native, instanceState: "PAUSED" };
  await assert.rejects(normalize(adapter), denied);
  let reads = 0;
  const delayed = register(async () => {
    reads++;
    t.mock.timers.tick(60000);
    return native;
  });
  await assert.rejects(normalize(delayed), denied);
  assert.equal(await delayed.verifyWebhook(ref, headers), false);
  assert.equal(reads, 1);
});

test("every native tenant, instance, handoff, mailbox, team, ticket and article pin must match", async () => {
  for (const change of [
    { tenantId: other },
    { instanceId: other },
    { connectionId: other },
    { revisionId: other },
    { connectionVersion: "9007199254740992" },
    { conversationId: "other" },
    { conversationId: conversationId + " " },
    { instanceState: "DISABLED" },
    { connectionState: "PAUSED" },
    { handoffState: "RESOLVED" },
    { teamActive: false },
    ...[
      { id: "18" },
      { active: false },
      { email: "other@example.invalid" },
      { team_id: "6" },
    ].map((fields) => ({ mailbox: { ...native.mailbox, ...fields } })),
    ...[
      { id: "43" },
      { channel: "whatsapp" },
      { customer_id: "78" },
      { customer_email: "different@example.invalid" },
      { team_id: "6" },
      { closed: true },
    ].map((fields) => ({ ticket: { ...native.ticket, ...fields } })),
    ...[{ id: "99" }, { ticket_id: "43" }, { to: "other@example.invalid" }].map(
      (fields) => ({ article: { ...native.article, ...fields } }),
    ),
  ]) {
    await rejectsArticle({ ...native, ...change });
  }
  await rejectsArticle(null);
});

test("ticket reassignment or another tenant's identical native IDs cannot authorize the requester", async () => {
  let row = native;
  const adapter = register(async () => row);
  assert.equal(await adapter.verifyWebhook(ref, headers), true);
  row = { ...native, ticket: { ...native.ticket, customer_id: "78" } };
  await assert.rejects(normalize(adapter), denied);
  const alternate = "different@example.invalid";
  row = {
    ...native,
    ticket: { ...native.ticket, customer_email: alternate },
    article: { ...native.article, from: alternate },
  };
  await assert.rejects(normalize(adapter), denied);
  const foreign = {
    ...native,
    tenantId: other,
    instanceId: connectionId,
    connectionId: instanceId,
  };
  row = foreign;
  await assert.rejects(normalize(adapter), denied);
  const second = register(
    async () => foreign,
    {
      ...binding,
      tenantId: other,
      instanceId: connectionId,
      connectionId: instanceId,
    },
    {
      ...claims,
      tenantId: other,
      instanceId: connectionId,
      subject: connectionId,
    },
  );
  const [{ message }] = await normalize(second);
  assert.equal(message.conversationId, conversationId);
  assert.notEqual(message.externalId, id);
});

test("only complete public customer mail enters intake, with one parsed sender and the exact mailbox", async () => {
  for (const change of [
    { from: "unrelated@example.invalid" },
    { sender: "Agent" },
    { sender: "System" },
    { type: "note" },
    { internal: true },
    { internal: undefined },
    { body_complete: false },
    { content_type: "text/html" },
    { body: " " },
    { body: "a".repeat(65537) },
    { body: "hello\0" },
    { body: "\ud800" },
    { created_at: "yesterday" },
    { from: mailboxEmail },
    { from: "Name <" + customer + ">" },
    { from: customer + "\r\n" },
    { from: customer + "?secret" },
    { from: customer + ",other@example.invalid" },
    { to: mailboxEmail + ",other@example.invalid" },
    { cc: [customer] },
    { bcc: [customer] },
    { delivery: { state: "SENT", notice: false } },
    { attachments: [{ id: "1" }, { id: "1" }] },
    {
      attachments: Array.from({ length: 17 }, (_, i) => ({
        id: String(i + 1),
      })),
    },
  ]) {
    await rejectsArticle({
      ...native,
      article: { ...native.article, ...change },
    });
  }
  const adapter = register(async () => {
    throw new Error("private contents " + customer);
  });
  await assert.rejects(normalize(adapter), denied);
});

test("native attachments expose scoped IDs only, including attachment-only messages", async () => {
  const attachments = [
    {
      id: "11",
      filename: "private",
      url: "https://example.invalid",
      metadata: { bcc: customer },
    },
  ];
  const adapter = register(async () => ({
    ...native,
    article: { ...native.article, attachments, body: "" },
  }));
  const media = {
    ...expected,
    type: "MEDIA",
    mediaAttachments: [{ type: "FILE", providerMediaId: id + ":11" }],
  };
  delete media.text;
  assert.deepEqual(await normalize(adapter), [
    { type: "MESSAGE", message: media },
  ]);
});

const sent = {
  ...native,
  article: {
    ...native.article,
    sender: "Agent",
    from: mailboxEmail,
    to: customer,
    delivery: {
      state: "SENT",
      notice: false,
      attempts: 1,
      automatic_attempts_ended: false,
    },
  },
};
const reply = {
  ...expected,
  direction: "OUTBOUND",
  sender: expected.recipients[0],
  recipients: [expected.sender],
};

test("repeated sends reconcile only the native sent result and never issue another delivery", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () =>
    assert.fail("unexpected transport"),
  );
  const calls = [];
  const adapter = register(async (...args) => {
    calls.push(args);
    return sent;
  });
  assert.deepEqual(
    await Promise.all([
      adapter.sendCanonicalMessage(reply),
      adapter.sendCanonicalMessage(reply),
    ]),
    [reply, reply],
  );
  assert.deepEqual(calls, [[binding], [binding]]);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(normalize(adapter), denied);
});

test("no success for a pending, unrelated, private or mismatched native delivery", async () => {
  for (const value of [
    null,
    native,
    { ...sent, tenantId: other },
    { ...sent, instanceId: other },
    { ...sent, connectionState: "REVOKED" },
    { ...sent, revisionId: other },
    { ...sent, connectionVersion: "1" },
    { ...sent, teamActive: false },
    { ...sent, ticket: { ...sent.ticket, customer_id: "78" } },
    {
      ...sent,
      ticket: { ...sent.ticket, customer_email: "different@example.invalid" },
    },
    ...[
      { sender: "System" },
      { delivery: null },
      { delivery: { state: "UNCONFIRMED", notice: false } },
      { delivery: { state: "SENT", notice: true } },
      { internal: true },
      { type: "note" },
      { id: "99" },
      { ticket_id: "43" },
      { from: customer },
      { to: "other@example.invalid" },
      { body: "other" },
    ].map((fields) => ({ ...sent, article: { ...sent.article, ...fields } })),
  ]) {
    await assert.rejects(
      register(async () => value).sendCanonicalMessage(reply),
      denied,
    );
  }
  const adapter = register(async () => sent);
  const alternate = "different@example.invalid";
  const unrelated = register(async () => ({
    ...sent,
    article: { ...sent.article, to: alternate },
  }));
  await assert.rejects(
    unrelated.sendCanonicalMessage({
      ...reply,
      recipients: [{ type: "EMAIL", value: alternate }],
    }),
    denied,
  );
  for (const change of [
    { id: "other" },
    { externalId: "other" },
    { direction: "INBOUND" },
    { provider: "smtp" },
    { conversationId: "other" },
    { text: "changed" },
    { sentAt: "2026-12-30T00:00:00Z" },
    { sender: expected.sender },
    { recipients: [expected.sender, expected.sender] },
    { metadata: { delivery: "SENT" } },
    { mediaAttachments: [{ type: "FILE", url: "https://example.invalid" }] },
  ]) {
    await assert.rejects(
      adapter.sendCanonicalMessage({ ...reply, ...change }),
      denied,
    );
  }
});
