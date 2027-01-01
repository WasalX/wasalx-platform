import assert from "node:assert/strict";
import test from "node:test";
import { Agent, MockAgent } from "undici";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { ProviderError } from "../services/connector-worker/dist/packages/connectors/src/types.js";
import { maximumMediaBytes } from "../services/connector-worker/dist/packages/core/src/media.js";

const scope = { tenantId: "tenant-a", connectionId: "connection-a" };
const filename = "صورة & +.png";
const token = "xoxb-fixture-private";
const reference = "secret://fixture/slack-bot";
const uploadUrl = "https://files.slack.com/upload/v1/opaque_Ticket-123";
const ticket = { ok: true, file_id: "F123ABC", upload_url: uploadUrl };
const publicAnswers = [{ address: "1.1.1.1", family: 4 }];
const sensitive = [token, reference, filename, uploadUrl, "private-bytes"].join(
  " ",
);

function message() {
  return {
    ...scope,
    groupId: "C123",
    text: "private caption",
    idempotencyKey: "fixture",
    media: {
      filename,
      mimeType: "image/png",
      bytes: Buffer.from([12, 0, 255, 128, 10, 13]).subarray(1, 5),
    },
  };
}

function fixture({ reserve, upload, ...overrides } = {}) {
  const requests = [];
  const hosts = [];
  const secrets = [];
  const registry = new MessagingAdapterRegistry();
  registry.registerSlack({
    connectionContextFor: () => ({ ...scope }),
    credentialsFor: (context) => ({
      ...context,
      botToken: reference,
      signingSecret: "secret://fixture/signing",
    }),
    resolveSecret: (ref, purpose, { tenantId, connectionId }) => {
      secrets.push({ ref, purpose, tenantId, connectionId });
      return token;
    },
    resolveDns: async (host) => {
      hosts.push(host);
      return publicAnswers;
    },
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init });
      if (requests.length === 1)
        return reserve ? reserve() : Response.json(ticket);
      if (requests.length === 2)
        return upload ? upload() : new Response("OK - 4\n");
      throw new Error("Unexpected extra request");
    },
    ...overrides,
  });
  return {
    adapter: registry.require("slack", "SLACK"),
    requests,
    hosts,
    secrets,
  };
}

async function refused(adapter, input, code = "SLACK_UPLOAD_UNVERIFIED") {
  await assert.rejects(adapter.prepareMedia(input), (error) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.code, code);
    assert.equal(error.retryable, false);
    assert.equal(error.outcomeKnown, code !== "SLACK_UPLOAD_UNVERIFIED");
    assert.equal(error.cause, undefined);
    const exposed = `${error.stack} ${JSON.stringify(error)}`;
    for (const marker of [
      token,
      reference,
      filename,
      "opaque_Ticket",
      "private-bytes",
    ])
      assert.equal(exposed.includes(marker), false);
    return true;
  });
}

test("Slack registry reserves the exact view length and stages raw bytes without sharing or forwarding credentials", async () => {
  const input = message();
  const { adapter, requests, hosts, secrets } = fixture({
    connectionContextFor: () => {
      input.media.bytes.fill(42);
      input.media.filename = "replaced.png";
      return { ...scope };
    },
  });
  assert.deepEqual(await adapter.prepareMedia(input), {
    providerMediaId: ticket.file_id,
  });
  assert.deepEqual(hosts, ["slack.com", "files.slack.com"]);
  assert.deepEqual(secrets, [
    { ref: reference, purpose: "bot token", ...scope },
  ]);
  assert.equal(requests.length, 2);
  const [api, raw] = requests;
  assert.equal(api.url, "https://slack.com/api/files.getUploadURLExternal");
  assert.equal(api.init.headers.authorization, `Bearer ${token}`);
  assert.equal(
    api.init.headers["content-type"],
    "application/x-www-form-urlencoded",
  );
  assert.ok(api.init.body instanceof URLSearchParams);
  assert.deepEqual(
    [...api.init.body],
    [
      ["filename", filename],
      ["length", "4"],
    ],
  );
  assert.equal(raw.url, uploadUrl);
  assert.equal(raw.init.credentials, "omit");
  assert.deepEqual(
    [...new Headers(raw.init.headers)],
    [["content-type", "application/octet-stream"]],
  );
  assert.deepEqual(raw.init.body, Uint8Array.of(0, 255, 128, 10));
  assert.equal(raw.init.body.buffer.byteLength, 4);
  for (const { init } of requests) {
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.ok(init.dispatcher);
  }
  assert.equal(raw.init.dispatcher.destroyed, true);
});

for (const status of [200, 421]) {
  test(`native fetch dispatches the pinned Slack upload once on HTTP ${status}`, async (t) => {
    // The upload owns a fresh DNS-pinned agent. Keep the mock's own agent
    // independent of the spy below native fetch.
    const internal = new Agent();
    internal.dispatch = internal.dispatch.bind(internal);
    const agent = new MockAgent({ agent: internal });
    agent.disableNetConnect();
    t.after(() => agent.close());
    const { origin, pathname } = new URL(uploadUrl);
    agent
      .get(origin)
      .intercept({ method: "POST", path: pathname })
      .reply(status, "OK - 4")
      .persist();
    const dispatch = t.mock.method(
      Agent.prototype,
      "dispatch",
      (options, handler) => agent.dispatch(options, handler),
    );
    const { adapter } = fixture({
      fetchImpl: (url, init) =>
        url.hostname === "slack.com" ? Response.json(ticket) : fetch(url, init),
    });
    if (status === 421) await refused(adapter, message());
    else
      assert.deepEqual(await adapter.prepareMedia(message()), {
        providerMediaId: ticket.file_id,
      });
    agent.assertNoPendingInterceptors();
    assert.equal(dispatch.mock.callCount(), 1);
  });
}

test("Slack accepts the documented HTTP 200 without a receipt body", async () => {
  const { adapter } = fixture({
    upload: () => new Response(null, { status: 200 }),
  });
  assert.deepEqual(await adapter.prepareMedia(message()), {
    providerMediaId: ticket.file_id,
  });
});

test("Slack refuses missing or mismatched tenant, connection and credential evidence before token resolution", async () => {
  for (const [fields, overrides] of [
    [{ tenantId: undefined }],
    [{ tenantId: "tenant-b" }],
    [{ connectionId: "connection-b" }],
    [{ connectionId: "" }],
    [{}, { connectionContextFor: () => undefined }],
    [
      {},
      {
        credentialsFor: () => ({
          ...scope,
          tenantId: "tenant-b",
          botToken: token,
          signingSecret: "fixture",
        }),
      },
    ],
    [
      {},
      {
        credentialsFor: () => ({
          ...scope,
          connectionId: "connection-b",
          botToken: token,
          signingSecret: "fixture",
        }),
      },
    ],
    [
      {},
      {
        credentialsFor: () => {
          throw new Error(sensitive);
        },
      },
    ],
  ]) {
    const { adapter, requests, hosts, secrets } = fixture(overrides);
    await refused(
      adapter,
      { ...message(), ...fields },
      "SLACK_CREDENTIAL_CONTEXT_INVALID",
    );
    assert.deepEqual([requests, hosts, secrets], [[], [], []]);
  }
});

test("Slack rejects missing, pre-staged, oversized and unsafe media before reservation", async () => {
  const { adapter, requests, hosts, secrets } = fixture();
  const input = message();
  const tooLarge = new Uint8Array(maximumMediaBytes(input.media.mimeType) + 1);
  for (const fields of [
    undefined,
    { providerMediaId: "F123" },
    { bytes: [] },
    { bytes: new Uint8Array() },
    { bytes: tooLarge },
    { mimeType: "application/unknown" },
    { mimeType: "__proto__" },
    { mimeType: undefined },
    ...[
      undefined,
      "",
      " ",
      ".",
      "..",
      "a/../b",
      "a\\b",
      "a\nb",
      "a\u202eb",
      "\ud800",
      "a".repeat(121),
    ].map((name) => ({ filename: name })),
  ]) {
    const media = fields && { ...input.media, ...fields };
    await refused(adapter, { ...input, media }, "SLACK_MEDIA_INVALID");
  }
  assert.deepEqual([requests, hosts, secrets], [[], [], []]);
});

test("Slack requires a positive reservation, one valid file ID and a canonical upload target", async () => {
  for (const patch of [
    { ok: false },
    { ok: undefined },
    { ok: 1 },
    { error: sensitive },
    ...[null, 1, "F", "C123", " F123", "F123\n", "F" + "X".repeat(64)].map(
      (file_id) => ({ file_id }),
    ),
    ...[
      undefined,
      null,
      123,
      "broken",
      "http://files.slack.com/upload/v1/abc",
      "https://files.slack.com.evil.example/upload/v1/abc",
      "https://evil.example@files.slack.com/upload/v1/abc",
      "https://files.slack.com:8443/upload/v1/abc",
      "https://127.0.0.1/upload/v1/abc",
      "https://files.slack.com/api/abc",
      "https://files.slack.com/upload/v1/",
      "https://files.slack.com/x/../upload/v1/abc",
      "https://files.slack.com/upload/v1/%2fabc",
      uploadUrl + "?key=value",
      uploadUrl + "#",
      uploadUrl + "/abc",
      uploadUrl + "\n",
      uploadUrl + "a".repeat(2048),
    ].map((upload_url) => ({ upload_url })),
  ]) {
    const { adapter, requests, hosts } = fixture({
      reserve: () => Response.json({ ...ticket, ...patch }),
    });
    await refused(adapter, message());
    assert.equal(requests.length, 1);
    assert.deepEqual(hosts, ["slack.com"]);
  }
});

test("Slack checks public DNS at both steps and refuses mixed answers before sending bytes", async () => {
  for (const blocked of ["slack.com", "files.slack.com"]) {
    for (const answers of [
      [],
      [{ address: "::1", family: 6 }],
      [...publicAnswers, { address: "10.0.0.1", family: 4 }],
    ]) {
      const { adapter, requests, secrets } = fixture({
        resolveDns: async (host) =>
          host === blocked ? answers : publicAnswers,
      });
      await refused(adapter, message());
      assert.equal(requests.length, blocked === "slack.com" ? 0 : 1);
      assert.equal(secrets.length, requests.length);
    }
  }
});

test("Slack never retries or exposes failed, oversized or ambiguous mutations", async () => {
  const failure = () => {
    throw new ProviderError(sensitive, true, sensitive);
  };
  const rejected = [301, 307, 408, 429, 500].map((status) => ({
    status,
    headers: { location: uploadUrl },
  }));
  for (const overrides of [
    { resolveSecret: failure },
    ...[
      failure,
      ...rejected.map((init) => () => Response.json(ticket, init)),
      () => new Response(""),
      () => new Response(sensitive),
      () => new Response("x".repeat(2_000_001)),
    ].map((reserve) => ({ reserve })),
    ...[
      failure,
      ...[{ status: 201 }, { status: 202 }, ...rejected].map(
        (init) => () => new Response("OK - 4", init),
      ),
      () => new Response(null, { status: 204 }),
      () => new Response("OK - 3"),
      () => new Response(null, { headers: { "content-length": "6" } }),
      () =>
        Object.defineProperty(new Response("OK - 4"), "redirected", {
          value: true,
        }),
      () => new Response("OK - 4\nextra"),
      () => new Response(sensitive),
      () => new Response("x".repeat(65)),
      () => new Response("OK - 4", { headers: { "content-length": "65" } }),
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error(sensitive));
            },
          }),
        ),
    ].map((upload) => ({ upload })),
  ]) {
    const { adapter, requests } = fixture(overrides);
    await refused(adapter, message());
    assert.equal(
      requests.length,
      overrides.upload ? 2 : overrides.reserve ? 1 : 0,
    );
  }
});
