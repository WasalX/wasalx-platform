import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
  cancelResponseBody,
  closeAllOutboundHttpPools,
  createOutboundHttpPool,
  fetchWithPool,
  getSharedOutboundHttpPool,
  mapWithConcurrency,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "../packages/core/dist/http-pool.js";
import {
  parseMetaTemplateInventoryItem,
  readMetaTemplateInventory,
} from "../packages/core/dist/meta-template-inventory.js";
import { MetaGroupsAdapter } from "../services/connector-worker/dist/packages/connectors/src/meta.js";
import { readMetaTransitionInventory } from "../services/connector-worker/dist/packages/connectors/src/meta-account-transition-read.js";
import { WahaAdapter } from "../services/connector-worker/dist/packages/connectors/src/waha.js";
import { ZammadClient } from "../services/connector-worker/dist/packages/zammad/src/client.js";

function startLoopbackServer(handler) {
  let tcpConnections = 0;
  const sockets = new Set();
  const server = http.createServer(handler);
  server.keepAliveTimeout = 60_000;
  server.on("connection", (socket) => {
    tcpConnections += 1;
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${address.port}`,
        get tcpConnections() {
          return tcpConnections;
        },
        get openSockets() {
          return sockets.size;
        },
        waitForSocketsClosed() {
          if (sockets.size === 0) return Promise.resolve();
          return new Promise((done) => {
            for (const socket of sockets) {
              socket.once("close", () => {
                if (sockets.size === 0) done();
              });
            }
          });
        },
        async close() {
          for (const socket of sockets) socket.destroy();
          await new Promise((done) => server.close(done));
        },
      });
    });
  });
}

test("outbound HTTP pool caps concurrent TCP connections and reuses sockets across interleaved HTTP 500s", async (t) => {
  const pendingReleases = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let holdBatch = true;

  const loopback = await startLoopbackServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const mode = url.searchParams.get("mode");
    const id = url.searchParams.get("id");
    if (mode === "concurrent") {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const finish = () => {
        inFlight -= 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id }));
      };
      if (holdBatch && pendingReleases.length < 3) {
        pendingReleases.push(finish);
      } else {
        holdBatch = false;
        while (pendingReleases.length > 0) {
          pendingReleases.shift()();
        }
        finish();
      }
      return;
    }
    if (mode === "error") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "synthetic_failure", id }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, id }));
  });
  t.after(async () => {
    await loopback.close();
  });

  // 1. Cap at 4 connections across 40 concurrent requests.
  const cappedPool = createOutboundHttpPool("test-capped", { connections: 4 });
  t.after(async () => {
    await cappedPool.close();
  });

  const results = await Promise.all(
    Array.from({ length: 40 }, async (_, index) => {
      const response = await fetchWithPool(
        `${loopback.baseUrl}/item?mode=concurrent&id=${index}`,
        { method: "GET" },
        cappedPool,
      );
      assert.equal(response.status, 200);
      return response.json();
    }),
  );
  assert.equal(results.length, 40);
  assert.equal(results[39].id, "39");
  assert.ok(
    maxInFlight >= 2,
    `expected concurrent overlap, got maxInFlight=${maxInFlight}`,
  );
  assert.ok(
    loopback.tcpConnections <= 4,
    `expected tcpConnections <= 4, got ${loopback.tcpConnections}`,
  );

  // 2. 20 sequential requests with interleaved HTTP 500s reuse 1 TCP socket.
  const sequentialLoopback = await startLoopbackServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const index = Number(url.searchParams.get("i"));
    if (index % 4 === 1) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "interleaved_error", index }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, index }));
  });
  t.after(async () => {
    await sequentialLoopback.close();
  });

  const reusePool = createOutboundHttpPool("test-reuse", { connections: 1 });
  t.after(async () => {
    await reusePool.close();
  });

  for (let i = 0; i < 20; i += 1) {
    const response = await fetchWithPool(
      `${sequentialLoopback.baseUrl}/seq?i=${i}`,
      { method: "GET" },
      reusePool,
    );
    if (!response.ok) {
      assert.equal(response.status, 500);
      cancelResponseBody(response);
    } else {
      const payload = await response.json();
      assert.equal(payload.index, i);
    }
  }
  assert.equal(
    sequentialLoopback.tcpConnections,
    1,
    `expected exactly 1 TCP connection across 20 sequential requests with interleaved 500s, got ${sequentialLoopback.tcpConnections}`,
  );
});

test("closeAllOutboundHttpPools cleanly closes idle keep-alive sockets and resets registry", async (t) => {
  const loopback = await startLoopbackServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  t.after(async () => {
    await closeAllOutboundHttpPools();
    await loopback.close();
  });

  const poolA = getSharedOutboundHttpPool("test-shutdown-pool", {
    connections: 2,
  });
  assert.strictEqual(poolA, getSharedOutboundHttpPool("test-shutdown-pool"));

  const response = await fetchWithPool(
    `${loopback.baseUrl}/ping`,
    { method: "GET" },
    poolA,
  );
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(
    loopback.openSockets,
    1,
    "keep-alive socket should stay open while pool is active",
  );

  const closedPromise = loopback.waitForSocketsClosed();
  await closeAllOutboundHttpPools();
  await closedPromise;
  assert.equal(
    loopback.openSockets,
    0,
    "closeAllOutboundHttpPools must close idle keep-alive sockets",
  );

  const poolB = getSharedOutboundHttpPool("test-shutdown-pool", {
    connections: 2,
  });
  assert.notStrictEqual(
    poolB,
    poolA,
    "registry should issue a fresh pool after closeAllOutboundHttpPools",
  );
  const response2 = await fetchWithPool(
    `${loopback.baseUrl}/ping`,
    { method: "GET" },
    poolB,
  );
  assert.deepEqual(await response2.json(), { ok: true });
});

test("WahaAdapter and ZammadClient reuse pooled sockets across interleaved HTTP 500 errors", async (t) => {
  let wahaCalls = 0;
  const wahaServer = await startLoopbackServer((_req, res) => {
    wahaCalls += 1;
    if (wahaCalls % 3 === 0) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "waha_500" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ name: "sess-1", status: "WORKING" }));
  });
  let zammadCalls = 0;
  const zammadServer = await startLoopbackServer((_req, res) => {
    zammadCalls += 1;
    if (zammadCalls % 3 === 0) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "zammad_500" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ count: zammadCalls }));
  });
  t.after(async () => {
    await closeAllOutboundHttpPools();
    await wahaServer.close();
    await zammadServer.close();
  });

  await closeAllOutboundHttpPools();
  getSharedOutboundHttpPool("waha", { connections: 1 });
  getSharedOutboundHttpPool("zammad", { connections: 1 });

  const waha = new WahaAdapter({
    baseUrl: wahaServer.baseUrl,
    apiKey: "synthetic-waha-key",
    sessionFor: () => "sess-1",
  });
  for (let i = 0; i < 9; i += 1) {
    if ((i + 1) % 3 === 0) {
      await assert.rejects(
        () => waha.getState("conn-1"),
        /WAHA request failed \(500\)/,
      );
    } else {
      assert.equal((await waha.getState("conn-1")).state, "WORKING");
    }
  }
  assert.equal(wahaServer.tcpConnections, 1);

  const zammad = new ZammadClient({
    baseUrl: zammadServer.baseUrl,
    token: "synthetic-zammad-token",
  });
  for (let i = 0; i < 9; i += 1) {
    if ((i + 1) % 3 === 0) {
      await assert.rejects(
        () => zammad.health(),
        /Zammad request failed \(500\)/,
      );
    } else {
      assert.deepEqual(await zammad.health(), { ok: true });
    }
  }
  assert.equal(zammadServer.tcpConnections, 1);
});

test("mapWithConcurrency enforces peak concurrency, preserves input order, and fails fast", async () => {
  assert.deepEqual(
    await mapWithConcurrency([], 4, async () => assert.fail("unused")),
    [],
  );
  await assert.rejects(
    () => mapWithConcurrency([1], 0, async (x) => x),
    RangeError,
  );
  await assert.rejects(
    () => mapWithConcurrency([1], 1.5, async (x) => x),
    RangeError,
  );

  // Peak concurrency & out-of-order completion preserving exact input order.
  const items = Array.from({ length: 12 }, (_, i) => i);
  let active = 0;
  let peak = 0;
  const gates = items.map(() => {
    let release;
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    return { promise, release };
  });

  const runPromise = mapWithConcurrency(items, 3, async (item, index) => {
    active += 1;
    peak = Math.max(peak, active);
    assert.equal(item, index);
    if (active === 3 || index === items.length - 1) {
      // Release in reverse order among currently gated items to prove output ordering.
      for (let j = index; j >= 0; j -= 1) gates[j].release();
    }
    await gates[index].promise;
    active -= 1;
    return `item-${item * 2}`;
  });

  const ordered = await runPromise;
  assert.equal(peak, 3);
  assert.deepEqual(
    ordered,
    items.map((item) => `item-${item * 2}`),
  );

  // Fail-fast: rejects immediately on first error, never dispatches remaining items, no unhandled rejection.
  const started = [];
  let releaseSlow;
  const slowDone = new Promise((resolve) => {
    releaseSlow = resolve;
  });
  const boom = new Error("FAIL_FAST_BOOM");

  await assert.rejects(
    () =>
      mapWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item) => {
        started.push(item);
        if (item === 0) {
          await slowDone;
          return "late";
        }
        if (item === 1) {
          throw boom;
        }
        return "never";
      }),
    (error) => error === boom,
  );
  assert.deepEqual(
    started,
    [0, 1],
    "items after fail-fast error must not be dispatched",
  );
  releaseSlow();
  await Promise.resolve();
});

test("readBoundedBytes aborts chunked overflow without content-length and enforces declared cap", async (t) => {
  // 1. Streaming pull-based ReadableStream proves immediate cancel on overflow.
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(1024).fill(65));
    },
    cancel() {
      cancelled = true;
    },
  });
  const syntheticResponse = new Response(stream, { status: 200 });
  await assert.rejects(
    () =>
      readBoundedBytes(
        syntheticResponse,
        2048,
        () => new Error("OVERFLOW_STREAM"),
      ),
    /OVERFLOW_STREAM/,
  );
  assert.equal(
    cancelled,
    true,
    "stream must be cancelled immediately when cap is exceeded",
  );
  assert.equal(
    pulled,
    3,
    "stream must stop pulling right after crossing maxBytes",
  );

  // 2. Real chunked HTTP loopback response without content-length.
  const loopback = await startLoopbackServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/chunked-overflow") {
      res.writeHead(200, {
        "transfer-encoding": "chunked",
        "content-type": "text/plain",
      });
      for (let i = 0; i < 64; i += 1) {
        res.write("x".repeat(1024));
      }
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("exact-ok");
  });
  const pool = createOutboundHttpPool("test-bounded", { connections: 2 });
  t.after(async () => {
    await pool.close();
    await loopback.close();
  });

  const overflowResponse = await fetchWithPool(
    `${loopback.baseUrl}/chunked-overflow`,
    { method: "GET" },
    pool,
  );
  assert.equal(overflowResponse.headers.get("content-length"), null);
  await assert.rejects(
    () =>
      readBoundedBytes(
        overflowResponse,
        4096,
        () => new Error("CHUNKED_CAP_EXCEEDED"),
      ),
    /CHUNKED_CAP_EXCEEDED/,
  );

  // 3. Exact boundary passes and UTF8_FATAL_DECODER decodes cleanly.
  const okResponse = await fetchWithPool(
    `${loopback.baseUrl}/ok`,
    { method: "GET" },
    pool,
  );
  const bytes = await readBoundedBytes(
    okResponse,
    8,
    () => new Error("UNEXPECTED_CAP"),
  );
  assert.equal(UTF8_FATAL_DECODER.decode(bytes), "exact-ok");

  // 4. Declared content-length exceeding maxBytes rejects before reading.
  const declaredOverflow = new Response("hello world", {
    status: 200,
    headers: { "content-length": "9999" },
  });
  await assert.rejects(
    () =>
      readBoundedBytes(
        declaredOverflow,
        100,
        () => new Error("DECLARED_OVERFLOW"),
      ),
    /DECLARED_OVERFLOW/,
  );
});

// A connector-worker guard locks the connection row with FOR UPDATE NOWAIT in its
// own transaction, so two overlapping beforeRequest calls fail with SQLSTATE 55P03.
test("Meta control-plane reads never run beforeRequest concurrently", async (t) => {
  const accountId = "987654321";
  const businessId = "555555555";
  const appId = "777";
  const solutionId = "888";
  const phoneId = "10001";
  const responses = {
    [`/${accountId}?id,owner_business{id}`]: {
      id: accountId,
      owner_business: { id: businessId },
    },
    [`/${accountId}?primary_funding_id`]: {
      id: accountId,
      primary_funding_id: "funding-synthetic-1",
    },
    [`/${accountId}?id,currency`]: { id: accountId, currency: "SAR" },
    [`/${accountId}/phone_numbers?id`]: { data: [{ id: phoneId }] },
    [`/${accountId}/phone_numbers?id,status,code_verification_status,account_mode,host_platform`]:
      { data: [{ id: phoneId, status: "CONNECTED" }] },
    [`/${phoneId}?id,is_on_biz_app,platform_type`]: {
      id: phoneId,
      is_on_biz_app: false,
      platform_type: "CLOUD_API",
    },
    [`/${phoneId}?health_status`]: { id: phoneId },
    [`/${accountId}/subscribed_apps?id,whatsapp_business_api_data`]: {
      data: [{ whatsapp_business_api_data: { id: appId } }],
    },
    [`/${accountId}/subscribed_apps?`]: {
      data: [{ whatsapp_business_api_data: { id: appId } }],
    },
    "/app?id": { id: appId },
    [`/${businessId}/owned_whatsapp_business_accounts?id`]: {
      data: [{ id: accountId }],
    },
    [`/${solutionId}?name,status,partners`]: {
      status: "ACTIVE",
      partners: { data: [{ partner_app: { id: appId }, status: "ACCEPTED" }] },
    },
    [`/${solutionId}?name,owner_permissions,partners{partner_permissions,partner_app}`]:
      {
        owner_permissions: [],
        partners: {
          data: [
            {
              partner_app: { id: appId },
              partner_permissions: ["MANAGE_BILLING"],
            },
          ],
        },
      },
  };
  const templates = {
    data: [
      {
        id: "501",
        name: "welcome_msg",
        language: "ar",
        status: "APPROVED",
        category: "UTILITY",
        components: [{ type: "BODY", text: "مرحبا بك" }],
      },
    ],
  };

  // Each guard stays open for a full event-loop turn, so any sibling read that
  // was dispatched without waiting enters beforeRequest while it is still held.
  const harness = () => {
    const seen = { active: 0, max: 0, guards: 0, fetches: 0 };
    const adapter = new MetaGroupsAdapter({
      accessToken: "synthetic-sequential-guard-token",
      graphVersion: "v24.0",
      phoneNumberIdFor: () => phoneId,
      wabaIdFor: () => accountId,
      beforeRequest: async () => {
        seen.guards += 1;
        seen.active += 1;
        seen.max = Math.max(seen.max, seen.active);
        await new Promise((resolve) => setImmediate(resolve));
        seen.active -= 1;
      },
      fetchImpl: async (rawUrl, init) => {
        seen.fetches += 1;
        const url = new URL(String(rawUrl));
        const path = url.pathname.replace(/^\/v\d+\.\d+/u, "");
        if (init.method === "POST") {
          return Response.json(
            { error: { code: 200, message: "forbidden" } },
            { status: 403 },
          );
        }
        if (path === `/${accountId}/message_templates`)
          return Response.json(templates);
        const key = `${path}?${url.searchParams.get("fields") ?? ""}`;
        assert.ok(Object.hasOwn(responses, key), `unexpected read ${key}`);
        return Response.json(responses[key]);
      },
    });
    return { adapter, seen };
  };

  const reads = {
    subscribeWaba: [3, (adapter) => adapter.subscribeWaba("conn-1")],
    billingAccountProof: [
      3,
      (adapter) => adapter.billingAccountProof(accountId),
    ],
    readMetaTransitionInventory: [
      3,
      (adapter) => adapter.transitionPreviewInventory(accountId),
    ],
    verifySignupOwner: [
      2,
      (adapter) => adapter.verifySignupOwner("conn-1", businessId),
    ],
    signupPhone: [2, (adapter) => adapter.signupPhone("conn-1")],
    signupReadiness: [2, (adapter) => adapter.signupReadiness("conn-1", appId)],
    transitionCloneAccess: [
      2,
      (adapter) => adapter.transitionCloneAccess(accountId, appId, "SAR"),
    ],
    verifyTemplateAccountAccess: [
      2,
      (adapter) => adapter.verifyTemplateAccountAccess(accountId, businessId),
    ],
    readPartnerSolutionAuthority: [
      2,
      (adapter) => adapter.readPartnerSolutionAuthority(solutionId, appId),
    ],
  };
  for (const [name, [requests, read]] of Object.entries(reads)) {
    await t.test(name, async () => {
      const { adapter, seen } = harness();
      await read(adapter);
      assert.equal(seen.guards, requests, "every read must run its guard");
      assert.equal(seen.fetches, requests);
      assert.equal(seen.max, 1, "beforeRequest must never overlap");
    });
  }
});

test("Meta billing and transition reads keep output parity and error isolation", async () => {
  const proofWith = (respond, extra = {}) => {
    const fields = [];
    const adapter = new MetaGroupsAdapter({
      accessToken: "synthetic-proof-token",
      graphVersion: "v24.0",
      phoneNumberIdFor: () => "10001",
      wabaIdFor: () => "987654321",
      fetchImpl: async (rawUrl) => {
        const field = new URL(String(rawUrl)).searchParams.get("fields");
        fields.push(field);
        return respond(field);
      },
      ...extra,
    });
    return { fields, read: () => adapter.billingAccountProof("987654321") };
  };

  // Owner and currency ProviderErrors do not discard a good funding reading.
  const isolated = proofWith((field) =>
    field === "primary_funding_id"
      ? Response.json({
          id: "987654321",
          primary_funding_id: "funding-synthetic-1",
        })
      : Response.json(
          { error: { code: 200, message: "forbidden" } },
          { status: 403 },
        ),
  );
  const proof = await isolated.read();
  assert.deepEqual(isolated.fields, [
    "id,owner_business{id}",
    "primary_funding_id",
    "id,currency",
  ]);
  assert.equal(proof.diagnostic.paymentMethod, "PRESENT");
  assert.equal(proof.funding.status, "PRESENT");
  assert.equal(proof.funding.primaryFundingId, "funding-synthetic-1");
  assert.equal(proof.funding.currency.state, "UNAVAILABLE");
  assert.equal(proof.funding.currency.currency, null);

  // A funding failure stops before the optional currency read.
  const failing = proofWith(() =>
    Response.json(
      { error: { code: 4, message: "rate limited" } },
      { status: 429 },
    ),
  );
  await assert.rejects(failing.read);
  assert.deepEqual(failing.fields, [
    "id,owner_business{id}",
    "primary_funding_id",
  ]);

  // A guard failure is not a ProviderError and must stop before any request.
  const guarded = proofWith(() => assert.fail("guard denied"), {
    beforeRequest: async () => {
      throw new Error("GUARD_DENIED");
    },
  });
  await assert.rejects(guarded.read, /GUARD_DENIED/);
  assert.deepEqual(guarded.fields, []);

  const inventory = await readMetaTransitionInventory(
    "123456",
    async (path) => {
      if (path === "/123456") return { id: "123456", currency: "SAR" };
      if (path === "/123456/phone_numbers")
        return { data: [{ id: "101" }, { id: "102" }] };
      if (path === "/123456/message_templates") {
        return {
          data: [
            {
              id: "501",
              name: "welcome_msg",
              language: "ar",
              status: "APPROVED",
              category: "UTILITY",
              components: [{ type: "BODY", text: "مرحبا بك" }],
            },
          ],
        };
      }
      throw new Error(`unexpected path ${path}`);
    },
  );
  assert.equal(inventory.sourceAccountId, "123456");
  assert.equal(inventory.currency, "SAR");
  assert.deepEqual(inventory.phoneIds, ["101", "102"]);
  assert.equal(inventory.phonesComplete, true);
  assert.equal(inventory.templatesComplete, true);
  assert.equal(inventory.templates.length, 1);
  assert.equal(inventory.templates[0].name, "welcome_msg");
});

test("meta-template-inventory preserves exact UTF-8 byte cap, snapshot isolation, and inventory parity", async () => {
  // Multi-byte UTF-8 Arabic characters ("م" is 2 UTF-8 bytes) must be counted by UTF-8 bytes.
  const baseTemplate = {
    id: "1",
    name: "arabic_template",
    language: "ar",
    status: "APPROVED",
    category: "UTILITY",
    components: [{ type: "BODY", text: "" }],
  };
  const overhead = Buffer.byteLength(JSON.stringify(baseTemplate), "utf8");
  const exactArabicChars = Math.floor((65_536 - overhead) / 2);
  const padAscii = (65_536 - overhead) % 2;
  // Keep each string <= 32_768 chars across two components to hit exact 65,536 byte boundary.
  const twoComponentBase = {
    ...baseTemplate,
    components: [
      { type: "HEADER", text: "" },
      { type: "BODY", text: "" },
    ],
  };
  const twoOverhead = Buffer.byteLength(
    JSON.stringify(twoComponentBase),
    "utf8",
  );
  const remaining = 65_536 - twoOverhead;
  const halfArabic = Math.floor(remaining / 4);
  const remainderBytes = remaining - halfArabic * 4;
  const exactFit = {
    ...twoComponentBase,
    components: [
      { type: "HEADER", text: "م".repeat(halfArabic) },
      {
        type: "BODY",
        text: "م".repeat(halfArabic) + "a".repeat(remainderBytes),
      },
    ],
  };
  assert.equal(Buffer.byteLength(JSON.stringify(exactFit), "utf8"), 65_536);
  const parsedExact = parseMetaTemplateInventoryItem(exactFit);
  assert.ok(
    parsedExact !== null,
    "exact 65,536 UTF-8 byte template must be accepted",
  );
  assert.equal(exactArabicChars + padAscii > 0, true);

  // Detached snapshot check.
  exactFit.components[0].text = "mutated";
  assert.notEqual(parsedExact.definition.components[0].text, "mutated");

  // 65,537 bytes must be rejected.
  const oneByteOver = {
    ...twoComponentBase,
    components: [
      { type: "HEADER", text: "م".repeat(halfArabic) },
      {
        type: "BODY",
        text: "م".repeat(halfArabic) + "a".repeat(remainderBytes + 1),
      },
    ],
  };
  assert.equal(Buffer.byteLength(JSON.stringify(oneByteOver), "utf8"), 65_537);
  assert.equal(parseMetaTemplateInventoryItem(oneByteOver), null);

  // Inventory deduplication and multi-page read parity.
  const inventory = await readMetaTemplateInventory(
    "777",
    async (_path, query) => {
      if (!query.after) {
        return {
          data: [
            {
              id: "10",
              name: "order_ready",
              language: "en_US",
              status: "APPROVED",
              category: "UTILITY",
              components: [{ type: "BODY", text: "Ready" }],
            },
          ],
          paging: {
            next: "https://graph.facebook.com/next",
            cursors: { after: "c1" },
          },
        };
      }
      return {
        data: [
          {
            id: "11",
            name: "order_ready",
            language: "ar",
            status: "APPROVED",
            category: "UTILITY",
            components: [{ type: "BODY", text: "جاهز" }],
          },
        ],
      };
    },
  );
  assert.equal(inventory.complete, true);
  assert.equal(inventory.items.length, 2);
});

test("ZammadClient.findTicketArticlePreference reads long tickets over 5 MiB without failing", async (t) => {
  const padding = "a".repeat(128 * 1024);
  const articles = Array.from({ length: 44 }, (_, index) => ({
    id: index + 1,
    body: padding,
    preferences:
      index === 43
        ? { wasalx_external_message_id: "wamid.long-ticket-target" }
        : { wasalx_external_message_id: `wamid.filler-${index}` },
  }));
  const payload = JSON.stringify(articles);
  assert.ok(
    Buffer.byteLength(payload, "utf8") > 5.5 * 1024 * 1024,
    `expected > 5.5 MiB fixture payload, got ${Buffer.byteLength(payload, "utf8")} bytes`,
  );

  const loopback = await startLoopbackServer((req, res) => {
    assert.equal(req.url, "/api/v1/ticket_articles/by_ticket/42");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(payload);
  });
  t.after(async () => {
    await closeAllOutboundHttpPools();
    await loopback.close();
  });

  const client = new ZammadClient({
    baseUrl: loopback.baseUrl,
    token: "synthetic-zammad-token",
  });
  const match = await client.findTicketArticlePreference(
    42,
    "wasalx_external_message_id",
    "wamid.long-ticket-target",
  );
  assert.equal(match?.id, 44);
});
