import assert from "node:assert/strict";
import test from "node:test";
import { PlatformBillingController } from "../services/control-api/dist/billing.controller.js";
import { allowedPlatformProxyRoute } from "../lib/platform-proxy-routes.ts";

const tenant = "41000000-0000-4000-8000-000000000001";

test("billing revenue and auditable adjustment routes are allow-listed", async () => {
  assert.equal(allowedPlatformProxyRoute("GET", "billing/revenue"), true);
  assert.equal(allowedPlatformProxyRoute("POST", "billing/adjustments"), true);
  const calls = [];
  const invoice = "41000000-1000-4000-8000-000000000001";
  const page = {
    mrrMinor: { SAR: 2101, USD: 1026 },
    arrMinor: { SAR: 25206, USD: 12313 },
    arAging: {
      current: { SAR: 0, USD: 1102 },
      pastDue: { SAR: 201201, USD: 0 },
    },
    delinquency: [
      {
        invoiceId: invoice,
        tenantId: tenant,
        tenantName: "Revenue 1",
        currency: "SAR",
        dueMinor: 901,
        dueAt: "2020-01-01T00:00:00Z",
        nextAction: "Contact payer",
        suspensionState: "SUSPENDED",
      },
    ],
    nextCursor: invoice,
  };
  const billing = {
    isConfigured: () => true,
    revenue: async (...args) => {
      calls.push(["revenue", ...args]);
      return page;
    },
    adjustment: async (...args) => {
      calls.push(["adjustment", ...args]);
      return {
        targetId: "41000000-0000-4000-8000-000000000004",
        duplicate: false,
      };
    },
  };
  const controller = new PlatformBillingController(billing, {});
  const request = {
    id: "request-1",
    platformOperator: { subject: "operator-1" },
  };
  assert.deepEqual(await controller.revenue(request, undefined, "1"), page);
  await controller.revenue(request, page.nextCursor, "200");
  const actor = { subject: "operator-1", requestId: "request-1" };
  assert.deepEqual(calls, [
    ["revenue", null, 1, actor],
    ["revenue", invoice, 200, actor],
  ]);
  for (const [cursor, limit] of [
    ["", "1"],
    ["invalid", "1"],
    [invoice, "201"],
  ]) {
    await assert.rejects(controller.revenue(request, cursor, limit), {
      status: 400,
    });
  }
  assert.equal(calls.length, 2);
  const result = await controller.adjustment(request, "idem-1", {
    tenantId: tenant,
    kind: "CREDIT",
    amountMinor: 25,
    currency: "SAR",
    reason: "Synthetic service credit",
  });
  assert.equal(result.duplicate, false);
  assert.equal(calls[2][0], "adjustment");
  assert.equal(calls[2][1].tenantId, tenant);
});
