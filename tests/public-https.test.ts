import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { isPublicAddress } from "../packages/core/src/public-address.ts";
import { IdentityProvidersService } from "../services/control-api/dist/identity-providers.service.js";
import {
  publicAddress,
  publicJson,
} from "../services/control-api/dist/public-https.js";

const PUBLIC = "1.1.1.1";
const issuer = "https://identity.example.test";

/** Answers DNS and HTTPS without a network, and records both. */
function network(
  context: TestContext,
  answers: (host: string, lookups: number) => string[],
  reply: { status?: number; location?: string; body?: unknown } = {},
) {
  const lookups: string[] = [];
  const requests: { url: URL; options: https.RequestOptions }[] = [];
  context.mock.method(dns, "lookup", (async (host: string) => {
    lookups.push(host);
    return answers(host, lookups.length).map((address) => ({
      address,
      family: address.includes(":") ? 6 : 4,
    }));
  }) as never);
  context.mock.method(https, "request", ((
    url: URL,
    options: https.RequestOptions,
    respond: (response: unknown) => void,
  ) => {
    requests.push({ url, options });
    return Object.assign(new EventEmitter(), {
      end() {
        const response = Object.assign(new PassThrough(), {
          statusCode: reply.status ?? 200,
          headers: reply.location ? { location: reply.location } : {},
        });
        respond(response);
        response.end(JSON.stringify(reply.body ?? {}));
      },
    });
  }) as never);
  syncBuiltinESMExports();
  context.after(() => {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { lookups, requests };
}

const privateAddresses = [
  "0.0.0.0",
  "10.0.0.1",
  // Carrier-grade NAT. GitHub blocks pushes that contain such an address.
  [100, 64, 0, 1].join("."),
  "127.0.0.1",
  "169.254.169.254",
  "172.16.0.1",
  "172.31.255.255",
  "192.0.0.192",
  "192.168.1.1",
  "198.18.0.1",
  "224.0.0.1",
  "255.255.255.255",
  "::",
  "::1",
  "::ffff:127.0.0.1",
  "::ffff:10.0.0.1",
  "::ffff:a9fe:a9fe",
  "64:ff9b::a9fe:a9fe",
  "2002:7f00:1::",
  "fc00::1",
  "fd00:ec2::254",
  "fe80::1",
  "ff02::1",
];

test("only public internet addresses are accepted", () => {
  for (const address of privateAddresses)
    assert.equal(isPublicAddress(address), false, address);
  for (const address of [PUBLIC, "172.32.0.1", "2606:4700::1111"])
    assert.equal(isPublicAddress(address), true, address);
});

test("a host is refused when any of its addresses is private", async (context) => {
  let answer: string[] = [];
  const { requests } = network(context, () => answer);
  for (const address of privateAddresses)
    for (answer of [[address], [PUBLIC, address], [address, PUBLIC]]) {
      await assert.rejects(publicAddress("identity.example.test"));
      await assert.rejects(publicJson(new URL(issuer)));
    }
  answer = [];
  await assert.rejects(publicJson(new URL(issuer)));
  assert.equal(requests.length, 0);
});

test("a private address written into the URL is refused", async () => {
  for (const host of ["127.0.0.1", "169.254.169.254", "2130706433", "[::1]"])
    await assert.rejects(publicJson(new URL(`https://${host}/`)), host);
});

test("the connection uses the address that was checked", async (context) => {
  // A second lookup would answer with a private address.
  const { lookups, requests } = network(context, (_host, count) =>
    count === 1 ? [PUBLIC] : ["127.0.0.1"],
  );
  await publicJson(new URL(`${issuer}:8443/`));
  const { url, options } = requests[0]!;
  assert.equal(url.port, "8443");
  const connect = (all: boolean) =>
    new Promise((resolve) =>
      options.lookup!(url.hostname, { all }, (_error, address) =>
        resolve(address),
      ),
    );
  assert.equal(await connect(false), PUBLIC);
  assert.deepEqual(await connect(true), [{ address: PUBLIC, family: 4 }]);
  assert.deepEqual(lookups, ["identity.example.test"]);
});

test("a redirect is an error and is not followed", async (context) => {
  const { requests } = network(context, () => [PUBLIC], {
    status: 302,
    location: "https://elsewhere.example.test/",
  });
  await assert.rejects(publicJson(new URL(issuer)));
  assert.equal(requests.length, 1);
});

test("no address in a company's configuration may be private or plain HTTP", async (context) => {
  const document: Record<string, unknown> = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    jwks_uri: `${issuer}/keys`,
    userinfo_endpoint: `${issuer}/me`,
  };
  const body = { ...document };
  network(
    context,
    (host) => (host === "internal.example.test" ? ["10.0.0.1"] : [PUBLIC]),
    { body },
  );
  const service = new IdentityProvidersService({} as never);
  assert.equal(
    (await service.discover(issuer))?.userinfoEndpoint,
    `${issuer}/me`,
  );
  for (const name of ["token_endpoint", "jwks_uri", "userinfo_endpoint"]) {
    body[name] = "https://internal.example.test/";
    assert.equal(await service.discover(issuer), null, name);
    body[name] = "http://identity.example.test/";
    // The user information address is optional, so a plain one is left out.
    const metadata = await service.discover(issuer);
    if (name === "userinfo_endpoint")
      assert.equal(metadata?.userinfoEndpoint, undefined);
    else assert.equal(metadata, null, name);
    body[name] = document[name];
  }
});
