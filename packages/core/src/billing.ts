/** Billing contract shared by the control API and both portals. Amounts are whole minor units (halalas, cents). */
export const BILLING_CURRENCIES = ["SAR", "USD"] as const;
export const BILLING_INTERVALS = ["MONTH", "YEAR"] as const;
export const BILLING_PAYMENT_METHODS = [
  "BANK_TRANSFER",
  "CASH",
  "CARD",
  "OTHER",
] as const;
export const BILLING_INVOICE_STATES = [
  "OPEN",
  "OVERDUE",
  "PAID",
  "VOID",
] as const;
/**
 * Payment services an operator can choose. MANUAL records payments by hand. Adding a service means
 * adding its key here and an adapter that calls app.settle_billing_payment for each confirmed payment.
 */
export const BILLING_PAYMENT_PROVIDERS = ["MANUAL"] as const;

export type BillingCurrency = (typeof BILLING_CURRENCIES)[number];
export type BillingInterval = (typeof BILLING_INTERVALS)[number];
export type BillingPaymentMethod = (typeof BILLING_PAYMENT_METHODS)[number];
export type BillingInvoiceState = (typeof BILLING_INVOICE_STATES)[number];
export type BillingEnforcement = "NOTIFY" | "BLOCK";
export type BillingLimit = {
  key: string;
  value: number;
  enforcement: BillingEnforcement;
};

export type BillingPlan = {
  id: string;
  planId: string;
  version: number;
  nameEn: string;
  nameAr: string;
  descriptionEn: string;
  descriptionAr: string;
  currency: BillingCurrency;
  priceMinor: number;
  interval: BillingInterval;
  trialDays: number;
  limits: BillingLimit[];
};
export type BillingProfile = {
  legalName: string;
  taxNumber: string;
  address: string;
  billingEmail: string;
  revision: number;
};
export type BillingAccount = {
  subscription: {
    state: "TRIALING" | "ACTIVE" | "PAST_DUE" | "CANCELLED";
    plan: BillingPlan;
    nextPlan: BillingPlan | null;
    periodStart: string;
    periodEnd: string;
    cancelAtPeriodEnd: boolean;
    revision: number;
  } | null;
  usage: {
    key: string;
    kind: "COUNT" | "PERIOD";
    used: number;
    limit: number | null;
    enforcement: BillingEnforcement | null;
  }[];
  profile: BillingProfile | null;
  balances: { currency: BillingCurrency; dueMinor: number }[];
};
export type BillingOverview = BillingAccount & {
  paymentInstructionsEn: string;
  paymentInstructionsAr: string;
  plans: BillingPlan[];
};
export type BillingParty = {
  name: string;
  taxNumber: string;
  address: string;
  email?: string;
};
export type BillingInvoice = {
  id: string;
  tenantId: string;
  tenantName: string;
  number: string;
  state: BillingInvoiceState;
  planNameEn: string;
  planNameAr: string;
  currency: BillingCurrency;
  subtotalMinor: number;
  taxBasisPoints: number;
  taxMinor: number;
  totalMinor: number;
  paidMinor: number;
  periodStart: string;
  periodEnd: string;
  issuedAt: string;
  dueAt: string;
  seller: BillingParty;
  buyer: BillingParty;
  revision: number;
  payments: {
    id: string;
    amountMinor: number;
    method: BillingPaymentMethod;
    reference: string;
    receivedOn: string;
  }[];
};
export type BillingInvoicePage = {
  invoices: BillingInvoice[];
  nextCursor: string | null;
};
export type BillingSettings = {
  sellerName: string;
  sellerTaxNumber: string;
  sellerAddress: string;
  paymentInstructionsEn: string;
  paymentInstructionsAr: string;
  taxBasisPoints: number;
  paymentDueDays: number;
  invoicePrefix: string;
  paymentProvider: string;
  version: number;
};
export type BillingCatalogPlan = {
  id: string;
  key: string;
  position: number;
  state: "ACTIVE" | "RETIRED";
  selfService: boolean;
  revision: number;
  current: BillingPlan;
  organizations: number;
};
export type BillingCatalog = {
  settings: BillingSettings;
  limitDefinitions: { key: string; kind: "COUNT" | "PERIOD" }[];
  plans: BillingCatalogPlan[];
};

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
type Fields = Record<string, unknown>;

/** Every parser takes exactly the listed fields and throws on anything else. */
function fields(value: unknown, names: readonly string[]): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Billing fields are required");
  const keys = Object.keys(value);
  if (keys.length !== names.length || keys.some((key) => !names.includes(key)))
    throw new Error("Billing fields are invalid");
  return value as Fields;
}
function text(
  value: unknown,
  maximum: number,
  { minimum = 0, lines = false } = {},
) {
  if (typeof value !== "string") throw new Error("Billing text is invalid");
  const result = value.replace(/\r\n?/gu, "\n").trim();
  if (result.length < minimum || result.length > maximum)
    throw new Error("Billing text length is invalid");
  if ((lines ? /[^\P{Cc}\n]/u : /\p{Cc}/u).test(result))
    throw new Error("Billing text is invalid");
  return result;
}
function whole(value: unknown, minimum: number, maximum: number) {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  )
    throw new Error("Billing number is invalid");
  return value;
}
function choice<const T extends string>(
  value: unknown,
  choices: readonly T[],
): T {
  const found = choices.find((item) => item === value);
  if (!found) throw new Error("Billing choice is invalid");
  return found;
}
function flag(value: unknown) {
  if (typeof value !== "boolean") throw new Error("Billing choice is invalid");
  return value;
}
export function billingId(value: unknown) {
  const id = typeof value === "string" ? value.toLowerCase() : "";
  if (!UUID.test(id)) throw new Error("Billing reference is invalid");
  return id;
}
const revision = (value: unknown, minimum = 0) =>
  whole(value, minimum, Number.MAX_SAFE_INTEGER);

export function parseBillingPlanChoice(value: unknown) {
  const input = fields(value, ["planVersionId", "expectedRevision"]);
  return {
    planVersionId: billingId(input.planVersionId),
    expectedRevision: revision(input.expectedRevision),
  };
}
export function parseBillingCancellation(value: unknown) {
  return {
    expectedRevision: revision(
      fields(value, ["expectedRevision"]).expectedRevision,
      1,
    ),
  };
}
export function parseBillingProfile(value: unknown) {
  const input = fields(value, [
    "legalName",
    "taxNumber",
    "address",
    "billingEmail",
    "expectedRevision",
  ]);
  const billingEmail = text(input.billingEmail, 320, { minimum: 3 });
  if (!/^[^\s@]+@[^\s@]+$/u.test(billingEmail))
    throw new Error("Billing email is invalid");
  return {
    legalName: text(input.legalName, 200, { minimum: 1 }),
    taxNumber: text(input.taxNumber, 50),
    address: text(input.address, 500, { lines: true }),
    billingEmail,
    expectedRevision: revision(input.expectedRevision),
  };
}

export function parseBillingSettings(value: unknown) {
  const input = fields(value, [
    "sellerName",
    "sellerTaxNumber",
    "sellerAddress",
    "paymentInstructionsEn",
    "paymentInstructionsAr",
    "taxBasisPoints",
    "paymentDueDays",
    "invoicePrefix",
    "paymentProvider",
    "expectedVersion",
  ]);
  const invoicePrefix = text(input.invoicePrefix, 12, { minimum: 1 });
  if (!/^[A-Z0-9-]+$/u.test(invoicePrefix))
    throw new Error("Invoice prefix is invalid");
  return {
    sellerName: text(input.sellerName, 200),
    sellerTaxNumber: text(input.sellerTaxNumber, 50),
    sellerAddress: text(input.sellerAddress, 500, { lines: true }),
    paymentInstructionsEn: text(input.paymentInstructionsEn, 2000, {
      lines: true,
    }),
    paymentInstructionsAr: text(input.paymentInstructionsAr, 2000, {
      lines: true,
    }),
    taxBasisPoints: whole(input.taxBasisPoints, 0, 10_000),
    paymentDueDays: whole(input.paymentDueDays, 0, 180),
    invoicePrefix,
    paymentProvider: choice(input.paymentProvider, BILLING_PAYMENT_PROVIDERS),
    expectedVersion: revision(input.expectedVersion, 1),
  };
}

export function parseBillingPlan(value: unknown) {
  const input = fields(value, [
    "planId",
    "expectedRevision",
    "key",
    "position",
    "state",
    "selfService",
    "nameEn",
    "nameAr",
    "descriptionEn",
    "descriptionAr",
    "currency",
    "priceMinor",
    "interval",
    "trialDays",
    "limits",
  ]);
  const key = text(input.key, 40, { minimum: 2 });
  if (!/^[a-z][a-z0-9-]+$/u.test(key)) throw new Error("Plan key is invalid");
  if (!Array.isArray(input.limits) || input.limits.length > 50)
    throw new Error("Plan limits are invalid");
  const limits = input.limits.map((item) => {
    const limit = fields(item, ["key", "value", "enforcement"]);
    const limitKey = text(limit.key, 60, { minimum: 2 });
    if (!/^[A-Z][A-Z_]+$/u.test(limitKey))
      throw new Error("Plan limit is invalid");
    return {
      key: limitKey,
      value: whole(limit.value, 0, 1_000_000_000_000_000),
      enforcement: choice(limit.enforcement, ["NOTIFY", "BLOCK"]),
    };
  });
  if (new Set(limits.map((limit) => limit.key)).size !== limits.length)
    throw new Error("Plan limits repeat");
  const planId = input.planId === null ? null : billingId(input.planId);
  return {
    planId,
    expectedRevision: revision(input.expectedRevision, planId ? 1 : 0),
    key,
    position: whole(input.position, 0, 10_000),
    state: choice(input.state, ["ACTIVE", "RETIRED"]),
    selfService: flag(input.selfService),
    nameEn: text(input.nameEn, 80, { minimum: 1 }),
    nameAr: text(input.nameAr, 80, { minimum: 1 }),
    descriptionEn: text(input.descriptionEn, 300),
    descriptionAr: text(input.descriptionAr, 300),
    currency: choice(input.currency, BILLING_CURRENCIES),
    priceMinor: whole(input.priceMinor, 0, 100_000_000_000),
    interval: choice(input.interval, BILLING_INTERVALS),
    trialDays: whole(input.trialDays, 0, 365),
    limits,
  };
}

const TIMING = ["NOW", "RENEWAL"] as const;
export function parseBillingSubscription(value: unknown) {
  const input = fields(value, [
    "planVersionId",
    "when",
    "trialDays",
    "expectedRevision",
  ]);
  return {
    planVersionId: billingId(input.planVersionId),
    when: choice(input.when, TIMING),
    trialDays: whole(input.trialDays, 0, 365),
    expectedRevision: revision(input.expectedRevision),
  };
}
export function parseBillingOperatorCancellation(value: unknown) {
  const input = fields(value, ["when", "expectedRevision"]);
  return {
    when: choice(input.when, TIMING),
    expectedRevision: revision(input.expectedRevision, 1),
  };
}
export function parseBillingPayment(value: unknown) {
  const input = fields(value, [
    "amountMinor",
    "method",
    "reference",
    "receivedOn",
    "expectedRevision",
  ]);
  const receivedOn = text(input.receivedOn, 10, { minimum: 10 });
  const date = new Date(`${receivedOn}T00:00:00.000Z`);
  if (
    Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== receivedOn
  )
    throw new Error("Payment date is invalid");
  return {
    amountMinor: whole(input.amountMinor, 1, 200_000_000_000),
    method: choice(input.method, BILLING_PAYMENT_METHODS),
    reference: text(input.reference, 120),
    receivedOn,
    expectedRevision: revision(input.expectedRevision, 1),
  };
}
