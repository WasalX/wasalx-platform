import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { admitSmsWebhook } from "../services/connector-worker/dist/services/connector-worker/src/sms-webhook.js";
import { unifonicWebhookHeader } from "../services/connector-worker/dist/packages/connectors/src/sms/unifonic.js";

const publicOrigin = "https://hooks.example.invalid";
const token = "b".repeat(43);
const hmacKey = "synthetic-callback-key";
const authToken = "synthetic-auth-token";
const apiKey = "12345678";
const now = "2026-12-20T10:30:00.000Z";
const customer = "+12025550123";
const sender = "+12025550124";
const sid = "SM" + "b".repeat(32);
const accountSid = "AC" + "c".repeat(32);
const accountId = "synthetic";
const id = (i) => "00000000-0000-4000-8000-" + String(i).padStart(12, "0");
const scope = { tenantId: id(1), connectionId: id(2), revisionId: id(3) };
const prefix = `secret://${scope.tenantId}/connections/${scope.connectionId}/`;
const config = {
  "twilio-sms": { sender, accountSid },
  "vonage-sms": {
    sender,
    signedWebhooks: "HMAC_SHA256",
    apiKeyRef: prefix + "vonage/key",
    apiSecretRef: prefix + "vonage/send",
    signatureSecretRef: prefix + "vonage/signature",
  },
  "unifonic-sms": {
    sender,
    accountId,
    senderId: "Test",
    appSidRef: prefix + "unifonic/app",
    webhookSecretRef: prefix + "unifonic/report",
  },
};
const path = (provider) => `/webhooks/channels/${provider}/${token}`;
function post(requestTarget, body, headers = {}) {
  return {
    method: "POST",
    requestTarget,
    rawBody: Buffer.from(body),
    headers: new Headers({ "content-type": "application/json", ...headers }),
  };
}
function twilio(fields, status = false, key = authToken, signing) {
  const data = { AccountSid: accountSid, MessageSid: sid, ...fields };
  const target = path("twilio-sms") + (status ? "?event=status" : "");
  const mac = createHmac(signing ? "sha256" : "sha1", key).update(
    publicOrigin + target,
  );
  for (const key of Object.keys(data).sort()) mac.update(key + data[key]);
  return post(target, new URLSearchParams(data).toString(), {
    "content-type": "application/x-www-form-urlencoded",
    "x-twilio-signature": mac.digest("base64"),
    ...(signing && {
      "x-twilio-webhooks-signature-settings": `key=${signing.keyId},algorithm=${signing.algorithm}`,
    }),
  });
}
const inbound = { From: customer, To: sender, Body: "مرحبا + & =" };
function vonage(extra = {}, signed = true) {
  const data = {
    "api-key": apiKey,
    msisdn: customer.slice(1),
    to: sender.slice(1),
    messageId: "message-1",
    timestamp: String(Date.parse(now) / 1000),
    nonce: "nonce-1",
    ...extra,
  };
  const mac = createHmac("sha256", hmacKey);
  for (const key of Object.keys(data).sort())
    mac.update("&" + key + "=" + data[key]);
  if (signed) data.sig = mac.digest("hex");
  return post(path("vonage-sms"), JSON.stringify(data));
}
const reportId = "9223372036854775807";
function unifonic(body = {}, fields = {}) {
  return post(
    path("unifonic-sms"),
    JSON.stringify({
      accountId,
      productName: "sms",
      eventName: "dlr",
      timeStamp: now,
      body: {
        destinationAddress: customer.slice(1),
        messageId: reportId,
        finalStatus: "DELIVRD",
        ...body,
      },
      ...fields,
    }),
    { [unifonicWebhookHeader]: hmacKey },
  );
}

// Only PostgreSQL and the secret sidecar are doubles. Exercise the native
// adapters, registry, canonical intake, suppression and receipt stores together.
function fixture(provider, options = {}) {
  const route = {
    ...scope,
    routeId: id(4),
    requestId: id(5),
    routeVersion: "3",
    connectionVersion: "7",
    channelType: "SMS",
    provider,
  };
  const { tenantId, connectionId, revisionId } = scope;
  const { routeId, routeVersion, connectionVersion } = route;
  const connection = [tenantId, connectionId, revisionId, connectionVersion];
  const pins = [...connection, provider, routeId, routeVersion];
  const digest = createHash("sha256").update(token).digest("hex");
  const reference = prefix + provider + "/" + id(6);
  const configuration = options.configuration ?? config[provider];
  const externalId = {
    "unifonic-sms": reportId,
    "twilio-sms": sid,
    "vonage-sms": "message-1",
  }[provider];
  let state = { messages: [], effects: [], nonces: [], delivery: "SENT" };
  let clock = now;
  const calls = [];
  const result = (...rows) => ({ rows, rowCount: rows.length });
  const secrets = {
    async resolve(ref, owner) {
      assert.equal(ref, reference);
      const expected = { ...scope, provider, secretReference: reference };
      assert.deepEqual(
        { ...owner },
        { kind: "messaging-connection", ...expected },
      );
      calls.push("credential");
      return options.keys ?? { apiKey, hmacKey, token: authToken };
    },
  };
  async function transaction(run) {
    const tx = structuredClone(state);
    const client = {
      getTransactionStatus: () => "T",
      async query(sql, args) {
        if (sql.includes("w.route_token_hash")) {
          assert.match(sql, /FOR SHARE OF c,r,w/u);
          const expected = [...pins, digest];
          return args.length === expected.length &&
            args.every((v, i) => v === expected[i])
            ? result({
                configuration,
                secret_reference: options.reference ?? reference,
              })
            : result();
        }
        if (sql.includes("app.lock_sms_binding")) {
          assert.deepEqual(args, pins);
          return options.stale ? result() : result({});
        }
        if (sql.includes("app.claim_sms_nonce")) {
          assert.deepEqual(args.slice(0, 2), [tenantId, connectionId]);
          if (tx.nonces.includes(args[2])) return result({ claimed: false });
          tx.nonces.push(args[2]);
          return result({ claimed: true });
        }
        if (sql.includes("FROM messaging_webhook_routes")) {
          calls.push("admission");
          const owner = [tenantId, routeId, routeVersion, connectionId];
          const line = [connectionVersion, revisionId, "SMS", provider];
          assert.deepEqual(args, [...owner, ...line]);
          if (provider === "vonage-sms")
            assert.deepEqual(tx.nonces, ["nonce-1"]);
          return options.stale ? result() : result({ ...route, configuration });
        }
        if (sql.includes("AS admitted")) return result({ admitted: true });
        if (sql.includes("AS acquired")) return result({ acquired: true });
        if (sql.includes("FROM privacy_jobs WHERE")) return result();
        if (sql.includes("app.lock_automation_channel"))
          return result({
            connection_id: scope.connectionId,
            conversation_id: id(7),
            channel_key: route.channelType,
            provider_key: provider,
            identity_digest: Buffer.alloc(32, 2),
            allowed: true,
          });
        if (sql.includes("FROM messaging_connections c"))
          return result({ channel_type_id: id(8) });
        if (sql.includes("AS matches")) {
          assert.equal(args[3], externalId);
          assert.equal(args[15], provider === "twilio-sms");
          return tx.messages.length
            ? result({
                id: id(9),
                conversation_id: id(7),
                matches: tx.messages[0] === args[13],
              })
            : result();
        }
        if (sql.includes("INSERT INTO messaging_conversations"))
          return result({ id: id(7) });
        if (sql.includes("INSERT INTO messaging_messages")) {
          assert.equal(args[4], externalId);
          tx.messages.push(args[11]);
          return result({ id: id(9) });
        }
        if (sql.includes("app.record_sms_opt_out")) {
          assert.deepEqual(args, [
            scope.tenantId,
            scope.connectionId,
            customer,
            true,
            new Date(now),
            route.requestId,
          ]);
          assert.equal(tx.messages.length, 1);
          if (options.stopFailure) throw new Error("write failed");
          tx.effects.push("suppression");
          return result();
        }
        if (sql.includes("INSERT INTO messaging_automation_work")) {
          assert.equal(tx.messages.length, 1);
          assert.deepEqual(args, [
            scope.tenantId,
            id(9),
            scope.revisionId,
            route.connectionVersion,
            route.routeId,
            route.routeVersion,
            Buffer.alloc(32, 2),
          ]);
          tx.effects.push("automation");
          return result();
        }
        if (sql.includes("FROM sms_delivery_parts p")) {
          const source = [
            tenantId,
            connectionId,
            externalId,
            revisionId,
            provider,
          ];
          assert.deepEqual(args, source);
          assert.match(sql, /FOR UPDATE OF delivery/u);
          if (options.missing) return result();
          return result({
            id: id(10),
            attempt: id(11),
            state: options.delivery ?? tx.delivery,
            external_message_id: externalId,
            recipient: customer,
            sender,
            outcome: options.outcome ?? "ACCEPTED",
            error_codes: [],
          });
        }
        if (sql.includes("SELECT external_id,status")) {
          assert.deepEqual(args, [scope.tenantId, id(11)]);
          return result({
            external_id: externalId,
            status: tx.partStatus ?? null,
          });
        }
        if (sql.includes("UPDATE sms_delivery_parts")) {
          assert.deepEqual(args.slice(0, 3), [tenantId, id(11), externalId]);
          tx.partStatus = args[3];
          tx.effects.push("part");
          return result({});
        }
        if (sql.includes("UPDATE delivery_outbox")) {
          tx.delivery = args[2];
          return result({});
        }
        if (sql.includes("app.project_delivery_status")) {
          assert.deepEqual(args.slice(0, 3), [id(10), tx.delivery, externalId]);
          tx.effects.push("project");
          return result();
        }
        assert.fail("Unexpected query");
      },
    };
    const value = await run(client);
    if (options.commitFailure && tx.effects.length)
      throw new Error("commit failed");
    state = tx;
    return value;
  }
  const submit = (request, change = {}) =>
    admitSmsWebhook({ ...route, ...change }, request, {
      transaction,
      secrets,
      publicOrigin,
      now: () => new Date(clock),
    });
  return {
    submit,
    read: () => state,
    calls,
    advance: () => {
      clock = "2026-12-20T10:30:01.000Z";
    },
  };
}

test("Twilio admits a signed raw form once per SID across receipt time drift", async () => {
  const f = fixture("twilio-sms");
  await f.submit(twilio(inbound));
  f.advance();
  await f.submit(twilio(inbound));
  await assert.rejects(
    f.submit(twilio({ ...inbound, Body: "STOP" })),
    /identity conflict/u,
  );
  assert.deepEqual(f.read().messages, [inbound.Body]);
  assert.deepEqual(f.read().effects, ["automation"]);
});

test("Twilio suppresses Arabic and provider STOP atomically and skips carrier-handled replies", async () => {
  for (const fields of [
    { Body: "إلغاء الاشتراك" },
    { OptOutType: "STOP" },
    { OptOutType: "HELP" },
  ]) {
    const f = fixture("twilio-sms");
    const request = twilio({ ...inbound, ...fields });
    await f.submit(request);
    await f.submit(request);
    assert.deepEqual(f.read().messages, [fields.Body ?? inbound.Body]);
    assert.deepEqual(
      f.read().effects,
      fields.OptOutType === "HELP" ? [] : ["suppression"],
    );
  }
  const f = fixture("twilio-sms", { stopFailure: true });
  await assert.rejects(
    f.submit(twilio({ ...inbound, Body: "STOP" })),
    /write failed/u,
  );
  assert.deepEqual(f.read().messages, []);
});

test("Vonage nonce, message and Arabic suppression share one commit, with no second admission", async () => {
  for (const text of ["إلغاء الاشتراك", "مرحبا"]) {
    const f = fixture("vonage-sms");
    const request = vonage({ type: "unicode", text });
    await f.submit(request);
    await f.submit(request);
    assert.deepEqual(f.calls, ["credential", "admission", "credential"]);
    assert.deepEqual(f.read().nonces, ["nonce-1"]);
    assert.deepEqual(f.read().messages, [text]);
    assert.deepEqual(f.read().effects, [
      text === "مرحبا" ? "automation" : "suppression",
    ]);
  }
  const f = fixture("vonage-sms", { stopFailure: true });
  await assert.rejects(f.submit(vonage({ type: "text", text: "STOP" })), {
    code: "SMS_STORAGE_UNAVAILABLE",
  });
  assert.deepEqual(f.read().nonces, []);
  assert.deepEqual(f.read().messages, []);
});

test("all three native callbacks reconcile the stored delivery just once", async () => {
  for (const [provider, request] of [
    [
      "twilio-sms",
      twilio({ From: sender, To: customer, MessageStatus: "delivered" }, true),
    ],
    ["vonage-sms", vonage({ status: "delivered", "err-code": "0" })],
    ["unifonic-sms", unifonic()],
  ]) {
    const f = fixture(provider);
    await f.submit(request);
    await f.submit(request);
    if (provider === "unifonic-sms")
      await f.submit(unifonic({ finalStatus: "UNDELIV" }));
    assert.deepEqual(f.read().messages, []);
    assert.deepEqual(f.read().effects, ["part", "project"]);
    assert.equal(f.read().delivery, "DELIVERED");
  }
});

test("Unifonic refuses MO, mismatched account or recipient, malformed UTF-8 and failed commits", async () => {
  const f = fixture("unifonic-sms");
  const malformed = unifonic();
  malformed.rawBody = Buffer.concat([malformed.rawBody, Buffer.from([255])]);
  for (const request of [
    malformed,
    unifonic({}, { eventName: "mo" }),
    unifonic({}, { accountId: "other" }),
    unifonic({ destinationAddress: "12025550125" }),
  ]) {
    await assert.rejects(f.submit(request));
  }
  assert.deepEqual(f.read().effects, []);
  const failed = fixture("unifonic-sms", { commitFailure: true });
  await assert.rejects(failed.submit(unifonic()), {
    code: "SMS_STORAGE_UNAVAILABLE",
  });
  assert.deepEqual(failed.read().effects, []);
});

test("unsigned and mutated callbacks cannot claim even a genuine replay identifier", async () => {
  const missing = twilio(inbound);
  missing.headers.delete("x-twilio-signature");
  const altered = twilio(inbound);
  altered.rawBody = Buffer.from(
    new URLSearchParams({
      ...inbound,
      Body: "STOP",
      AccountSid: accountSid,
      MessageSid: sid,
    }).toString(),
  );
  const wrongTarget = twilio(inbound);
  wrongTarget.requestTarget += "?event=status";
  const noSecret = unifonic();
  noSecret.headers.delete(unifonicWebhookHeader);
  const duplicate = vonage({ type: "text", text: "STOP" });
  duplicate.rawBody = Buffer.from(
    duplicate.rawBody.toString().replace("{", '{"text":"GO",'),
  );
  for (const [provider, requests] of [
    ["twilio-sms", [missing, altered, wrongTarget]],
    ["vonage-sms", [duplicate, vonage({ type: "text", text: "STOP" }, false)]],
    ["unifonic-sms", [noSecret]],
  ]) {
    const f = fixture(provider);
    for (const request of requests) await assert.rejects(f.submit(request));
    assert.deepEqual(f.read(), {
      messages: [],
      effects: [],
      nonces: [],
      delivery: "SENT",
    });
    assert.equal(f.calls.includes("admission"), false);
  }
});

test("unrelated tenants, routes, revisions and credential owners fail before secret access", async () => {
  const f = fixture("twilio-sms");
  for (const change of [
    { tenantId: id(20) },
    { connectionId: id(21) },
    { routeId: id(22) },
    { revisionId: id(23) },
    { routeVersion: "2" },
    { connectionVersion: "6" },
    { channelType: "CHAT" },
    { provider: "custom_http" },
  ]) {
    await assert.rejects(
      f.submit(twilio(inbound), change),
      /SMS webhook unavailable/u,
    );
  }
  const other = twilio(inbound);
  other.requestTarget = other.requestTarget.replace(token, "c".repeat(43));
  await assert.rejects(f.submit(other), /SMS webhook unavailable/u);
  assert.deepEqual(f.calls, []);
  const foreign = fixture("twilio-sms", {
    reference: prefix.replace(scope.tenantId, id(20)) + "twilio-sms/" + id(6),
  });
  await assert.rejects(
    foreign.submit(twilio(inbound)),
    /active messaging binding/u,
  );
  assert.deepEqual(foreign.calls, []);
  const stale = fixture("twilio-sms", { stale: true });
  await assert.rejects(stale.submit(twilio(inbound)), /route unavailable/u);
  assert.deepEqual(stale.read().messages, []);
});

test("request bytes and signature are captured together before asynchronous credential access", async () => {
  const f = fixture("twilio-sms");
  const request = twilio(inbound);
  const pending = f.submit(request);
  request.rawBody.fill(0);
  request.headers.delete("x-twilio-signature");
  await pending;
  assert.deepEqual(f.read().messages, [inbound.Body]);
});

test("reject oversize data, unsigned templates and unowned native settings", async () => {
  const f = fixture("twilio-sms");
  await assert.rejects(
    f.submit({ ...twilio(inbound), rawBody: Buffer.alloc(1024 * 1024) }),
    /SMS webhook unavailable/u,
  );
  assert.deepEqual(f.calls, []);
  for (const configuration of [
    { ...config["twilio-sms"], inboundUrl: publicOrigin + "/other" },
    { ...config["twilio-sms"], tenantId: id(15) },
    { sender, inbound: { dedupePointer: "/MessageSid" } },
  ]) {
    const bad = fixture("twilio-sms", { configuration });
    await assert.rejects(bad.submit(twilio(inbound)), /Invalid SMS settings/u);
    assert.deepEqual(bad.read().messages, []);
  }
  const other = fixture("vonage-sms", {
    configuration: {
      ...config["vonage-sms"],
      signatureSecretRef: prefix.replace(scope.tenantId, id(20)) + "vonage/key",
    },
  });
  await assert.rejects(
    other.submit(vonage({ type: "text", text: "STOP" })),
    /Invalid Vonage SMS binding/u,
  );
  assert.deepEqual(other.read().nonces, []);
});

test("failed Unifonic reports remain terminal when delivery is later reported", async () => {
  const f = fixture("unifonic-sms");
  await f.submit(unifonic({ finalStatus: "EXPIRED" }));
  await f.submit(unifonic());
  assert.equal(f.read().delivery, "FAILED_TERMINAL");
  assert.deepEqual(f.read().effects, ["part", "project"]);
});

test("classic Twilio and dedicated signing keys never substitute for one another", async () => {
  const signing = {
    keyId: "webhooks_sharedkey_" + "a".repeat(26),
    algorithm: "HMAC_SHA256",
  };
  const configuration = { ...config["twilio-sms"], signing };
  const classic = fixture("twilio-sms", { keys: { token: authToken } });
  await classic.submit(twilio(inbound));
  assert.deepEqual(classic.read().messages, [inbound.Body]);
  const dedicated = fixture("twilio-sms", { configuration, keys: { hmacKey } });
  await dedicated.submit(twilio(inbound, false, hmacKey, signing));
  assert.deepEqual(dedicated.read().messages, [inbound.Body]);

  for (const [options, request] of [
    [{ keys: { hmacKey } }, twilio(inbound, false, hmacKey)],
    [{}, twilio(inbound, false, hmacKey)],
    [
      { configuration, keys: { token: authToken } },
      twilio(inbound, false, authToken, signing),
    ],
    [{ configuration }, twilio(inbound, false, authToken, signing)],
    [{ configuration }, twilio(inbound)],
  ]) {
    const denied = fixture("twilio-sms", options);
    await assert.rejects(denied.submit(request));
    assert.deepEqual(denied.calls, ["credential"]);
  }
});

test("Unifonic rolls back missing, partial or inconsistent attempts", async () => {
  for (const options of [
    { missing: true },
    { outcome: "PARTIAL" },
    { outcome: "UNKNOWN" },
    { stale: true },
  ]) {
    const f = fixture("unifonic-sms", options);
    await assert.rejects(f.submit(unifonic()), {
      code: "SMS_STORAGE_UNAVAILABLE",
      retryable: true,
    });
    assert.deepEqual(f.read().effects, []);
  }
});

test("late Unifonic evidence stays on its original attempt and cannot overwrite a terminal part", async () => {
  const f = fixture("unifonic-sms", { delivery: "OUTCOME_UNKNOWN" });
  await f.submit(unifonic());
  await f.submit(unifonic({ finalStatus: "EXPIRED" }));
  assert.deepEqual(f.read().effects, ["part"]);
  assert.equal(f.read().partStatus, "DELIVERED");
  assert.equal(f.read().delivery, "SENT");
});

test("inbound and outbound share carrier settings alongside a validated routing destination", async () => {
  const configuration = {
    ...config["twilio-sms"],
    zammadHandoff: { groupId: "12" },
  };
  const f = fixture("twilio-sms", { configuration });
  await f.submit(twilio(inbound));
  assert.deepEqual(f.read().effects, ["automation"]);
});
