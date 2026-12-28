import assert from "node:assert/strict";
import test from "node:test";
import {
  MetaGraphClientError,
  MetaGroupsClientFactory,
} from "../services/control-api/dist/meta-groups.client.js";
import { MetaSignupClient } from "../services/control-api/dist/meta-signup.client.js";
import {
  HttpWahaAuthorizationClient,
  WahaAuthorizationProviderError,
} from "../services/control-api/dist/waha-authorization.client.js";
import { ZammadRoutingCatalogService } from "../services/control-api/dist/zammad-routing-catalog.service.js";
import {
  ZatcaClient,
  ZatcaRefusal,
} from "../services/control-api/dist/zatca-client.js";
import { ZatcaService } from "../services/control-api/dist/zatca.service.js";

const appId = "12025550130";
const token = "synthetic-customer-token-never-live";
const appSecret = "synthetic-app-secret-value";
const baseConfig = {
  appId,
  configId: "12025550160",
  graphVersion: "v24.0",
  origin: "https://portal.example.invalid",
  secretReference: "secret://platform/meta",
};

/** Lets microtasks and immediate callbacks settle without real sleeps. */
async function settle() {
  for (let turn = 0; turn < 12; turn += 1) {
    await new Promise(setImmediate);
  }
}

/**
 * Virtual fixed-RTT network driver: every fetch completes on the next wave
 * (representing one synthetic 10 ms round trip) so concurrency, coalescing,
 * and wave-level speedup are measured deterministically with zero wall sleeps.
 */
function createVirtualMetaProvider({
  wabaCount = 10,
  ownerCount = 2,
  phonesPerWaba = 5,
  variant = "STANDARD",
  coexistence = variant === "BUSINESS_APP",
  onboardedAt = 1_700_000_000,
} = {}) {
  const wabas = Array.from({ length: wabaCount }, (_, index) =>
    String(900_000_001 + index),
  );
  const owners = Array.from({ length: ownerCount }, (_, index) =>
    String(300_000_001 + index),
  );
  const phonesByWaba = new Map(
    wabas.map((wabaId, wabaIndex) => [
      wabaId,
      Array.from({ length: phonesPerWaba }, (_, phoneIndex) =>
        String(500_000_000 + wabaIndex * 100 + phoneIndex),
      ),
    ]),
  );
  const queue = [];
  let inFlight = 0;
  let peakInFlight = 0;
  let totalCalls = 0;
  let ownedCalls = 0;
  let waves = 0;

  const replyFor = (url) => {
    if (url.pathname === "/v24.0/debug_token") {
      return Response.json({
        data: {
          app_id: appId,
          is_valid: true,
          expires_at: 0,
          user_id: "444444444",
          scopes: [
            "whatsapp_business_management",
            "whatsapp_business_messaging",
          ],
          granular_scopes: [
            { scope: "whatsapp_business_management", target_ids: wabas },
            { scope: "whatsapp_business_messaging", target_ids: wabas },
          ],
        },
      });
    }
    if (url.pathname.endsWith("/owned_whatsapp_business_accounts")) {
      ownedCalls += 1;
      const ownerId = url.pathname.split("/")[2];
      const owned = wabas
        .filter((_, wabaIndex) => owners[wabaIndex % ownerCount] === ownerId)
        .map((id) => ({ id }));
      return Response.json({ data: owned });
    }
    if (url.pathname.endsWith("/phone_numbers")) {
      const wabaId = url.pathname.split("/")[2];
      const status = variant === "BUSINESS_APP" ? "CONNECTED" : "PENDING";
      return Response.json({
        data: phonesByWaba.get(wabaId).map((id) => ({
          id,
          display_phone_number: id,
          verified_name: `Line ${id}`,
          status,
          code_verification_status: "VERIFIED",
          account_mode: "LIVE",
          host_platform: "CLOUD_API",
        })),
      });
    }
    const entityId = url.pathname.split("/")[2];
    const wabaIndex = wabas.indexOf(entityId);
    if (wabaIndex >= 0) {
      const ownerId = owners[wabaIndex % ownerCount];
      return Response.json({
        id: entityId,
        name: `WABA ${wabaIndex}`,
        owner_business: {
          id: ownerId,
          name: `Owner ${wabaIndex % ownerCount}`,
        },
      });
    }
    if (url.searchParams.get("fields") === "id,last_onboarded_time") {
      return Response.json({
        id: entityId,
        last_onboarded_time: onboardedAt,
      });
    }
    return Response.json({
      id: entityId,
      is_on_biz_app: coexistence,
      platform_type: "CLOUD_API",
    });
  };

  const fetcher = (input) => {
    const url = new URL(String(input));
    totalCalls += 1;
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    const deferred = Promise.withResolvers();
    queue.push(() => {
      inFlight -= 1;
      deferred.resolve(replyFor(url));
    });
    return deferred.promise;
  };

  const run = async (action) => {
    let settled = false;
    const promise = action().finally(() => {
      settled = true;
    });
    while (!settled) {
      await settle();
      if (queue.length === 0) break;
      waves += 1;
      const batch = queue.splice(0, queue.length);
      for (const release of batch) release();
    }
    return promise;
  };

  const expectedOrder = wabas.flatMap((wabaId) =>
    phonesByWaba.get(wabaId).map((phoneId) => `${wabaId}:${phoneId}`),
  );

  return {
    fetcher,
    run,
    expectedOrder,
    stats: () => ({
      totalCalls,
      ownedCalls,
      peakInFlight,
      waves,
      virtualMs: waves * 10,
    }),
  };
}

function createTrackingChunkedStream(chunkCount, chunkBytes) {
  let chunksPulled = 0;
  let cancelled = false;
  const payload = new Uint8Array(chunkBytes).fill(0x61);
  const stream = new ReadableStream(
    {
      pull(controller) {
        if (chunksPulled >= chunkCount) {
          controller.close();
          return;
        }
        chunksPulled += 1;
        controller.enqueue(payload);
      },
      cancel() {
        cancelled = true;
      },
    },
    // Prevent WHATWG ReadableStream from eagerly pre-pulling chunk #1 before any reader attaches.
    { highWaterMark: 0 },
  );
  return {
    stream,
    state: () => ({ chunksPulled, cancelled }),
  };
}

test("MetaSignupClient.discover coalesces shared owners, bounds concurrency <= 6, preserves deterministic order, and cuts RTT waves >= 5x", async (t) => {
  for (const variant of ["STANDARD", "BUSINESS_APP"]) {
    const mock = createVirtualMetaProvider({
      wabaCount: 10,
      ownerCount: 2,
      phonesPerWaba: 5,
      variant,
    });
    t.mock.method(globalThis, "fetch", mock.fetcher);
    const client = new MetaSignupClient({ ...baseConfig, variant }, token);
    const result = await mock.run(() => client.discover(appSecret));
    const stats = mock.stats();

    assert.equal(result.choices.length, 50);
    assert.equal(
      stats.ownedCalls,
      2,
      `${variant}: owned_whatsapp_business_accounts must fetch once per unique owner.id`,
    );
    assert.ok(
      stats.peakInFlight <= 6,
      `${variant}: peak concurrency ${stats.peakInFlight} exceeded cap 6`,
    );
    assert.ok(
      stats.peakInFlight >= 4,
      `${variant}: expected parallel execution, got peak ${stats.peakInFlight}`,
    );
    assert.deepEqual(
      result.choices.map((choice) => `${choice.wabaId}:${choice.phoneId}`),
      mock.expectedOrder,
      `${variant}: choice order must match serial WABA/phone order`,
    );
    assert.ok(
      result.choices.every((choice) => choice.selectable),
      `${variant}: all synthetic choices should be selectable`,
    );
    if (variant === "BUSINESS_APP") {
      assert.ok(
        result.choices.every(
          (choice) => choice.lastOnboardedTime === 1_700_000_000,
        ),
      );
    }

    const serialWaves = variant === "BUSINESS_APP" ? 131 : 81;
    const speedup = serialWaves / stats.waves;
    assert.ok(
      speedup >= 5,
      `${variant}: expected >= 5x RTT speedup, got ${speedup.toFixed(2)}x (${serialWaves} -> ${stats.waves} waves)`,
    );
  }
});

test("MetaSignupClient.discover overlaps BUSINESS_APP phone variant and timestamp GETs in one wave and omits timestamp when not selectable", async (t) => {
  const selectableMock = createVirtualMetaProvider({
    wabaCount: 1,
    ownerCount: 1,
    phonesPerWaba: 1,
    variant: "BUSINESS_APP",
    coexistence: true,
    onboardedAt: 1_700_000_123,
  });
  t.mock.method(globalThis, "fetch", selectableMock.fetcher);
  const selectable = await selectableMock.run(() =>
    new MetaSignupClient(
      { ...baseConfig, variant: "BUSINESS_APP" },
      token,
    ).discover(appSecret),
  );
  assert.equal(selectable.choices[0].selectable, true);
  assert.equal(selectable.choices[0].lastOnboardedTime, 1_700_000_123);
  // debug_token (1) + waba (1) + owned (1) + phone_numbers (1) + overlapped phone GETs (1) = 5 waves (vs 6 serial).
  assert.equal(selectableMock.stats().waves, 5);
  assert.equal(selectableMock.stats().peakInFlight, 2);

  const nonSelectableMock = createVirtualMetaProvider({
    wabaCount: 1,
    ownerCount: 1,
    phonesPerWaba: 1,
    variant: "BUSINESS_APP",
    coexistence: false,
    onboardedAt: 1_700_000_123,
  });
  t.mock.method(globalThis, "fetch", nonSelectableMock.fetcher);
  const nonSelectable = await nonSelectableMock.run(() =>
    new MetaSignupClient(
      { ...baseConfig, variant: "BUSINESS_APP" },
      token,
    ).discover(appSecret),
  );
  assert.equal(nonSelectable.choices[0].selectable, false);
  assert.equal(nonSelectable.choices[0].lastOnboardedTime, undefined);
});

test("MetaSignupClient.discover preserves the 101-phone fail-closed guard and paginated duplicate ID rejection", async (t) => {
  // 100 phones across 10 WABAs is admitted.
  const atLimit = createVirtualMetaProvider({
    wabaCount: 10,
    ownerCount: 2,
    phonesPerWaba: 10,
  });
  t.mock.method(globalThis, "fetch", atLimit.fetcher);
  const admitted = await atLimit.run(() =>
    new MetaSignupClient(baseConfig, token).discover(appSecret),
  );
  assert.equal(admitted.choices.length, 100);

  // 101 phones across 11 WABAs must fail closed with META_SIGNUP_DISCOVERY_UNAVAILABLE.
  const wabas = Array.from({ length: 11 }, (_, index) =>
    String(910_000_001 + index),
  );
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v24.0/debug_token") {
      return Response.json({
        data: {
          app_id: appId,
          is_valid: true,
          expires_at: 0,
          user_id: "444444444",
          scopes: [
            "whatsapp_business_management",
            "whatsapp_business_messaging",
          ],
          granular_scopes: [
            { scope: "whatsapp_business_management", target_ids: wabas },
            { scope: "whatsapp_business_messaging", target_ids: wabas },
          ],
        },
      });
    }
    if (url.pathname.endsWith("/owned_whatsapp_business_accounts")) {
      return Response.json({ data: wabas.map((id) => ({ id })) });
    }
    if (url.pathname.endsWith("/phone_numbers")) {
      const wabaId = url.pathname.split("/")[2];
      const index = wabas.indexOf(wabaId);
      const count = index === 10 ? 1 : 10;
      return Response.json({
        data: Array.from({ length: count }, (_, phoneIndex) => ({
          id: String(510_000_000 + index * 100 + phoneIndex),
          display_phone_number: "12025550136",
          status: "PENDING",
          code_verification_status: "VERIFIED",
          account_mode: "LIVE",
          host_platform: "CLOUD_API",
        })),
      });
    }
    const entityId = url.pathname.split("/")[2];
    if (wabas.includes(entityId)) {
      return Response.json({
        id: entityId,
        name: "Customer WABA",
        owner_business: { id: "300000001", name: "Customer business" },
      });
    }
    return Response.json({
      id: entityId,
      is_on_biz_app: false,
      platform_type: "CLOUD_API",
    });
  });
  await assert.rejects(
    () => new MetaSignupClient(baseConfig, token).discover(appSecret),
    (error) =>
      error instanceof MetaGraphClientError &&
      error.code === "META_SIGNUP_DISCOVERY_UNAVAILABLE",
  );

  // Duplicate ID across paginated list responses must still reject via Set lookup.
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/v24.0/debug_token") {
      return Response.json({
        data: {
          app_id: appId,
          is_valid: true,
          expires_at: 0,
          user_id: "444444444",
          scopes: [
            "whatsapp_business_management",
            "whatsapp_business_messaging",
          ],
          granular_scopes: [
            {
              scope: "whatsapp_business_management",
              target_ids: ["987654321"],
            },
            { scope: "whatsapp_business_messaging", target_ids: ["987654321"] },
          ],
        },
      });
    }
    if (url.pathname === "/v24.0/987654321") {
      return Response.json({
        id: "987654321",
        name: "Customer WABA",
        owner_business: { id: "333333333", name: "Owner" },
      });
    }
    if (url.pathname.endsWith("/owned_whatsapp_business_accounts")) {
      const after = url.searchParams.get("after");
      if (!after) {
        return Response.json({
          data: [{ id: "987654321" }],
          paging: {
            next: "https://graph.facebook.com/next",
            cursors: { after: "cursor_2" },
          },
        });
      }
      return Response.json({ data: [{ id: "987654321" }] });
    }
    assert.fail(`unexpected request ${url.pathname}`);
  });
  await assert.rejects(
    () => new MetaSignupClient(baseConfig, token).discover(appSecret),
    (error) =>
      error instanceof MetaGraphClientError &&
      error.code === "META_SIGNUP_DISCOVERY_UNAVAILABLE",
  );
});

test("MetaGroupsClientFactory memoizes WASALX_TEST_RECIPIENT_ALLOWLIST by raw env string and reflects immediate overrides", async (t) => {
  const savedAllowlist = process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
  const savedVersion = process.env.META_GRAPH_VERSION;
  const savedBaseUrl = process.env.META_GRAPH_BASE_URL;
  t.after(() => {
    if (savedAllowlist === undefined)
      delete process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
    else process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = savedAllowlist;
    if (savedVersion === undefined) delete process.env.META_GRAPH_VERSION;
    else process.env.META_GRAPH_VERSION = savedVersion;
    if (savedBaseUrl === undefined) delete process.env.META_GRAPH_BASE_URL;
    else process.env.META_GRAPH_BASE_URL = savedBaseUrl;
  });

  process.env.META_GRAPH_VERSION = "v24.0";
  process.env.META_GRAPH_BASE_URL = "https://graph.test";
  process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = JSON.stringify(["12025550106"]);

  const factory = new MetaGroupsClientFactory();
  const originalParse = JSON.parse;
  let parseCalls = 0;
  t.mock.method(JSON, "parse", (...args) => {
    parseCalls += 1;
    return originalParse(...args);
  });

  const clients = Array.from({ length: 25 }, () =>
    factory.create(token, "123456789"),
  );
  assert.equal(
    parseCalls,
    1,
    "allowlist JSON must be parsed once for identical env values",
  );
  await assert.rejects(
    () =>
      clients[0].threadControl(
        "take",
        undefined,
        { kind: "PHONE", value: "12025550199" },
        "10000000-0000-4000-8000-000000000001",
      ),
    { code: "META_TEST_RECIPIENT_NOT_ALLOWED" },
  );

  // Override env string -> immediately re-parsed on next create().
  process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = JSON.stringify(["12025550199"]);
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      messaging_product: "whatsapp",
      request_id: "req-allowlist-override",
    }),
  );
  const updated = factory.create(token, "123456789");
  assert.equal(parseCalls, 2);
  assert.deepEqual(
    await updated.threadControl(
      "take",
      undefined,
      { kind: "PHONE", value: "12025550199" },
      "10000000-0000-4000-8000-000000000002",
    ),
    { requestId: "req-allowlist-override" },
  );

  // Invalid JSON must never poison the cache and must fail closed every time.
  process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = "{invalid";
  assert.throws(() => factory.create(token, "123456789"));
  assert.throws(() => factory.create(token, "123456789"));
});

test("HttpWahaAuthorizationClient cancels streaming chunked responses immediately on 3 MB cap overflow and cancels error bodies", async (t) => {
  const client = new HttpWahaAuthorizationClient(
    new URL("http://waha-gows:3000"),
    "fake-test-key-not-a-secret-00000000000000000000000000000000000000",
    "opaque-session-1",
  );

  // Chunked response without content-length exceeding MAX_JSON_BYTES (3 MB).
  const oversized = createTrackingChunkedStream(12, 512 * 1024);
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(oversized.stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  await assert.rejects(
    () => client.getQr(),
    (error) =>
      error instanceof WahaAuthorizationProviderError &&
      error.code === "WAHA_AUTH_INVALID_RESPONSE" &&
      error.outcomeKnown === true,
  );
  assert.equal(oversized.state().cancelled, true);
  assert.ok(
    oversized.state().chunksPulled < 12,
    `expected early cancellation before reading all 12 chunks, pulled ${oversized.state().chunksPulled}`,
  );

  // Unconsumed error response bodies must be cancelled without pulling chunks.
  for (const status of [409, 503]) {
    const errorBody = createTrackingChunkedStream(4, 1024);
    t.mock.method(
      globalThis,
      "fetch",
      async () => new Response(errorBody.stream, { status }),
    );
    await assert.rejects(
      () => client.getQr(),
      (error) =>
        error instanceof WahaAuthorizationProviderError &&
        error.providerStatus === status,
    );
    assert.equal(errorBody.state().cancelled, true);
    assert.equal(errorBody.state().chunksPulled, 0);
  }

  // Declared oversized content-length cancels immediately without pulling chunks.
  const declaredOversized = createTrackingChunkedStream(4, 1024);
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(declaredOversized.stream, {
        status: 200,
        headers: { "content-length": String(4_000_000) },
      }),
  );
  await assert.rejects(
    () => client.getQr(),
    (error) =>
      error instanceof WahaAuthorizationProviderError &&
      error.code === "WAHA_AUTH_INVALID_RESPONSE",
  );
  assert.equal(declaredOversized.state().cancelled, true);
  assert.equal(declaredOversized.state().chunksPulled, 0);
});

test("ZatcaClient cancels chunked streams on 2 MB overflow and non-JSON error bodies while preserving JSON validation errors", async (t) => {
  const savedUrl = process.env.ZATCA_API_URL;
  t.after(() => {
    if (savedUrl === undefined) delete process.env.ZATCA_API_URL;
    else process.env.ZATCA_API_URL = savedUrl;
  });
  process.env.ZATCA_API_URL = "https://zatca.example.invalid/e-invoicing";

  const client = new ZatcaClient("SIMULATION");
  const creds = { token: "synthetic-token", secret: "synthetic-secret" };
  const doc = {
    hash: "synthetic-hash",
    xml: "<Invoice><cbc:UUID>10000000-0000-4000-8000-000000000001</cbc:UUID></Invoice>",
    qr: "synthetic-qr",
  };

  // Chunked 200 response exceeding 2 MB without content-length must cancel early.
  const oversized = createTrackingChunkedStream(10, 512 * 1024);
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(oversized.stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  assert.deepEqual(
    await client.clear(creds, doc, "10000000-0000-4000-8000-000000000001"),
    { state: "RETRY", messages: [{ code: "UNREACHABLE", text: "" }] },
  );
  assert.equal(oversized.state().cancelled, true);
  assert.ok(
    oversized.state().chunksPulled < 10,
    `expected early cancellation before 10 chunks, pulled ${oversized.state().chunksPulled}`,
  );

  // Non-JSON error gateway response (502 HTML) cancels body without reading.
  const htmlError = createTrackingChunkedStream(4, 1024);
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(htmlError.stream, {
        status: 502,
        headers: { "content-type": "text/html" },
      }),
  );
  assert.deepEqual(
    await client.clear(creds, doc, "10000000-0000-4000-8000-000000000001"),
    { state: "RETRY", messages: [{ code: "HTTP_502", text: "" }] },
  );
  assert.equal(htmlError.state().cancelled, true);
  assert.equal(htmlError.state().chunksPulled, 0);

  // 303 clearance-off response cancels unconsumed body before switching to reporting.
  const redirectBody = createTrackingChunkedStream(4, 1024);
  let callIndex = 0;
  t.mock.method(globalThis, "fetch", async () => {
    callIndex += 1;
    if (callIndex === 1) {
      return new Response(redirectBody.stream, {
        status: 303,
        headers: { "content-type": "application/json" },
      });
    }
    return Response.json({ reportingStatus: "REPORTED" });
  });
  const reported = await client.clear(
    creds,
    doc,
    "10000000-0000-4000-8000-000000000001",
  );
  assert.equal(reported.state, "CLEARED");
  assert.equal(redirectBody.state().cancelled, true);
  assert.equal(redirectBody.state().chunksPulled, 0);

  // Valid 400 JSON validation refusal is still parsed accurately.
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      {
        clearanceStatus: "NOT_CLEARED",
        validationResults: {
          errorMessages: [{ code: "BR-TEST", message: "Invalid field" }],
        },
      },
      { status: 400 },
    ),
  );
  assert.deepEqual(
    await client.clear(creds, doc, "10000000-0000-4000-8000-000000000001"),
    {
      state: "REJECTED",
      messages: [{ code: "BR-TEST", text: "Invalid field" }],
    },
  );

  // Declared oversized content-length cancels immediately and triggers ZatcaRefusal on certificate().
  const declaredOversized = createTrackingChunkedStream(4, 1024);
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(declaredOversized.stream, {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-length": String(3_000_000),
        },
      }),
  );
  await assert.rejects(
    () => client.complianceCertificate("synthetic-csr", "123456"),
    (error) => error instanceof ZatcaRefusal && error.status === 0,
  );
  assert.equal(declaredOversized.state().cancelled, true);
  assert.equal(declaredOversized.state().chunksPulled, 0);
});

test("ZatcaService reuses one ZatcaClient per environment while strictly preserving sequential hash-chain tick order", async (t) => {
  const savedUrl = process.env.ZATCA_API_URL;
  t.after(() => {
    if (savedUrl === undefined) delete process.env.ZATCA_API_URL;
    else process.env.ZATCA_API_URL = savedUrl;
  });
  process.env.ZATCA_API_URL = "https://zatca.example.invalid/e-invoicing";

  const uuids = [
    "10000000-0000-4000-8000-000000000001",
    "10000000-0000-4000-8000-000000000002",
    "10000000-0000-4000-8000-000000000003",
  ];
  const makeInvoice = (id, index) => ({
    id,
    tenantId: "20000000-0000-4000-8000-000000000001",
    tenantName: "Synthetic",
    number: `INV-00000${index + 1}`,
    state: "OPEN",
    planNameEn: "Starter",
    planNameAr: "البداية",
    currency: "SAR",
    subtotalMinor: 10_000,
    taxBasisPoints: 1_500,
    taxMinor: 1_500,
    taxTreatment: "STANDARD",
    taxReason: null,
    totalMinor: 11_500,
    paidMinor: 0,
    sarRate: 1,
    periodStart: "2026-10-01T00:00:00.000Z",
    periodEnd: "2026-11-01T00:00:00.000Z",
    issuedAt: "2026-10-01T00:00:00.000Z",
    dueAt: "2026-10-15T00:00:00.000Z",
    seller: {
      name: "Seller",
      taxNumber: "310000000000003",
      registrationNumber: "1010000001",
      address: {
        street: "Street",
        buildingNumber: "1234",
        district: "Olaya",
        city: "Riyadh",
        postalCode: "12345",
        country: "SA",
      },
    },
    buyer: {
      name: "Buyer",
      taxNumber: "",
      registrationNumber: "1010000002",
      address: {
        street: "Street",
        buildingNumber: "1234",
        district: "Olaya",
        city: "Riyadh",
        postalCode: "12345",
        country: "SA",
      },
    },
    revision: 1,
    creditNote: null,
    zatca: { invoice: null, "credit-note": null },
    payments: [],
  });

  let claimIndex = 0;
  const finished = [];
  const billing = {
    isConfigured: () => true,
    async zatca(call, args) {
      if (call === "claim") {
        if (claimIndex >= uuids.length) return { document: null };
        const index = claimIndex++;
        const id = uuids[index];
        return {
          lease: `lease-${index}`,
          environment: "SIMULATION",
          secretReference: "secret://platform/zatca/unit-1",
          counter: index + 1,
          previousHash: null,
          attempt: {
            id: `attempt-${index}`,
            hash: `hash-${index}`,
            xml: `<Invoice><cbc:UUID>${id}</cbc:UUID><cac:AdditionalDocumentReference><cbc:ID>QR</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject>AQ==</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference></Invoice>`,
            qr: "AQ==",
          },
          document: {
            id,
            kind: "invoice",
            invoice: makeInvoice(id, index),
          },
        };
      }
      if (call === "finish") {
        finished.push({
          lease: args[0],
          attemptId: args[1],
          state: args[2].state,
        });
        return {};
      }
      throw new Error(`unexpected billing.zatca call ${call}`);
    },
  };
  const service = new ZatcaService(
    billing,
    {},
    {
      resolveZatcaUnit: async () => ({
        privateKey: "",
        token: "tok",
        secret: "sec",
      }),
    },
  );

  const clientInstances = new Set();
  const clearOrder = [];
  let inFlight = 0;
  let peakInFlight = 0;
  t.mock.method(
    ZatcaClient.prototype,
    "clear",
    async function clear(_unit, attempt, uuid) {
      clientInstances.add(this);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      clearOrder.push(uuid);
      await new Promise(setImmediate);
      inFlight -= 1;
      return { state: "CLEARED", xml: attempt.xml, messages: [] };
    },
  );

  await service.tick();

  assert.equal(
    clientInstances.size,
    1,
    "ZatcaService must reuse one ZatcaClient instance per environment",
  );
  assert.equal(
    peakInFlight,
    1,
    "ZATCA document submission must remain strictly sequential for hash chaining",
  );
  assert.deepEqual(clearOrder, uuids);
  assert.equal(finished.length, 3);
});

test("ZammadRoutingCatalogService forced refresh starts a fresh fetch, resists stale overwrites, and cancels error bodies", async (t) => {
  const tenantId = "10000000-0000-4000-8000-000000000001";
  const instanceId = "20000000-0000-4000-8000-000000000001";
  const database = {
    async rows() {
      return [
        {
          id: instanceId,
          tenant_id: tenantId,
          base_url: "https://zammad.tenant.example/",
          service_secret_reference: `secret://tenants/${tenantId}/zammad/service`,
          state: "WORKING",
        },
      ];
    },
  };
  const secrets = {
    async resolveApiToken() {
      return "zammad-api-token-never-returned";
    },
  };

  // Scenario A: older non-refresh load stays in-flight; forced refresh completes first; older load completes later.
  const staleGate = Promise.withResolvers();
  const freshGate = Promise.withResolvers();
  let usersMeCalls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/api/v1/users/me") {
      usersMeCalls += 1;
      const callNumber = usersMeCalls;
      if (callNumber === 1) {
        await staleGate.promise;
        return Response.json({ id: 7, group_ids: { 2: ["full"] } });
      }
      await freshGate.promise;
      return Response.json({ id: 7, group_ids: { 2: ["read"] } });
    }
    if (pathname === "/api/v1/groups") {
      return Response.json([{ id: 2, name: "Operations", active: true }]);
    }
    if (pathname === "/api/v1/users") {
      return Response.json([]);
    }
    return Response.json({ slas: [], calendars: [] });
  });

  const service = new ZammadRoutingCatalogService(database, secrets);
  const stalePromise = service.get(tenantId, false);
  await settle();
  assert.equal(usersMeCalls, 1);

  // Forced refresh must NOT join stalePromise; it must start its own request immediately.
  const verifyPromise = service.verifySelection(tenantId, {
    zammadGroupId: "2",
    assignmentMode: "zammad_auto",
    fixedOwnerId: null,
    slaPolicyId: null,
    businessHoursMode: "ALWAYS_OPEN",
    businessHoursCalendarId: null,
  });
  await settle();
  assert.equal(
    usersMeCalls,
    2,
    "forced refresh must start a fresh fetch rather than joining an older in-flight load",
  );

  // Fresh fetch finishes first and observes revoked create permission.
  freshGate.resolve();
  const blockers = await verifyPromise;
  assert.deepEqual(blockers, [
    "the WasalX service identity cannot create tickets in the selected Zammad group",
  ]);

  // Stale load finishes second and must NOT overwrite the fresher cached catalog.
  staleGate.resolve();
  const staleCatalog = await stalePromise;
  assert.equal(staleCatalog.groups[0].serviceIdentityCanCreate, true);

  const cachedAfter = await service.get(tenantId, false);
  assert.equal(usersMeCalls, 2, "subsequent read should hit fresh cache");
  assert.equal(
    cachedAfter.groups[0].serviceIdentityCanCreate,
    false,
    "stale in-flight completion must not overwrite newer forced-refresh cache",
  );

  // Scenario B: older stale load finishes first while forced refresh is still in-flight.
  const staleFirstGate = Promise.withResolvers();
  const freshSecondGate = Promise.withResolvers();
  let roundB = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/api/v1/users/me") {
      roundB += 1;
      if (roundB === 1) {
        await staleFirstGate.promise;
        return Response.json({ id: 7, group_ids: { 2: ["full"] } });
      }
      await freshSecondGate.promise;
      return Response.json({ id: 7, group_ids: { 2: ["read"] } });
    }
    if (pathname === "/api/v1/groups") {
      return Response.json([{ id: 2, name: "Operations", active: true }]);
    }
    if (pathname === "/api/v1/users") {
      return Response.json([]);
    }
    return Response.json({ slas: [], calendars: [] });
  });
  const serviceB = new ZammadRoutingCatalogService(database, secrets);
  const firstB = serviceB.get(tenantId, false);
  await settle();
  const refreshB = serviceB.get(tenantId, true);
  await settle();
  assert.equal(roundB, 2);

  staleFirstGate.resolve();
  await firstB;
  // A non-refresh caller while refreshB is still pending should join refreshB, not get stale cached data.
  const joiningB = serviceB.get(tenantId, false);
  freshSecondGate.resolve();
  const [refreshedB, joinedB] = await Promise.all([refreshB, joiningB]);
  assert.equal(roundB, 2);
  assert.equal(refreshedB.groups[0].serviceIdentityCanCreate, false);
  assert.strictEqual(joinedB, refreshedB);

  // Error, non-JSON, and oversized responses must cancel their unconsumed bodies.
  for (const [label, init] of [
    [
      "non-ok 503",
      { status: 503, headers: { "content-type": "application/json" } },
    ],
    [
      "invalid content-type",
      { status: 200, headers: { "content-type": "text/html" } },
    ],
    [
      "oversized content-length",
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-length": String(2_000_000),
        },
      },
    ],
  ]) {
    const tracker = createTrackingChunkedStream(4, 1024);
    t.mock.method(
      globalThis,
      "fetch",
      async () => new Response(tracker.stream, init),
    );
    const serviceC = new ZammadRoutingCatalogService(database, secrets);
    await assert.rejects(() => serviceC.get(tenantId, true));
    assert.equal(
      tracker.state().cancelled,
      true,
      `${label}: response body must be cancelled`,
    );
    assert.equal(
      tracker.state().chunksPulled,
      0,
      `${label}: response body must not be consumed`,
    );
  }
});
