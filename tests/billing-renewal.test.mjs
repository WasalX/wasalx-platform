import assert from "node:assert/strict";
import test from "node:test";
import {
  parseBillingAddonOverride,
  parseBillingAdjustment,
} from "../packages/core/src/billing.ts";
import { issuedDocument } from "../services/control-api/src/billing-document.ts";

test("an add-on quote only starts or ends billing with an explicit boolean", () => {
  assert.equal(parseBillingAddonOverride({ quota: 20 }).billable, null);
  assert.deepEqual(
    parseBillingAddonOverride({ billable: true, priceMinor: 0 }),
    {
      billable: true,
      priceMinor: 0,
      quota: null,
      term: null,
      expectedRevision: 0,
    },
  );
  assert.equal(
    parseBillingAddonOverride({ billable: false, expectedRevision: 4 })
      .billable,
    false,
  );
  for (const input of [
    { billable: "false" },
    { billable: null },
    { priceMinor: "" },
    { priceMinor: 0.5 },
    { priceMinor: Number.MAX_SAFE_INTEGER },
    { term: ["MONTH"] },
    { effectiveAt: "2024-01-01" },
  ])
    assert.throws(() => parseBillingAddonOverride(input));
});

test("invalid links cannot be coerced to unlinked charges", () => {
  const adjustment = {
    tenantId: "41000000-0000-4000-8000-000000000001",
    amountMinor: 25,
    kind: "DEBIT",
    currency: "USD",
    reason: "Synthetic",
  };
  assert.deepEqual(parseBillingAdjustment(adjustment), {
    ...adjustment,
    invoiceId: null,
    metaCostStatementId: null,
  });
  for (const change of [
    { invoiceId: "" },
    { metaCostStatementId: false },
    { amountMinor: true },
    { amountMinor: Number.MAX_SAFE_INTEGER },
    { amountMinor: "25" },
    { amountMinor: Number.MAX_SAFE_INTEGER + 1 },
    { kind: ["DEBIT"] },
    { invoiceID: adjustment.tenantId },
  ])
    assert.throws(() => parseBillingAdjustment({ ...adjustment, ...change }));
});

test("exact SAR snapshots take precedence without changing earlier document amounts", () => {
  const invoice = {
    id: "synthetic",
    number: "INV-1",
    issuedAt: "2024-01-01T00:00Z",
    seller: { taxNumber: "" },
    taxMinor: 2500,
    totalMinor: 19167,
    sarRate: 3.0018,
  };
  assert.equal(issuedDocument(invoice, "invoice").taxSarMinor, 7504);
  const current = {
    ...invoice,
    taxSarMinor: 7505,
    totalSarMinor: 57536,
    creditNote: { id: "credit", number: "CN-1", issuedAt: "2024-02-01T00:00Z" },
  };
  for (const kind of ["invoice", "credit-note"]) {
    const document = issuedDocument(current, kind);
    assert.equal(document.taxSarMinor, 7505);
    assert.equal(document.totalSarMinor, 57536);
  }
});
