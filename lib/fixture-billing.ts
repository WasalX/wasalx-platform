import type {
  BillingInvoice,
  BillingOverview,
  BillingPlan,
} from "../packages/core/src/billing.ts";

/** Synthetic billing for the preview workspace. The preview reads it and never changes it. */
const plan = (
  number: number,
  names: Pick<
    BillingPlan,
    "nameEn" | "nameAr" | "descriptionEn" | "descriptionAr"
  >,
  priceMinor: number,
  limits: [numbers: number, people: number, messages: number],
): BillingPlan => ({
  id: `41000000-0000-4000-8000-00000000000${number}`,
  planId: `42000000-0000-4000-8000-00000000000${number}`,
  version: 1,
  ...names,
  currency: "SAR",
  priceMinor,
  interval: "MONTH",
  trialDays: 14,
  limits: [
    { key: "NUMBERS", value: limits[0], enforcement: "BLOCK" },
    { key: "TEAM_MEMBERS", value: limits[1], enforcement: "BLOCK" },
    { key: "OUTBOUND_MESSAGES", value: limits[2], enforcement: "NOTIFY" },
  ],
  features: [],
});
const starter = plan(
  1,
  {
    nameEn: "Starter",
    nameAr: "البداية",
    descriptionEn: "For one small team.",
    descriptionAr: "لفريق صغير واحد.",
  },
  19_900,
  [1, 5, 5_000],
);
const growth = plan(
  2,
  {
    nameEn: "Growth",
    nameAr: "النمو",
    descriptionEn: "For teams with several numbers.",
    descriptionAr: "للفرق التي لديها عدة أرقام.",
  },
  49_900,
  [5, 25, 25_000],
);

export function fixtureBillingOverview(): BillingOverview {
  return {
    subscription: {
      state: "ACTIVE",
      lifecycleState: "ACTIVE",
      plan: starter,
      nextPlan: null,
      periodStart: "2026-07-01T00:00:00.000Z",
      periodEnd: "2026-08-01T00:00:00.000Z",
      cancelAtPeriodEnd: false,
      revision: 1,
    },
    usage: [
      {
        key: "NUMBERS",
        kind: "COUNT",
        used: 1,
        limit: 1,
        enforcement: "BLOCK",
      },
      {
        key: "TEAM_MEMBERS",
        kind: "COUNT",
        used: 4,
        limit: 5,
        enforcement: "BLOCK",
      },
      {
        key: "ACTIVE_GROUPS",
        kind: "COUNT",
        used: 12,
        limit: null,
        enforcement: null,
      },
      {
        key: "OUTBOUND_MESSAGES",
        kind: "PERIOD",
        used: 1_840,
        limit: 5_000,
        enforcement: "NOTIFY",
      },
      {
        key: "INBOUND_MESSAGES",
        kind: "PERIOD",
        used: 2_310,
        limit: null,
        enforcement: null,
      },
      {
        key: "MEDIA_BYTES",
        kind: "PERIOD",
        used: 734_003_200,
        limit: null,
        enforcement: null,
      },
    ],
    profile: {
      legalName: "Northstar Trading",
      ...buyer,
      billingEmail: "accounts@northstar.example",
      revision: 1,
    },
    balances: [{ currency: "SAR", dueMinor: 22_885 }],
    overdue: [],
    paymentInstructionsEn:
      "Transfer the amount to the account on your invoice and write the invoice number as the reference.",
    paymentInstructionsAr:
      "حوّل المبلغ إلى الحساب المذكور في فاتورتك واكتب رقم الفاتورة مرجعًا للتحويل.",
    plans: [starter, growth],
  };
}

const buyer = {
  taxNumber: "300000000000003",
  registrationNumber: "1010000000",
  address: {
    street: "Example Street",
    buildingNumber: "1234",
    district: "Al Olaya",
    city: "Riyadh",
    postalCode: "12345",
    country: "SA",
  },
};

const invoice = (
  number: number,
  month: number,
  state: BillingInvoice["state"],
): BillingInvoice => ({
  id: `43000000-0000-4000-8000-00000000000${number}`,
  tenantId: "44000000-0000-4000-8000-000000000001",
  tenantName: "Northstar",
  number: `INV-${String(number).padStart(6, "0")}`,
  state,
  planNameEn: starter.nameEn,
  planNameAr: starter.nameAr,
  currency: "SAR",
  subtotalMinor: 19_900,
  taxBasisPoints: 1_500,
  taxMinor: 2_985,
  taxTreatment: "STANDARD",
  taxReason: null,
  totalMinor: 22_885,
  paidMinor: state === "PAID" ? 22_885 : 0,
  sarRate: 1,
  periodStart: new Date(Date.UTC(2026, month, 1)).toISOString(),
  periodEnd: new Date(Date.UTC(2026, month + 1, 1)).toISOString(),
  issuedAt: new Date(Date.UTC(2026, month, 1)).toISOString(),
  dueAt: new Date(Date.UTC(2026, month, 15)).toISOString(),
  seller: {
    name: "Example Seller",
    ...buyer,
    taxNumber: "310000000000003",
  },
  buyer: {
    name: "Northstar Trading",
    ...buyer,
    email: "accounts@northstar.example",
  },
  revision: 1,
  creditNote: null,
  zatca: { invoice: null, "credit-note": null },
  payments:
    state === "PAID"
      ? [
          {
            id: `45000000-0000-4000-8000-00000000000${number}`,
            amountMinor: 22_885,
            method: "BANK_TRANSFER",
            reference: `TR-${number}`,
            receivedOn: `2026-0${month + 1}-05`,
          },
        ]
      : [],
});

export const fixtureBillingInvoices = (): BillingInvoice[] => [
  invoice(3, 6, "OPEN"),
  invoice(2, 5, "PAID"),
  invoice(1, 4, "PAID"),
];
