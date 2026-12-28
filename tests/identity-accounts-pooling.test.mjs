import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { IdentityAccountsService } from "../services/control-api/dist/identity-accounts.service.js";

const email = "person@example.test";
const unavailable = (error) =>
  error.getStatus() === 503 &&
  error.getResponse().code === "IDENTITY_PROVIDER_UNAVAILABLE";

test("callers with an expired token share one token request", async (t) => {
  const identity = await identityProvider(t);
  const accounts = new IdentityAccountsService();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  assert.equal(await accounts.state(email), "none");
  assert.equal(identity.tokens, 1);

  t.mock.timers.tick(271_000);
  const states = await Promise.all(
    Array.from({ length: 10 }, () => accounts.state(email)),
  );
  assert.deepEqual(new Set(states), new Set(["none"]));
  assert.equal(identity.tokens, 2);
  assert.deepEqual(
    new Set(identity.lookups.slice(2).map(({ token }) => token)),
    new Set(["token-2"]),
    "an expired token is never sent",
  );
});

test("a failed token request fails its callers and is not remembered", async (t) => {
  const identity = await identityProvider(t);
  const accounts = new IdentityAccountsService();
  for (const [status, body] of [
    [500, {}],
    [401, { error: "invalid_client" }],
    [200, { expires_in: 300 }],
  ]) {
    const before = identity.tokens;
    identity.onToken = () => [status, body];
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => accounts.credentials("person")),
    );
    assert.ok(results.every(({ reason }) => reason && unavailable(reason)));
    assert.equal(identity.tokens, before + 1);
  }
  assert.equal(identity.credentialReads.length, 0);

  identity.onToken = undefined;
  assert.deepEqual(await accounts.credentials("person"), []);
  assert.equal(identity.tokens, 4);
});

test("callers whose token was revoked share one replacement", async (t) => {
  const identity = await identityProvider(t);
  const accounts = new IdentityAccountsService();
  await accounts.credentials("person");
  identity.rejected.add("token-1");
  await Promise.all(
    Array.from({ length: 10 }, () => accounts.credentials("person")),
  );
  assert.equal(identity.tokens, 2);
});

test("a second 401 is final and does not loop", async (t) => {
  const identity = await identityProvider(t);
  const accounts = new IdentityAccountsService();
  identity.rejected.add("token-1").add("token-2");
  await assert.rejects(accounts.credentials("person"), unavailable);
  assert.deepEqual(identity.credentialReads, ["token-1", "token-2"]);
  assert.deepEqual(await accounts.credentials("person"), []);
  assert.equal(identity.tokens, 3);
});

test("a 401 starts a new token request, and an older one cannot replace its token", async (t) => {
  const identity = await identityProvider(t);
  const accounts = new IdentityAccountsService();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await accounts.credentials("warm");

  // One request is still travelling with token-1 when that token expires.
  const rejection = gate();
  const travelling = gate();
  identity.onCredentials = async (subject) => {
    if (subject !== "early") return undefined;
    identity.onCredentials = undefined;
    travelling.open();
    await rejection.opened;
    return [401, {}];
  };
  const early = accounts.credentials("early");
  await travelling.opened;
  t.mock.timers.tick(271_000);

  // The next caller asks for token-2, and the answer is slow.
  const slowToken = gate();
  const slowStarted = gate();
  identity.onToken = async (number) => {
    if (number !== 2) return undefined;
    slowStarted.open();
    await slowToken.opened;
    return undefined;
  };
  const late = accounts.credentials("late");
  await slowStarted.opened;

  // The 401 arrives now. Joining the slow request would wait forever here.
  identity.rejected.add("token-1").add("token-2");
  rejection.open();
  assert.deepEqual(await early, []);
  assert.equal(identity.tokens, 3);
  assert.equal(identity.credentialReads.at(-1), "token-3");

  slowToken.open();
  assert.deepEqual(await late, []);
  assert.deepEqual(identity.credentialReads.slice(-2), ["token-2", "token-3"]);
  await accounts.credentials("after");
  assert.equal(identity.credentialReads.at(-1), "token-3");
  assert.equal(identity.tokens, 3);
});

test("shutdown forgets the token, also one that is still on its way", async (t) => {
  const identity = await identityProvider(t);
  const accounts = new IdentityAccountsService();
  await accounts.credentials("person");
  accounts.onModuleDestroy();
  assert.equal(accounts.token, undefined);

  const slowToken = gate();
  const started = gate();
  identity.onToken = async () => {
    started.open();
    await slowToken.opened;
    return undefined;
  };
  const running = accounts.credentials("person");
  await started.opened;
  accounts.onModuleDestroy();
  slowToken.open();
  assert.deepEqual(await running, []);
  assert.equal(accounts.token, undefined);
});

test("email and user name are looked up together, and the email match wins", async (t) => {
  const identity = await identityProvider(t);
  const accounts = new IdentityAccountsService();
  const ready = { id: "by-email", emailVerified: true };
  const reserved = { id: "by-username", requiredActions: ["UPDATE_PASSWORD"] };
  let users;
  let finishOrder;
  let pending;
  let maxConcurrent;
  // Each answer waits for both lookups, so lookups in sequence would time out.
  identity.onLookup = async (field) => {
    pending.count += 1;
    maxConcurrent = Math.max(maxConcurrent, pending.count);
    if (pending.count === 2) pending.both.open();
    await pending.both.opened;
    if (field === finishOrder[1]) await pending.first.opened;
    else setImmediate(pending.first.open);
    pending.count -= 1;
    return [200, users[field] ? [users[field]] : []];
  };
  for (const order of [
    ["email", "username"],
    ["username", "email"],
  ]) {
    for (const [found, expected] of [
      [{ email: ready, username: reserved }, "ready"],
      [{ email: reserved, username: ready }, "reserved"],
      [{ email: ready }, "ready"],
      [{ username: reserved }, "reserved"],
      [{}, "none"],
    ]) {
      users = found;
      finishOrder = order;
      maxConcurrent = 0;
      pending = { count: 0, both: gate(), first: gate() };
      assert.equal(await accounts.state(email), expected);
      assert.equal(maxConcurrent, 2);
    }
  }
});

test("a failed lookup fails the search unless the email already matched", async (t) => {
  const identity = await identityProvider(t);
  const accounts = new IdentityAccountsService();
  const user = { id: "person", emailVerified: true };
  const answers = {};
  identity.onLookup = (field) => answers[field];

  answers.email = [200, [user]];
  answers.username = [500, {}];
  assert.equal(await accounts.state(email), "ready");

  answers.email = [200, []];
  await assert.rejects(accounts.state(email), unavailable);

  answers.email = [500, {}];
  answers.username = [200, [user]];
  await assert.rejects(accounts.state(email), unavailable);

  answers.email = [200, [{ id: 7 }]];
  await assert.rejects(accounts.state(email), unavailable);
});

test("unread error bodies are cancelled", async (t) => {
  const identity = await identityProvider(t);
  const accounts = new IdentityAccountsService();
  const cancelled = [];
  const send = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (...args) => {
    const response = await send(...args);
    const { body } = response;
    const cancel = body.cancel.bind(body);
    body.cancel = (reason) => {
      cancelled.push(response.status);
      return cancel(reason);
    };
    return response;
  });

  identity.onToken = () => [500, { error: "synthetic" }];
  await assert.rejects(accounts.credentials("person"), unavailable);
  assert.deepEqual(cancelled.splice(0), [500]);
  identity.onToken = undefined;

  identity.rejected.add("token-2");
  assert.deepEqual(await accounts.credentials("person"), []);
  assert.deepEqual(cancelled.splice(0), [401]);

  identity.onLookup = (field) =>
    field === "email" ? [500, { error: "synthetic" }] : [200, []];
  await assert.rejects(accounts.state(email), unavailable);
  assert.deepEqual(cancelled.splice(0), [500]);

  identity.onLookup = undefined;
  identity.onCreate = () => [500, { error: "synthetic" }];
  await assert.rejects(
    accounts.create({ email, password: "Synthetic-Pass-1" }),
    unavailable,
  );
  assert.deepEqual(cancelled, [500]);
});

function gate() {
  const { promise, resolve } = Promise.withResolvers();
  return { opened: promise, open: () => resolve() };
}

/** Issues token-1, token-2, ...; a hook answers in its place by returning [status, body]. */
async function identityProvider(t) {
  const state = {
    tokens: 0,
    rejected: new Set(),
    lookups: [],
    credentialReads: [],
    onToken: undefined,
    onLookup: undefined,
    onCredentials: undefined,
    onCreate: undefined,
  };
  const answer = async (request) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname === "/realms/staff/protocol/openid-connect/token") {
      const number = ++state.tokens;
      return (
        (await state.onToken?.(number)) ?? [
          200,
          { access_token: `token-${number}`, expires_in: 300 },
        ]
      );
    }
    const token = request.headers.authorization?.replace("Bearer ", "");
    const path = url.pathname.replace("/admin/realms/staff/users", "");
    if (path) state.credentialReads.push(token);
    if (state.rejected.has(token)) return [401, {}];
    if (path)
      return (await state.onCredentials?.(path.split("/")[1])) ?? [200, []];
    if (request.method === "POST") return state.onCreate();
    const field = url.searchParams.has("email") ? "email" : "username";
    state.lookups.push({ field, token });
    return (await state.onLookup?.(field)) ?? [200, []];
  };
  const server = createServer(async (request, response) => {
    request.resume();
    const [status, body] = await answer(request);
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const settings = {
    OIDC_JWKS_URI: `http://127.0.0.1:${server.address().port}/realms/staff/protocol/openid-connect/certs`,
    IDENTITY_PROVISIONER_CLIENT_SECRET: "synthetic-provisioner-secret",
  };
  const previous = Object.fromEntries(
    Object.keys(settings).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, settings);
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return state;
}
