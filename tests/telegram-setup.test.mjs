import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";
import {
  stageTelegramBot,
  TelegramBotSetup,
} from "../services/connector-worker/dist/packages/connectors/src/telegram/setup.js";
import {
  createTelegramAdapter,
  TelegramAdapter,
  verifyTelegramWebhookSecret,
} from "../services/connector-worker/dist/packages/connectors/src/telegram/index.js";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";

const scope = {
  tenantId: "10000000-0000-4000-8000-000000000001",
  connectionId: "20000000-0000-4000-8000-000000000002",
};
const other = "30000000-0000-4000-8000-000000000003";
const token = "1234567890:synthetic_token-NeverLog";
const origin = "https://ingress.example";
const base = origin + "/webhooks/channels/telegram/";
const routeToken = "fixture_".repeat(5);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const routeTokenHash = digest(routeToken);
const route = base + routeToken;
const user = {
  id: 1234567890,
  is_bot: true,
  first_name: "NeverLog",
  username: "NeverLog",
};
const info = {
  url: "",
  has_custom_certificate: false,
  pending_update_count: 3,
  last_error_message: "NeverLog " + route,
  ip_address: "192.0.2.1",
};

function fixture() {
  const stored = new Map();
  const calls = [];
  const claims = [];
  const reads = [];
  const replies = {
    getMe: user,
    getWebhookInfo: info,
    setWebhook: true,
    deleteWebhook: true,
  };
  let held = false;
  const deps = {
    webhookOrigin: origin,
    resolveDns: async () => [{ address: "1.1.1.1", family: 4 }],
    reserveStage: async () => true,
    provisioning: {
      async storeRoutingCredential(reference, value) {
        stored.set(reference, value);
      },
      async deleteSecret(reference) {
        stored.delete(reference);
      },
    },
    secrets: {
      async resolveRoutingCredential(reference, owner) {
        reads.push({ reference, owner });
        return stored.get(reference);
      },
    },
    async withBotClaim(request, work) {
      claims.push(request);
      held = true;
      try {
        await work(
          request.operation === "register"
            ? Object.defineProperty({ ...request }, "routeToken", {
                value: routeToken,
              })
            : { ...request, routeTokenHash },
        );
      } finally {
        held = false;
      }
    },
    async fetchImpl(url, init) {
      const method = url.pathname.split("/").at(-1);
      calls.push({
        method,
        url: String(url),
        held,
        body: JSON.parse(init.body),
        redirect: init.redirect,
        bounded: init.signal instanceof AbortSignal,
      });
      const result = replies[method];
      if (result instanceof Error) throw result;
      if (result instanceof Response) return result;
      return Response.json({ ok: true, result });
    },
  };
  const setup = new TelegramBotSetup(deps);
  return {
    setup,
    deps,
    stored,
    calls,
    claims,
    reads,
    replies,
    stage: () => setup.stage(scope, token),
  };
}

function redacted(code, outcomeKnown = true) {
  return (error) => {
    assert.equal(error.code, "TELEGRAM_" + code);
    assert.equal(error.outcomeKnown, outcomeKnown);
    assert.doesNotMatch(
      error.stack + JSON.stringify(error),
      /NeverLog|https?:|secret:|fixture_|192\.0\.2\.1|[a-f0-9]{64}/u,
    );
    return true;
  };
}

async function runtime() {
  const f = fixture();
  const staged = await f.stage();
  f.calls.length = 0;
  f.replies.getWebhookInfo = { ...info, url: route };
  const adapter = (
    health = {
      webhookOrigin: f.deps.webhookOrigin,
      withBotClaim: f.deps.withBotClaim,
    },
  ) =>
    new MessagingAdapterRegistry().registerCanonicalAdapter(
      createTelegramAdapter(
        { ...scope, ...staged },
        {
          fetchImpl: f.deps.fetchImpl,
          resolveDns: f.deps.resolveDns,
          resolveRoutingCredential: f.deps.secrets.resolveRoutingCredential,
          health,
        },
      ),
    );
  return { ...f, staged, adapter };
}

test("configured health adds no calls or claims to inbound authentication", async () => {
  const { adapter, staged, stored, calls, claims, reads } = await runtime();
  const { hmacKey } = stored.get(staged.secretReference);
  const headers = new Headers({ "X-Telegram-Bot-Api-Secret-Token": hmacKey });
  assert.equal(
    await adapter().verifyWebhook({ update_id: 1, poll: {} }, headers),
    true,
  );
  assert.equal(reads.length, 1);
  assert.deepEqual(claims, []);
  assert.deepEqual(calls, []);
});

test("runtime health requires a current claim, exact credential, verified bot and owned webhook on each check", async () => {
  const { adapter, staged, claims, reads, calls, replies } = await runtime();
  const registered = adapter();
  await assert.rejects(registered.getState(other), /outside bound scope/);
  assert.deepEqual(await registered.getState(scope.connectionId), {
    state: "WORKING",
  });
  assert.deepEqual(claims, [{ ...scope, ...staged, operation: "health" }]);
  assert.deepEqual(reads, [
    {
      reference: staged.secretReference,
      owner: { kind: "exact", expectedReference: staged.secretReference },
    },
  ]);
  for (const url of [
    "",
    route.replace(origin, "https://foreign.example"),
    route + "x",
  ]) {
    replies.getWebhookInfo = { ...info, url };
    assert.deepEqual(await registered.getState(scope.connectionId), {
      state: "ACTION_REQUIRED",
    });
  }
  assert.deepEqual(
    calls.map((c) => c.method),
    Array(4).fill(["getMe", "getWebhookInfo"]).flat(),
  );
  assert.ok(calls.every((c) => c.bounded && c.held && c.redirect === "error"));
});

test("runtime cannot infer health from local credentials, stale claims or an unavailable secret", async () => {
  const { adapter, deps, calls, reads, stored, staged } = await runtime();
  const legacy = new TelegramAdapter({
    connectionContextFor: () => scope,
    credentialsFor: () => ({ botToken: token, webhookSecretToken: "legacy" }),
  });
  const unverified = { state: "DEGRADED" };
  assert.deepEqual(await legacy.getState(scope.connectionId), unverified);
  assert.deepEqual(
    await adapter(null).getState(scope.connectionId),
    unverified,
  );
  for (const fields of [
    { tenantId: other },
    { connectionId: other },
    { botId: "42" },
    { secretReference: "secret://stale" },
    { operation: "revoke" },
  ]) {
    const health = {
      webhookOrigin: origin,
      withBotClaim: (request, work) =>
        work({ ...request, routeTokenHash, ...fields }),
    };
    assert.deepEqual(
      await adapter(health).getState(scope.connectionId),
      unverified,
    );
  }
  assert.equal(reads.length, 0);
  const credential = stored.get(staged.secretReference);
  stored.set(staged.secretReference, {
    ...credential,
    accessToken: token.replace("1234567890", "42"),
  });
  assert.deepEqual(await adapter().getState(scope.connectionId), unverified);
  stored.clear();
  assert.deepEqual(await adapter().getState(scope.connectionId), unverified);
  deps.secrets.resolveRoutingCredential = async () => {
    throw new Error(token + route);
  };
  assert.deepEqual(await adapter().getState(scope.connectionId), unverified);
  assert.equal(calls.length, 0);
});

test("runtime fails closed without disclosing identity, token, URL or provider errors", async () => {
  const { adapter, replies, calls } = await runtime();
  const registered = adapter();
  for (const result of [
    Response.json({ ok: false, description: token }, { status: 401 }),
    { ...user, id: 42 },
    { ...user, is_bot: false },
    new Error(token + route),
  ]) {
    replies.getMe = result;
    assert.deepEqual(await registered.getState(scope.connectionId), {
      state: "DEGRADED",
    });
  }
  assert.ok(calls.every((c) => c.method === "getMe"));
  replies.getMe = user;
  replies.getWebhookInfo = { url: route };
  assert.deepEqual(await registered.getState(scope.connectionId), {
    state: "DEGRADED",
  });
});

test("stage authenticates the bot, then writes fresh versioned credentials without returning secrets or profile", async () => {
  const { stage, stored, calls, claims } = fixture();
  const first = await stage();
  const second = await stage();
  const expected = `secret://${scope.tenantId}/connections/${scope.connectionId}/telegram/`;
  assert.ok(first.secretReference.startsWith(expected));
  assert.deepEqual(first, {
    botId: String(user.id),
    secretReference: first.secretReference,
  });
  assert.notEqual(first.secretReference, second.secretReference);
  const saved = stored.get(first.secretReference);
  assert.equal(saved.accessToken, token);
  assert.match(saved.hmacKey, /^[A-Za-z0-9_-]{43}$/u);
  assert.notEqual(saved.hmacKey, stored.get(second.secretReference).hmacKey);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["getMe", "getMe"],
  );
  assert.equal(claims.length, 0);
});

const stageId = "40000000-0000-4000-8000-000000000004";

test("server staging hands verified material to the reservation owner once without serializing it", async () => {
  const { deps, calls } = fixture();
  const handoffs = [];
  const result = await stageTelegramBot(
    {
      fetchImpl: deps.fetchImpl,
      resolveDns: deps.resolveDns,
      async stageCredentials(owner, material) {
        handoffs.push({ owner, material, methods: calls.map((c) => c.method) });
        return { stageId };
      },
    },
    scope,
    token,
  );
  assert.equal(handoffs.length, 1);
  const { owner, material, methods } = handoffs[0];
  assert.deepEqual(methods, ["getMe"]);
  assert.equal(calls.length, 1);
  assert.deepEqual(Reflect.ownKeys(owner).sort(), [
    "botId",
    "connectionId",
    "tenantId",
  ]);
  assert.equal(owner.tenantId, scope.tenantId);
  assert.equal(owner.connectionId, scope.connectionId);
  assert.equal(owner.botId, String(user.id));
  assert.ok(Object.isFrozen(owner));
  // The shared writer reads plain own data properties, including hidden ones.
  assert.deepEqual(Reflect.ownKeys(material), ["primary"]);
  const primary = Object.getOwnPropertyDescriptor(material, "primary").value;
  assert.deepEqual(Reflect.ownKeys(primary).sort(), ["accessToken", "hmacKey"]);
  assert.equal(
    Object.getOwnPropertyDescriptor(primary, "accessToken").value,
    token,
  );
  const key = Object.getOwnPropertyDescriptor(primary, "hmacKey").value;
  assert.match(key, /^[A-Za-z0-9_-]{43}$/u);
  assert.deepEqual(Reflect.ownKeys(result).sort(), ["botId", "stageId"]);
  assert.equal(result.stageId, stageId);
  assert.equal(result.botId, owner.botId);
  for (const value of [owner, material, primary, result]) {
    const serialized = JSON.stringify(value) + inspect(value);
    for (const secret of [key, "NeverLog", stageId, owner.botId])
      assert.ok(!serialized.includes(secret));
  }
});

test("server staging rejects installer overrides and unverified identities before handoff", async () => {
  const { deps, replies, calls } = fixture();
  let writes = 0;
  deps.stageCredentials = async () => {
    writes++;
    return { stageId };
  };
  for (const patch of [
    { botId: String(user.id) },
    { stageId },
    { secretReference: "secret://foreign" },
    { primary: { accessToken: token } },
    { stageCredentials: deps.stageCredentials },
  ])
    await assert.rejects(
      stageTelegramBot(deps, { ...scope, ...patch }, token),
      redacted("INVALID_SCOPE"),
    );
  await assert.rejects(
    stageTelegramBot(deps, scope, token + "/"),
    redacted("INVALID_TOKEN"),
  );
  assert.equal(calls.length, 0);
  for (const result of [
    { ...user, id: 42 },
    { ...user, is_bot: false },
    new Error(token),
  ]) {
    replies.getMe = result;
    await assert.rejects(
      stageTelegramBot(deps, scope, token),
      redacted("IDENTITY_UNVERIFIED"),
    );
  }
  assert.equal(writes, 0);
});

test("stale reservations and uncertain receipts never trigger replay, local writes or cleanup", async () => {
  for (const receipt of [
    null,
    false,
    {},
    { stageId: token },
    { stageId: stageId.replace("-4000-", "-1000-") },
    { stageId, botId: "42" },
    Object.create({ stageId }),
    Object.defineProperty({ stageId }, "secretReference", { value: token }),
    {
      get stageId() {
        return stageId;
      },
    },
    new Error("stale owner " + token),
  ]) {
    const { deps, calls } = fixture();
    const operations = [];
    deps.reserveStage = async () => operations.push("reserve");
    deps.provisioning.storeRoutingCredential = async () =>
      operations.push("store");
    deps.provisioning.deleteSecret = async () => operations.push("delete");
    deps.stageCredentials = async (owner, { primary }) => {
      operations.push("stage");
      if (receipt instanceof Error)
        throw new Error(receipt.message + primary.hmacKey + owner.botId);
      return receipt;
    };
    await assert.rejects(
      stageTelegramBot(deps, scope, token),
      redacted("STAGING_UNCONFIRMED", false),
    );
    assert.deepEqual(operations, ["stage"]);
    assert.deepEqual(
      calls.map((c) => c.method),
      ["getMe"],
    );
  }
});

test("register uses the issued route, verified scoped secret and protected Telegram HTTP transport under claim", async () => {
  const { stage, setup, stored, calls, claims, reads } = fixture();
  const staged = await stage();
  assert.deepEqual(await setup.register(scope, staged), { registered: true });
  assert.deepEqual(claims, [{ ...scope, ...staged, operation: "register" }]);
  assert.deepEqual(reads, [
    {
      reference: staged.secretReference,
      owner: { kind: "exact", expectedReference: staged.secretReference },
    },
  ]);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["getMe", "getMe", "getWebhookInfo", "setWebhook"],
  );
  for (const c of calls) {
    assert.equal(c.url, `https://api.telegram.org/bot${token}/${c.method}`);
    assert.equal(c.redirect, "error");
    assert.ok(c.bounded);
  }
  assert.ok(calls.slice(1).every((c) => c.held));
  const { hmacKey } = stored.get(staged.secretReference);
  assert.deepEqual(stored.get(staged.secretReference), {
    accessToken: token,
    hmacKey,
  });
  assert.deepEqual(calls.at(-1).body, {
    url: route,
    secret_token: hmacKey,
    drop_pending_updates: false,
    allowed_updates: ["message", "edited_message", "callback_query"],
  });
  assert.ok(
    verifyTelegramWebhookSecret(
      new Headers({
        "X-Telegram-Bot-Api-Secret-Token": calls.at(-1).body.secret_token,
      }),
      hmacKey,
    ),
  );
});

test("malformed token, scope and non-bot or mismatched getMe responses cannot stage", async () => {
  const { setup, stage, calls, stored, replies } = fixture();
  for (const invalid of [
    "",
    "123:short",
    token + "/sendMessage",
    token + "\n",
    token + "?query",
    "secret://ref",
    4,
  ]) {
    await assert.rejects(
      setup.stage(scope, invalid),
      redacted("INVALID_TOKEN"),
    );
  }
  await assert.rejects(
    setup.stage({ ...scope, connectionId: "../bad" }, token),
    redacted("INVALID_SCOPE"),
  );
  assert.equal(calls.length, 0);
  for (const result of [
    null,
    {},
    { ...user, is_bot: false },
    { ...user, id: 0 },
    { ...user, id: 123 },
    { ...user, id: String(user.id) },
    { ...user, id: 2 ** 53 },
    new Error(token),
  ]) {
    replies.getMe = result;
    await assert.rejects(stage(), redacted("IDENTITY_UNVERIFIED"));
  }
  assert.equal(stored.size, 0);
});

test("stage reserves an authorized recovery reference before writing and fails closed on refusal", async () => {
  const { stage, stored, deps } = fixture();
  deps.reserveStage = async () => false;
  await assert.rejects(stage(), redacted("RESERVATION_FAILED"));
  deps.reserveStage = async () => {
    throw new Error(token);
  };
  await assert.rejects(stage(), redacted("RESERVATION_FAILED"));
  assert.equal(stored.size, 0);
  let reserved;
  deps.reserveStage = async (candidate) => {
    assert.equal(stored.size, 0);
    reserved = candidate;
    return true;
  };
  const staged = await stage();
  assert.deepEqual(reserved, { ...scope, ...staged });
  assert.ok(stored.has(reserved.secretReference));
});

test("sidecar response loss compensates only the new reference and reports failed cleanup", async () => {
  const { stage, deps, stored } = fixture();
  const previous = await stage();
  deps.provisioning.storeRoutingCredential = async (ref, value) => {
    stored.set(ref, value);
    throw new Error(token);
  };
  await assert.rejects(stage(), redacted("STAGING_FAILED"));
  assert.deepEqual([...stored.keys()], [previous.secretReference]);
  deps.provisioning.deleteSecret = async () => {
    throw new Error(route);
  };
  await assert.rejects(stage(), redacted("STAGING_CLEANUP_FAILED", false));
  assert.ok(stored.has(previous.secretReference));
});

test("a staged reference cannot be used by another tenant or connection or carry installer-supplied URLs", async () => {
  const { setup, stage, reads, claims, calls } = fixture();
  const staged = await stage();
  for (const operation of ["health", "register", "revoke"]) {
    for (const patch of [{ tenantId: other }, { connectionId: other }])
      await assert.rejects(
        setup[operation]({ ...scope, ...patch }, staged),
        redacted("INVALID_REFERENCE"),
      );
    for (const ref of [
      staged.secretReference + "/../other",
      token,
      staged.secretReference.replace("telegram", "meta"),
    ])
      await assert.rejects(
        setup[operation](scope, { ...staged, secretReference: ref }),
        redacted("INVALID_REFERENCE"),
      );
    await assert.rejects(
      setup[operation](scope, { ...staged, url: route }),
      redacted("INVALID_INSTALLATION"),
    );
  }
  assert.equal(claims.length + reads.length, 0);
  assert.equal(calls.length, 1);
});

test("absent, stale, mismatched or malformed claims fail before resolution or webhook calls", async () => {
  const { stage, setup, deps, reads, calls } = fixture();
  const staged = await stage();
  deps.withBotClaim = async () => {};
  await assert.rejects(
    setup.register(scope, staged),
    redacted("CLAIM_REQUIRED"),
  );
  for (const patch of [
    { tenantId: other },
    { connectionId: other },
    { botId: "99" },
    { operation: "health" },
    { secretReference: "secret://wrong" },
    { routeToken: route },
    { routeToken: "tiny" },
    { routeToken: routeToken + "?bad" },
    { routeTokenHash },
    { routeToken: undefined, routeTokenHash },
    { previousRouteTokenHash: "bad" },
  ]) {
    deps.withBotClaim = (request, work) =>
      work({ ...request, routeToken, ...patch });
    await assert.rejects(
      setup.register(scope, staged),
      redacted("CLAIM_REQUIRED"),
    );
  }
  deps.withBotClaim = async () => {
    throw new Error(token);
  };
  await assert.rejects(
    setup.revoke(scope, staged),
    redacted("SETUP_UNAVAILABLE"),
  );
  assert.equal(reads.length, 0);
  assert.equal(calls.length, 1);
});

test("health and revoke require a current digest-only claim before reading credentials", async () => {
  const { stage, setup, deps, reads, calls } = fixture();
  const staged = await stage();
  const otherRevision = await stage();
  for (const operation of ["health", "revoke"]) {
    for (const fields of [
      {},
      { routeToken },
      { routeToken, routeTokenHash },
      { routeTokenHash, previousRouteTokenHash: routeTokenHash },
      { routeTokenHash: routeTokenHash.toUpperCase() },
      { routeTokenHash: routeTokenHash.slice(1) },
      { routeTokenHash: routeTokenHash + "\n" },
      { routeTokenHash: null },
      { routeTokenHash, tenantId: other },
      { routeTokenHash, connectionId: other },
      { routeTokenHash, secretReference: otherRevision.secretReference },
      {
        routeTokenHash,
        operation: operation === "health" ? "revoke" : "health",
      },
    ]) {
      deps.withBotClaim = (request, work) => work({ ...request, ...fields });
      await assert.rejects(
        setup[operation](scope, staged),
        redacted("CLAIM_REQUIRED"),
      );
    }
    deps.withBotClaim = (request, work) =>
      work(
        Object.defineProperty({ ...request, routeTokenHash }, "routeToken", {
          value: routeToken,
        }),
      );
    await assert.rejects(
      setup[operation](scope, staged),
      redacted("CLAIM_REQUIRED"),
    );
  }
  assert.equal(reads.length, 0);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["getMe", "getMe"],
  );
});

test("only a configured public HTTPS origin and allowed Telegram webhook ports can receive updates", async () => {
  const { deps, stage, calls } = fixture();
  const staged = await stage();
  for (const webhookOrigin of [
    "http://ingress.example",
    "https://NeverLog@ingress.example",
    origin + ":9000",
    origin + "/path",
    origin + "?NeverLog",
    origin + "#bad",
    "bad",
  ]) {
    assert.throws(
      () => new TelegramBotSetup({ ...deps, webhookOrigin }),
      redacted("INVALID_ORIGIN"),
    );
  }
  const privateRoute = new TelegramBotSetup({
    ...deps,
    webhookOrigin: "https://127.0.0.1",
  });
  await assert.rejects(
    privateRoute.register(scope, staged),
    redacted("SETUP_UNAVAILABLE"),
  );
  deps.resolveDns = async () => [{ address: "10.1.1.1", family: 4 }];
  await assert.rejects(stage(), redacted("IDENTITY_UNVERIFIED"));
  assert.equal(calls.length, 1);
});

test("credential readback must match the claimed bot and include a valid generated secret", async () => {
  const { stage, setup, stored, replies, calls, deps } = fixture();
  const staged = await stage();
  const value = stored.get(staged.secretReference);
  for (const patch of [
    { hmacKey: "bad!" },
    { accessToken: token + "/path" },
    { hmacKey: "=".repeat(43) },
  ]) {
    stored.set(staged.secretReference, { ...value, ...patch });
    await assert.rejects(
      setup.register(scope, staged),
      redacted("INVALID_CREDENTIAL"),
    );
  }
  stored.set(staged.secretReference, {
    ...value,
    accessToken: token.replace("1234567890", "99"),
  });
  replies.getMe = { ...user, id: 99 };
  await assert.rejects(
    setup.register(scope, staged),
    redacted("INVALID_IDENTITY"),
  );
  deps.secrets.resolveRoutingCredential = async () => {
    throw new Error(route);
  };
  await assert.rejects(
    setup.health(scope, staged),
    redacted("SETUP_UNAVAILABLE"),
  );
  assert.deepEqual(
    calls.map((c) => c.method),
    ["getMe", "getMe"],
  );
});

test("health exposes only route match, pending count and UTC error times, never IP, URL, errors or identity", async () => {
  const { stage, setup, replies, calls } = fixture();
  const staged = await stage();
  for (const [url, state] of [
    [route, "MATCH"],
    ["", "UNSET"],
    ["https://foreign.example/NeverLog", "OTHER"],
  ]) {
    replies.getWebhookInfo = {
      ...info,
      url,
      last_error_date: 1,
      last_synchronization_error_date: 2,
    };
    assert.deepEqual(await setup.health(scope, staged), {
      route: state,
      pendingUpdates: 3,
      lastDeliveryErrorAt: "1970-01-01T00:00:01.000Z",
      lastSyncErrorAt: "1970-01-01T00:00:02.000Z",
    });
  }
  for (const patch of [
    { url: null },
    { pending_update_count: -1 },
    { pending_update_count: "3" },
    { last_error_date: 1e14 },
    { has_custom_certificate: "no" },
  ]) {
    replies.getWebhookInfo = { ...info, ...patch };
    await assert.rejects(
      setup.register(scope, staged),
      redacted("INVALID_WEBHOOK_INFO"),
    );
  }
  assert.ok(calls.every((c) => ["getMe", "getWebhookInfo"].includes(c.method)));
});

test("registration and removal require ok:true and literal true, preserve secrets on rejection or uncertain outcome", async () => {
  for (const [operation, method] of [
    ["register", "setWebhook"],
    ["revoke", "deleteWebhook"],
  ]) {
    const { setup, stage, replies, stored, calls } = fixture();
    const staged = await stage();
    replies.getWebhookInfo = { ...info, url: route };
    for (const rejected of [
      false,
      null,
      "true",
      { accepted: true },
      Response.json({ ok: false, description: token, result: true }),
      Response.json({ ok: true, result: true }, { status: 502 }),
      new Error(token + route),
    ]) {
      replies[method] = rejected;
      await assert.rejects(
        setup[operation](scope, staged),
        redacted("WEBHOOK_UNCONFIRMED", false),
      );
      assert.equal(calls.at(-1).method, method);
      assert.ok(stored.has(staged.secretReference));
    }
  }
});

test("digest ownership requires an exact origin, Telegram path and valid opaque token", async () => {
  const { setup, stage, deps, replies, calls } = fixture();
  const staged = await stage();
  for (const [url, hashedToken] of [
    [route.replace("https:", "http:"), routeToken],
    [route.replace(origin, origin + ".other.example"), routeToken],
    [route.replace(origin, origin + ":8443"), routeToken],
    [route.replace("/telegram/", "/meta/"), routeToken],
    [route.replace("/telegram/", "/other/../telegram/"), routeToken],
    [route + "?bad", routeToken],
    [route + "#bad", routeToken],
    [base + "other_".repeat(7), routeToken],
    [base + routeTokenHash, routeToken],
    ...[
      "",
      "x".repeat(31),
      "x".repeat(257),
      routeToken + "/extra",
      routeToken + "?bad",
      routeToken + "#bad",
      routeToken + "%2F",
    ].map((invalid) => [base + invalid, invalid]),
  ]) {
    replies.getWebhookInfo = { ...info, url };
    deps.withBotClaim = (request, work) =>
      work({ ...request, routeTokenHash: digest(hashedToken) });
    assert.equal((await setup.health(scope, staged)).route, "OTHER");
    await assert.rejects(
      setup.revoke(scope, staged),
      redacted("WEBHOOK_CONFLICT"),
    );
  }
  assert.ok(calls.every((c) => ["getMe", "getWebhookInfo"].includes(c.method)));
});

test("rotate only from an owned previous route, never delete first or replace a foreign webhook", async () => {
  const { setup, stage, replies, stored, calls, deps } = fixture();
  const previous = await stage();
  const next = await stage();
  const old = "old_".repeat(10);
  replies.getWebhookInfo = { ...info, url: base + old };
  await assert.rejects(
    setup.register(scope, next),
    redacted("WEBHOOK_CONFLICT"),
  );
  const previousRouteTokenHash = digest(old);
  deps.withBotClaim = (request, work) =>
    work(
      request.operation === "register"
        ? { ...request, routeToken, previousRouteTokenHash }
        : { ...request, routeTokenHash },
    );
  for (const url of [
    "https://other.example/webhooks/channels/telegram/" + old,
    base + old + "x",
    base + old + "?bad",
  ]) {
    replies.getWebhookInfo = { ...info, url };
    await assert.rejects(
      setup.register(scope, next),
      redacted("WEBHOOK_CONFLICT"),
    );
    await assert.rejects(
      setup.revoke(scope, next),
      redacted("WEBHOOK_CONFLICT"),
    );
  }
  replies.getWebhookInfo = { ...info, url: base + old };
  await assert.rejects(setup.revoke(scope, next), redacted("WEBHOOK_CONFLICT"));
  assert.ok(calls.every((c) => ["getMe", "getWebhookInfo"].includes(c.method)));
  assert.deepEqual(await setup.register(scope, next), { registered: true });
  assert.equal(calls.at(-1).method, "setWebhook");
  assert.equal(calls.at(-1).body.url, route);
  assert.equal(
    calls.at(-1).body.secret_token,
    stored.get(next.secretReference).hmacKey,
  );
  assert.ok(stored.has(previous.secretReference));
});

test("revoke removes only the matching webhook, retains pending updates and can be replayed", async () => {
  const { setup, stage, replies, calls, stored } = fixture();
  const staged = await stage();
  replies.getWebhookInfo = { ...info, url: route };
  assert.deepEqual(await setup.revoke(scope, staged), { revoked: true });
  assert.equal(calls.at(-1).method, "deleteWebhook");
  assert.deepEqual(calls.at(-1).body, { drop_pending_updates: false });
  replies.getWebhookInfo = info;
  assert.deepEqual(await setup.revoke(scope, staged), { revoked: true });
  assert.equal(calls.filter((c) => c.method === "deleteWebhook").length, 1);
  assert.ok(stored.has(staged.secretReference));
});
