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
 * Default payment services. Installations with registered gateway adapters pass their
 * allowed provider keys to parseBillingSettings and use app.settle_billing_gateway_payment.
 */
export const BILLING_PAYMENT_PROVIDERS = ["MANUAL"] as const;
export type { PaymentGateway, BillingProvider } from "./billing-gateway.js";

/** ZATCA's test service and its real one. */
export const ZATCA_ENVIRONMENTS = ["SIMULATION", "PRODUCTION"] as const;
export type ZatcaEnvironment = (typeof ZATCA_ENVIRONMENTS)[number];
export type ZatcaMessage = { code: string; text: string };
/** What the console shows of the connection. The key and passwords never leave the secret store. */
export type ZatcaConnection = {
  environment: ZatcaEnvironment | "OFF";
  branch: string;
  industry: string;
  startedAt: string | null;
  certificateExpiresAt: string | null;
  certificateStatus?: "MISSING" | "VALID" | "EXPIRING" | "EXPIRED";
  conformanceVerifiedAt?: string | null;
  conformanceFixtureHash?: string | null;
  conformanceChecks?: {
    ubl: boolean;
    tlv: boolean;
    pih: boolean;
    signature: boolean;
  } | null;
  version: number;
  cleared: number;
  waiting: number;
  delayed: string | null;
  rejected: {
    id: string;
    kind: BillingDocument;
    invoiceId: string;
    tenantId: string;
    tenantName: string;
    number: string;
    messages: ZatcaMessage[];
  }[];
};
/** Where a document stands with ZATCA; null when it does not have to be there. */
export type ZatcaState = {
  state: "QUEUED" | "CLEARED" | "REJECTED";
  qr: string | null;
} | null;
/** How customers outside the seller's country are taxed. */
export const BILLING_TAX_TREATMENTS = [
  "STANDARD",
  "ZERO_RATED",
  "OUT_OF_SCOPE",
] as const;
export type BillingTaxTreatment = (typeof BILLING_TAX_TREATMENTS)[number];
export type BillingCurrency = (typeof BILLING_CURRENCIES)[number];
export type BillingInterval = (typeof BILLING_INTERVALS)[number];
export type BillingPaymentMethod = (typeof BILLING_PAYMENT_METHODS)[number];
export type BillingInvoiceState = (typeof BILLING_INVOICE_STATES)[number];
export const BILLING_ENFORCEMENTS = ["OBSERVE", "WARN", "BLOCK"] as const;
export function billingEnforcements(kind: "COUNT" | "PERIOD") {
  return BILLING_ENFORCEMENTS.filter(
    (mode) => kind === "COUNT" || mode !== "BLOCK",
  );
}
export type BillingEffectiveEnforcement = (typeof BILLING_ENFORCEMENTS)[number];
export type BillingEnforcement = BillingEffectiveEnforcement | "NOTIFY";
export type BillingThresholdState = "OK" | "WARNING" | "REACHED" | "BLOCKED";
export function normalizeBillingEnforcement(
  enforcement: BillingEnforcement,
): BillingEffectiveEnforcement {
  return enforcement === "NOTIFY" ? "WARN" : enforcement;
}
export type BillingLimit = {
  key: string;
  value: number;
  enforcement: BillingEnforcement;
  labelEn?: string;
  labelAr?: string;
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
  /** Features the plan gives or withholds; any other follows the platform settings. */
  features: { key: string; included: boolean }[];
};
/** The parts of a Saudi national address, which other countries fit too. */
export type BillingAddress = {
  street: string;
  buildingNumber: string;
  district: string;
  city: string;
  postalCode: string;
  /** Two-letter ISO country code. */
  country: string;
};
export type BillingProfile = {
  legalName: string;
  taxNumber: string;
  registrationNumber: string;
  address: BillingAddress;
  billingEmail: string;
  revision: number;
};
export type BillingAccount = {
  subscription: {
    state: "TRIALING" | "ACTIVE" | "PAST_DUE" | "CANCELLED";
    lifecycleState:
      | "TRIAL"
      | "ACTIVE"
      | "PAST_DUE"
      | "GRACE"
      | "READ_ONLY"
      | "SUSPENDED"
      | "RECOVERED";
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
    labelEn?: string;
    labelAr?: string;
    used: number;
    limit: number | null;
    enforcement: BillingEnforcement | null;
    percentUsed?: number | null;
    thresholdState?: BillingThresholdState;
  }[];
  profile: BillingProfile | null;
  balances: { currency: BillingCurrency; dueMinor: number }[];
  overdue: { currency: BillingCurrency; dueMinor: number }[];
};
export type BillingOverview = BillingAccount & {
  paymentInstructionsEn: string;
  paymentInstructionsAr: string;
  plans: BillingPlan[];
};
export type BillingParty = {
  name: string;
  taxNumber: string;
  registrationNumber: string;
  address: BillingAddress;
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
  taxTreatment: BillingTaxTreatment;
  /** Why no tax is charged; null at the standard rate. */
  taxReason: { en: string; ar: string } | null;
  totalMinor: number;
  paidMinor: number;
  /** Riyals for one unit of the invoice currency on the day it was issued. */
  sarRate: number;
  /** Exact conversion for new foreign-currency documents. Earlier documents retain their original rounding. */
  taxSarMinor?: number;
  totalSarMinor?: number;
  periodStart: string;
  periodEnd: string;
  issuedAt: string;
  dueAt: string;
  seller: BillingParty;
  buyer: BillingParty;
  revision: number;
  /** An issued invoice is never deleted: a voided one is cancelled by this credit note. */
  creditNote: {
    id: string;
    number: string;
    reason: string;
    issuedAt: string;
  } | null;
  zatca: Record<BillingDocument, ZatcaState>;
  payments: {
    id: string;
    amountMinor: number;
    method: BillingPaymentMethod;
    reference: string;
    receivedOn: string;
  }[];
};
export const BILLING_DOCUMENTS = ["invoice", "credit-note"] as const;
export type BillingDocument = (typeof BILLING_DOCUMENTS)[number];
export type BillingInvoicePage = {
  invoices: BillingInvoice[];
  nextCursor: string | null;
};
/** How many years the issued documents of a closed workspace are kept. */
export const BILLING_RECORD_YEARS = { minimum: 6, maximum: 30 } as const;
export type BillingSettings = {
  sellerName: string;
  sellerTaxNumber: string;
  sellerRegistrationNumber: string;
  sellerAddress: BillingAddress;
  paymentInstructionsEn: string;
  paymentInstructionsAr: string;
  taxBasisPoints: number;
  abroadTaxTreatment: BillingTaxTreatment;
  outOfScopeReasonEn: string;
  outOfScopeReasonAr: string;
  sarPerUsd: number;
  paymentDueDays: number;
  recordRetentionYears: number;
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
  limitDefinitions: {
    key: string;
    kind: "COUNT" | "PERIOD";
    labelEn?: string;
    labelAr?: string;
  }[];
  plans: BillingCatalogPlan[];
};

/** ISO 3166-1 country codes. Names come from the reader's language. */
export const BILLING_COUNTRIES: readonly string[] =
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW".split(
    " ",
  );
export const EMPTY_BILLING_ADDRESS: BillingAddress = {
  street: "",
  buildingNumber: "",
  district: "",
  city: "",
  postalCode: "",
  country: "",
};

export function billingCountryName(country: string, locale: "en" | "ar") {
  return (
    new Intl.DisplayNames([locale], { type: "region" }).of(country) ?? country
  );
}
export function billingAddressLines(
  address: BillingAddress,
  locale: "en" | "ar",
) {
  const join = (...parts: string[]) => parts.filter(Boolean).join(" ");
  return [
    join(address.buildingNumber, address.street),
    address.district,
    join(address.city, address.postalCode),
    address.country && billingCountryName(address.country, locale),
  ].filter(Boolean);
}

/**
 * What a party still needs before it can appear on a Saudi tax invoice. The codes in the comments are
 * the business rules of ZATCA's XML implementation standard.
 */
export function billingPartyProblems(
  party: Pick<
    BillingParty,
    "name" | "taxNumber" | "registrationNumber" | "address"
  >,
  role: "seller" | "buyer",
) {
  const { address } = party;
  const saudi = role === "seller" || address.country === "SA";
  const needed: [field: string, valid: boolean][] = [
    ["name", party.name !== ""],
    ["street", address.street !== ""],
    ["city", address.city !== ""],
    [
      "country",
      role === "seller" ? address.country === "SA" : address.country !== "",
    ],
  ];
  if (saudi)
    needed.push(
      // BR-KSA-09, 37 and 66 for the seller; BR-KSA-63 and 67 for the buyer.
      ["buildingNumber", /^\d{4}$/u.test(address.buildingNumber)],
      ["district", address.district !== ""],
      ["postalCode", /^\d{5}$/u.test(address.postalCode)],
      // BR-KSA-39, 40 and 44. A buyer that is not registered for VAT is named by its registration (BR-KSA-81).
      [
        "taxNumber",
        /^3\d{13}3$/u.test(party.taxNumber) ||
          (role === "buyer" &&
            party.taxNumber === "" &&
            party.registrationNumber !== ""),
      ],
    );
  // BR-KSA-08 for the seller.
  if (role === "seller")
    needed.push(["registrationNumber", party.registrationNumber !== ""]);
  return needed.filter(([, valid]) => !valid).map(([field]) => field);
}

/** Why no Saudi e-invoice can be made for an issued invoice; empty when one can. */
export function billingEInvoiceProblems(
  invoice: Pick<
    BillingInvoice,
    "seller" | "buyer" | "taxBasisPoints" | "taxReason"
  >,
) {
  return [
    ...billingPartyProblems(invoice.seller, "seller").map(
      (field) => `seller.${field}`,
    ),
    ...billingPartyProblems(invoice.buyer, "buyer").map(
      (field) => `buyer.${field}`,
    ),
    // A zero rate needs its reason.
    ...(invoice.taxBasisPoints > 0 || invoice.taxReason ? [] : ["taxRate"]),
  ];
}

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

function address(value: unknown): BillingAddress {
  const input = fields(value, Object.keys(EMPTY_BILLING_ADDRESS));
  return {
    street: text(input.street, 200),
    buildingNumber: text(input.buildingNumber, 20),
    district: text(input.district, 100),
    city: text(input.city, 100),
    postalCode: text(input.postalCode, 20),
    country: choice(input.country, ["", ...BILLING_COUNTRIES]),
  };
}
function registration(value: unknown) {
  const result = text(value, 30);
  if (!/^[A-Za-z0-9]*$/u.test(result))
    throw new Error("Registration number is invalid");
  return result;
}

// At 2^45 major units even a safe integer can lose a cent when formatted.
const maxDocumentMinor = 2 ** 45 * 100 - 1;

export function parseBillingAddonOverride(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Billing fields are required");
  const defaults = {
    priceMinor: null,
    quota: null,
    term: null,
    expectedRevision: 0,
    billable: undefined,
  };
  const input = fields({ ...defaults, ...value }, Object.keys(defaults));
  return {
    priceMinor:
      input.priceMinor === null
        ? null
        : whole(input.priceMinor, 0, maxDocumentMinor),
    quota:
      input.quota === null
        ? null
        : whole(input.quota, 0, Number.MAX_SAFE_INTEGER),
    term:
      input.term === null
        ? null
        : choice(input.term, [...BILLING_INTERVALS, "ONE_TIME"]),
    expectedRevision: revision(input.expectedRevision),
    billable: input.billable === undefined ? null : flag(input.billable),
  };
}

export function parseBillingAdjustment(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Billing fields are required");
  const input = fields(
    { invoiceId: null, metaCostStatementId: null, ...value },
    [
      "tenantId",
      "invoiceId",
      "metaCostStatementId",
      "amountMinor",
      "kind",
      "currency",
      "reason",
    ],
  );
  // Preserve the original string in the idempotency hash across an upgrade.
  if (
    typeof input.reason !== "string" ||
    input.reason.length > 240 ||
    !input.reason.trim() ||
    /\p{Cc}/u.test(input.reason)
  )
    throw new Error("Billing reason is invalid");
  return {
    tenantId: billingId(input.tenantId),
    invoiceId: input.invoiceId === null ? null : billingId(input.invoiceId),
    metaCostStatementId:
      input.metaCostStatementId === null
        ? null
        : billingId(input.metaCostStatementId),
    amountMinor: whole(input.amountMinor, 1, maxDocumentMinor),
    kind: choice(input.kind, ["CREDIT", "DEBIT"]),
    currency: choice(input.currency, BILLING_CURRENCIES),
    reason: input.reason,
  };
}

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
export function parseBillingVoid(value: unknown) {
  const input = fields(value, ["reason", "expectedRevision"]);
  return {
    reason: text(input.reason, 200, { minimum: 1 }),
    expectedRevision: revision(input.expectedRevision, 1),
  };
}
export function parseBillingProfile(value: unknown) {
  const input = fields(value, [
    "legalName",
    "taxNumber",
    "registrationNumber",
    "address",
    "billingEmail",
    "expectedRevision",
  ]);
  const billingEmail = text(input.billingEmail, 320, { minimum: 3 });
  if (!/^[^\s@]+@[^\s@]+$/u.test(billingEmail))
    throw new Error("Billing email is invalid");
  const profile = {
    legalName: text(input.legalName, 200, { minimum: 1 }),
    taxNumber: text(input.taxNumber, 50),
    registrationNumber: registration(input.registrationNumber),
    address: address(input.address),
    billingEmail,
    expectedRevision: revision(input.expectedRevision),
  };
  // Invoices are issued without asking again, so the details must be complete when they are saved.
  if (
    billingPartyProblems({ ...profile, name: profile.legalName }, "buyer")
      .length
  )
    throw new Error("Billing details are incomplete");
  return profile;
}

export function parseBillingSettings(
  value: unknown,
  providers: readonly string[] = BILLING_PAYMENT_PROVIDERS,
) {
  const input = fields(value, [
    "sellerName",
    "sellerTaxNumber",
    "sellerRegistrationNumber",
    "sellerAddress",
    "paymentInstructionsEn",
    "paymentInstructionsAr",
    "taxBasisPoints",
    "abroadTaxTreatment",
    "outOfScopeReasonEn",
    "outOfScopeReasonAr",
    "sarPerUsd",
    "paymentDueDays",
    "recordRetentionYears",
    "invoicePrefix",
    "paymentProvider",
    "expectedVersion",
  ]);
  const invoicePrefix = text(input.invoicePrefix, 12, { minimum: 1 });
  if (!/^[A-Z0-9-]+$/u.test(invoicePrefix))
    throw new Error("Invoice prefix is invalid");
  const sarPerUsd = input.sarPerUsd;
  if (typeof sarPerUsd !== "number" || !(sarPerUsd > 0 && sarPerUsd < 100))
    throw new Error("Exchange rate is invalid");
  const settings = {
    sellerName: text(input.sellerName, 200),
    sellerTaxNumber: text(input.sellerTaxNumber, 50),
    sellerRegistrationNumber: registration(input.sellerRegistrationNumber),
    sellerAddress: address(input.sellerAddress),
    paymentInstructionsEn: text(input.paymentInstructionsEn, 2000, {
      lines: true,
    }),
    paymentInstructionsAr: text(input.paymentInstructionsAr, 2000, {
      lines: true,
    }),
    taxBasisPoints: whole(input.taxBasisPoints, 0, 10_000),
    abroadTaxTreatment: choice(
      input.abroadTaxTreatment,
      BILLING_TAX_TREATMENTS,
    ),
    outOfScopeReasonEn: text(input.outOfScopeReasonEn, 200, { minimum: 1 }),
    outOfScopeReasonAr: text(input.outOfScopeReasonAr, 200, { minimum: 1 }),
    sarPerUsd: Math.round(sarPerUsd * 10_000) / 10_000,
    paymentDueDays: whole(input.paymentDueDays, 0, 180),
    recordRetentionYears: whole(
      input.recordRetentionYears,
      BILLING_RECORD_YEARS.minimum,
      BILLING_RECORD_YEARS.maximum,
    ),
    invoicePrefix,
    paymentProvider: choice(input.paymentProvider, providers),
    expectedVersion: revision(input.expectedVersion, 1),
  };
  // Only a business registered for VAT may charge it, and its invoices must name it in full.
  if (
    (settings.taxBasisPoints > 0 || settings.sellerTaxNumber) &&
    billingPartyProblems(
      {
        name: settings.sellerName,
        taxNumber: settings.sellerTaxNumber,
        registrationNumber: settings.sellerRegistrationNumber,
        address: settings.sellerAddress,
      },
      "seller",
    ).length
  )
    throw new Error("Seller details are incomplete");
  return settings;
}

export function parseBillingPlan(
  value: unknown,
  isFeature: (key: unknown) => key is string,
) {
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
    "features",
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
      enforcement: choice(limit.enforcement, [
        ...BILLING_ENFORCEMENTS,
        "NOTIFY",
      ]),
    };
  });
  if (new Set(limits.map((limit) => limit.key)).size !== limits.length)
    throw new Error("Plan limits repeat");
  if (!Array.isArray(input.features) || input.features.length > 100)
    throw new Error("Plan features are invalid");
  const features = input.features.map((item) => {
    const feature = fields(item, ["key", "included"]);
    if (!isFeature(feature.key)) throw new Error("Plan feature is unknown");
    return { key: feature.key, included: flag(feature.included) };
  });
  if (new Set(features.map(({ key }) => key)).size !== features.length)
    throw new Error("Plan features repeat");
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
    features,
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

export function parseZatcaConnection(value: unknown) {
  const input = fields(value, [
    "environment",
    "code",
    "branch",
    "industry",
    "expectedVersion",
  ]);
  const code = text(input.code, 6, { minimum: 6 });
  if (!/^\d{6}$/u.test(code)) throw new Error("One-time code is invalid");
  return {
    environment: choice(input.environment, ZATCA_ENVIRONMENTS),
    code,
    branch: text(input.branch, 64, { minimum: 1 }),
    industry: text(input.industry, 64, { minimum: 1 }),
    expectedVersion: revision(input.expectedVersion, 1),
  };
}
export function parseZatcaDisconnection(value: unknown) {
  return {
    expectedVersion: revision(
      fields(value, ["expectedVersion"]).expectedVersion,
      1,
    ),
  };
}
