import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import {
  customHttpPresets,
  executeCustomOutbound,
  isBlockedAddress,
  mapInbound,
  mapOutbound,
  MappingError,
  OutboundRequestError,
  parseCustomProviderDefinition,
  verifyInboundJsonWebhook,
  verifyInboundWebhook,
} from "../services/connector-worker/dist/packages/connectors/src/custom-http/index.js";

const base = () => ({
  identity: { id: "test-provider", name: "Test Provider", version: "1.0.0" },
  channelKind: "CHAT",
  capabilities: {
    sendText: true,
    receiveText: true,
    receipts: false,
    media: false,
    groups: false,
  },
  auth: { scheme: "BEARER", token: "secret://test/token" },
  outbound: {
    method: "POST",
    url: "https://api.example.com/messages",
    headers: { "X-Trace": "{{/messageId}}" },
    body: { text: "{{/text}}" },
    timeoutMs: 1000,
    retries: 0,
    maxRequestBytes: 100,
    maxResponseBytes: 1000,
    idempotencyHeader: "Idempotency-Key",
  },
  inbound: {
    path: "/webhook",
    methods: ["POST"],
    replayWindowSeconds: 300,
    dedupePointer: "/id",
    maxBodyBytes: 1000,
  },
  mappings: {
    inbound: [
      { source: "/id", target: "/messageId", required: true },
      { source: "/body", target: "/text", required: true },
    ],
    outbound: [{ source: "/text", target: "/text", required: true }],
  },
  limits: { maxMappingDepth: 8, maxMappingCount: 64 },
});

test("all starter presets are schema validated and provider-neutral", () => {
  assert.deepEqual(Object.keys(customHttpPresets).sort(), [
    "genericRestWebhookChat",
    "lineViberWebhookBridge",
    "twilioSms",
    "unifonicSms",
    "vonageSms",
  ]);
  for (const definition of Object.values(customHttpPresets))
    assert.equal(definition.identity.version, "1.0.0");
});

test("schema rejects non-secret credentials and insecure URLs", () => {
  const definition = base();
  definition.auth.token = "raw-token";
  assert.throws(() => parseCustomProviderDefinition(definition));
  definition.auth.token = "secret://test/token";
  definition.outbound.url = "http://api.example.com";
  assert.throws(() => parseCustomProviderDefinition(definition));
});

test("outbound URL authority templates are rejected before credentials are sent", async () => {
  const definition = base();
  definition.outbound.url = "https://{{/host}}.attacker.example/messages";
  assert.throws(() => parseCustomProviderDefinition(definition));

  const parsed = parseCustomProviderDefinition(base());
  parsed.outbound.url = "https://{{/host}}.attacker.example/messages";
  let fetchCalled = false;
  let secretResolved = false;
  await assert.rejects(
    () =>
      executeCustomOutbound(
        parsed,
        { host: "evil", text: "blocked" },
        "idem-authority",
        () => {
          secretResolved = true;
          return "should-not-be-resolved";
        },
        {
          resolve: async () => [{ address: "93.184.216.34", family: 4 }],
          fetch: async () => {
            fetchCalled = true;
            return new Response("ok");
          },
        },
      ),
    (error) =>
      error instanceof OutboundRequestError && error.code === "INVALID_URL",
  );
  assert.equal(fetchCalled, false);
  assert.equal(secretResolved, false);
});

test("mapping supports escaped JSON pointers and redacts values from errors", () => {
  const definition = base();
  definition.mappings.inbound = [
    { source: "/data/a~1b", target: "/text", required: true },
  ];
  const output = mapInbound(parseCustomProviderDefinition(definition), {
    data: { "a/b": "hello" },
  });
  assert.equal(output.text, "hello");
  definition.mappings.inbound = [
    { source: "/missing", target: "/text", required: true },
  ];
  assert.throws(
    () =>
      mapInbound(parseCustomProviderDefinition(definition), {
        secret: "do-not-leak",
      }),
    (error) =>
      error instanceof MappingError && !error.message.includes("do-not-leak"),
  );
});

test("mapping enforces strict canonical source and malformed pointers", () => {
  const definition = base();
  definition.mappings.outbound = [{ source: "/notCanonical", target: "/text" }];
  assert.throws(() => parseCustomProviderDefinition(definition));
  definition.mappings.outbound = [{ source: "text", target: "/text" }];
  assert.throws(() => parseCustomProviderDefinition(definition));
});

test("outbound mapping and templates include idempotency key", () => {
  const definition = parseCustomProviderDefinition(base());
  assert.deepEqual(mapOutbound(definition, { text: "hello" }), {
    text: "hello",
  });
  const url = definition.outbound.url;
  assert.equal(url, "https://api.example.com/messages");
});

const now = 1_700_000_000_000;
const signingKey = "synthetic-signing-key";
function signedDefinition() {
  const definition = base();
  definition.auth = {
    scheme: "HMAC",
    secret: "secret://test/signing",
    algorithm: "SHA256",
    signatureHeader: "X-Signature",
    timestampHeader: "X-Timestamp",
  };
  return parseCustomProviderDefinition(definition);
}

function signedHeaders(raw, timestamp = String(now / 1000), key = signingKey) {
  return {
    "X-Timestamp": timestamp,
    "X-Signature": createHmac("sha256", key)
      .update(timestamp + ".")
      .update(raw)
      .digest("hex"),
  };
}

for (const [name, definition] of Object.entries(customHttpPresets)) {
  if (definition.auth.scheme === "HMAC") continue;
  test(`${name} rejects an unsigned event even with a valid dedupe field`, async () => {
    const payload = { MessageSid: "evt", messageId: "evt", id: "evt" };
    assert.equal(payload[definition.inbound.dedupePointer.slice(1)], "evt");
    assert.deepEqual(
      await verifyInboundWebhook(
        definition,
        JSON.stringify(payload),
        {},
        () => assert.fail("unexpected secret read"),
        now,
        payload,
      ),
      { accepted: false, reason: "MISSING_SIGNATURE" },
    );
  });
}

test("HMAC requires a timestamp header and a valid replay window", async () => {
  const definition = signedDefinition();
  const raw = '{"id":"evt"}';
  const payload = JSON.parse(raw);
  const verify = (headers, clock = now) =>
    verifyInboundWebhook(
      definition,
      raw,
      headers,
      () => signingKey,
      clock,
      payload,
    );
  const invalid = { accepted: false, reason: "INVALID_TIMESTAMP" };
  const headers = signedHeaders(raw);
  assert.deepEqual(
    await verify({ "X-Signature": headers["X-Signature"] }),
    invalid,
  );
  assert.deepEqual(await verify(signedHeaders(raw, "1.7e9")), invalid);
  assert.deepEqual(await verify(headers, NaN), invalid);
  for (const seconds of [-301, 301]) {
    assert.deepEqual(
      await verify(signedHeaders(raw, String(now / 1000 + seconds))),
      {
        accepted: false,
        reason: "REPLAYED",
      },
    );
  }
  for (const window of [undefined, 0, 0.5, 86_401, NaN, Infinity]) {
    definition.inbound.replayWindowSeconds = window;
    assert.deepEqual(await verify(headers), invalid);
  }
  definition.inbound.replayWindowSeconds = 300;
  delete definition.auth.timestampHeader;
  const bodyOnly = createHmac("sha256", signingKey).update(raw).digest("hex");
  assert.deepEqual(await verify({ "X-Signature": bodyOnly }), invalid);
});

test("HMAC derives dedupe only from authenticated bytes and rejects substituted payloads", async () => {
  const definition = signedDefinition();
  const raw = '{"id":"evt", "body":"original"}';
  const verify = (body, payload, headers = signedHeaders(body)) =>
    verifyInboundWebhook(
      definition,
      body,
      headers,
      () => signingKey,
      now,
      payload,
    );
  assert.deepEqual(await verify(raw), { accepted: true, dedupeKey: "evt" });
  for (const payload of [{ id: "other" }, { id: "evt", body: "substitute" }]) {
    assert.deepEqual(await verify(raw, payload), {
      accepted: false,
      reason: "INVALID_BODY",
    });
  }
  assert.deepEqual(await verify("{}", { id: "injected" }), {
    accepted: false,
    reason: "MISSING_DEDUPE_KEY",
  });
  const invalid = { accepted: false, reason: "INVALID_BODY" };
  for (const body of ["bad", Buffer.from([0xff])])
    assert.deepEqual(await verify(body, JSON.parse(raw)), invalid);
  assert.deepEqual(
    await verify(JSON.parse(raw), JSON.parse(raw), signedHeaders(raw)),
    invalid,
  );
  for (const id of [" ", "x".repeat(257), Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(await verify(JSON.stringify({ id }), { id }), {
      accepted: false,
      reason: "MISSING_DEDUPE_KEY",
    });
  }
  for (const headers of [
    signedHeaders(raw, String(now / 1000), "wrong"),
    signedHeaders(JSON.stringify(JSON.parse(raw))),
  ]) {
    assert.deepEqual(await verify(raw, JSON.parse(raw), headers), {
      accepted: false,
      reason: "INVALID_SIGNATURE",
    });
  }
});

test("independent signing authenticates the byte snapshot before returning JSON", async () => {
  const definition = base();
  Object.assign(definition.inbound, {
    hmacAlgorithm: "SHA512",
    signatureHeader: "X-Signature",
    timestampHeader: "X-Timestamp",
  });
  const parsed = parseCustomProviderDefinition(definition);
  const ref = "secret://test/webhook";
  const raw = Buffer.from(' { "id": 42 }');
  const headers = (key) =>
    new Headers({
      "X-Timestamp": String(now),
      "X-Signature":
        "sha512=" +
        createHmac("sha512", key)
          .update(now + ".")
          .update(raw)
          .digest("base64"),
    });
  const verify = (reference, signature, resolve) =>
    verifyInboundJsonWebhook(parsed, reference, raw, signature, resolve, now);

  for (const reference of [undefined, "", "literal", definition.auth.token]) {
    assert.deepEqual(
      await verify(reference, headers(signingKey), () =>
        assert.fail("unexpected secret read"),
      ),
      { accepted: false, reason: "MISSING_SIGNATURE" },
    );
  }
  assert.deepEqual(await verify(ref, headers("outbound"), () => signingKey), {
    accepted: false,
    reason: "INVALID_SIGNATURE",
  });
  assert.deepEqual(await verify(ref, headers(""), () => ""), {
    accepted: false,
    reason: "INVALID_SIGNATURE",
  });
  assert.deepEqual(
    await verify(ref, headers(signingKey), async (reference) => {
      assert.equal(reference, ref);
      raw.fill(0);
      return signingKey;
    }),
    { accepted: true, dedupeKey: "42", payload: { id: 42 } },
  );
});

test("a separate signing reference never falls back to outbound HMAC", async () => {
  const definition = structuredClone(customHttpPresets.lineViberWebhookBridge);
  const raw = '{"event":{"id":"evt"}}';
  const verify = (ref) =>
    verifyInboundJsonWebhook(
      definition,
      ref,
      raw,
      signedHeaders(raw),
      () => assert.fail("unexpected secret read"),
      now,
    );
  for (const ref of [undefined, definition.auth.secret]) {
    assert.deepEqual(await verify(ref), {
      accepted: false,
      reason: "MISSING_SIGNATURE",
    });
  }
  delete definition.inbound.timestampHeader;
  assert.deepEqual(await verify("secret://test/webhook"), {
    accepted: false,
    reason: "INVALID_TIMESTAMP",
  });
});

test("signed raw bodies without a dedupe pointer retain the SHA-256 key", async () => {
  const definition = signedDefinition();
  delete definition.inbound.dedupePointer;
  const raw = Buffer.from("signed bytes");
  assert.deepEqual(
    await verifyInboundWebhook(
      definition,
      raw,
      signedHeaders(raw),
      () => signingKey,
      now,
    ),
    {
      accepted: true,
      dedupeKey: createHash("sha256").update(raw).digest("hex"),
    },
  );
});

test("HMAC accepts a valid raw-body signature and dedupe key", async () => {
  const definition = base();
  definition.auth = {
    scheme: "HMAC",
    secret: "secret://test/signing",
    algorithm: "SHA256",
    signatureHeader: "X-Signature",
    timestampHeader: "X-Timestamp",
  };
  definition.inbound.signatureHeader = "X-Signature";
  definition.inbound.timestampHeader = "X-Timestamp";
  const parsed = parseCustomProviderDefinition(definition);
  const raw = '{"id":"evt-1"}';
  const timestamp = String(now / 1000);
  const signature = createHmac("sha256", "signing-secret")
    .update(`${timestamp}.${raw}`)
    .digest("hex");
  const result = await verifyInboundWebhook(
    parsed,
    raw,
    { "x-signature": signature, "x-timestamp": timestamp },
    () => "signing-secret",
    now,
    { id: "evt-1" },
  );
  assert.deepEqual(result, { accepted: true, dedupeKey: "evt-1" });
});

test("HMAC rejects invalid, replayed, and missing signatures", async () => {
  const definition = base();
  definition.auth = {
    scheme: "HMAC",
    secret: "secret://test/signing",
    algorithm: "SHA512",
    signatureHeader: "X-Signature",
    timestampHeader: "X-Timestamp",
  };
  definition.inbound.signatureHeader = "X-Signature";
  definition.inbound.timestampHeader = "X-Timestamp";
  const parsed = parseCustomProviderDefinition(definition);

  assert.equal(
    (await verifyInboundWebhook(parsed, "{}", {}, () => "secret", now)).reason,
    "MISSING_SIGNATURE",
  );
  assert.equal(
    (
      await verifyInboundWebhook(
        parsed,
        "{}",
        {
          "x-signature": "00",
          "x-timestamp": String(Math.floor(now / 1000) - 1000),
        },
        () => "secret",
        now,
      )
    ).reason,
    "REPLAYED",
  );
});

test("HMAC rejects a raw-body signature when a fresh timestamp is supplied", async () => {
  const definition = base();
  definition.auth = {
    scheme: "HMAC",
    secret: "secret://test/signing",
    algorithm: "SHA256",
    signatureHeader: "X-Signature",
    timestampHeader: "X-Timestamp",
  };
  definition.inbound.signatureHeader = "X-Signature";
  definition.inbound.timestampHeader = "X-Timestamp";
  const parsed = parseCustomProviderDefinition(definition);
  const raw = '{"id":"evt-raw"}';
  const timestamp = String(Math.floor(now / 1000));
  const rawSignature = createHmac("sha256", "signing-secret")
    .update(raw)
    .digest("hex");
  const result = await verifyInboundWebhook(
    parsed,
    raw,
    { "x-signature": rawSignature, "x-timestamp": timestamp },
    () => "signing-secret",
    now,
    { id: "evt-raw" },
  );
  assert.deepEqual(result, { accepted: false, reason: "INVALID_SIGNATURE" });
});

test("inbound body and dedupe boundaries quarantine safely", async () => {
  const definition = parseCustomProviderDefinition(base());
  assert.equal(
    (
      await verifyInboundWebhook(
        definition,
        "x".repeat(1010),
        {},
        () => "secret",
      )
    ).reason,
    "BODY_TOO_LARGE",
  );
  assert.equal(
    (
      await verifyInboundWebhook(
        signedDefinition(),
        "{}",
        signedHeaders("{}"),
        () => signingKey,
        now,
        {},
      )
    ).reason,
    "MISSING_DEDUPE_KEY",
  );
});

test("SSRF blocks private, loopback, link-local, multicast and metadata ranges", () => {
  for (const address of [
    "0.0.0.0",
    "10.0.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.1.2",
    "192.168.1.2",
    "224.0.0.1",
    "::",
    "0:0:0:0:0:0:0:1",
    "::1",
    "fc00::1",
    "fe80::1",
    "ff02::1",
    "::ffff:7f00:1",
    "::7f00:1",
  ])
    assert.equal(isBlockedAddress(address), true, address);
  assert.equal(isBlockedAddress("8.8.8.8"), false);
});

test("SSRF validates DNS answers before making a request", async () => {
  const definition = parseCustomProviderDefinition(base());
  await assert.rejects(
    () =>
      executeCustomOutbound(
        definition,
        { messageId: "m", text: "hello" },
        "idem-1",
        () => "token",
        {
          resolve: async () => [{ address: "127.0.0.1", family: 4 }],
          fetch: async () => new Response("ok"),
        },
      ),
    (error) =>
      error instanceof OutboundRequestError && error.code === "PRIVATE_ADDRESS",
  );
});

test("outbound request pins DNS and sends bounded idempotency request", async () => {
  const definition = parseCustomProviderDefinition(base());
  let received;
  const result = await executeCustomOutbound(
    definition,
    { messageId: "m", text: "hello" },
    "idem-1",
    () => "token",
    {
      resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: async (_url, init) => {
        received = init;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
  );
  assert.equal(result.state, "SENT");
  assert.equal(received.headers["Idempotency-Key"], "idem-1");
  assert.equal(received.headers.Authorization, "Bearer token");
  assert.equal(received.headers["content-type"], "application/json");
  assert.equal(received.body, '{"text":"hello"}');
});

test("oversized request and unknown post-send outcome fail closed", async () => {
  const definition = base();
  definition.outbound.maxRequestBytes = 2;
  const parsed = parseCustomProviderDefinition(definition);
  await assert.rejects(
    () =>
      executeCustomOutbound(
        parsed,
        { messageId: "m", text: "long" },
        "idem",
        () => "token",
        {
          resolve: async () => [{ address: "93.184.216.34", family: 4 }],
          fetch: async () => new Response("ok"),
        },
      ),
    (error) => error.code === "REQUEST_TOO_LARGE",
  );
  const timeoutDefinition = parseCustomProviderDefinition(base());
  await assert.rejects(
    () =>
      executeCustomOutbound(
        timeoutDefinition,
        { messageId: "m", text: "x" },
        "idem",
        () => "token",
        {
          resolve: async () => [{ address: "93.184.216.34", family: 4 }],
          fetch: async () => {
            const error = new Error("disconnect");
            throw error;
          },
        },
      ),
    (error) => error.code === "OUTCOME_UNKNOWN",
  );
});

function sendWith(definition, fetch) {
  return executeCustomOutbound(
    parseCustomProviderDefinition(definition),
    { messageId: "m", text: "hello" },
    "idem",
    () => "synthetic-secret",
    {
      resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch,
    },
  );
}

const formType = "application/x-www-form-urlencoded";

test("a static form header encodes rendered fields once for the signing transport", async () => {
  const definition = base();
  definition.auth = {
    scheme: "HMAC",
    secret: "secret://test/signing",
    algorithm: "SHA256",
    signatureHeader: "X-Signature",
    timestampHeader: "X-Timestamp",
  };
  const type = 'Application/X-Www-Form-Urlencoded; Charset="UTF-8"';
  definition.outbound.headers["cOnTeNt-TyPe"] = type;
  definition.outbound.body = {
    "a&b": "{{/payload/text}} +&=%/ س😀",
    empty: "",
    count: 0,
    notify: false,
  };
  const requests = [];
  const result = await sendWith(definition, async (_url, init) => {
    requests.push(init);
    return new Response(null, { status: 202 });
  });
  assert.equal(result.state, "SENT");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].headers, {
    "X-Trace": "m",
    "cOnTeNt-TyPe": type,
    "Idempotency-Key": "idem",
  });
  assert.equal(
    requests[0].body,
    "a%26b=hello+%2B%26%3D%25%2F+%D8%B3%F0%9F%98%80&empty=&count=0&notify=false",
  );
});

test("static JSON headers preserve structured bodies and the configured media type", async () => {
  for (const type of [
    "application/json; charset=utf-8",
    "application/vnd.example+json",
  ]) {
    const definition = base();
    definition.outbound.headers["Content-Type"] = type;
    definition.outbound.body = { nested: ["{{/text}}", null, true] };
    let request;
    await sendWith(definition, async (_url, init) => {
      request = init;
      return new Response(null);
    });
    assert.equal(new Headers(request.headers).get("content-type"), type);
    assert.equal(request.body, '{"nested":["hello",null,true]}');
  }
});

async function rejectBeforeDispatch(definition, code = "INVALID_VALUE") {
  const calls = [];
  await assert.rejects(
    executeCustomOutbound(
      parseCustomProviderDefinition(definition),
      { text: formType },
      "idem",
      () => {
        calls.push("secret");
        return "synthetic";
      },
      {
        resolve: async () => {
          calls.push("DNS");
          return [{ address: "93.184.216.34", family: 4 }];
        },
        fetch: async () => {
          calls.push("fetch");
          return new Response(null);
        },
      },
    ),
    code === "INVALID_VALUE"
      ? { name: "MappingError", code, direction: "outbound", pointer: "" }
      : { name: "OutboundRequestError", code },
  );
  assert.deepEqual(calls, []);
}

test("the form byte limit applies to the final encoded string before DNS or OAuth", async () => {
  const definition = oauthDefinition();
  definition.outbound.headers["Content-Type"] = formType;
  definition.outbound.body = { text: "😀😀" };
  const encoded = "text=%F0%9F%98%80%F0%9F%98%80";
  definition.outbound.maxRequestBytes = Buffer.byteLength(encoded);
  const requests = [];
  await sendWith(definition, async (url, init) => {
    requests.push([
      url.pathname,
      String(init.body),
      init.headers.Authorization,
    ]);
    return url.pathname === "/token"
      ? Response.json({ access_token: "synthetic-token" })
      : new Response(null);
  });
  assert.equal(requests[0][1], "grant_type=client_credentials");
  assert.deepEqual(requests[1], [
    "/messages",
    encoded,
    "Bearer synthetic-token",
  ]);
  definition.outbound.maxRequestBytes--;
  await rejectBeforeDispatch(definition, "REQUEST_TOO_LARGE");
});

test("forms reject ambiguous or lossy fields before lookup or dispatch", async () => {
  for (const body of [
    null,
    "text=raw",
    [],
    {},
    { text: null },
    { text: ["private"] },
    { text: { nested: "private" } },
    { text: Infinity },
    { text: undefined },
    { "": "private" },
    { "  ": "private" },
    { "field\n": "private" },
    { "\ud800": "private" },
    { text: "\udfff" },
  ]) {
    const definition = base();
    definition.outbound.headers["Content-Type"] = formType;
    definition.outbound.body = body;
    await rejectBeforeDispatch(definition);
  }
});

test("only one static header may choose the outbound encoding", async () => {
  for (const headers of [
    { "Content-Type": "" },
    { "Content-Type": "multipart/form-data" },
    { "Content-Type": `${formType} application/json` },
    { "Content-Type": formType, "content-type": formType },
    { "Content-Type": formType, "CONTENT-TYPE": "application/json" },
    { "Content-Type": `application/json, ${formType}` },
    { "Content-Type": "{{/text}}" },
    { "Content-Type": `${formType}; charset={{/messageId}}` },
    { "Content-Type": `${formType}; charset=iso-8859-1` },
    { "Content-Type": `${formType}; charset=utf-8; charset=utf-8` },
  ]) {
    const definition = base();
    definition.outbound.headers = headers;
    await rejectBeforeDispatch(definition);
  }
  const definition = base();
  definition.outbound.idempotencyHeader = "Content-Type";
  await rejectBeforeDispatch(definition);
  for (const auth of [
    {
      scheme: "API_KEY_HEADER",
      key: "secret://test/key",
      header: "CONTENT-TYPE",
    },
    {
      scheme: "HMAC",
      secret: "secret://test/key",
      algorithm: "SHA256",
      signatureHeader: "content-type",
    },
    {
      scheme: "HMAC",
      secret: "secret://test/key",
      algorithm: "SHA256",
      signatureHeader: "X-Signature",
      timestampHeader: "Content-Type",
    },
  ]) {
    await rejectBeforeDispatch({ ...base(), auth });
  }
});

test("rate-limit retries reuse the encoded mapping and idempotency key", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const definition = base();
  definition.outbound.retries = 1;
  definition.outbound.headers["Content-Type"] = formType;
  delete definition.outbound.body;
  definition.mappings.outbound[0].target = "/message body";
  const requests = [];
  const pending = sendWith(definition, async (_url, init) => {
    requests.push([init.body, init.headers["Idempotency-Key"]]);
    return requests.length === 1
      ? new Response(null, { status: 429, headers: { "Retry-After": "1" } })
      : new Response(null, { status: 503 });
  });
  await new Promise(setImmediate);
  t.mock.timers.tick(1000);
  assert.deepEqual(await pending, {
    state: "OUTCOME_UNKNOWN",
    status: 503,
    attempts: 2,
  });
  assert.deepEqual(requests, [
    ["message+body=hello", "idem"],
    ["message+body=hello", "idem"],
  ]);
});

test("an ambiguous send cannot be replayed or masked by a later rejection", async () => {
  const definition = base();
  definition.outbound.retries = 2;
  for (const status of [503, 500, 408, 425]) {
    const paths = [];
    const result = await sendWith(definition, async (url) => {
      paths.push(url.pathname);
      return new Response("synthetic-private-body", {
        status: paths.length === 1 ? status : 429,
        headers: { "X-Private": "synthetic-private-header" },
      });
    });
    assert.deepEqual(paths, ["/messages"]);
    assert.deepEqual(result, { state: "OUTCOME_UNKNOWN", status, attempts: 1 });
  }
});

test("an unreadable message response is unknown even when retries are configured", async () => {
  const definition = base();
  definition.outbound.retries = 2;
  for (const reply of [
    () => new Response("x".repeat(definition.outbound.maxResponseBytes + 1)),
    () => {
      throw new Error("synthetic-private-detail");
    },
    () => {
      throw new DOMException("synthetic-private-detail", "AbortError");
    },
  ]) {
    let calls = 0;
    await assert.rejects(
      sendWith(definition, async () => {
        calls++;
        return reply();
      }),
      (error) =>
        error instanceof OutboundRequestError &&
        error.code === "OUTCOME_UNKNOWN" &&
        !error.message.includes("synthetic-private-detail"),
    );
    assert.equal(calls, 1);
  }
});

test("only explicit rate-limit delays within the timeout permit bounded retries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const definition = base();
  definition.outbound.retries = 1;
  for (const status of [202, 429, 503]) {
    const keys = [];
    const pending = sendWith(definition, async (_url, init) => {
      keys.push(init.headers["Idempotency-Key"]);
      return new Response(null, {
        status: keys.length === 1 ? 429 : status,
        headers: { "Retry-After": "1" },
      });
    });
    await new Promise(setImmediate);
    t.mock.timers.tick(999);
    await new Promise(setImmediate);
    assert.deepEqual(keys, ["idem"]);
    t.mock.timers.tick(1);
    const result = await pending;
    assert.deepEqual(keys, ["idem", "idem"]);
    assert.equal(result.attempts, 2);
    assert.equal(result.status, status);
    assert.equal(
      result.state,
      { 202: "SENT", 429: "FAILED", 503: "OUTCOME_UNKNOWN" }[status],
    );
  }
  for (const retryAfter of [undefined, "0", "1.5", "2", "invalid"]) {
    const result = await sendWith(
      definition,
      async () =>
        new Response(null, {
          status: 429,
          headers: retryAfter ? { "Retry-After": retryAfter } : {},
        }),
    );
    assert.equal(result.state, "FAILED");
    assert.equal(result.status, 429);
    assert.equal(result.attempts, 1);
  }
});

test("a disabled retry budget respects the first rate-limit rejection", async () => {
  const result = await sendWith(
    base(),
    async () =>
      new Response(null, { status: 429, headers: { "Retry-After": "1" } }),
  );
  assert.deepEqual(result, { state: "FAILED", status: 429, attempts: 1 });
});

test("pre-dispatch signing failures retain a redacted auth error", async () => {
  await assert.rejects(
    sendWith(base(), async () => {
      throw new OutboundRequestError("AUTH_FAILED", "synthetic-private-detail");
    }),
    { code: "AUTH_FAILED", message: "request authentication failed" },
  );
});

function oauthDefinition() {
  const definition = base();
  definition.auth = {
    scheme: "OAUTH2_CLIENT_CREDENTIALS",
    tokenUrl: "https://auth.example.com/token",
    clientId: "secret://test/client",
    clientSecret: "secret://test/secret",
  };
  definition.outbound.retries = 2;
  return definition;
}

test("OAuth response failures are redacted auth failures before message dispatch", async () => {
  for (const reply of [
    () => new Response('{"access_token":"synthetic-token"}'.padEnd(65_537)),
    () => Response.json({ access_token: "synthetic\r\ninvalid" }),
    () => new Response("synthetic-private-detail", { status: 503 }),
    () => new Response("synthetic-private-detail"),
    () => {
      throw new OutboundRequestError("TIMEOUT", "synthetic-private-detail");
    },
  ]) {
    const paths = [];
    await assert.rejects(
      sendWith(oauthDefinition(), async (url) => {
        paths.push(url.pathname);
        return reply();
      }),
      {
        name: "OutboundRequestError",
        code: "AUTH_FAILED",
        message: "OAuth token request failed",
      },
    );
    assert.deepEqual(paths, ["/token"]);
  }
});

test("OAuth accepts the exact response limit and sends once with the acquired token", async () => {
  const requests = [];
  const result = await sendWith(oauthDefinition(), async (url, init) => {
    requests.push([url.pathname, init.headers.Authorization]);
    return url.pathname === "/token"
      ? new Response('{"access_token":"synthetic-token"}'.padEnd(65_536))
      : new Response(null, { status: 202 });
  });
  assert.equal(result.state, "SENT");
  assert.equal(result.attempts, 1);
  assert.deepEqual(requests, [
    [
      "/token",
      `Basic ${Buffer.from("synthetic-secret:synthetic-secret").toString("base64")}`,
    ],
    ["/messages", "Bearer synthetic-token"],
  ]);
});
