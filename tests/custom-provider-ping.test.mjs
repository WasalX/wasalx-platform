import assert from "node:assert/strict";
import dns from "node:dns/promises";
import test from "node:test";
import tls from "node:tls";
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

test("ping sends only HEAD to the origin, never follows a redirect or reads a provider payload", async () => {
  for (const status of [200, 302, 401, 405, 503]) {
    const calls = [];
    const result = await pingCustomProvider(url, {
      resolve,
      fetch: async (target, options) => {
        calls.push([target.href, options]);
        return new Response("sensitive body", {
          status,
          headers: { location: "https://127.0.0.1", "set-cookie": "sensitive" },
        });
      },
    });
    diagnostic(
      result,
      status === 302 ? "REDIRECT_BLOCKED" : "REACHABLE",
      status,
    );
    assert.equal(calls.length, 1);
    const [[target, { dispatcher, signal, ...options }]] = calls;
    assert.equal(target, "https://provider.example.test/");
    assert.deepEqual(options, {
      method: "HEAD",
      credentials: "omit",
      redirect: "manual",
    });
    assert.ok(signal instanceof AbortSignal);
    assert.equal(dispatcher.destroyed, true);
  }
});

test("ping rejects malformed origins and alternate private IP spellings before DNS or HTTP", async () => {
  let calls = 0;
  const forbidden = async () => {
    calls++;
  };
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
      await pingCustomProvider(raw, { resolve: forbidden, fetch: forbidden }),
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
        fetch: forbidden,
      }),
      "PRIVATE_ADDRESS",
    );
  assert.equal(calls, 0);
});

test("ping refuses mixed, invalid and missing answers and redacts DNS and TLS errors", async () => {
  let calls = 0;
  const fetch = async () => {
    calls++;
    throw new Error(url);
  };
  for (const bad of [
    { address: "10.0.0.1", family: 4 },
    { address: "fe80::1", family: 6 },
    { address: v4.address, family: 6 },
    { address: "invalid", family: 4 },
  ])
    diagnostic(
      await pingCustomProvider(url, { resolve: async () => [v4, bad], fetch }),
      "PRIVATE_ADDRESS",
    );
  for (const lookup of [
    async () => [],
    async () => {
      throw new Error(url);
    },
  ])
    diagnostic(
      await pingCustomProvider(url, { resolve: lookup, fetch }),
      "DNS_FAILED",
    );
  assert.equal(calls, 0);
  diagnostic(
    await pingCustomProvider(url, { resolve, fetch }),
    "CONNECTION_FAILED",
  );
  assert.equal(calls, 1);
});

test("actual fetch and undici pass the checked pin to both Node lookup modes with the original TLS hostname", async (t) => {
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
  for (all of [true, false]) {
    const result = await pingCustomProvider(url, { resolve });
    diagnostic(result, "CONNECTION_FAILED");
  }
  // The existing sender and credential exchange use the same Node callback.
  all = true;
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
  await assert.rejects(send, { code: "OUTCOME_UNKNOWN" });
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
    ["provider.example.test", true, null, [v4]],
  ]);
});

test("one deadline covers both DNS and HTTP, cancels pending resolution and never sends late", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lookup = Promise.withResolvers();
  const cancel = t.mock.method(dns.Resolver.prototype, "cancel", () => {});
  t.mock.method(dns.Resolver.prototype, "resolve4", () => lookup.promise);
  t.mock.method(dns.Resolver.prototype, "resolve6", async () => [v6.address]);
  let requests = 0;
  const fetch = async () => {
    requests++;
  };
  const pending = pingCustomProvider(url, { fetch });
  t.mock.timers.tick(5000);
  diagnostic(await pending, "TIMEOUT");
  assert.equal(cancel.mock.callCount(), 1);
  lookup.resolve([v4.address]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 0);

  const started = Promise.withResolvers();
  const slow = pingCustomProvider(url, {
    resolve: async () => {
      t.mock.timers.tick(4000);
      return [v4];
    },
    fetch: (_, { signal }) => {
      started.resolve(signal);
      return new Promise(() => {});
    },
  });
  const signal = await started.promise;
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1000);
  diagnostic(await slow, "TIMEOUT");
  assert.equal(signal.aborted, true);
});
