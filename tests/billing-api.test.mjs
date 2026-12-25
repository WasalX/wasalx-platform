import assert from "node:assert/strict";
import test from "node:test";
import {
  BillingController,
  PlatformBillingController,
  billingInvoiceCsv,
} from "../services/control-api/dist/billing.controller.js";
import { PermissionGuard } from "../services/control-api/dist/permission.guard.js";
import { Reflector } from "../services/control-api/node_modules/@nestjs/core/index.js";
import {
  parseBillingPayment,
  parseBillingPlan,
  parseBillingProfile,
  parseBillingSettings,
} from "../packages/core/src/billing.ts";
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
};
const payment = {
  amountMinor: 100,
  method: "BANK_TRANSFER",
  reference: "TR-1",
  receivedOn: "2026-10-05",
  expectedRevision: 1,
};
const profile = {
  legalName: "Example",
  taxNumber: "",
  address: "Line 1\r\nLine 2",
  billingEmail: "accounts@example.test",
  expectedRevision: 0,
};
const settings = {
  sellerName: "",
  sellerTaxNumber: "",
  sellerAddress: "",
  paymentInstructionsEn: "",
  paymentInstructionsAr: "",
  taxBasisPoints: 1_500,
  paymentDueDays: 14,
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
  assert.equal(parseBillingPlan(planInput).priceMinor, 19_900);
  for (const change of [
    { priceMinor: 1.5 },
    { priceMinor: -1 },
    { currency: "XXX" },
    { key: "Bad Key" },
    { tenantId: tenant },
    { nameAr: " " },
    { limits: [planInput.limits[0], planInput.limits[0]] },
    { limits: [{ key: "NUMBERS", value: "1", enforcement: "BLOCK" }] },
  ])
    assert.throws(
      () => parseBillingPlan({ ...planInput, ...change }),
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
  assert.equal(parseBillingProfile(profile).address, "Line 1\nLine 2");
  for (const change of [
    { billingEmail: "nobody" },
    { legalName: "" },
    { legalName: "a\u0000b" },
  ])
    assert.throws(
      () => parseBillingProfile({ ...profile, ...change }),
      JSON.stringify(change),
    );
  assert.equal(parseBillingSettings(settings).taxBasisPoints, 1_500);
  for (const change of [
    { taxBasisPoints: 10_001 },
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
  ])
    assert.ok(allowedPlatformProxyRoute(method, path), `${method} ${path}`);
  for (const [method, path] of [
    ["POST", "billing/catalog"],
    ["GET", "billing/plans"],
    ["DELETE", "billing/plans"],
    ["GET", "billing/tenants/other"],
    ["POST", `billing/tenants/${tenant}`],
  ])
    assert.ok(!allowedPlatformProxyRoute(method, path), `${method} ${path}`);
});
