import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";
import { stageSmsConnection } from "../services/connector-worker/dist/packages/connectors/src/sms/staging.js";
import { smsSenderVerifier } from "../services/connector-worker/dist/packages/connectors/src/sms/sender-verification.js";
import { WebhookSecretService } from "../services/control-api/dist/webhook-secret.service.js";

const uuid = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const owner = { tenantId: uuid(1), connectionId: uuid(2) };
const sender = "+12025550123";
const accountSid = "AC" + "1".repeat(32);
const signing = {
  keyId: "webhooks_sharedkey_" + "a".repeat(26),
  algorithm: "HMAC_SHA256",
};
const token = "synthetic-send-token";
const apiKey = "test0001";
const hmacKey = "synthetic-signature-secret";
const twilio = {
  provider: "twilio-sms",
  binding: { sender, accountSid },
  credentials: { token },
  mode: { signing: null },
};
const signed = {
  provider: twilio.provider,
  binding: { ...twilio.binding, signing },
  credentials: { token, hmacKey },
};
const vonage = {
  provider: "vonage-sms",
  binding: { sender, signedWebhooks: "HMAC_SHA256" },
  credentials: { apiKey, hmacKey, token },
};
const unifonic = {
  provider: "unifonic-sms",
  binding: { sender, senderId: "Example", accountId: "synthetic" },
  credentials: { hmacKey, token },
  mode: { deliveryReportsOnly: true },
};

function commitment(
  { tenantId, connectionId, version, provider },
  { token, apiKey, hmacKey },
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        tenantId,
        connectionId,
        version,
        provider,
        token,
        apiKey ?? null,
        hmacKey ?? null,
      ]),
    )
    .digest("hex");
}

// Mirror the actual staging boundary. Spreading or JSON-encoding these
// credentials would silently compare an empty record for every sender.
function hidden(material) {
  const fields = {};
  for (const [key, value] of Object.entries(material))
    Object.defineProperty(fields, key, { value });
  return Object.freeze(fields);
}

function fixture(input = signed) {
  const { provider, binding, credentials, mode } = input;
  const scope = {
    ...owner,
    provider,
    actorId: uuid(3),
    version: 2,
    channelType: "SMS",
    state: "PROVISIONING",
  };
  const settings = structuredClone(binding);
  if (input !== unifonic)
    settings.additionalOptOutKeywords = ["أوقف", "NO MORE"];
  const row = {
    schema: 1,
    revision: uuid(4),
    version: scope.version,
    ...owner,
    provider,
    ...binding,
    ...mode,
    credentialSha256: commitment(scope, credentials),
  };
  const reads = [];
  const f = {
    scope,
    settings,
    row: structuredClone(row),
    reads,
    credentials: hidden(credentials),
    secrets: {
      async resolveSmsSenderApproval(key) {
        reads.push(key);
        return JSON.stringify(f.row);
      },
    },
  };
  const verifier = smsSenderVerifier(f.secrets);
  return Object.assign(f, {
    verify: () => verifier.verifySender(f.scope, f.settings, f.credentials),
    adopt: (...extra) =>
      verifier.recheckForAdoption(f.scope, f.settings, ...extra),
  });
}

for (const [name, input] of Object.entries({
  twilio,
  signed,
  vonage,
  unifonic,
})) {
  test(
    name +
      " stages only the verified primary and detects subsequent revocation",
    async () => {
      for (const outcome of ["allow", "stale", "revoked"]) {
        const f = fixture(input);
        if (outcome === "stale") f.row.version++;
        const { verifySender, recheckForAdoption } = smsSenderVerifier(
          f.secrets,
        );
        const calls = [];
        const deps = {
          reserve: async () => f.scope,
          verifySender,
          async preissueRoute(scope) {
            calls.push("route");
            const routeToken = "r".repeat(43);
            return {
              ...scope,
              routeToken,
              routeTokenHash: createHash("sha256")
                .update(routeToken)
                .digest("hex"),
            };
          },
          async stageCredentials(selection, { primary }) {
            calls.push("stage");
            for (const [key, value] of Object.entries(input.credentials))
              assert.equal(primary[key], value);
            return { stageId: uuid(8), version: selection.expectedVersion };
          },
        };
        const { tenantId, actorId, connectionId, provider } = f.scope;
        const stage = () =>
          stageSmsConnection(
            deps,
            { tenantId, actorId },
            {
              connectionId,
              provider,
              expectedVersion: 1,
              configuration: f.settings,
              credentials: input.credentials,
            },
          );
        if (outcome === "stale") {
          await assert.rejects(stage, { code: "SMS_SENDER_UNVERIFIED" });
          assert.deepEqual(calls, []);
          continue;
        }
        const staged = await stage();
        assert.equal(staged.stageId, uuid(8));
        assert.deepEqual(
          calls,
          provider === twilio.provider ? ["route", "stage"] : ["stage"],
        );
        assert.ok(!JSON.stringify(staged).includes(f.row.credentialSha256));
        if (outcome === "revoked") f.row = null;
        assert.equal(
          await recheckForAdoption(f.scope, f.settings),
          outcome === "allow",
        );
        assert.deepEqual(f.reads, [owner, owner]);
      }
    },
  );

  test(
    name +
      " returns only staging evidence and consumes one fresh adoption check",
    async () => {
      const f = fixture(input);
      const proof = await f.verify();
      assert.deepEqual(proof, {
        ...f.scope,
        ...input.binding,
        ...(input === unifonic && { deliveryReportsOnly: true }),
        ...(input === vonage && { apiKey }),
      });
      assert.ok(Object.isFrozen(proof));
      if (input === signed) assert.ok(Object.isFrozen(proof.signing));
      assert.equal(JSON.stringify(proof), '"[SMS sender evidence]"');
      assert.equal(inspect(proof), "[SMS sender evidence]");
      assert.deepEqual(f.reads, [owner]);
      assert.equal(await f.verify(), null);
      f.credentials = undefined;
      assert.equal(await f.adopt(), true);
      assert.equal(await f.adopt(), false);
      assert.deepEqual(f.reads, [owner, owner]);
    },
  );

  test(
    name + " binds each submitted and staged secret, including after rotation",
    async () => {
      for (const field of Object.keys(input.credentials)) {
        const rotated = {
          ...input.credentials,
          [field]:
            field === "apiKey" ? "test0002" : "different-synthetic-value",
        };
        const f = fixture(input);
        f.credentials = hidden(rotated);
        assert.equal(await f.verify(), null, field);
        assert.equal(await f.adopt(), false);

        const g = fixture(input);
        assert.ok(await g.verify());
        assert.equal(await g.adopt(hidden(rotated)), false, field);

        const h = fixture(input);
        assert.ok(await h.verify());
        h.row.credentialSha256 = commitment(h.scope, rotated);
        assert.equal(
          await h.adopt(),
          false,
          "rotation even if revision reused",
        );
      }
    },
  );
}

test("concurrent calls cannot replace the reservation or reuse the adoption check", async () => {
  const f = fixture();
  f.row.signing.algorithm = f.settings.signing.algorithm = "HMAC_SHA1";
  const [first, replay] = await Promise.all([f.verify(), f.verify()]);
  assert.deepEqual(first.signing, f.settings.signing);
  assert.equal(replay, null);
  assert.deepEqual(await Promise.all([f.adopt(), f.adopt()]), [true, false]);
  assert.deepEqual(f.reads, [owner, owner]);
});

test("neither an approval nor its credential digest transfers to another reservation", async () => {
  for (const patch of [
    { tenantId: uuid(8) },
    { connectionId: uuid(8) },
    { version: 3 },
  ]) {
    const f = fixture();
    Object.assign(f.scope, patch);
    assert.equal(await f.verify(), null);
    const g = fixture();
    Object.assign(g.scope, patch);
    Object.assign(g.row, patch);
    assert.equal(await g.verify(), null, "copied credential digest");
    const h = fixture();
    Object.assign(h.scope, patch);
    Object.assign(h.row, patch);
    h.row.credentialSha256 = commitment(h.scope, signed.credentials);
    assert.ok(await h.verify());
    assert.equal(await h.adopt(), true);
  }
});

test("adoption accepts no client evidence and never returns the credential digest", async () => {
  for (const input of [twilio, signed, vonage, unifonic]) {
    const f = fixture(input);
    const proof = await f.verify();
    assert.ok(proof);
    assert.ok(!Reflect.ownKeys(proof).includes("credentialSha256"));
    assert.ok(
      !inspect(proof, { showHidden: true, customInspect: false }).includes(
        f.row.credentialSha256,
      ),
    );
    assert.equal(await f.adopt(f.row.credentialSha256), false);
    const g = fixture(input);
    g.settings.credentialSha256 = g.row.credentialSha256;
    assert.equal(await g.verify(), null);
    const h = fixture(input);
    h.credentials = hidden({
      ...input.credentials,
      credentialSha256: h.row.credentialSha256,
    });
    assert.equal(await h.verify(), null);
  }
});

test("only independent, exact approval can attest to ownership and callback policy", async () => {
  for (const [input, patch] of [
    [signed, { tenantId: uuid(9) }],
    [signed, { connectionId: uuid(9) }],
    [signed, { version: undefined }],
    [signed, { version: 3 }],
    [signed, { provider: "future-sms" }],
    [signed, { provider: vonage.provider }],
    [signed, { sender: "+12025550124" }],
    [signed, { accountSid: "AC" + "2".repeat(32) }],
    [signed, { signing: { ...signing, algorithm: "HMAC_SHA1" } }],
    [
      signed,
      {
        signing: { ...signing, keyId: "webhooks_sharedkey_" + "b".repeat(26) },
      },
    ],
    [signed, { signing: null }],
    [twilio, { signing: undefined }],
    [twilio, { signing }],
    [vonage, { signedWebhooks: "MD5" }],
    [vonage, { signedWebhooks: undefined }],
    [unifonic, { deliveryReportsOnly: false }],
    [unifonic, { deliveryReportsOnly: undefined }],
    [unifonic, { senderId: "Different" }],
    [unifonic, { accountId: "other" }],
    [signed, { approved: true }],
    [signed, { schema: 2 }],
    [signed, { revision: "unknown" }],
    [signed, { credentialSha256: undefined }],
    [signed, { credentialSha256: "x".repeat(64) }],
    [signed, { credentialSha256: "0".repeat(64) }],
  ]) {
    const f = fixture(input);
    Object.assign(f.row, patch);
    assert.equal(await f.verify(), null, Object.keys(patch)[0]);
    assert.equal(await f.adopt(), false);
  }
});

test("an invalid registered SenderID remains disabled even on matching Unifonic records", async () => {
  const f = fixture(unifonic);
  f.settings.senderId = f.row.senderId = "تجربة";
  assert.equal(await f.verify(), null);
  assert.equal(await f.adopt(), false);
});

test("untrusted flags, unknown reservations and incomplete credential sets never qualify", async () => {
  for (const patch of [
    { approved: true },
    { tenantId: "../other" },
    { version: 0 },
    { version: 1 },
    { state: "ACTIVE" },
    { provider: "unknown" },
    { channelType: "CHAT" },
  ]) {
    const f = fixture();
    Object.assign(f.scope, patch);
    assert.equal(await f.verify(), null);
    assert.deepEqual(f.reads, []);
  }
  for (const credentials of [
    {},
    { token },
    { hmacKey },
    { token, hmacKey, approved: true },
    { token, hmacKey, apiKey },
    { token, hmacKey: "" },
    { token, hmacKey: null },
    Object.create({ token, hmacKey }),
  ]) {
    const f = fixture();
    f.credentials = credentials;
    assert.equal(await f.verify(), null);
  }
  const f = fixture();
  f.settings.approved = true;
  assert.equal(await f.verify(), null);
  const g = fixture();
  g.row = { approved: true };
  assert.equal(await g.verify(), null);
});

test("adoption rejects mismatched reservation, revoked approval and changed settings", async () => {
  assert.equal(await fixture().adopt(), false);
  for (const mutate of [
    (f) => f.scope.version++,
    (f) => f.row.version++,
    (f) => (f.scope.actorId = uuid(8)),
    (f) => (f.scope.tenantId = uuid(8)),
    (f) => (f.scope.connectionId = uuid(8)),
    (f) => (f.scope.provider = unifonic.provider),
    (f) => (f.row.revision = uuid(8)),
    (f) => (f.row = null),
    (f) => (f.settings.signing.algorithm = "HMAC_SHA1"),
    (f) => (f.row.sender = f.settings.sender = "+12025550124"),
  ]) {
    const f = fixture();
    assert.ok(await f.verify());
    mutate(f);
    assert.equal(await f.adopt(), false);
    assert.equal(await f.adopt(), false);
    assert.equal(await f.verify(), null);
  }
});

test("the reservation and settings must remain exact during the fresh approval read", async () => {
  for (const mutate of [
    (f) => f.scope.version++,
    (f) => (f.settings.signing.algorithm = "HMAC_SHA1"),
    (f) => f.settings.additionalOptOutKeywords.push("HALT"),
  ]) {
    const f = fixture();
    assert.ok(await f.verify());
    f.secrets.resolveSmsSenderApproval = async () => {
      mutate(f);
      return JSON.stringify(f.row);
    };
    assert.equal(await f.adopt(), false);
  }
});

test("invalid records and secret manager errors cannot disclose private material", async () => {
  const valid = JSON.stringify(fixture().row);
  for (const read of [
    async () => {
      throw new Error(token);
    },
    async () => "{" + hmacKey,
    async () => JSON.stringify({ apiKey }),
    async () => '{"sender":"+12025550124",' + valid.slice(1),
    async () => '{"\\u0073ender":"+12025550124",' + valid.slice(1),
  ]) {
    const f = fixture();
    f.secrets.resolveSmsSenderApproval = read;
    assert.equal(await f.verify(), null);
    const g = fixture();
    assert.ok(await g.verify());
    g.secrets.resolveSmsSenderApproval = read;
    assert.equal(await g.adopt(), false);
  }
});

test("sidecar reads only the exact approval, uncached, with no caller reference or extra fields", async (t) => {
  for (const [key, value] of Object.entries({
    SECRET_SIDECAR_URL: "https://secrets.example.test",
    SECRET_SIDECAR_TOKEN: "synthetic-read",
  })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const secrets = new WebhookSecretService();
  t.after(() => secrets.onModuleDestroy());
  const f = fixture(vonage);
  const body = { value: JSON.stringify(f.row) };
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push([String(url), init.method, JSON.parse(init.body)]);
    return Response.json(body);
  });
  for (const key of ["tenantId", "connectionId"])
    await assert.rejects(
      secrets.resolveSmsSenderApproval({ ...owner, [key]: "../other" }),
    );
  assert.deepEqual(requests, []);
  const verifier = smsSenderVerifier(secrets);
  assert.ok(await verifier.verifySender(f.scope, f.settings, f.credentials));
  body.value = JSON.stringify({ ...f.row, revision: uuid(9) });
  assert.equal(await verifier.recheckForAdoption(f.scope, f.settings), false);
  body.token = token;
  await assert.rejects(secrets.resolveSmsSenderApproval(owner), {
    message: "Webhook HMAC secret is invalid",
  });
  const reference = `secret://tenants/${owner.tenantId}/sms-senders/${owner.connectionId}`;
  const request = [
    "https://secrets.example.test/v1/resolve",
    "POST",
    { reference },
  ];
  assert.deepEqual(requests, [request, request, request]);
});
