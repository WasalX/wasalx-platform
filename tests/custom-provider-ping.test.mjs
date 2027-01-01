import assert from "node:assert/strict";
import dns from "node:dns/promises";
import test from "node:test";
import tls from "node:tls";
import { Agent, MockAgent } from "undici";
import {
  customHttpPresets,
  executeCustomOutbound,
  pingCustomProvider,
} from "../services/connector-worker/dist/packages/connectors/src/custom-http/index.js";

const url = "https://provider.example.test/send/{{/id}}?key=do-not-leak";
const v4 = { address: "93.184.216.34", family: 4 };
const v6 = { address: "2606:4700::1111", family: 6 };
const resolve = async () => [v4, v6];

function diagnostic(result, code, status = null) {
  const { latencyMs } = result;
  assert.ok(Number.isSafeInteger(latencyMs) && latencyMs >= 0);
  assert.deepEqual(result, { code, status, latencyMs });
}

test("ping sends only HEAD to the pinned origin, never follows a redirect or reads a provider payload", async (t) => {
  const mock = new MockAgent();
  mock.disableNetConnect();
  t.after(() => mock.close());
  const origin = `https://${v4.address}`;
  const pool = mock.get(origin);
  const dispatch = t.mock.method(
    Agent.prototype,
    "dispatch",
    pool.dispatch.bind(pool),
  );
  for (const status of [200, 302, 401, 405, 421, 503]) {
    pool
      .intercept({ method: "HEAD", path: "/" })
      .reply(status, "sensitive body", {
        headers: { location: "https://127.0.0.1", "set-cookie": "sensitive" },
      });
    const result = await pingCustomProvider(url, { resolve });
    diagnostic(
      result,
      status === 302 ? "REDIRECT_BLOCKED" : "REACHABLE",
      status,
    );
    assert.equal(dispatch.mock.callCount(), 1);
    const [call] = dispatch.mock.calls;
    const [{ signal, ...options }] = call.arguments;
    assert.deepEqual(options, {
      origin,
      method: "HEAD",
      path: "/",
      headers: { host: "provider.example.test" },
      idempotent: false,
    });
    assert.ok(signal instanceof AbortSignal);
    assert.equal(call.this.destroyed, true);
    dispatch.mock.resetCalls();
  }
});

test("ping rejects malformed origins and alternate private IP spellings before DNS or HTTP", async (t) => {
  let calls = 0;
  const forbidden = async () => {
    calls++;
  };
  t.mock.method(Agent.prototype, "request", forbidden);
  for (const raw of [
    "http://provider.example.test",
    "https://provider.example.test:8443",
    "https://user:pass@provider.example.test",
    "https://{{/host}}.example.test",
    "https://provider.example.test/\r\n",
    url + "#fragment",
    "not a URL",
  ])
    diagnostic(
      await pingCustomProvider(raw, { resolve: forbidden }),
      "INVALID_URL",
    );
  for (const host of [
    "0x7f000001",
    "169.254.169.254",
    "168.63.129.16",
    "[::1]",
    "[::ffff:7f00:1]",
    "[64:ff9b::a9fe:a9fe]",
    "[2002:7f00:1::]",
    "[fd00::1]",
  ])
    diagnostic(
      await pingCustomProvider("https://" + host, {
        resolve: forbidden,
      }),
      "PRIVATE_ADDRESS",
    );
  assert.equal(calls, 0);
});

test("ping refuses mixed, invalid and missing answers and redacts DNS and TLS errors", async (t) => {
  let calls = 0;
  t.mock.method(Agent.prototype, "request", async () => {
    calls++;
    throw new Error(url);
  });
  for (const bad of [
    { address: "10.0.0.1", family: 4 },
    { address: "fe80::1", family: 6 },
    { address: v4.address, family: 6 },
    { address: "invalid", family: 4 },
  ])
    diagnostic(
      await pingCustomProvider(url, { resolve: async () => [v4, bad] }),
      "PRIVATE_ADDRESS",
    );
  for (const lookup of [
    async () => [],
    async () => {
      throw new Error(url);
    },
  ])
    diagnostic(
      await pingCustomProvider(url, { resolve: lookup }),
      "DNS_FAILED",
    );
  assert.equal(calls, 0);
  diagnostic(await pingCustomProvider(url, { resolve }), "CONNECTION_FAILED");
  assert.equal(calls, 1);
});

test("ping connects directly to the checked IP and verifies TLS against the provider identity", async (t) => {
  const connections = [];
  t.mock.method(tls, "connect", (options) => {
    connections.push(options);
    throw new Error("synthetic stop before any socket opens");
  });
  const hostname = "provider.example.test";
  for (const [target, answers, pin, servername] of [
    [url, [v4, v6], v4, hostname],
    [url, [v6], v6, hostname],
    [`https://${v4.address}/send`, [], v4, null],
    [`https://[${v6.address}]/send`, [], v6, null],
  ]) {
    const lookups = [];
    const result = await pingCustomProvider(target, {
      resolve: async (host) => {
        lookups.push(host);
        return answers;
      },
    });
    diagnostic(result, "CONNECTION_FAILED");
    assert.deepEqual(lookups, answers.length ? [hostname] : []);
    assert.equal(connections.length, 1);
    const options = connections.pop();
    assert.equal(options.host, pin.address);
    assert.equal(Number(options.port), 443);
    assert.equal(options.servername, servername);
    assert.notEqual(options.rejectUnauthorized, false);
    assert.equal(options.checkServerIdentity, undefined);
    for (const all of [true, false]) {
      const seen = [];
      options.lookup(hostname, { all }, (...reply) => seen.push(reply));
      assert.deepEqual(seen, [
        all ? [null, [pin]] : [null, pin.address, pin.family],
      ]);
    }
  }
});

test("sender and credential exchange retain the original TLS name and pinned lookup", async (t) => {
  const connect = tls.connect;
  const seen = [];
  let all;
  t.mock.method(tls, "connect", (options) => {
    assert.equal(options.host, "provider.example.test");
    return connect({
      ...options,
      autoSelectFamily: all,
      lookup(host, opts, done) {
        options.lookup(host, opts, (...answer) => {
          seen.push([options.servername, Boolean(opts.all), ...answer]);
          // Stop before Node can open a socket or consult another resolver.
          done(new Error("synthetic stop"));
        });
      },
    });
  });
  const definition = structuredClone(customHttpPresets.genericRestWebhookChat);
  definition.outbound.url = "https://provider.example.test/send";
  const send = () =>
    executeCustomOutbound(
      definition,
      {
        messageId: "one",
        participantId: "synthetic",
        participantPhone: "synthetic",
        text: "test",
      },
      "one",
      () => "synthetic",
      { resolve },
    );
  for (all of [true, false])
    await assert.rejects(send, { code: "OUTCOME_UNKNOWN" });
  all = true;
  definition.auth = {
    scheme: "OAUTH2_CLIENT_CREDENTIALS",
    tokenUrl: "https://provider.example.test/token",
    clientId: "secret://synthetic/id",
    clientSecret: "secret://synthetic/token",
  };
  await assert.rejects(send, { code: "AUTH_FAILED" });
  assert.deepEqual(seen, [
    ["provider.example.test", true, null, [v4]],
    ["provider.example.test", false, null, v4.address, 4],
    ["provider.example.test", true, null, [v4]],
  ]);
});

test("one deadline covers both DNS and HTTP, cancels pending resolution and never sends late", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lookup = Promise.withResolvers();
  const cancel = t.mock.method(dns.Resolver.prototype, "cancel", () => {});
  t.mock.method(dns.Resolver.prototype, "resolve4", () => lookup.promise);
  t.mock.method(dns.Resolver.prototype, "resolve6", async () => [v6.address]);
  const started = Promise.withResolvers();
  const requests = t.mock.method(Agent.prototype, "request", ({ signal }) => {
    started.resolve(signal);
    return new Promise(() => {});
  });
  const pending = pingCustomProvider(url);
  t.mock.timers.tick(5000);
  diagnostic(await pending, "TIMEOUT");
  assert.equal(cancel.mock.callCount(), 1);
  lookup.resolve([v4.address]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.mock.callCount(), 0);

  const slow = pingCustomProvider(url, {
    resolve: async () => {
      t.mock.timers.tick(4000);
      return [v4];
    },
  });
  const signal = await started.promise;
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1000);
  diagnostic(await slow, "TIMEOUT");
  assert.equal(signal.aborted, true);
});
