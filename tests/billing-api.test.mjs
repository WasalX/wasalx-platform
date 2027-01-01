import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { formatNumber, isolate } from "../lib/i18n/format.ts";
import { getMessages } from "../lib/i18n/messages/index.ts";
import {
  BillingController,
  PlatformBillingController,
  billingInvoiceCsv,
} from "../services/control-api/dist/billing.controller.js";
import { PermissionGuard } from "../services/control-api/dist/permission.guard.js";
import { Reflector } from "../services/control-api/node_modules/@nestjs/core/index.js";
import {
  BILLING_ENFORCEMENTS,
  normalizeBillingEnforcement,
  parseBillingPayment,
  parseBillingPlan,
  parseBillingProfile,
  parseBillingSettings,
  parseZatcaConnection,
} from "../packages/core/src/billing.ts";
import {
  notificationKinds,
  notificationText,
} from "../packages/core/dist/notifications.js";
import { limitLabel, usageProgress } from "../app/billing/presentation.ts";
import { isProductFeature } from "../packages/core/dist/product-features.js";
import {
  issuedDocument,
  taxQrContent,
} from "../services/control-api/dist/billing-document.js";
import { eInvoiceXml } from "../services/control-api/dist/billing-einvoice.js";
import { billingPdf } from "../services/control-api/dist/billing-pdf.js";
import { fixtureBillingInvoices } from "../lib/fixture-billing.ts";
import { allowedPlatformProxyRoute } from "../lib/platform-proxy-routes.ts";

const tenant = "41000000-0000-4000-8000-000000000001",
  plan = "41000000-0000-4000-8000-000000000002",
  invoice = "41000000-0000-4000-8000-000000000003";
const request = {
  id: "billing-test",
  principal: { tenantId: tenant, userId: "billing-user", role: "tenant_owner" },
  platformOperator: { subject: "billing-operator" },
};
const planInput = {
  planId: null,
  expectedRevision: 0,
  key: "starter",
  position: 0,
  state: "ACTIVE",
  selfService: true,
  nameEn: "Starter",
  nameAr: "البداية",
  descriptionEn: "",
  descriptionAr: "",
  currency: "SAR",
  priceMinor: 19_900,
  interval: "MONTH",
  trialDays: 14,
  limits: [{ key: "NUMBERS", value: 1, enforcement: "BLOCK" }],
  features: [{ key: "reports", included: false }],
};
const payment = {
  amountMinor: 100,
  method: "BANK_TRANSFER",
  reference: "TR-1",
  receivedOn: "2026-10-05",
  expectedRevision: 1,
};
const address = {
  street: "Example Street",
  buildingNumber: "1234",
  district: "Al Olaya",
  city: "Riyadh",
  postalCode: "12345",
  country: "SA",
};
const profile = {
  legalName: "Example",
  taxNumber: "",
  registrationNumber: "1010000000",
  address,
  billingEmail: "accounts@example.test",
  expectedRevision: 0,
};
const settings = {
  sellerName: "",
  sellerTaxNumber: "",
  sellerRegistrationNumber: "",
  sellerAddress: {
    street: "",
    buildingNumber: "",
    district: "",
    city: "",
    postalCode: "",
    country: "SA",
  },
  paymentInstructionsEn: "",
  paymentInstructionsAr: "",
  taxBasisPoints: 0,
  abroadTaxTreatment: "STANDARD",
  outOfScopeReasonEn: "Synthetic reason",
  outOfScopeReasonAr: "سبب",
  sarPerUsd: 3.75,
  paymentDueDays: 14,
  recordRetentionYears: 10,
  invoicePrefix: "INV-",
  paymentProvider: "MANUAL",
  expectedVersion: 1,
};

test("only an owner changes billing, and support roles never read it", () => {
  const guard = new PermissionGuard(new Reflector());
  const allowed = {
    overview: ["tenant_owner", "tenant_admin", "auditor"],
    invoices: ["tenant_owner", "tenant_admin", "auditor"],
    export: ["tenant_owner", "tenant_admin", "auditor"],
    pdf: ["tenant_owner", "tenant_admin", "auditor"],
    choosePlan: ["tenant_owner"],
    cancel: ["tenant_owner"],
    saveProfile: ["tenant_owner"],
  };
  for (const [method, roles] of Object.entries(allowed))
    for (const role of [
      "tenant_owner",
      "tenant_admin",
      "auditor",
      "supervisor",
      "agent",
    ]) {
      const context = {
        getHandler: () => BillingController.prototype[method],
        getClass: () => BillingController,
        switchToHttp: () => ({ getRequest: () => ({ principal: { role } }) }),
      };
      if (roles.includes(role))
        assert.equal(guard.canActivate(context), true, `${method} ${role}`);
      else
        assert.throws(
          () => guard.canActivate(context),
          (error) => error.getStatus() === 403,
          `${method} ${role}`,
        );
    }
  assert.equal(
    Reflect.getMetadata("wasalx:platform-operator", PlatformBillingController),
    true,
  );
});

test("billing input takes exactly the known fields and safe amounts", () => {
  assert.equal(
    parseBillingPlan(planInput, isProductFeature).priceMinor,
    19_900,
  );
  for (const change of [
    { priceMinor: 1.5 },
    { priceMinor: -1 },
    { currency: "XXX" },
    { key: "Bad Key" },
    { tenantId: tenant },
    { nameAr: " " },
    { limits: [planInput.limits[0], planInput.limits[0]] },
    { limits: [{ key: "NUMBERS", value: "1", enforcement: "BLOCK" }] },
    { features: [{ key: "unknown", included: true }] },
    { features: [planInput.features[0], planInput.features[0]] },
  ])
    assert.throws(
      () => parseBillingPlan({ ...planInput, ...change }, isProductFeature),
      JSON.stringify(change),
    );
  assert.equal(parseBillingPayment(payment).amountMinor, 100);
  for (const change of [
    { amountMinor: 0 },
    { receivedOn: "2026-02-30" },
    { method: "CRYPTO" },
    { expectedRevision: 0 },
  ])
    assert.throws(
      () => parseBillingPayment({ ...payment, ...change }),
      JSON.stringify(change),
    );
  assert.deepEqual(parseBillingProfile(profile).address, address);
  // Outside Saudi Arabia the parts of a national address are not asked for.
  assert.ok(
    parseBillingProfile({
      ...profile,
      registrationNumber: "",
      address: {
        ...address,
        buildingNumber: "",
        district: "",
        postalCode: "",
        country: "AE",
      },
    }),
  );
  for (const change of [
    { billingEmail: "nobody" },
    { registrationNumber: "" },
    { taxNumber: "123" },
    { address: { ...address, buildingNumber: "12" } },
    { address: { ...address, district: "" } },
    { address: { ...address, country: "XX" } },
    { legalName: "" },
    { legalName: "a\u0000b" },
  ])
    assert.throws(
      () => parseBillingProfile({ ...profile, ...change }),
      JSON.stringify(change),
    );
  assert.equal(parseBillingSettings(settings).sarPerUsd, 3.75);
  assert.equal(
    parseBillingSettings({ ...settings, paymentProvider: "SYNTHETIC" }, [
      "MANUAL",
      "SYNTHETIC",
    ]).paymentProvider,
    "SYNTHETIC",
  );
  const seller = {
    sellerName: "Example Seller",
    sellerTaxNumber: "310000000000003",
    sellerRegistrationNumber: "7010000000",
    sellerAddress: address,
  };
  assert.equal(
    parseBillingSettings({ ...settings, ...seller, taxBasisPoints: 1_500 })
      .taxBasisPoints,
    1_500,
  );
  for (const change of [
    { taxBasisPoints: 10_001 },
    // Tax needs a seller that is registered for it.
    { taxBasisPoints: 1_500 },
    { ...seller, sellerAddress: { ...address, country: "AE" } },
    { sarPerUsd: 0 },
    { abroadTaxTreatment: "EXEMPT" },
    { outOfScopeReasonAr: "" },
    { recordRetentionYears: 5 },
    { paymentProvider: "UNKNOWN" },
    { invoicePrefix: "inv/" },
  ])
    assert.throws(
      () => parseBillingSettings({ ...settings, ...change }),
      JSON.stringify(change),
    );
});

test("a plan change uses the signed-in workspace, needs a recent sign-in and is audited", async () => {
  const calls = [];
  const database = {
    withTenant: async (scope, run) => {
      assert.equal(scope, tenant);
      return run({
        query: async (sql, args) => {
          calls.push({ sql, args });
          if (sql.includes("choose_billing_plan"))
            return { rows: [{ result: { subscription: null } }] };
          return {
            rows: sql.includes("privileged_reauth_minutes")
              ? [{ privileged_reauth_minutes: 15 }]
              : [],
            rowCount: 1,
          };
        },
      });
    },
  };
  const controller = new BillingController(database);
  const now = Math.floor(Date.now() / 1000);
  const signedIn = (authenticatedAt) => ({
    ...request,
    principal: {
      ...request.principal,
      authenticatedAt,
      authenticationMethods: ["mfa"],
    },
  });
  const body = { planVersionId: plan, expectedRevision: 0 };
  assert.throws(
    () => controller.choosePlan(signedIn(now), { ...body, tenantId: tenant }),
    (error) => error.getStatus() === 400,
  );
  await assert.rejects(
    () => controller.choosePlan(signedIn(now - 3_600), body),
    (error) => error.getStatus() === 403,
  );
  assert.equal(
    calls.some(({ sql }) => sql.includes("choose_billing_plan")),
    false,
  );
  await controller.choosePlan(signedIn(now), body);
  assert.deepEqual(
    calls.find(({ sql }) => sql.includes("choose_billing_plan")).args,
    [plan, 0],
  );
  assert.equal(
    calls.find(({ sql }) => sql.includes("INSERT INTO audit_events")).args[2],
    "billing.plan_changed",
  );
});

test("operator commands carry the operator, the workspace and one idempotency key", async () => {
  const commands = [];
  const controller = new PlatformBillingController({
    isConfigured: () => true,
    command: async (...args) => {
      commands.push(args);
      return {};
    },
  });
  await controller.recordPayment(
    request,
    "payment-key",
    tenant,
    invoice,
    payment,
  );
  assert.deepEqual(commands[0], [
    {
      action: "RECORD_PAYMENT",
      tenantId: tenant,
      input: { invoiceId: invoice, ...payment },
      idempotencyKey: "payment-key",
    },
    { subject: "billing-operator", requestId: "billing-test" },
  ]);
  for (const key of [undefined, "", " padded", "line\nbreak"])
    assert.throws(
      () => controller.savePlan(request, key, planInput),
      (error) => error.getStatus() === 400,
    );
  assert.throws(
    () =>
      controller.cancel(request, "key", "not-a-tenant", {
        when: "NOW",
        expectedRevision: 1,
      }),
    (error) => error.getStatus() === 400,
  );
  assert.equal(commands.length, 1);
});

test("billing database failures become bounded errors without private detail", async () => {
  for (const [code, status] of [
    ["40001", 409],
    ["P0002", 404],
    ["23514", 400],
    ["XX000", 503],
  ]) {
    const controller = new PlatformBillingController({
      isConfigured: () => true,
      catalog: async () => {
        throw Object.assign(new Error("private detail"), { code });
      },
    });
    await assert.rejects(
      () => controller.catalog(),
      (error) =>
        error.getStatus() === status &&
        !error.message.includes("private detail"),
    );
  }
});

test("the invoice export keeps exact amounts and defuses spreadsheet formulas", () => {
  const csv = billingInvoiceCsv([
    {
      number: "INV-000001",
      state: "PAID",
      planNameEn: "=HYPERLINK(1)",
      currency: "SAR",
      subtotalMinor: 19_905,
      taxMinor: 2_986,
      totalMinor: 22_891,
      paidMinor: 5,
      periodStart: "2026-10-01T00:00:00.000Z",
      periodEnd: "2026-11-01T00:00:00.000Z",
      issuedAt: "2026-10-01T00:00:00.000Z",
      dueAt: "2026-10-15T00:00:00.000Z",
    },
  ]);
  assert.ok(csv.startsWith("\uFEFF"));
  for (const value of ["199.05", "29.86", "228.91", "0.05"])
    assert.ok(csv.includes(value), value);
  assert.match(csv, /'=HYPERLINK/u);
});

test("the console proxy passes only the known billing routes", () => {
  for (const [method, path] of [
    ["GET", "billing/catalog"],
    ["GET", "billing/invoices"],
    ["GET", `billing/tenants/${tenant}`],
    ["POST", "billing/plans"],
    ["POST", "billing/settings"],
    ["POST", `billing/tenants/${tenant}/subscription`],
    ["POST", `billing/tenants/${tenant}/cancellation`],
    ["POST", `billing/tenants/${tenant}/invoices/${invoice}/payments`],
    ["POST", `billing/tenants/${tenant}/invoices/${invoice}/void`],
    ["GET", `billing/tenants/${tenant}/invoices/${invoice}/pdf`],
    ["GET", `billing/tenants/${tenant}/invoices/${invoice}/xml`],
    ["GET", "billing/zatca"],
    ["POST", "billing/zatca"],
    ["POST", "billing/zatca/off"],
    ["POST", `billing/zatca/documents/${invoice}/resend`],
  ])
    assert.ok(allowedPlatformProxyRoute(method, path), `${method} ${path}`);
  for (const [method, path] of [
    ["POST", "billing/catalog"],
    ["GET", "billing/plans"],
    ["DELETE", "billing/plans"],
    ["GET", "billing/zatca/off"],
    ["POST", "billing/zatca/documents/other/resend"],
    ["GET", "billing/tenants/other"],
    ["POST", `billing/tenants/${tenant}`],
  ])
    assert.ok(!allowedPlatformProxyRoute(method, path), `${method} ${path}`);
});

const voided = {
  ...fixtureBillingInvoices()[0],
  state: "VOID",
  currency: "USD",
  sarRate: 3.75,
  // 21:30 UTC is after midnight in Saudi Arabia, so the document is dated the next day.
  issuedAt: "2026-07-01T21:30:05.000Z",
  creditNote: {
    id: "46000000-0000-4000-8000-000000000001",
    number: "CN-INV-000004",
    reason: "Wrong plan <1 & 2>",
    issuedAt: "2026-07-03T09:00:00.000Z",
  },
};

test("the tax QR code states the seller, time and amounts in riyals", () => {
  const bytes = Buffer.from(
    taxQrContent(issuedDocument(voided, "invoice")),
    "base64",
  );
  const values = [];
  for (let at = 0; at < bytes.length; at += 2 + bytes[at + 1]) {
    assert.equal(bytes[at], values.length + 1);
    values.push(bytes.subarray(at + 2, at + 2 + bytes[at + 1]).toString());
  }
  assert.deepEqual(values, [
    "Example Seller",
    "310000000000003",
    "2026-07-02T00:30:05",
    "858.19",
    "111.94",
  ]);
});

test("the e-invoice file states both currencies, and a credit note names its invoice and reason", () => {
  const xml = eInvoiceXml(issuedDocument(voided, "invoice"));
  for (const part of [
    '<cbc:InvoiceTypeCode name="0100000">388<',
    "<cbc:IssueDate>2026-07-02</cbc:IssueDate><cbc:IssueTime>00:30:05<",
    '<cac:TaxTotal><cbc:TaxAmount currencyID="SAR">111.94</cbc:TaxAmount></cac:TaxTotal>',
    '<cbc:PayableAmount currencyID="USD">228.85<',
    '<cbc:ID schemeID="CRN">1010000000<',
    "<cbc:ActualDeliveryDate>2026-07-01</cbc:ActualDeliveryDate><cbc:LatestDeliveryDate>2026-07-31<",
  ])
    assert.ok(xml.includes(part), part);
  assert.ok(!xml.includes("BillingReference"));
  const credit = eInvoiceXml(issuedDocument(voided, "credit-note"));
  for (const part of [
    '<cbc:InvoiceTypeCode name="0100000">381<',
    "<cbc:ID>CN-INV-000004</cbc:ID>",
    "<cac:InvoiceDocumentReference><cbc:ID>INV-000003</cbc:ID>",
    "<cbc:InstructionNote>Wrong plan &lt;1 &amp; 2&gt;</cbc:InstructionNote>",
  ])
    assert.ok(credit.includes(part), part);
});

test("an invoice without tax gives ZATCA's category and the reason", () => {
  const untaxed = {
    ...voided,
    taxBasisPoints: 0,
    taxMinor: 0,
    totalMinor: voided.subtotalMinor,
    taxReason: { en: "Synthetic reason", ar: "سبب" },
  };
  const xml = (taxTreatment) =>
    eInvoiceXml(issuedDocument({ ...untaxed, taxTreatment }, "invoice"));
  const zero = xml("ZERO_RATED");
  for (const part of [
    'name="0100100">388<',
    "<cac:TaxCategory><cbc:ID>Z</cbc:ID><cbc:Percent>0.00</cbc:Percent><cbc:TaxExemptionReasonCode>VATEX-SA-33</cbc:TaxExemptionReasonCode><cbc:TaxExemptionReason>سبب | Synthetic reason</cbc:TaxExemptionReason><cac:TaxScheme>",
    "<cac:ClassifiedTaxCategory><cbc:ID>Z</cbc:ID><cbc:Percent>0.00</cbc:Percent><cac:TaxScheme>",
  ])
    assert.ok(zero.includes(part), part);
  const outside = xml("OUT_OF_SCOPE");
  for (const part of [
    'name="0100000">388<',
    "<cac:TaxCategory><cbc:ID>O</cbc:ID><cbc:TaxExemptionReasonCode>VATEX-SA-OOS<",
  ])
    assert.ok(outside.includes(part), part);
  assert.ok(!outside.includes("cbc:Percent"));
});

test("PDFs are made for invoices and credit notes, and a missing document is refused", async () => {
  for (const kind of ["invoice", "credit-note"]) {
    const pdf = await billingPdf(issuedDocument(voided, kind));
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    // Only the used letters are embedded; a whole font would make each file far larger.
    assert.ok(pdf.length < 100_000, String(pdf.length));
  }
  const controller = new PlatformBillingController({
    isConfigured: () => true,
    invoice: async () => ({ ...voided, creditNote: null, taxBasisPoints: 0 }),
  });
  for (const [method, kind, status] of [
    ["pdf", "credit-note", 404],
    ["pdf", "receipt", 400],
    ["xml", "invoice", 409],
  ])
    await assert.rejects(
      () => controller[method](request, {}, tenant, invoice, kind),
      (error) => error.getStatus() === status,
      `${method} ${kind}`,
    );
});

test("a tax document is handed over only after ZATCA cleared it, with the cleared file inside", async () => {
  let state = { state: "QUEUED", qr: null };
  const controller = new PlatformBillingController({
    isConfigured: () => true,
    invoice: async () => ({
      ...voided,
      zatca: { invoice: state, "credit-note": null },
    }),
    zatca: async (call, [id]) => {
      assert.deepEqual([call, id], ["xml", voided.id]);
      return { xml: "<Invoice>cleared by the stand-in</Invoice>" };
    },
  });
  const download = async (method, kind) => {
    let sent;
    const reply = { header: () => reply, send: (body) => (sent = body) };
    await controller[method](request, reply, tenant, voided.id, kind);
    return sent;
  };
  for (const waiting of ["QUEUED", "REJECTED"]) {
    state = { state: waiting, qr: null };
    await assert.rejects(download("pdf", "invoice"), (error) => {
      assert.equal(error.getStatus(), 409);
      return error.getResponse().code === "ZATCA_NOT_CLEARED";
    });
  }
  // A document from before the connection downloads as it always did.
  assert.ok(!(await download("pdf", "credit-note")).includes("/EmbeddedFile"));
  state = { state: "CLEARED", qr: "AQVDbGVhcg==" };
  const pdf = await download("pdf", "invoice");
  assert.ok(pdf.includes("/EmbeddedFile"));
  assert.ok(pdf.includes("<pdfaid:part>3</pdfaid:part>"));
  assert.match(String(await download("xml", "invoice")), /cleared by the/u);
});

test("connecting ZATCA takes a six-digit code and one of its two services", () => {
  const input = {
    environment: "SIMULATION",
    code: "123456",
    branch: "Main",
    industry: "Software",
    expectedVersion: 1,
  };
  assert.deepEqual(parseZatcaConnection(input), input);
  for (const wrong of [
    { environment: "OFF" },
    { code: "12345" },
    { code: "12345a" },
    { branch: "" },
    { expectedVersion: 0 },
    { url: "https://example.invalid" },
  ])
    assert.throws(() => parseZatcaConnection({ ...input, ...wrong }));
});

test("quota enforcement modes, notifications, and dynamic labels work across EN and AR", async () => {
  assert.deepEqual(BILLING_ENFORCEMENTS, ["OBSERVE", "WARN", "BLOCK"]);
  const parseLimit = (key, value, enforcement) =>
    parseBillingPlan(
      { ...planInput, limits: [{ key, value, enforcement }] },
      isProductFeature,
    ).limits[0];
  for (const [key, value, mode, effective] of [
    ["NUMBERS", 5, "OBSERVE", "OBSERVE"],
    ["OUTBOUND_MESSAGES", 1000, "WARN", "WARN"],
    ["MEDIA_BYTES", 1048576, "OBSERVE", "OBSERVE"],
    ["MEDIA_BYTES", 1048576, "BLOCK", "BLOCK"],
    ["TEAM_MEMBERS", 2, "BLOCK", "BLOCK"],
    ["INBOUND_MESSAGES", 0, "BLOCK", "BLOCK"],
    ["OUTBOUND_MESSAGES", 0, "BLOCK", "BLOCK"],
    ["INBOUND_MESSAGES", 500, "NOTIFY", "WARN"],
  ]) {
    const limit = parseLimit(key, value, mode);
    assert.deepEqual(limit, { key, value, enforcement: mode });
    assert.equal(normalizeBillingEnforcement(limit.enforcement), effective);
  }
  assert.throws(() => parseLimit("NUMBERS", 1, "X"));

  const params = {
    limitKey: "OUTBOUND_MESSAGES",
    labelEn: "Messages sent",
    labelAr: "الرسائل المرسلة",
    used: 80,
    limit: 100,
    percent: 80,
    enforcement: "WARN",
  };
  for (const kind of ["billing.quota_warning", "billing.quota_reached"]) {
    assert.equal(notificationKinds[kind].category, "billing");
    const [en, ar] = [
      notificationText(kind, "en", params, 1),
      notificationText(kind, "ar", params, 1),
    ];
    assert.match(en.title, /Messages sent/u);
    assert.match(ar.title, /الرسائل المرسلة/u);
    assert.doesNotMatch(
      en.title + en.body + ar.title + ar.body,
      /[{}]|\u2068\u2069/u,
    );
  }

  const t = (k) => k;
  const custom = { key: "CUSTOM_AI", labelEn: "AI tokens", labelAr: "رموز" };
  assert.equal(limitLabel(custom, t, "en"), "AI tokens");
  assert.equal(limitLabel(custom, t, "ar"), "رموز");
  assert.equal(limitLabel("NUMBERS", t, "en"), "billing.limit.numbers");
  assert.equal(limitLabel("UNKNOWN", t, "en"), "UNKNOWN");
});

test("legacy usage follows the quota boundaries without rounding up", () => {
  for (const [used, limit, enforcement, percent, state] of [
    [0, 5, "BLOCK", 0, "OK"],
    [799, 1000, "WARN", 79, "OK"],
    [4, 5, "WARN", 80, "WARNING"],
    [99, 100, "BLOCK", 99, "WARNING"],
    [100, 100, "NOTIFY", 100, "REACHED"],
    [100, 100, "BLOCK", 100, "BLOCKED"],
    [125, 100, "OBSERVE", 125, "REACHED"],
    [0, 0, "BLOCK", null, "BLOCKED"],
    [3, 0, "WARN", null, "REACHED"],
    [5, null, null, null, "OK"],
  ]) {
    assert.deepEqual(usageProgress({ used, limit, enforcement }), {
      percent,
      state,
    });
  }
  // The overview can carry a server decision that differs from legacy rules.
  assert.deepEqual(
    usageProgress({
      used: 4,
      limit: 5,
      enforcement: "WARN",
      thresholdState: "OK",
      percentUsed: 79,
    }),
    { state: "OK", percent: 79 },
  );
});

test("billing renders localized plan limits and accessible quota meters in EN and AR", async () => {
  const server = await createServer({
    appType: "custom",
    configFile: false,
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, watch: null, ws: false },
  });
  try {
    const [{ UsageMeters, PlanLimits }, { I18nProvider }] = await Promise.all([
      server.ssrLoadModule("/app/billing/parts.tsx"),
      server.ssrLoadModule("/app/I18nProvider.tsx"),
    ]);
    const custom = {
      key: "CUSTOM_AI",
      labelEn: "AI credits",
      labelAr: "رصيد الذكاء الاصطناعي",
    };
    const usage = [
      {
        ...custom,
        kind: "PERIOD",
        used: 80,
        limit: 100,
        enforcement: "NOTIFY",
        percentUsed: 80,
        thresholdState: "WARNING",
      },
      {
        key: "NUMBERS",
        kind: "COUNT",
        used: 0,
        limit: 0,
        enforcement: "BLOCK",
        percentUsed: 100,
        thresholdState: "BLOCKED",
      },
      {
        key: "ACTIVE_GROUPS",
        kind: "COUNT",
        used: 5,
        limit: null,
        enforcement: null,
      },
    ];
    for (const [locale, label, warn, near, blocked, unlimited] of [
      ["en", custom.labelEn, "Warn", "Near limit", "Blocked", "No limits"],
      ["ar", custom.labelAr, "تنبيه", "قرب الحد", "متوقف", "بلا حدود"],
    ]) {
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, messages: getMessages(locale), renderedAt: 0 },
          createElement(UsageMeters, { usage }),
          createElement(PlanLimits, {
            features: [],
            limits: [{ ...custom, value: 100 }],
          }),
        ),
      );
      const number = (value) => isolate(formatNumber(value, locale));
      const percent = isolate(formatNumber(0.8, locale, { style: "percent" }));
      const of = locale === "ar" ? "من" : "of";
      const amount = `${number(80)} ${of} ${number(100)} (${percent})`;
      assert.equal(html.match(/role="meter"/gu)?.length, 1);
      assert.ok(html.includes(`<bdi>${label}</bdi>`));
      assert.ok(html.includes(`aria-label="${label}"`));
      assert.ok(html.includes(`aria-valuetext="${amount} · ${warn} · ${near}"`));
      assert.ok(html.includes(`<bdi>${blocked}</bdi>`));
      assert.ok(html.includes(`${number(0)} ${of} ${number(0)}</b>`));
      assert.ok(html.includes(`${number(5)} · ${unlimited}`));
      assert.ok(html.includes(`${isolate(label)}: ${number(100)}`));
      assert.doesNotMatch(html, /CUSTOM_AI|NOTIFY|NaN|Infinity/u);
    }
  } finally {
    await server.close();
  }
});
