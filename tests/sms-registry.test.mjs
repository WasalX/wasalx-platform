import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { parseSmsSettings } from "../services/connector-worker/dist/services/connector-worker/src/sms-binding.js";
import { messagingProviderDescriptor } from "../packages/core/dist/messaging-providers.js";
import { createSmsRegistryFactory } from "../services/connector-worker/dist/services/connector-worker/src/sms-registry.js";

const uuid = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const tenantId = uuid(1),
  connectionId = uuid(2),
  revisionId = uuid(3);
const identity = { tenantId, connectionId, revisionId };
const job = { id: uuid(4), lease: uuid(5), attempts: 1 };
const sourceRecordId = uuid(6);
const prefix = `secret://${tenantId}/connections/${connectionId}/`;
const routeToken = "r".repeat(43);
const secret = {
  token: "synthetic-send-token",
  apiKey: "1234abcd",
  routeToken,
  hmacKey: "callback-only",
};
const digest = createHash("sha256").update(routeToken).digest("hex");
const stageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const { token, apiKey } = secret;
const accountSid = "AC" + "a".repeat(32);
const sid = "SM" + "b".repeat(32);
const sender = "+12025550101",
  recipient = "+12025550123";
const text = "مرحباً + & =";
const at = "2026-12-31T01:00:00.000Z";
const address = (value) => ({ type: "PHONE", value });
const twilio = "twilio-sms",
  vonage = "vonage-sms",
  unifonic = "unifonic-sms";
const settings = {
  [twilio]: { sender, accountSid },
  [vonage]: {
    sender,
    signedWebhooks: "HMAC_SHA256",
    apiKeyRef: prefix + "vonage/key",
    apiSecretRef: prefix + "vonage/send",
    signatureSecretRef: prefix + "vonage/sign",
  },
  [unifonic]: {
    sender,
    accountId: "account",
    senderId: "Example",
    appSidRef: prefix + "unifonic/app",
    webhookSecretRef: prefix + "unifonic/report",
  },
};
const replies = {
  [twilio]: () => Response.json({ sid, status: "queued" }, { status: 201 }),
  [vonage]: () =>
    Response.json({
      "message-count": "2",
      messages: ["part-1", "part-2"].map((id) => ({
        to: recipient.slice(1),
        status: "0",
        "message-id": id,
      })),
    }),
  [unifonic]: () =>
    new Response(
      '{"success":true,"errorCode":"ER-00","data":{"MessageID":9223372036854775807,"Recipient":"12025550123","Status":"Sent"}}',
    ),
};
const unknown = {
  code: "OUTCOME_UNKNOWN",
  retryable: false,
  outcomeKnown: false,
};
const blocked = { code: "SMS_SEND_BLOCKED", retryable: false };

// Exercise the registry, real carrier adapters, exact owner check, HTTP form
// encoders and attempt writer. Only I/O boundaries use synthetic responses.
function fixture(provider, options = {}) {
  const signal = new AbortController();
  const events = [],
    requests = [],
    submissions = [],
    lookups = [];
  const secretReference = prefix + provider + "/" + uuid(7);
  const binding = {
    ...identity,
    provider,
    channelType: "SMS",
    connectionVersion: "2",
    configuration: {
      ...settings[provider],
      zammadHandoff: { groupId: "8" },
      ...options.settings,
    },
    secretReference,
    providerConnectionId: null,
    ...options.binding,
  };
  const { configuration, secretReference: ref, ...identityFields } = binding;
  const projected = {
    ...identityFields,
    conversationId: "thread",
    messageType: "TEXT",
    sourceId: "original",
    sourceTime: at,
    commentId: null,
    threadExternalId: null,
    direction: options.outbound ? "OUTBOUND" : "INBOUND",
    sender: address(options.outbound ? sender : recipient),
    recipients: [address(options.outbound ? recipient : sender)],
  };
  const message = {
    id: job.id,
    externalId: job.id,
    provider,
    conversationId: "thread",
    direction: "OUTBOUND",
    sender: address(sender),
    recipients: [address(recipient)],
    type: "TEXT",
    text,
    sentAt: at,
  };
  const scope = {
    ...binding,
    signal: signal.signal,
    async authorizeSend(input) {
      events.push(input);
      return "allow" in options ? options.allow : true;
    },
    ...options.scope,
  };
  const rows = (...rows) => ({ rows, rowCount: rows.length });
  const client = {
    getTransactionStatus: () => (active ? (options.transaction ?? "T") : null),
    async query(sql, args) {
      if (sql.includes("lock_canonical_delivery_route")) {
        events.push("lock");
        const lease = [tenantId, job.id, job.lease, job.attempts];
        const version = [provider, revisionId, "2", connectionId];
        if (options.stale || !isDeepStrictEqual(args, [...lease, ...version]))
          return rows();
        return rows({
          route: { ...projected, configuration, secretReference: ref },
          source_record_id: sourceRecordId,
          message_body: "<span>" + text + "</span>",
          content_type: "text/html",
          route_token_hash: options.digest ?? digest,
        });
      }
      if (sql.includes("app.lock_sms_binding")) {
        const key = [tenantId, connectionId, revisionId, "2", provider];
        assert.deepEqual(args, [...key, undefined, undefined]);
        return rows({});
      }
      if (sql.includes("FROM delivery_outbox delivery")) {
        const attempt = [job.id, job.lease, job.attempts];
        assert.deepEqual(args, [tenantId, connectionId, ...attempt]);
        const addresses = { sender, recipient };
        return rows({ source: sourceRecordId, attempt: uuid(8), ...addresses });
      }
      if (sql.includes("INSERT INTO sms_submissions")) {
        submissions.push(args);
        if (options.writeFails) throw new Error("sensitive");
        return rows({ id: job.id });
      }
      assert.fail(sql);
    },
  };
  const factory = createSmsRegistryFactory({
    publicOrigin: options.origin ?? "https://hooks.example.invalid",
    secrets: {
      async resolve(ref, owner) {
        events.push("secret");
        lookups.push([ref, { ...owner }]);
        if (options.cancel) signal.abort();
        const primary = provider === twilio ? { token, routeToken } : secret;
        return { ...primary, ...options.secret };
      },
    },
    async resolve() {
      events.push("dns");
      return [{ address: "93.184.216.34", family: 4 }];
    },
    async fetch(url, init) {
      requests.push({ url, init });
      if (options.abortDuringSend) signal.abort();
      return (options.respond ?? replies[provider])();
    },
  });
  let active = false;
  const registry = async () => {
    const route = { ...projected, messageId: job.id, sourceRecordId };
    const result = await factory(scope, {
      client,
      job: { ...job, ...options.job },
      route: { ...route, ...options.route },
    });
    active = true;
    return result;
  };
  async function send(patch) {
    return (await registry())
      .require(provider, "SMS")
      .sendCanonicalMessage({ ...message, ...patch });
  }
  const evidence = { events, requests, submissions, lookups };
  return { registry, send, message, secretReference, ...evidence };
}

for (const [provider, ids, auth] of [
  [twilio, [sid], accountSid],
  [vonage, ["part-1", "part-2"], apiKey],
  [unifonic, ["9223372036854775807"]],
]) {
  test(provider + " binds Arabic text and evidence to the lease", async () => {
    const f = fixture(provider, { outbound: provider === unifonic });
    const registry = await f.registry();
    const adapter = registry.require(provider, "SMS");
    assert.equal(adapter.capabilities.text, true);
    assert.equal(adapter.capabilities.deliveryReceipts, true);
    assert.deepEqual(
      adapter.capabilities,
      messagingProviderDescriptor({ provider }).capabilities,
    );
    const result = await adapter.sendCanonicalMessage(f.message);
    assert.equal(result.externalId, ids[0]);
    await assert.rejects(adapter.sendCanonicalMessage(f.message), blocked);
    const permission = { tenantId, connectionId, recipient };
    assert.deepEqual(f.events, ["lock", permission, "secret", "dns"]);
    const owner = {
      kind: "messaging-connection",
      ...identity,
      provider,
      secretReference: f.secretReference,
    };
    assert.deepEqual(f.lookups, [[f.secretReference, owner]]);
    assert.equal(f.requests.length, 1);
    const { body, headers } = f.requests[0].init;
    const form = new URLSearchParams(body);
    assert.equal(form.get(provider === vonage ? "text" : "Body"), text);
    if (auth)
      assert.equal(
        headers.Authorization,
        "Basic " + Buffer.from(auth + ":" + token).toString("base64"),
      );
    else assert.equal(form.get("AppSid"), token);
    if (provider === twilio)
      assert.equal(
        form.get("StatusCallback"),
        "https://hooks.example.invalid/webhooks/channels/twilio-sms/" +
          routeToken +
          "?event=status",
      );
    if (provider === vonage) assert.equal(form.get("type"), "unicode");
    assert.doesNotMatch(body, /callback-only|secret|lease/);
    const key = [tenantId, job.id, connectionId, revisionId];
    const evidence = [sourceRecordId, provider, "ACCEPTED", [], ids];
    assert.deepEqual(f.submissions, [
      [...key, ...evidence, recipient, uuid(8)],
    ]);
  });
  test(provider + " denies revoked or cancelled sends", async () => {
    for (const options of [
      { allow: false },
      { allow: undefined },
      { allow: "true" },
      { cancel: true },
      { secret: { token: undefined } },
    ]) {
      const f = fixture(provider, options);
      await assert.rejects(f.send(), blocked);
      if ("allow" in options) assert.equal(f.lookups.length, 0);
      assert.equal(f.requests.length, 0);
      assert.deepEqual(f.submissions, []);
    }
  });
  test(
    provider + " quarantines ambiguity and writer failures without a retry",
    async () => {
      for (const options of [
        { respond: () => Promise.reject(new Error("sensitive")) },
        { abortDuringSend: true },
        { writeFails: true },
      ]) {
        const f = fixture(provider, options);
        await assert.rejects(f.send(), unknown);
        assert.equal(f.requests.length, 1);
        assert.equal(f.submissions.length, 1);
        assert.equal(
          f.submissions[0][6],
          options.writeFails ? "ACCEPTED" : "UNKNOWN",
        );
      }
    },
  );
}

test("preserves accepted Vonage parts on an ambiguous partial response", async () => {
  const f = fixture(vonage, {
    respond: () =>
      Response.json({
        "message-count": "2",
        messages: [
          { status: "0", to: recipient.slice(1), "message-id": "part-a" },
          { status: "4", to: recipient.slice(1) },
        ],
      }),
  });
  await assert.rejects(f.send(), unknown);
  assert.deepEqual(f.submissions[0].slice(6, 9), [
    "PARTIAL",
    ["4"],
    ["part-a"],
  ]);
  assert.equal(f.requests.length, 1);
});

test("rejects mismatched scope, pinned source, transaction and lease before secret access", async () => {
  for (const options of [
    ...Object.entries({
      tenantId: uuid(9),
      connectionId: uuid(9),
      revisionId: uuid(9),
      connectionVersion: "3",
      provider: vonage,
      channelType: "EMAIL",
      configuration: { ...settings[twilio], accountSid: "AC" + "d".repeat(32) },
      secretReference: prefix + twilio + "/" + uuid(10),
      providerConnectionId: "other",
    }).map(([key, value]) => ({ scope: { [key]: value } })),
    { binding: { providerConnectionId: "wrong-account" } },
    { transaction: "I" },
    { stale: true },
    { route: { sourceId: "other" } },
    { route: { messageId: uuid(9) } },
    { route: { configuration: {} } },
    { route: { sourceRecordId: uuid(9) } },
    { route: { sourceRecordId: undefined } },
    { route: { sender: address(sender) } },
    { job: { lease: uuid(9) } },
    { job: { id: uuid(9) } },
    { job: { attempts: 2 } },
    { job: { attempts: 0 } },
    { binding: { secretReference: prefix + vonage + "/" + uuid(7) } },
  ]) {
    const f = fixture(twilio, options);
    await assert.rejects(f.send(), blocked);
    assert.deepEqual(f.lookups, []);
    assert.deepEqual(f.requests, []);
  }
});

test("outbound cannot substitute a different destination, delivery or body", async () => {
  for (const patch of [
    { id: uuid(9) },
    { externalId: uuid(9) },
    { provider: vonage },
    { conversationId: "other" },
    { recipients: [address("+12025550177")] },
    { sender: address(recipient) },
    { text: "other" },
  ]) {
    const f = fixture(twilio);
    await assert.rejects(f.send(patch), blocked);
    assert.deepEqual(f.lookups, []);
    assert.deepEqual(f.requests, []);
  }
});

test("Twilio keeps the adopted stage in the locked revision only", async () => {
  const configuration = { ...settings[twilio], stageId };
  assert.deepEqual(parseSmsSettings(twilio, configuration), {
    provider: twilio,
    configuration: settings[twilio],
  });
  assert.equal(configuration.stageId, stageId);
  const binding = { configuration };
  const f = fixture(twilio, { binding });
  assert.equal((await f.send()).externalId, sid);
  const { body } = f.requests[0].init;
  assert.equal(body.includes(stageId), false);
  assert.equal(
    new URLSearchParams(body).get("StatusCallback"),
    "https://hooks.example.invalid/webhooks/channels/twilio-sms/" +
      routeToken +
      "?event=status",
  );

  for (const options of [
    { scope: { configuration: { ...configuration, stageId: uuid(9) } } },
    { scope: { configuration: settings[twilio] } },
    { stale: true },
    { digest: "0".repeat(64) },
    { secret: { routeToken: "x".repeat(43) } },
  ]) {
    const denied = fixture(twilio, { binding, ...options });
    await assert.rejects(denied.send(), blocked);
    if (options.scope || options.stale) assert.deepEqual(denied.lookups, []);
    assert.deepEqual(denied.requests, []);
    assert.deepEqual(denied.submissions, []);
  }
});

test("only Twilio revisions accept a canonical stage ID and no other proof fields", async () => {
  for (const [provider, patch] of [
    [vonage, { stageId }],
    [unifonic, { stageId }],
    [twilio, { stageId: null }],
    [twilio, { stageId: undefined }],
    [twilio, { stageId: { id: stageId } }],
    [twilio, { stageId: stageId.toUpperCase() }],
    [twilio, { stageId: stageId.replace("4aaa", "7aaa") }],
    [twilio, { stageId, routeToken }],
    [twilio, { stageId, routeTokenHash: digest }],
    [twilio, { stageId, routeId: uuid(9) }],
    [twilio, { stageId, statusCallbackUrl: "https://untrusted.invalid" }],
    [twilio, { stageId, zammadHandoff: { groupId: "8", stageId } }],
  ]) {
    const f = fixture(provider, { settings: patch });
    await assert.rejects(f.send(), /Invalid SMS (settings|revision)/);
    assert.deepEqual(f.events, []);
    assert.deepEqual(f.requests, []);
  }
});

test("Twilio needs a trusted HTTPS origin and the exact current callback digest", async () => {
  for (const options of [
    { digest: "0".repeat(64) },
    { settings: { zammadHandoff: { groupId: "invalid" } } },
    { secret: { routeToken: undefined } },
    { origin: "http://hooks.example.invalid" },
    { origin: "https://hooks.example.invalid/path" },
    { settings: { statusCallbackUrl: "https://untrusted.invalid" } },
  ]) {
    const f = fixture(twilio, options);
    await assert.rejects(f.send());
    assert.deepEqual(f.requests, []);
  }
});

test("rejects aliased or foreign credential slots without looking them up", async () => {
  for (const settings of [
    { apiKeyRef: prefix + "vonage/send" },
    { apiSecretRef: prefix + "other/send" },
  ]) {
    const f = fixture(vonage, { settings });
    await assert.rejects(f.send(), blocked);
    assert.deepEqual(
      f.lookups.map(([ref]) => ref),
      [f.secretReference],
    );
    assert.equal(f.requests.length, 0);
  }
});

test("definitive rejections persist without IDs or retry", async () => {
  for (const [provider, respond] of [
    [twilio, () => Response.json({}, { status: 400 })],
    [unifonic, () => Response.json({ success: false, errorCode: "ER-12" })],
    [
      vonage,
      () =>
        Response.json({ "message-count": "1", messages: [{ status: "4" }] }),
    ],
  ]) {
    const f = fixture(provider, { respond });
    await assert.rejects(f.send(), {
      outcomeKnown: true,
      retryable: false,
      code: provider.split("-")[0].toUpperCase() + "_REJECTED",
    });
    assert.deepEqual(
      f.submissions.map((row) => [row[6], row[8]]),
      [["REJECTED", []]],
    );
    assert.equal(f.requests.length, 1);
  }
});
