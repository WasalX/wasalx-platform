import assert from "node:assert/strict";
import test from "node:test";
import {
  ContractTestPaymentGateway,
  ManualPaymentGateway,
  transitionCheckoutSession,
  transitionPaymentMethod,
  verifyWebhookSignature,
} from "../packages/core/dist/billing-gateway.js";

test("checkout and payment-method state machines reject terminal or skipped transitions", () => {
  assert.equal(transitionCheckoutSession("CREATED", "PENDING"), "PENDING");
  assert.equal(transitionPaymentMethod("FAILED", "PENDING"), "PENDING");
  for (const [from, to] of [
    ["CREATED", "COMPLETED"],
    ["COMPLETED", "PENDING"],
    ["REVOKED", "READY"],
  ])
    assert.throws(
      () => transitionPaymentMethod(from, to),
      /Invalid checkout transition|Invalid payment method transition/,
    );
  assert.throws(
    () => transitionPaymentMethod("READY", "PENDING"),
    /Invalid payment method transition/,
  );
  assert.equal(
    verifyWebhookSignature("", new Uint8Array(), "sha256=anything"),
    false,
  );
});

test("payment gateway contract double signs and verifies synthetic webhook payloads", async () => {
  const gateway = new ContractTestPaymentGateway("synthetic-secret");
  const input = {
    tenantId: "tenant",
    invoiceId: "invoice",
    amountMinor: 1250,
    currency: "SAR",
    idempotencyKey: "checkout-1",
  };
  const session = await gateway.createCheckoutSession(input);
  assert.equal(session.provider, "TEST");
  assert.equal(session.state, "PENDING");
  const event = {
    tenantId: input.tenantId,
    provider: gateway.provider,
    providerSessionId: session.providerSessionId,
    eventId: "event-1",
    kind: "PAYMENT_SETTLED",
    providerPaymentId: "payment-1",
    amountMinor: 1250,
    currency: "SAR",
    invoiceId: "invoice",
    occurredAt: "2026-01-01T00:00:00Z",
  };
  const signed = gateway.signWebhook(event);
  assert.equal(
    verifyWebhookSignature(
      "synthetic-secret",
      signed.payload,
      signed.signature,
    ),
    true,
  );
  assert.deepEqual(
    gateway.verifyWebhook(signed.payload, signed.signature),
    event,
  );
  assert.throws(
    () => gateway.verifyWebhook(signed.payload, `${signed.signature}bad`),
    /Invalid payment webhook signature/,
  );
  const refund = await gateway.refund({
    tenantId: "tenant",
    paymentId: "payment-1",
    amountMinor: 1250,
    reason: "synthetic",
    idempotencyKey: "refund-1",
  });
  assert.deepEqual(refund, {
    providerRefundId: "test-refund:refund-1",
    state: "COMPLETED",
  });
});

test("manual gateway never creates an external checkout or accepts a webhook", async () => {
  const gateway = new ManualPaymentGateway();
  assert.equal(
    (
      await gateway.createCheckoutSession({
        tenantId: "t",
        invoiceId: "i",
        amountMinor: 1,
        currency: "USD",
        idempotencyKey: "m",
      })
    ).checkoutUrl,
    null,
  );
  assert.throws(
    () => gateway.verifyWebhook(new Uint8Array(), ""),
    /MANUAL payments/,
  );
  await assert.rejects(
    () =>
      gateway.refund({
        tenantId: "t",
        paymentId: "p",
        amountMinor: 1,
        reason: "x",
        idempotencyKey: "r",
      }),
    /MANUAL refunds/,
  );
});
