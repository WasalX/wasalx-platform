import { createHmac, timingSafeEqual } from "node:crypto";

export const CHECKOUT_SESSION_STATES = [
  "CREATED",
  "PENDING",
  "COMPLETED",
  "EXPIRED",
  "CANCELLED",
  "FAILED",
] as const;
export const PAYMENT_METHOD_STATES = [
  "PENDING",
  "READY",
  "FAILED",
  "REVOKED",
] as const;
export const PAYMENT_WEBHOOK_KINDS = [
  "PAYMENT_SETTLED",
  "PAYMENT_REFUNDED",
  "PAYMENT_FAILED",
] as const;

export type CheckoutSessionState = (typeof CHECKOUT_SESSION_STATES)[number];
export type PaymentMethodState = (typeof PAYMENT_METHOD_STATES)[number];
export type PaymentWebhookKind = (typeof PAYMENT_WEBHOOK_KINDS)[number];
export type BillingProvider = "MANUAL" | (string & {});

export type PaymentGatewayInput = {
  tenantId: string;
  invoiceId: string;
  amountMinor: number;
  currency: "SAR" | "USD";
  returnUrl?: string;
  idempotencyKey: string;
};
export type CheckoutSession = {
  provider: BillingProvider;
  providerSessionId: string;
  state: CheckoutSessionState;
  checkoutUrl: string | null;
  expiresAt: string | null;
};
export type PaymentWebhook = {
  /** Verified provider metadata, never inferred from the inbound route. */
  tenantId: string;
  provider: BillingProvider;
  providerSessionId: string;
  eventId: string;
  kind: PaymentWebhookKind;
  providerPaymentId: string;
  amountMinor: number;
  currency: "SAR" | "USD";
  invoiceId: string;
  occurredAt: string;
};
export type RefundInput = {
  tenantId: string;
  paymentId: string;
  amountMinor: number;
  reason: string;
  idempotencyKey: string;
};
export type RefundResult = {
  providerRefundId: string;
  state: "PENDING" | "COMPLETED";
};

export interface PaymentGateway {
  readonly provider: BillingProvider;
  createCheckoutSession(input: PaymentGatewayInput, signal?: AbortSignal): Promise<CheckoutSession>;
  verifyWebhook(payload: Uint8Array, signature: string): PaymentWebhook;
  refund(input: RefundInput): Promise<RefundResult>;
}

export type BillingGatewayRegistry = ReadonlyMap<string, PaymentGateway>;

const transitions: Record<
  CheckoutSessionState,
  readonly CheckoutSessionState[]
> = {
  CREATED: ["PENDING", "CANCELLED", "EXPIRED", "FAILED"],
  PENDING: ["COMPLETED", "CANCELLED", "EXPIRED", "FAILED"],
  COMPLETED: [],
  EXPIRED: [],
  CANCELLED: [],
  FAILED: [],
};
const methodTransitions: Record<
  PaymentMethodState,
  readonly PaymentMethodState[]
> = {
  PENDING: ["READY", "FAILED", "REVOKED"],
  READY: ["REVOKED", "FAILED"],
  FAILED: ["PENDING", "REVOKED"],
  REVOKED: [],
};

export function transitionCheckoutSession(
  from: CheckoutSessionState,
  to: CheckoutSessionState,
): CheckoutSessionState {
  if (!transitions[from] || !CHECKOUT_SESSION_STATES.includes(to))
    throw new Error(`Invalid checkout transition ${from} -> ${to}`);
  if (!transitions[from].includes(to))
    throw new Error(`Invalid checkout transition ${from} -> ${to}`);
  return to;
}

export function transitionPaymentMethod(
  from: PaymentMethodState,
  to: PaymentMethodState,
): PaymentMethodState {
  if (!methodTransitions[from] || !PAYMENT_METHOD_STATES.includes(to))
    throw new Error(`Invalid payment method transition ${from} -> ${to}`);
  if (!methodTransitions[from].includes(to))
    throw new Error(`Invalid payment method transition ${from} -> ${to}`);
  return to;
}

export function webhookSignature(secret: string, payload: Uint8Array) {
  return `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
}

export function verifyWebhookSignature(
  secret: string,
  payload: Uint8Array,
  signature: string,
) {
  if (
    typeof secret !== "string" ||
    secret.length === 0 ||
    typeof signature !== "string" ||
    signature.length === 0
  )
    return false;
  const expected = webhookSignature(secret, payload);
  const actual = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

export function requireVerifiedWebhook(
  secret: string,
  payload: Uint8Array,
  signature: string,
) {
  if (!verifyWebhookSignature(secret, payload, signature))
    throw new Error("Invalid payment webhook signature");
}

export class ManualPaymentGateway implements PaymentGateway {
  readonly provider = "MANUAL" as const;

  async createCheckoutSession(
    input: PaymentGatewayInput,
  ): Promise<CheckoutSession> {
    return {
      provider: this.provider,
      providerSessionId: `manual:${input.idempotencyKey}`,
      state: "PENDING",
      checkoutUrl: null,
      expiresAt: null,
    };
  }

  verifyWebhook(): PaymentWebhook {
    throw new Error("MANUAL payments do not accept webhooks");
  }

  async refund(): Promise<RefundResult> {
    throw new Error("MANUAL refunds require an operator action");
  }
}

/** Deterministic provider double for contract and integration tests. */
export class ContractTestPaymentGateway implements PaymentGateway {
  readonly provider = "TEST" as const;
  readonly sessions: PaymentGatewayInput[] = [];
  readonly refunds: RefundInput[] = [];
  constructor(private readonly secret = "synthetic-payment-gateway-secret") {}

  async createCheckoutSession(
    input: PaymentGatewayInput,
  ): Promise<CheckoutSession> {
    this.sessions.push(input);
    return {
      provider: this.provider,
      providerSessionId: `test-session:${input.idempotencyKey}`,
      state: "PENDING",
      checkoutUrl: `https://payments.invalid/checkout/${encodeURIComponent(input.idempotencyKey)}`,
      expiresAt: null,
    };
  }

  verifyWebhook(payload: Uint8Array, signature: string): PaymentWebhook {
    if (!verifyWebhookSignature(this.secret, payload, signature))
      throw new Error("Invalid payment webhook signature");
    return JSON.parse(new TextDecoder().decode(payload)) as PaymentWebhook;
  }

  signWebhook(payload: PaymentWebhook) {
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    return { payload: bytes, signature: webhookSignature(this.secret, bytes) };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    this.refunds.push(input);
    return {
      providerRefundId: `test-refund:${input.idempotencyKey}`,
      state: "COMPLETED",
    };
  }
}

export function gatewayFor(
  registry: BillingGatewayRegistry,
  provider: BillingProvider,
) {
  const gateway = registry.get(provider);
  if (!gateway) throw new Error(`Unsupported billing provider ${provider}`);
  return gateway;
}
