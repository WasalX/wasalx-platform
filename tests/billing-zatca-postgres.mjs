import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { BillingRepository } from "../services/control-api/dist/billing.repository.js";
import { ZatcaService } from "../services/control-api/dist/zatca.service.js";
import { startZatcaService } from "./support/zatca-service.mjs";

const operator = { subject: "zatca-operator", requestId: "zatca-test" };
const address = {
  street: "Example Street",
  buildingNumber: "1234",
  district: "Example District",
  city: "Riyadh",
  postalCode: "12345",
  country: "SA",
};

/** Connecting ZATCA and sending documents in one chain, with the real roles and a stand-in service. */
export async function verifyBillingZatca({
  adminUrl,
  appUrl,
  platformOperationsUrl,
}) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({
    connectionString: String(appUrl),
    options: "-c role=wasalx_app",
  });
  const platform = new Pool({
    connectionString: platformOperationsUrl,
    options: "-c role=wasalx_platform_operations_client",
  });
  const zatca = await startZatcaService();
  const previousUrl = process.env.ZATCA_API_URL;
  process.env.ZATCA_API_URL = zatca.url;
  const secrets = new Map();
  const store = {
    storeZatcaUnit: async (reference, value) => secrets.set(reference, value),
    deleteSecret: async (reference) => secrets.delete(reference),
  };
  const billing = new BillingRepository({
    isConfigured: () => true,
    jsonFunction: async (sql, values) =>
      (await platform.query(sql, values)).rows[0].result,
  });
  const service = () =>
    new ZatcaService(billing, store, {
      resolveZatcaUnit: async (reference) => secrets.get(reference),
    });
  const sender = service();
  const status = () => billing.zatca("status");
  const connect = async (environment, more = {}) =>
    sender.connect(
      {
        environment,
        code: zatca.code,
        branch: "Main",
        industry: "Software",
        expectedVersion: (await status()).version,
        ...more,
      },
      operator,
    );
  const refusal = (code) => (error) => error.getResponse?.().code === code;
  const command = (action, tenantId, input) =>
    billing.command(
      { action, tenantId, input, idempotencyKey: randomUUID() },
      operator,
    );
  const asTenant = async (tenantId, sql, values = []) => {
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      const { result } = (await app.query(sql, values)).rows[0];
      await app.query("COMMIT");
      return result;
    } catch (error) {
      await app.query("ROLLBACK");
      throw error;
    }
  };
  const invoice = async (tenantId) =>
    (
      await asTenant(
        tenantId,
        "SELECT app.tenant_billing_invoices(NULL,50) AS result",
      )
    ).invoices[0];
  const file = async (tenantId, id) =>
    (
      await asTenant(
        tenantId,
        "SELECT app.tenant_billing_zatca_xml($1) AS result",
        [id],
      )
    ).xml;
  const voidInvoice = async (tenantId) => {
    const { id, revision } = await invoice(tenantId);
    await command("VOID_INVOICE", tenantId, {
      invoiceId: id,
      reason: "Synthetic",
      expectedRevision: revision,
    });
  };
  let plan;
  /** A new workspace that chooses a paid plan, so it is invoiced right away. */
  const customer = async (buyer = address) => {
    const id = randomUUID();
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Synthetic customer',$2,'ACTIVE')",
      [id, `zatca-${id}`],
    );
    await asTenant(id, "SELECT app.save_billing_profile($1::jsonb) AS result", [
      JSON.stringify({
        legalName: 'Synthetic "Co" & Sons',
        taxNumber: "",
        registrationNumber: "1010000000",
        address: buyer,
        billingEmail: "billing@example.invalid",
        expectedRevision: 0,
      }),
    ]);
    await asTenant(id, "SELECT app.choose_billing_plan($1,0) AS result", [
      plan,
    ]);
    return id;
  };
  try {
    await Promise.all([admin.connect(), app.connect()]);
    const { settings } = await billing.catalog();
    const seller = {
      ...settings,
      sellerName: "شركة تجريبية",
      sellerTaxNumber: "310000000000003",
      sellerRegistrationNumber: "1010000001",
      taxBasisPoints: 1500,
    };
    await command("SAVE_SETTINGS", null, {
      ...seller,
      sellerAddress: { city: "Riyadh", country: "SA" },
      expectedVersion: settings.version,
    });
    await assert.rejects(
      connect("SIMULATION"),
      refusal("ZATCA_SELLER_INCOMPLETE"),
    );
    await command("SAVE_SETTINGS", null, {
      ...seller,
      sellerAddress: address,
      expectedVersion: settings.version + 1,
    });
    const saved = await command("SAVE_PLAN", null, {
      planId: null,
      expectedRevision: 0,
      key: `zatca-${randomUUID().slice(0, 8)}`,
      position: 1,
      state: "ACTIVE",
      selfService: true,
      nameEn: "Synthetic",
      nameAr: "خطة",
      descriptionEn: "",
      descriptionAr: "",
      currency: "SAR",
      priceMinor: 10_001,
      interval: "MONTH",
      trialDays: 0,
      limits: [],
      features: [],
    });
    plan = (await billing.catalog()).plans.find(
      ({ id }) => id === saved.targetId,
    ).current.id;

    // Off, nothing is sent and invoices download as before.
    const early = await customer();
    await sender.tick();
    assert.equal(zatca.received.length, 0);
    assert.deepEqual((await invoice(early)).zatca, {
      invoice: null,
      "credit-note": null,
    });

    await assert.rejects(
      connect("SIMULATION", { code: "000000" }),
      refusal("ZATCA_REFUSED"),
    );
    assert.equal(secrets.size, 0);
    assert.equal((await status()).environment, "OFF");

    // The test service: three samples to connect, then new documents only.
    const trial = await connect("SIMULATION");
    assert.equal(trial.environment, "SIMULATION");
    assert.ok(!("previousSecretReference" in trial));
    assert.ok(new Date(trial.certificateExpiresAt) > new Date());
    assert.deepEqual(
      zatca.received.splice(0).map(({ type }) => type),
      ["388", "381", "383"],
    );
    assert.equal(secrets.size, 1);
    await assert.rejects(connect("SIMULATION", { expectedVersion: 1 }), {
      code: "40001",
    });
    assert.equal(secrets.size, 1, "a refused change leaves no stray key");
    zatca.received.splice(0);
    const tried = await customer();
    await sender.tick();
    assert.equal(zatca.received.length, 1, "earlier invoices are not sent");
    assert.equal((await status()).cleared, 1);
    assert.equal(
      (await invoice(tried)).zatca.invoice,
      null,
      "a trial changes no download",
    );

    // The real service. Its own chain starts again at one.
    const [oldKey] = secrets.keys();
    await connect("PRODUCTION");
    assert.ok(!secrets.has(oldKey), "the old key is deleted");
    zatca.received.splice(0);
    const first = await customer();
    assert.deepEqual((await invoice(first)).zatca.invoice, {
      state: "QUEUED",
      qr: null,
    });
    zatca.next.push({ answer: [503, null] });
    await sender.tick();
    assert.equal((await status()).delayed, "HTTP_503");
    assert.equal((await status()).waiting, 1);
    await sender.tick();
    assert.equal(zatca.received.length, 0, "it waits before trying again");
    const due = () =>
      admin.query(
        "UPDATE billing_zatca_documents SET available_at=now() WHERE state='SIGNED'",
      );
    await due();
    await sender.tick();
    assert.equal((await status()).delayed, null);
    const [sent] = zatca.received.splice(0);
    const cleared = await invoice(first);
    assert.equal(sent.counter, 1);
    assert.equal(sent.uuid, cleared.id);
    assert.equal(cleared.zatca.invoice.state, "CLEARED");
    assert.ok(sent.xml.includes(cleared.zatca.invoice.qr));
    assert.equal(await file(first, cleared.id), sent.xml);
    assert.equal(await file(tried, cleared.id), null, "another workspace");
    await voidInvoice(first);
    await sender.tick();
    assert.equal(zatca.received.splice(0)[0].type, "381");
    assert.equal((await invoice(first)).zatca["credit-note"].state, "CLEARED");

    // A refusal keeps its place in the chain, and what follows still goes out.
    const refused = await customer();
    zatca.next.push({
      counted: true,
      answer: [
        400,
        {
          clearanceStatus: "NOT_CLEARED",
          validationResults: {
            errorMessages: [{ code: "BR-TEST", message: "Synthetic" }],
          },
        },
      ],
    });
    await sender.tick();
    const [listed] = (await status()).rejected;
    assert.equal(listed.tenantId, refused);
    assert.deepEqual(listed.messages, [{ code: "BR-TEST", text: "Synthetic" }]);
    await voidInvoice(refused);
    zatca.received.splice(0);
    await sender.tick();
    assert.equal(
      zatca.received.length,
      0,
      "no credit note for an invoice that never counted",
    );
    await billing.zatca("resend", [
      listed.id,
      operator.subject,
      operator.requestId,
    ]);
    await assert.rejects(
      billing.zatca("resend", [
        listed.id,
        operator.subject,
        operator.requestId,
      ]),
      { code: "40001" },
    );
    await sender.tick();
    assert.deepEqual(
      zatca.received.splice(0).map(({ type }) => type),
      ["388", "381"],
    );

    // Missing details never reach ZATCA.
    const incomplete = await customer({ city: "Riyadh", country: "SA" });
    await sender.tick();
    assert.equal(zatca.received.length, 0);
    assert.equal((await invoice(incomplete)).zatca.invoice.state, "REJECTED");

    // While clearance is off, ZATCA takes a report instead.
    zatca.next.push({ answer: [303, null] });
    const reported = await customer();
    await sender.tick();
    assert.equal(
      zatca.received.splice(0)[0].path,
      "/invoices/reporting/single",
    );
    assert.equal((await invoice(reported)).zatca.invoice.state, "CLEARED");

    // Several API processes share one chain: the stand-in refuses a counter used twice.
    const together = [await customer(), await customer(), await customer()];
    await Promise.all(
      [service(), service(), service()].map((one) => one.tick()),
    );
    await sender.tick();
    assert.equal(zatca.received.splice(0).length, 3);
    for (const id of together)
      assert.equal((await invoice(id)).zatca.invoice.state, "CLEARED");

    const off = await sender.disconnect((await status()).version, operator);
    assert.equal(off.environment, "OFF");
    assert.equal(secrets.size, 0);
    const later = await customer();
    await sender.tick();
    assert.equal(zatca.received.length, 0);
    assert.equal((await invoice(later)).zatca.invoice, null);
    assert.equal(
      (await invoice(reported)).zatca.invoice.state,
      "CLEARED",
      "a cleared document stays cleared",
    );

    for (const table of ["billing_zatca", "billing_zatca_documents"])
      for (const client of [app, platform])
        await assert.rejects(client.query(`SELECT 1 FROM ${table}`), {
          code: "42501",
        });
    await assert.rejects(app.query("SELECT app.claim_billing_zatca()"), {
      code: "42501",
    });
    const actions = (
      await admin.query(
        "SELECT DISTINCT action FROM platform_operations_audit_events WHERE operator_subject=$1 AND action LIKE 'billing.zatca%' ORDER BY action",
        [operator.subject],
      )
    ).rows.map(({ action }) => action);
    assert.deepEqual(actions, [
      "billing.zatca_connected",
      "billing.zatca_disconnected",
      "billing.zatca_resent",
    ]);
    return { connecting: "passed", chain: "passed", isolation: "passed" };
  } finally {
    if (previousUrl === undefined) delete process.env.ZATCA_API_URL;
    else process.env.ZATCA_API_URL = previousUrl;
    await Promise.all([admin.end(), app.end(), platform.end(), zatca.close()]);
  }
}
