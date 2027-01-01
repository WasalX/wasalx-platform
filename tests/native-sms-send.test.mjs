import assert from "node:assert/strict";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { Agent, MockAgent } from "undici";
import { customHttpPresets } from "../services/connector-worker/dist/packages/connectors/src/custom-http/presets.js";
import { createNativeSmsSend } from "../services/connector-worker/dist/packages/connectors/src/sms/send.js";
import { createTwilioSmsAdapter } from "../services/connector-worker/dist/packages/connectors/src/sms/twilio.js";
import { createVonageSmsAdapter } from "../services/connector-worker/dist/packages/connectors/src/sms/vonage-adapter.js";
import { createUnifonicSmsAdapter } from "../services/connector-worker/dist/packages/connectors/src/sms/unifonic-adapter.js";

const scope = { tenantId: "tenant-a", connectionId: "sms-a" };
const prefix = "secret://tenant-a/connections/sms-a/";
const config = { ...scope, sender: "+12025550101" };
const recipient = "+12025550123";
const accountSid = "AC" + "a".repeat(32);
const sid = "SM" + "b".repeat(32);
const text = "أ +&=%\nA";
const encoded = "%D8%A3+%2B%26%3D%25%0AA";
const token = "synthetic+test&v=1";
const apiKey = "abcd1234";
const pins = [{ address: "93.184.216.34", family: 4 }];
const unknown = {
  code: "OUTCOME_UNKNOWN",
  outcomeKnown: false,
  retryable: false,
};
const twilio = {
  preset: "twilioSms",
  config: {
    ...config,
    accountSid,
    inboundUrl: "https://hooks.example.invalid/in",
    statusCallbackUrl: "https://hooks.example.invalid/status?id=1&sig=%2B",
  },
  authTokenRef: prefix + "twilio/token",
};
const vonage = {
  preset: "vonageSms",
  config: {
    ...config,
    signedWebhooks: "HMAC_SHA256",
    webhookPath: "/fixture/vonage",
    apiKeyRef: prefix + "vonage/key",
    apiSecretRef: prefix + "vonage/password",
    signatureSecretRef: prefix + "vonage/signature",
  },
};
const unifonic = {
  preset: "unifonicSms",
  config: {
    ...config,
    accountId: "account-a",
    senderId: "Example-AD",
    appSidRef: prefix + "unifonic/app",
    webhookSecretRef: prefix + "unifonic/dlr",
  },
};
const factories = {
  twilioSms: createTwilioSmsAdapter,
  vonageSms: createVonageSmsAdapter,
  unifonicSms: createUnifonicSmsAdapter,
};

function fixture(binding, options = {}) {
  const provider = customHttpPresets[binding.preset].identity.id;
  const calls = [];
  const submissions = [];
  const requests = [];
  const signals = [];
  const nativeSend = createNativeSmsSend(binding, {
    signal: options.signal,
    async resolve(host, signal) {
      signals.push(signal);
      calls.push(host);
      return options.resolve ? options.resolve() : pins;
    },
    async resolveSecret({ signal, ...lookup }) {
      calls.push(lookup);
      signals.push(signal);
      if (options.resolveSecret) return options.resolveSecret(lookup);
      return lookup.reference === vonage.config.apiKeyRef ? apiKey : token;
    },
    async fetch(url, init) {
      calls.push(url.href);
      requests.push(init);
      return options.respond(url, init);
    },
  });
  const adapter = factories[binding.preset](binding.config, {
    async authorizeSend(input) {
      calls.push(input);
      return options.allow ?? true;
    },
    send: options.wrap ? options.wrap(nativeSend) : nativeSend,
    now: assert.fail,
    resolveSigningKey: assert.fail,
    resolveDelivery: assert.fail,
    resolveWebhookSecret: assert.fail,
    persistWebhook: assert.fail,
    recordSubmission: async ({ submission }) => submissions.push(submission),
  });
  const send = () =>
    adapter.sendCanonicalMessage({
      provider,
      id: "outbox-1",
      conversationId: "thread-1",
      direction: "OUTBOUND",
      externalId: "pending",
      sender: { type: "PHONE", value: config.sender },
      recipients: [{ type: "PHONE", value: recipient }],
      type: "TEXT",
      text,
      sentAt: "2026-01-01T00:00:00.000Z",
    });
  return { send, calls, requests, signals, submissions };
}

const vonageSuccess = {
  "message-count": "1",
  messages: [{ to: "12025550123", status: "0", "message-id": "part-1" }],
};

for (const { binding, url, refs, basic, body, respond, externalId } of [
  {
    binding: twilio,
    url: `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    refs: [twilio.authTokenRef],
    basic: accountSid + ":" + token,
    body: `To=%2B12025550123&Body=${encoded}&From=%2B12025550101&StatusCallback=https%3A%2F%2Fhooks.example.invalid%2Fstatus%3Fid%3D1%26sig%3D%252B`,
    respond: () => Response.json({ sid, status: "queued" }, { status: 201 }),
    externalId: sid,
  },
  {
    binding: vonage,
    url: "https://rest.nexmo.com/sms/json",
    refs: [vonage.config.apiKeyRef, vonage.config.apiSecretRef],
    basic: apiKey + ":" + token,
    body: `from=12025550101&to=12025550123&text=${encoded}&type=unicode&status-report-req=true`,
    respond: () => Response.json(vonageSuccess),
    externalId: "part-1",
  },
  {
    binding: unifonic,
    url: "https://el.cloud.unifonic.com/rest/SMS/messages",
    refs: [unifonic.config.appSidRef],
    body: `AppSid=synthetic%2Btest%26v%3D1&SenderID=Example-AD&Recipient=12025550123&Body=${encoded}&responseType=JSON&async=false`,
    respond: () =>
      new Response(
        '{"success":true,"errorCode":"ER-00","data":{"MessageID":9223372036854775807,"Recipient":"12025550123","Status":"Sent"}}',
      ),
    externalId: "9223372036854775807",
  },
]) {
  const {
    identity: { id: provider },
  } = customHttpPresets[binding.preset];
  test(`${provider} native fetch sends the form only once on HTTP 421`, async (t) => {
    // Keep MockAgent's internal dispatcher independent of the pinned agent spy.
    const internal = new Agent();
    internal.dispatch = internal.dispatch.bind(internal);
    const agent = new MockAgent({ agent: internal });
    agent.disableNetConnect();
    t.after(() => agent.close());
    const { origin, pathname } = new URL(url);
    const pool = agent.get(origin);
    pool.intercept({ method: "POST", path: pathname }).reply(421, {}).persist();
    // Observe the pinned agent below fetch's internal retry loop.
    const bodies = [];
    t.mock.method(Agent.prototype, "dispatch", (options, handler) => {
      void buffer(options.body).then((bytes) => {
        bodies.push(bytes);
        agent.dispatch(options, handler);
      });
      return true;
    });
    const { send } = fixture(binding, { respond: fetch });
    await assert.rejects(send(), unknown);
    agent.assertNoPendingInterceptors();
    assert.equal(bodies.length, 1);
    assert.deepEqual(bodies[0], Buffer.from(body));
  });

  test(
    provider +
      " authorizes before DNS and secrets, pins a single UTF-8 form and preserves the submission ID",
    async () => {
      const { send, calls, requests, signals } = fixture(binding, { respond });
      assert.equal((await send()).externalId, externalId);
      assert.deepEqual(calls, [
        { ...scope, recipient },
        new URL(url).hostname,
        ...refs.map((reference) => ({ ...scope, provider, reference })),
        url,
      ]);
      const [init] = requests;
      assert.equal(init.method, "POST");
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "error");
      assert.ok(init.dispatcher.destroyed);
      assert.ok(signals.every((signal) => signal === init.signal));
      assert.deepEqual(init.headers, {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        ...(basic && {
          Authorization: "Basic " + Buffer.from(basic).toString("base64"),
        }),
      });
      assert.deepEqual(Buffer.from(init.body), Buffer.from(body));
    },
  );

  test(
    provider +
      " suppression and mixed public/private DNS deny before credential lookup",
    async () => {
      const denied = fixture(binding, { allow: false });
      await assert.rejects(denied.send(), { code: "SMS_SEND_BLOCKED" });
      assert.deepEqual(denied.calls, [{ ...scope, recipient }]);
      const blocked = fixture(binding, {
        resolve: () => [...pins, { address: "127.0.0.1", family: 4 }],
      });
      await assert.rejects(blocked.send(), unknown);
      assert.deepEqual(blocked.calls, [
        { ...scope, recipient },
        new URL(url).hostname,
      ]);
    },
  );
}

test("wrong scope, account, callback, credential, endpoint or retry count cannot reach DNS or secrets", async () => {
  for (const [binding, change] of [
    [twilio, { connectionId: "sms-b" }],
    [twilio, { accountId: "AC" + "b".repeat(32) }],
    [
      twilio,
      {
        fields: {
          To: recipient,
          From: config.sender,
          Body: text,
          StatusCallback: "https://other.example.invalid/",
        },
      },
    ],
    [vonage, { tenantId: "tenant-b" }],
    [
      vonage,
      {
        auth: {
          scheme: "BASIC",
          username: vonage.config.apiKeyRef,
          password: vonage.config.signatureSecretRef,
        },
      },
    ],
    [vonage, { url: "https://other.example.invalid/" }],
    [unifonic, { appSidRef: unifonic.config.webhookSecretRef }],
    [unifonic, { url: "https://other.example.invalid/" }],
    [unifonic, { retries: 1 }],
  ]) {
    const { send, calls } = fixture(binding, {
      wrap: (native) => (request) => native(Object.assign(request, change)),
    });
    await assert.rejects(send(), unknown);
    assert.deepEqual(calls, [{ ...scope, recipient }]);
  }
  for (const authTokenRef of [
    token,
    prefix + "vonage/key",
    prefix + "twilio/../token",
    "secret://tenant-b/connections/sms-a/twilio/token",
  ])
    assert.throws(() => fixture({ ...twilio, authTokenRef }), {
      message: "Invalid native SMS transport binding",
    });
});

test("only the authorized request can submit once to the approved number", async () => {
  for (const wrap of [
    (native) => (request) => native({ ...request }),
    (native) => (request) => {
      request.fields.To = "+12025550199";
      return native(request);
    },
  ]) {
    const { send, calls } = fixture(twilio, { wrap });
    await assert.rejects(send(), unknown);
    assert.deepEqual(calls, [{ ...scope, recipient }]);
  }
  let replay;
  const { send, requests, signals } = fixture(twilio, {
    respond: () => Response.json({ sid }, { status: 201 }),
    wrap: (native) => (request) => {
      replay = () => native(request);
      return native(request);
    },
  });
  assert.equal((await send()).externalId, sid);
  assert.deepEqual(await replay(), { state: "OUTCOME_UNKNOWN", attempts: 1 });
  assert.equal(requests.length, 1);
  assert.equal(signals.length, 2);
});

test("invalid or failed secret resolution exposes no credentials and never calls fetch", async () => {
  for (const resolveSecret of [
    () => undefined,
    () => twilio.authTokenRef,
    () => token + "\n",
    () => {
      throw new Error(token);
    },
  ]) {
    const { send, requests, signals } = fixture(twilio, { resolveSecret });
    await assert.rejects(send(), {
      ...unknown,
      message: "SMS delivery outcome unknown",
    });
    assert.equal(signals.length, 2);
    assert.equal(requests.length, 0);
  }
});

test("enforces the wire byte limit after form encoding", async () => {
  const { send, requests } = fixture(twilio, {
    wrap: (native) => (request) => {
      request.fields.Body = "أ".repeat(12000);
      return native(request);
    },
  });
  await assert.rejects(send(), unknown);
  assert.equal(requests.length, 0);
});

test("redirects, oversized or malformed responses, network errors and ambiguous status never replay", async () => {
  const max = customHttpPresets.twilioSms.outbound.maxResponseBytes;
  for (const respond of [
    () => Response.redirect("https://other.example.invalid/"),
    () =>
      Response.json(
        { sid },
        { status: 201, headers: { "content-length": String(max + 1) } },
      ),
    () =>
      new Response(JSON.stringify({ sid }) + " ".repeat(max), { status: 201 }),
    () => new Response("{" + token, { status: 201 }),
    () => Response.json({ sid }, { status: 503 }),
    () => Response.json({ sid }, { status: 408 }),
    () => Response.json({ sid }, { status: 421 }),
    () => {
      throw new Error(token);
    },
  ]) {
    const { send, requests } = fixture(twilio, { respond });
    await assert.rejects(send(), {
      ...unknown,
      message: "SMS delivery outcome unknown",
    });
    assert.equal(requests.length, 1);
    assert.ok(requests[0].dispatcher.destroyed);
  }
  const limited = fixture(twilio, {
    respond: () =>
      Response.json(
        { message: token },
        { status: 429, headers: { "retry-after": "1" } },
      ),
  });
  await assert.rejects(limited.send(), {
    code: "TWILIO_REJECTED",
    retryable: false,
  });
  assert.equal(limited.requests.length, 1);
});

test("failed Vonage status still reconciles accepted IDs and Unifonic retains definite rejections", async () => {
  const ambiguous = fixture(vonage, {
    respond: () => Response.json(vonageSuccess, { status: 503 }),
  });
  await assert.rejects(ambiguous.send(), unknown);
  assert.deepEqual(ambiguous.submissions, [
    {
      recipient,
      outcome: "UNKNOWN",
      partIds: ["part-1"],
      errorCodes: [],
      retryable: false,
    },
  ]);
  const denied = fixture(unifonic, {
    respond: () =>
      Response.json({ success: false, errorCode: "ER-04" }, { status: 400 }),
  });
  await assert.rejects(denied.send(), {
    code: "UNIFONIC_REJECTED",
    retryable: false,
  });
  assert.equal(denied.requests.length, 1);
});

test("one deadline covers DNS, resolver, headers and streaming response even when a dependency ignores abort", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { timeoutMs } = customHttpPresets.twilioSms.outbound;
  for (const phase of ["dns", "resolver", "headers", "body"]) {
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    function stall() {
      started.resolve();
      return pending.promise;
    }
    const { send, requests, signals } = fixture(twilio, {
      resolve: () => (phase === "dns" ? stall() : pins),
      resolveSecret: () => {
        if (phase === "resolver") return stall();
        t.mock.timers.tick(timeoutMs - 1);
        return token;
      },
      respond: () =>
        phase === "headers"
          ? stall()
          : new Response(
              new ReadableStream({ pull: stall }, { highWaterMark: 0 }),
              { status: 201 },
            ),
    });
    const result = send();
    await started.promise;
    t.mock.timers.tick(requests.length ? 1 : timeoutMs);
    await assert.rejects(result, unknown);
    pending.resolve(phase === "dns" ? pins : token);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, ["dns", "resolver"].includes(phase) ? 0 : 1);
    for (const { dispatcher, signal } of requests) {
      assert.ok(dispatcher.destroyed);
      assert.equal(signal, signals[0]);
    }
    for (const signal of signals) assert.ok(signal.aborted);
  }
});

test("caller cancellation stops before DNS and cancels in-flight sends", async () => {
  const controller = new AbortController();
  const current = fixture(twilio, {
    signal: controller.signal,
    respond: () => {
      controller.abort();
      return Response.json({ sid }, { status: 201 });
    },
  });
  await assert.rejects(current.send(), unknown);
  assert.equal(current.requests.length, 1);
  assert.ok(current.requests[0].signal.aborted);
  const next = fixture(twilio, { signal: controller.signal });
  await assert.rejects(next.send(), unknown);
  assert.deepEqual(next.calls, [{ ...scope, recipient }]);
});
