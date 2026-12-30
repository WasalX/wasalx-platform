import assert from "node:assert/strict";
import test from "node:test";
import { PlatformBillingController } from "../services/control-api/dist/billing.controller.js";
import { allowedPlatformProxyRoute } from "../lib/platform-proxy-routes.ts";

const tenant = "41000000-0000-4000-8000-000000000001";

test("billing revenue and auditable adjustment routes are allow-listed", async () => {
  assert.equal(allowedPlatformProxyRoute("GET", "billing/revenue"), true);
  assert.equal(allowedPlatformProxyRoute("POST", "billing/adjustments"), true);
  const calls = [];
  const billing = {
    isConfigured: () => true,
    revenue: async (...args) => {
      calls.push(["revenue", ...args]);
      return {
        mrrMinor: 100,
        arrMinor: 1200,
        arAging: { current: 0, pastDue: 0 },
        delinquency: [],
        nextCursor: null,
      };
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
  assert.deepEqual(await controller.revenue(request, undefined, "20"), {
    mrrMinor: 100,
    arrMinor: 1200,
    arAging: { current: 0, pastDue: 0 },
    delinquency: [],
    nextCursor: null,
  });
  const result = await controller.adjustment(request, "idem-1", {
    tenantId: tenant,
    kind: "CREDIT",
    amountMinor: 25,
    currency: "SAR",
    reason: "Synthetic service credit",
  });
  assert.equal(result.duplicate, false);
  assert.equal(calls[0][0], "revenue");
  assert.equal(calls[1][0], "adjustment");
  assert.equal(calls[1][1].tenantId, tenant);
});
