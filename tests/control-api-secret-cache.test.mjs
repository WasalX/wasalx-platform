import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from "../services/control-api/node_modules/@nestjs/common/index.js";
import {
  SecretCache,
  buildSecretCacheKey,
} from "../services/control-api/dist/secret-cache.js";
import {
  WebhookSecretResolutionError,
  WebhookSecretService,
} from "../services/control-api/dist/webhook-secret.service.js";
import { ZammadServiceSecretService } from "../services/control-api/dist/zammad-service-secret.service.js";
import { WebhookIngressController } from "../services/control-api/dist/webhook-ingress.controller.js";
import {
  sha256Hex,
  verifyProviderHmac,
} from "../services/control-api/dist/webhook-security.js";

const TENANT_A = "10000000-0000-4000-8000-000000000001";
const TENANT_B = "20000000-0000-4000-8000-000000000002";
const CONNECTION_A = "12000000-0000-4000-8000-000000000001";
const INSTANCE_A = "11000000-0000-4000-8000-000000000001";
const INSTANCE_B = "11000000-0000-4000-8000-000000000002";

function withSidecarEnv(t) {
  const saved = {
    url: process.env.SECRET_SIDECAR_URL,
    token: process.env.SECRET_SIDECAR_TOKEN,
    nodeEnv: process.env.NODE_ENV,
    metaAppRef: process.env.META_APP_SECRET_REFERENCE,
    metaAppId: process.env.META_APP_ID,
    metaAppsFile: process.env.META_WEBHOOK_APPS_FILE,
    allowlist: process.env.WASALX_TEST_RECIPIENT_ALLOWLIST,
  };
  const originalFetch = globalThis.fetch;
  process.env.NODE_ENV = "test";
  process.env.SECRET_SIDECAR_URL = "http://secrets.internal";
  process.env.SECRET_SIDECAR_TOKEN = "read-only-sidecar-token";
  process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = "*";
  delete process.env.META_WEBHOOK_APPS_FILE;
  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const [envKey, value] of [
      ["SECRET_SIDECAR_URL", saved.url],
      ["SECRET_SIDECAR_TOKEN", saved.token],
      ["NODE_ENV", saved.nodeEnv],
      ["META_APP_SECRET_REFERENCE", saved.metaAppRef],
      ["META_APP_ID", saved.metaAppId],
      ["META_WEBHOOK_APPS_FILE", saved.metaAppsFile],
      ["WASALX_TEST_RECIPIENT_ALLOWLIST", saved.allowlist],
    ]) {
      if (value === undefined) delete process.env[envKey];
      else process.env[envKey] = value;
    }
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("SecretCache coalesces 1,000 sequential and 100 concurrent lookups into 1 store read", async () => {
  const now = 1_000_000;
  const cache = new SecretCache({ now: () => now });
  const key = {
    ownerKind: "waha-webhook",
    tenantId: TENANT_A,
    scopeId: CONNECTION_A,
    reference: `secret://${TENANT_A}/connections/${CONNECTION_A}/webhook`,
  };

  let sequentialReads = 0;
  for (let i = 0; i < 1_000; i++) {
    const result = await cache.getOrLoadEntry(key, async () => {
      sequentialReads++;
      return "secret-value-1";
    });
    assert.equal(result.value, "secret-value-1");
    assert.equal(result.fromCache, i > 0);
  }
  assert.equal(sequentialReads, 1);

  cache.clear();
  let concurrentReads = 0;
  const gate = deferred();
  const promises = Array.from({ length: 100 }, () =>
    cache.getOrLoad(key, async () => {
      concurrentReads++;
      return gate.promise;
    }),
  );
  gate.resolve("secret-value-concurrent");
  const values = await Promise.all(promises);
  assert.equal(concurrentReads, 1);
  assert.equal(
    values.every((value) => value === "secret-value-concurrent"),
    true,
  );
});

test("SecretCache enforces strict 30s TTL expiry, never caches errors, and fails closed when store is down", async () => {
  let now = 10_000;
  const cache = new SecretCache({ ttlMs: 30_000, now: () => now });
  const key = {
    ownerKind: "exact",
    tenantId: "",
    reference: "secret://meta/app-1",
  };

  let reads = 0;
  let storeAvailable = false;
  const load = async () => {
    reads++;
    if (!storeAvailable) throw new Error("sidecar unavailable");
    return `meta-secret-v${reads}`;
  };

  // Errors are never cached; every attempt retries until store recovers.
  await assert.rejects(() => cache.getOrLoad(key, load), /sidecar unavailable/);
  await assert.rejects(() => cache.getOrLoad(key, load), /sidecar unavailable/);
  assert.equal(reads, 2);
  assert.equal(cache.size, 0);

  storeAvailable = true;
  assert.equal(await cache.getOrLoad(key, load), "meta-secret-v3");
  assert.equal(reads, 3);

  // Still fresh at 29,999 ms.
  now += 29_999;
  assert.equal(await cache.getOrLoad(key, load), "meta-secret-v3");
  assert.equal(reads, 3);

  // Expired at exact 30,000 ms: store outage MUST reject, never serve stale!
  now += 1;
  storeAvailable = false;
  await assert.rejects(() => cache.getOrLoad(key, load), /sidecar unavailable/);
  assert.equal(reads, 4);
  assert.equal(cache.size, 0);

  // Backward clock jump also fails closed (never extends TTL).
  storeAvailable = true;
  assert.equal(await cache.getOrLoad(key, load), "meta-secret-v5");
  now -= 1;
  storeAvailable = false;
  await assert.rejects(() => cache.getOrLoad(key, load), /sidecar unavailable/);
  assert.equal(reads, 6);
});

test("SecretCache isolates keys by ownerKind/tenantId/reference and returns cloned/immutable values", async () => {
  const now = 5_000;
  const cache = new SecretCache({ now: () => now });
  const sharedRef = "secret://shared/ref";
  const keyA = {
    ownerKind: "waha-webhook",
    tenantId: TENANT_A,
    reference: sharedRef,
  };
  const keyB = {
    ownerKind: "waha-webhook",
    tenantId: TENANT_B,
    reference: sharedRef,
  };
  const keyExact = { ownerKind: "exact", tenantId: "", reference: sharedRef };

  assert.notEqual(buildSecretCacheKey(keyA), buildSecretCacheKey(keyB));
  assert.notEqual(buildSecretCacheKey(keyA), buildSecretCacheKey(keyExact));

  const bufA = await cache.getOrLoad(keyA, async () =>
    Buffer.from("tenant-a-secret", "utf8"),
  );
  const bufB = await cache.getOrLoad(keyB, async () =>
    Buffer.from("tenant-b-secret", "utf8"),
  );
  assert.equal(bufA.toString("utf8"), "tenant-a-secret");
  assert.equal(bufB.toString("utf8"), "tenant-b-secret");

  // Mutating/zeroing the returned Buffer MUST NOT corrupt the cached entry.
  bufA.fill(0);
  const rereadA = await cache.getOrLoad(keyA, async () => {
    throw new Error("should have hit cache");
  });
  assert.equal(rereadA.toString("utf8"), "tenant-a-secret");
});

test("SecretCache evicts least-recently-used entry deterministically at entry 1,001", async () => {
  const now = 1_000;
  const cache = new SecretCache({
    maxEntries: 1_000,
    ttlMs: 30_000,
    now: () => now,
  });
  const keyFor = (i) => ({
    ownerKind: "exact",
    tenantId: "",
    reference: `secret://item/${i}`,
  });

  const loads = new Map();
  const load = async (i) => {
    loads.set(i, (loads.get(i) ?? 0) + 1);
    return `secret-${i}`;
  };

  for (let i = 1; i <= 1_000; i++) {
    assert.equal(
      await cache.getOrLoad(keyFor(i), () => load(i)),
      `secret-${i}`,
    );
  }
  assert.equal(cache.size, 1_000);

  // Touch entry 1 so entry 2 becomes least-recently-used.
  assert.equal(await cache.getOrLoad(keyFor(1), () => load(1)), "secret-1");
  assert.equal(loads.get(1), 1);

  // Entry 1,001 evicts entry 2 (LRU), keeping entry 1 warm.
  assert.equal(
    await cache.getOrLoad(keyFor(1_001), () => load(1_001)),
    "secret-1001",
  );
  assert.equal(cache.size, 1_000);

  assert.equal(await cache.getOrLoad(keyFor(1), () => load(1)), "secret-1");
  assert.equal(loads.get(1), 1);

  assert.equal(await cache.getOrLoad(keyFor(2), () => load(2)), "secret-2");
  assert.equal(loads.get(2), 2);
});

test("SecretCache rate-limits forced refresh to 1 per 5s per key and coalesces concurrent refreshes", async () => {
  let now = 50_000;
  const cache = new SecretCache({
    ttlMs: 30_000,
    refreshCooldownMs: 5_000,
    now: () => now,
  });
  const key = {
    ownerKind: "exact",
    tenantId: "",
    reference: "secret://meta/rotatable",
  };

  let version = 1;
  let reads = 0;
  const load = async () => {
    reads++;
    return `key-v${version}`;
  };

  assert.equal(await cache.getOrLoad(key, load), "key-v1");
  assert.equal(reads, 1);

  // Key rotates to v2; 25 concurrent mismatches coalesce into 1 refresh read.
  version = 2;
  const gate = deferred();
  const refreshReadsStart = reads;
  const concurrentRefreshes = Array.from({ length: 25 }, () =>
    cache.refresh(key, async () => {
      reads++;
      return gate.promise;
    }),
  );
  gate.resolve("key-v2");
  const refreshResults = await Promise.all(concurrentRefreshes);
  assert.equal(reads - refreshReadsStart, 1);
  assert.equal(
    refreshResults.every((r) => r.refreshed && r.value === "key-v2"),
    true,
  );

  // 1,000 subsequent mismatch refreshes within 5,000 ms trigger 0 store reads.
  now += 4_999;
  for (let i = 0; i < 1_000; i++) {
    const res = await cache.refresh(key, load);
    assert.deepEqual(res, { refreshed: false });
  }
  assert.equal(reads, 2);

  // At exact 5,000 ms boundary, cooldown expires and 1 new refresh is allowed.
  now += 1;
  version = 3;
  assert.deepEqual(await cache.refresh(key, load), {
    refreshed: true,
    value: "key-v3",
  });
  assert.equal(reads, 3);
});

test("WebhookSecretService checks ownership BEFORE cache read, caches only verification keys, and keeps probes/routing/ZATCA uncached", async (t) => {
  withSidecarEnv(t);
  let now = 100_000;
  let fetches = 0;
  const activeSecret = "waha-secret-v1-at-least-16-bytes";
  let sidecarDown = false;
  globalThis.fetch = async (_url, init) => {
    fetches++;
    if (sidecarDown) throw new Error("sidecar offline");
    const { reference } = JSON.parse(String(init?.body ?? "{}"));
    if (reference.includes("/zatca/")) {
      return new Response(
        JSON.stringify({
          privateKey: "pk-test-value-1234",
          secret: "zatca-secret-1234",
          token: "zatca-token-123456",
        }),
        {
          headers: { "content-type": "application/json" },
        },
      );
    }
    return new Response(
      JSON.stringify({
        hmacKey: activeSecret,
        accessToken: "routing-access-token",
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  };

  const service = new WebhookSecretService();
  service.configureVerificationCache({
    ttlMs: 30_000,
    refreshCooldownMs: 5_000,
    now: () => now,
  });
  t.after(() => service.onModuleDestroy());

  const wahaRefA = `secret://${TENANT_A}/connections/${CONNECTION_A}/webhook`;
  const ownerA = {
    kind: "waha-webhook",
    tenantId: TENANT_A,
    connectionId: CONNECTION_A,
  };
  const wrongTenantOwner = {
    kind: "waha-webhook",
    tenantId: TENANT_B,
    connectionId: CONNECTION_A,
  };

  // Warm cache for Tenant A.
  assert.deepEqual(await service.resolveVerificationHmac(wahaRefA, ownerA), {
    value: activeSecret,
    fromCache: false,
  });
  assert.equal(fetches, 1);

  // 1,000 sequential verification reads hit cache (0 additional fetches).
  for (let i = 0; i < 1_000; i++) {
    const res = await service.resolveVerificationHmac(wahaRefA, ownerA);
    assert.equal(res.value, activeSecret);
    assert.equal(res.fromCache, true);
  }
  assert.equal(fetches, 1);

  // CRITICAL: Wrong tenant with warm cache MUST reject BEFORE cache read with 0 fetches.
  await assert.rejects(
    () => service.resolveVerificationHmac(wahaRefA, wrongTenantOwner),
    (err) => err instanceof WebhookSecretResolutionError && !err.retryable,
  );
  await assert.rejects(
    () => service.refreshVerificationHmac(wahaRefA, wrongTenantOwner),
    (err) => err instanceof WebhookSecretResolutionError && !err.retryable,
  );
  // Disallowed owner kind (routing) MUST reject BEFORE cache read with 0 fetches.
  const routingRef = `secret://tenants/${TENANT_A}/routing/notion`;
  await assert.rejects(
    () =>
      service.resolveVerificationHmac(
        routingRef,
        /** @type {any} */ ({ kind: "routing", tenantId: TENANT_A }),
      ),
    (err) => err instanceof WebhookSecretResolutionError && !err.retryable,
  );
  assert.equal(fetches, 1);

  // Operator-console live probe (`resolveHmac`), routing credentials, routingRouteToken, and ZATCA stay strictly UNCACHED.
  assert.equal(await service.resolveHmac(wahaRefA, ownerA), activeSecret);
  assert.equal(await service.resolveHmac(wahaRefA, ownerA), activeSecret);
  assert.equal(fetches, 3);
  await service.resolveRoutingCredential(routingRef, {
    kind: "routing",
    tenantId: TENANT_A,
  });
  await service.resolveRoutingCredential(routingRef, {
    kind: "routing",
    tenantId: TENANT_A,
  });
  assert.equal(fetches, 5);
  await service.routingRouteToken(routingRef, TENANT_A, "notion");
  await service.routingRouteToken(routingRef, TENANT_A, "notion");
  assert.equal(fetches, 7);
  await service.resolveZatcaUnit("secret://platform/zatca/unit-1");
  await service.resolveZatcaUnit("secret://platform/zatca/unit-1");
  assert.equal(fetches, 9);

  // TTL expiry at 30s + sidecar down -> MUST reject (never serve stale!).
  now += 30_000;
  sidecarDown = true;
  await assert.rejects(
    () => service.resolveVerificationHmac(wahaRefA, ownerA),
    (err) => err instanceof WebhookSecretResolutionError && err.retryable,
  );
  assert.equal(fetches, 10);
});

test("ZammadServiceSecretService caches only JWT signing key with pre-cache ownership checks and keeps API/privacy tokens uncached", async (t) => {
  withSidecarEnv(t);
  let now = 200_000;
  let fetches = 0;
  let jwtSecret = "zammad-jwt-signing-secret-v1-000000000000000000000001";
  const apiToken = "zammad-rest-api-token-v1-0000001";
  const privacyToken = "zammad-privacy-token-v1-0000001";
  let sidecarDown = false;

  globalThis.fetch = async (_url, init) => {
    fetches++;
    if (sidecarDown) throw new Error("sidecar down");
    const { reference } = JSON.parse(String(init?.body ?? "{}"));
    if (reference.endsWith("/privacy")) {
      return new Response(JSON.stringify({ token: privacyToken }), {
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        jwt_secret: jwtSecret,
        token: apiToken,
        instance_id: INSTANCE_A,
      }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  };

  const service = new ZammadServiceSecretService();
  service.configureSigningSecretCache({
    ttlMs: 30_000,
    refreshCooldownMs: 5_000,
    now: () => now,
  });
  t.after(() => service.onModuleDestroy());

  const refA = `secret://tenants/${TENANT_A}/zammad/service`;
  const ownerA = { tenantId: TENANT_A, instanceId: INSTANCE_A };

  // 100 concurrent calls coalesce to 1 sidecar fetch.
  const concurrent = await Promise.all(
    Array.from({ length: 100 }, () =>
      service.resolveSigningSecret(refA, ownerA),
    ),
  );
  assert.equal(fetches, 1);
  assert.equal(
    concurrent.every((value) => value === jwtSecret),
    true,
  );

  // 1,000 sequential calls stay at 1 fetch.
  for (let i = 0; i < 1_000; i++) {
    assert.equal(await service.resolveSigningSecret(refA, ownerA), jwtSecret);
  }
  assert.equal(fetches, 1);

  // CRITICAL: Wrong tenant or invalid instanceId with warm cache rejects with 0 fetches.
  await assert.rejects(() =>
    service.resolveSigningSecret(refA, {
      tenantId: TENANT_B,
      instanceId: INSTANCE_A,
    }),
  );
  await assert.rejects(() =>
    service.refreshSigningSecret(refA, {
      tenantId: TENANT_B,
      instanceId: INSTANCE_A,
    }),
  );
  await assert.rejects(() =>
    service.resolveSigningSecret(refA, {
      tenantId: TENANT_A,
      instanceId: "not-a-uuid",
    }),
  );
  assert.equal(fetches, 1);

  // API token, resolveCredentials, and privacy token remain strictly UNCACHED.
  assert.equal(await service.resolveApiToken(refA, ownerA), apiToken);
  assert.equal(await service.resolveApiToken(refA, ownerA), apiToken);
  assert.equal(fetches, 3);
  assert.deepEqual(await service.resolveCredentials(refA, ownerA), {
    jwtSecret,
    apiToken,
  });
  assert.equal(fetches, 4);
  const privacyRefA = `secret://tenants/${TENANT_A}/zammad/privacy`;
  assert.equal(
    await service.resolvePrivacyToken(privacyRefA, ownerA),
    privacyToken,
  );
  assert.equal(
    await service.resolvePrivacyToken(privacyRefA, ownerA),
    privacyToken,
  );
  assert.equal(fetches, 6);

  // Rate-limited refresh picks up rotated signing key and caps bad-signature floods to 1 per 5s.
  jwtSecret = "zammad-jwt-signing-secret-v2-000000000000000000000002";
  assert.deepEqual(await service.refreshSigningSecret(refA, ownerA), {
    refreshed: true,
    value: jwtSecret,
  });
  assert.equal(fetches, 7);
  assert.equal(await service.resolveSigningSecret(refA, ownerA), jwtSecret);
  assert.equal(fetches, 7);
  for (let i = 0; i < 1_000; i++) {
    assert.deepEqual(await service.refreshSigningSecret(refA, ownerA), {
      refreshed: false,
    });
  }
  assert.equal(fetches, 7);

  // Wrong instanceId in sidecar payload still rejects on miss (never leaks instance A's key to instance B).
  await assert.rejects(() =>
    service.resolveSigningSecret(refA, {
      tenantId: TENANT_A,
      instanceId: INSTANCE_B,
    }),
  );
  assert.equal(fetches, 8);

  // TTL expiry at 30s with sidecar down MUST reject (fail closed).
  now += 30_000;
  sidecarDown = true;
  await assert.rejects(() => service.resolveSigningSecret(refA, ownerA));
  assert.equal(fetches, 9);
});

test("WebhookIngressController WAHA handles key rotation on first mismatch, caps 1,000 bad signatures to 1 extra fetch per 5s, and keeps route revocation immediate", async (t) => {
  withSidecarEnv(t);
  let now = Date.now();
  let fetches = 0;
  let routeLookups = 0;
  let routeRevoked = false;
  let activeSecret = "waha-webhook-key-v1-000000000001";

  globalThis.fetch = async () => {
    fetches++;
    return new Response(JSON.stringify({ hmacKey: activeSecret }), {
      headers: { "content-type": "application/json" },
    });
  };

  const secretService = new WebhookSecretService();
  secretService.configureVerificationCache({
    ttlMs: 30_000,
    refreshCooldownMs: 5_000,
    now: () => now,
  });
  t.after(() => secretService.onModuleDestroy());

  const route = {
    tenant_id: TENANT_A,
    connection_id: CONNECTION_A,
    provider: "WAHA",
    hmac_secret_reference: `secret://${TENANT_A}/connections/${CONNECTION_A}/webhook`,
  };
  const database = {
    resolveWahaWebhookRoute: async () => {
      routeLookups++;
      return routeRevoked ? null : route;
    },
    acceptWebhookEvent: async () => ({ id: "evt-1", duplicate: false }),
  };
  const controller = new WebhookIngressController(database, secretService, {
    wakeInbound: async () => {},
  });

  const makeWahaRequest = (signingSecret, id) => {
    const body = {
      id,
      timestamp: Date.now(),
      event: "message",
      session: "session-1",
      engine: "GOWS",
      metadata: { connectionId: CONNECTION_A },
      payload: { id: `m-${id}` },
    };
    const raw = Buffer.from(JSON.stringify(body), "utf8");
    const signature = createHmac("sha512", signingSecret)
      .update(raw)
      .digest("hex");
    return {
      body,
      request: {
        rawBody: raw,
        headers: {
          "x-webhook-hmac": signature,
          "x-webhook-hmac-algorithm": "sha512",
          "x-webhook-timestamp": String(body.timestamp),
        },
      },
    };
  };

  // Warm cache with key-v1 (1 fetch).
  const first = makeWahaRequest(activeSecret, "evt-warm");
  assert.equal(
    (await controller.waha("a".repeat(48), first.request, first.body)).accepted,
    true,
  );
  assert.equal(fetches, 1);

  // Subsequent valid request uses cache (0 extra fetches), still checks DB route.
  const cachedReq = makeWahaRequest(activeSecret, "evt-cached");
  assert.equal(
    (await controller.waha("a".repeat(48), cachedReq.request, cachedReq.body))
      .accepted,
    true,
  );
  assert.equal(fetches, 1);
  assert.equal(routeLookups, 2);

  // Rotate key to v2: first mismatch triggers 1 fresh lookup and succeeds immediately!
  activeSecret = "waha-webhook-key-v2-000000000002";
  const rotatedReq = makeWahaRequest(activeSecret, "evt-rotated");
  assert.equal(
    (await controller.waha("a".repeat(48), rotatedReq.request, rotatedReq.body))
      .accepted,
    true,
  );
  assert.equal(fetches, 2);

  // After 5s cooldown elapses, flood 1,000 invalid signatures -> at most 1 extra fetch!
  now += 5_000;
  const fetchesBeforeFlood = fetches;
  const badReq = makeWahaRequest("attacker-wrong-secret-0000000000", "evt-bad");
  for (let i = 0; i < 1_000; i++) {
    await assert.rejects(
      () => controller.waha("a".repeat(48), badReq.request, badReq.body),
      UnauthorizedException,
    );
  }
  assert.equal(fetches - fetchesBeforeFlood, 1);

  // DB route revocation takes effect immediately even with warm cache.
  routeRevoked = true;
  const afterRevoke = makeWahaRequest(activeSecret, "evt-revoked");
  await assert.rejects(
    () =>
      controller.waha("a".repeat(48), afterRevoke.request, afterRevoke.body),
    NotFoundException,
  );
  assert.equal(fetches - fetchesBeforeFlood, 1);
});

test("WebhookIngressController Meta handles key rotation on first mismatch and caps 1,000 bad signatures to 1 extra fetch per 5s", async (t) => {
  withSidecarEnv(t);
  let now = 500_000;
  let fetches = 0;
  let activeSecret = "meta-app-secret-v1-0000000000001";
  const metaRef = "secret://platform/meta/app-default";
  process.env.META_APP_ID = "10001";
  process.env.META_APP_SECRET_REFERENCE = metaRef;
  process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = "*";

  globalThis.fetch = async () => {
    fetches++;
    return new Response(JSON.stringify({ hmacKey: activeSecret }), {
      headers: { "content-type": "application/json" },
    });
  };

  const secretService = new WebhookSecretService();
  secretService.configureVerificationCache({
    ttlMs: 30_000,
    refreshCooldownMs: 5_000,
    now: () => now,
  });
  t.after(() => secretService.onModuleDestroy());

  const database = {
    resolveMetaWebhookRoute: async () => null,
    resolveMetaIdentityWebhookRoute: async () => null,
  };
  const controller = new WebhookIngressController(database, secretService, {
    wakeInbound: async () => {},
  });

  const makeMetaRequest = (signingSecret) => {
    const body = {
      object: "whatsapp_business_account",
      entry: [
        { id: "30001", changes: [{ field: "unknown_field", value: {} }] },
      ],
    };
    const raw = Buffer.from(JSON.stringify(body), "utf8");
    const sig = createHmac("sha256", signingSecret).update(raw).digest("hex");
    return {
      body,
      request: {
        rawBody: raw,
        headers: { "x-hub-signature-256": `sha256=${sig}` },
      },
    };
  };

  // Warm cache (1 fetch).
  const warm = makeMetaRequest(activeSecret);
  assert.equal((await controller.meta(warm.request, warm.body)).accepted, true);
  assert.equal(fetches, 1);

  // Malformed/empty signature header MUST NOT trigger a refresh or burn the 5s cooldown.
  await assert.rejects(
    () =>
      controller.meta(
        {
          rawBody: warm.request.rawBody,
          headers: { "x-hub-signature-256": "not-valid-hex" },
        },
        warm.body,
      ),
    UnauthorizedException,
  );
  assert.equal(fetches, 1);

  // Key rotates to v2 -> 1 fresh fetch and succeeds!
  activeSecret = "meta-app-secret-v2-0000000000002";
  const rotated = makeMetaRequest(activeSecret);
  assert.equal(
    (await controller.meta(rotated.request, rotated.body)).accepted,
    true,
  );
  assert.equal(fetches, 2);

  // Advance past 5s cooldown, then flood 1,000 bad signatures -> at most 1 extra fetch!
  now += 5_000;
  const fetchesBeforeFlood = fetches;
  const bad = makeMetaRequest("wrong-meta-secret-00000000000000");
  for (let i = 0; i < 1_000; i++) {
    await assert.rejects(
      () => controller.meta(bad.request, bad.body),
      UnauthorizedException,
    );
  }
  assert.equal(fetches - fetchesBeforeFlood, 1);

  // Sidecar outage after TTL expiry fails closed (503, never serves stale secret).
  now += 30_000;
  globalThis.fetch = async () => {
    throw new Error("sidecar unreachable");
  };
  const afterExpiry = makeMetaRequest(activeSecret);
  await assert.rejects(
    () => controller.meta(afterExpiry.request, afterExpiry.body),
    ServiceUnavailableException,
  );
});

test("Zero-copy node:crypto verifyProviderHmac and sha256Hex match WebCrypto for 2 KB and 3 MB payloads", async () => {
  const secret = "zero-copy-hmac-parity-secret-00000001";
  const webCryptoSign = async (alg, bytes) => {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: alg === "sha512" ? "SHA-512" : "SHA-256" },
      false,
      ["sign"],
    );
    return Array.from(
      new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
  };

  for (const size of [2_048, 3_000_000]) {
    // Include a non-zero byteOffset slice to verify zero-copy subarray handling.
    const backing = Buffer.alloc(size + 17);
    for (let i = 0; i < backing.length; i++) backing[i] = (i * 31 + 7) & 0xff;
    const payload = backing.subarray(9, 9 + size);

    const expectedSha256 = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", payload)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    assert.equal(await sha256Hex(payload), expectedSha256);

    for (const algorithm of ["sha256", "sha512"]) {
      const validHex = await webCryptoSign(algorithm, payload);
      // Valid: lowercase, uppercase, and prefixed.
      assert.deepEqual(
        await verifyProviderHmac({
          rawBody: payload,
          secret,
          provided: validHex,
          algorithm,
        }),
        { valid: true },
      );
      assert.deepEqual(
        await verifyProviderHmac({
          rawBody: payload,
          secret,
          provided: validHex.toUpperCase(),
          algorithm,
        }),
        { valid: true },
      );
      assert.deepEqual(
        await verifyProviderHmac({
          rawBody: payload,
          secret,
          provided: `${algorithm}=${validHex}`,
          algorithm,
        }),
        { valid: true },
      );

      // Invalid: wrong key.
      assert.deepEqual(
        await verifyProviderHmac({
          rawBody: payload,
          secret: "different-secret-0000000000000000",
          provided: validHex,
          algorithm,
        }),
        { valid: false, reason: "signature" },
      );

      // Tampered payload (single-bit flip in the middle of the 2 KB / 3 MB body).
      const tampered = Uint8Array.from(payload);
      tampered[Math.floor(size / 2)] ^= 0x01;
      assert.deepEqual(
        await verifyProviderHmac({
          rawBody: tampered,
          secret,
          provided: validHex,
          algorithm,
        }),
        { valid: false, reason: "signature" },
      );

      // Wrong length / truncated / extended / non-hex / empty secret.
      for (const badSig of [
        "",
        validHex.slice(0, -2),
        `${validHex}00`,
        `${"g".repeat(validHex.length)}`,
        `${algorithm}=${validHex.slice(0, 10)}`,
      ]) {
        assert.deepEqual(
          await verifyProviderHmac({
            rawBody: payload,
            secret,
            provided: badSig,
            algorithm,
          }),
          { valid: false, reason: "signature" },
        );
      }
      assert.deepEqual(
        await verifyProviderHmac({
          rawBody: payload,
          secret: "",
          provided: validHex,
          algorithm,
        }),
        { valid: false, reason: "signature" },
      );
    }
  }
});
