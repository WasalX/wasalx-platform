import assert from "node:assert/strict";
import test from "node:test";
import { getConnectionCatalog } from "../lib/connection-catalog.ts";
import {
  catalogChannels,
  ConnectionCatalogSchema,
} from "../packages/core/src/messaging-contract.ts";
import { CHANNEL_CATALOG } from "../lib/channels-catalog.ts";

const number = {
  provider: "waha",
  channel: "WHATSAPP",
  configured: 205,
  active: 3,
};

test("the provider contract agrees with the public catalog and keeps custom adapters private", () => {
  for (const [provider, channel] of Object.entries(catalogChannels)) {
    assert.equal(
      CHANNEL_CATALOG.find((entry) => entry.provider === provider)?.channel,
      channel,
      provider,
    );
  }
  for (const row of [
    { ...number, provider: "custom_http", channel: "CUSTOM_HTTP" },
    { ...number, provider: "tenant-specific" },
    { ...number, provider: "sms" },
    { ...number, secret_reference: "private" },
    { ...number, name: "private" },
    { ...number, configured: 0 },
    { ...number, configured: 2 },
    { ...number, configured: Number.MAX_SAFE_INTEGER + 1 },
    { ...number, active: -1 },
    { ...number, active: 1.5 },
    { ...number, active: "3" },
  ]) {
    assert.equal(ConnectionCatalogSchema.safeParse([row]).success, false);
  }
  assert.equal(
    ConnectionCatalogSchema.safeParse([number, number]).success,
    false,
  );
});

test("one session-bound catalog read returns exact totals without a cursor", async (t) => {
  const data = [
    number,
    { provider: "sms", channel: "SMS", configured: 4, active: 0 },
  ];
  const controller = new AbortController();
  const read = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "/api/connections/catalog");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    return Response.json({ data });
  });
  assert.deepEqual(await getConnectionCatalog(controller.signal), data);
  assert.equal(read.mock.callCount(), 1);
  controller.abort();
  assert.ok(read.mock.calls[0].arguments[1].signal.aborted);
});

test("a denied or invalid read never reports an empty catalog or passes through details", async (t) => {
  const read = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [] }),
  );
  assert.deepEqual(await getConnectionCatalog(), []);
  for (const response of [
    Response.json({ data: [] }, { status: 403 }),
    Response.json({ data: [number], next_cursor: "unexpected" }),
    Response.json({ data: [{ ...number, phone: "private" }] }),
    Response.json({ data: [{ ...number, channel: "EMAIL" }] }),
    Response.json({ data: [number, number] }),
  ]) {
    read.mock.mockImplementationOnce(async () => response);
    await assert.rejects(getConnectionCatalog(), /catalog/u);
  }
});

test("fixture totals use tenant scope and actual legacy readiness", async () => {
  const { getConnectionCatalogTotals } = await import("../lib/fixture-data.ts");
  assert.deepEqual(await getConnectionCatalogTotals("tenant_northstar"), [
    { provider: "waha", channel: "WHATSAPP", configured: 2, active: 1 },
  ]);
  assert.deepEqual(await getConnectionCatalogTotals("unrelated"), []);
});
