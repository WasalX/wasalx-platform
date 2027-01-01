import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { money } from "../app/billing/presentation.ts";
import { issuedDocument } from "../services/control-api/dist/billing-document.js";
import { eInvoiceXml } from "../services/control-api/dist/billing-einvoice.js";

// Keep a single transaction clock. Backdate the monthly fixture to exercise
// catch-up, including decisions made after an overdue period had already begun.
export async function verifyCommercialRenewals(admin, monthlyPlan, freePlan) {
  const [monthly, annual, free, bare] = Array.from({ length: 4 }, () => randomUUID());
  const actor = "renewal-test";
  const query = (sql, args) => admin.query(sql, args);
  const value = async (sql, args) => (await query(sql, args)).rows[0].result;
  const advance = async (batch = 50) => {
    await query("SET LOCAL ROLE wasalx_metering_ingest_client");
    await query("SELECT app.advance_billing_periods($1)", [batch]);
    await query("RESET ROLE");
  };
  const retry = (tenant) =>
    value(
      `SELECT app.issue_billing_invoice(tenant_id,plan_version_id,current_period_start,current_period_end) AS result
       FROM tenant_subscriptions WHERE tenant_id=$1`,
      [tenant],
    );
  const owner = async (tenant) => {
    await query("SET LOCAL ROLE wasalx_app");
    await query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
  };
  const invoices = async (tenant) => {
    await owner(tenant);
    const page = await value("SELECT app.tenant_billing_invoices(NULL,50) AS result");
    await query("RESET ROLE");
    return page.invoices.sort((a, b) => a.periodStart.localeCompare(b.periodStart));
  };
  const addon = async (price, term = "MONTH", currency = "SAR") => {
    const id = randomUUID();
    await query(
      `INSERT INTO billing_addons(id,addon_key,name_en,name_ar,unit_price_minor,currency,term)
      VALUES($1,$2,'Synthetic','إضافة',$3,$4,$5)`,
      [id, "addon-" + id.slice(0, 8), price, currency, term],
    );
    return id;
  };
  const enroll = async (tenant, id, price = null, term = null, revision = 0, billable = true) => {
    await query("SET LOCAL ROLE wasalx_platform_operations_client");
    const args = [tenant, id, price, term, revision, actor, randomUUID(), billable];
    const result = await value(
      "SELECT app.operator_billing_addon_override($1,$2,$3,NULL,$4,$5,$6,$7,$8) AS result",
      args,
    );
    await query("RESET ROLE");
    return result;
  };
  const adjust = async (tenant, kind, amount, currency = "SAR", invoice = null) => {
    const args = [tenant, invoice, kind, amount, currency, actor, randomUUID(), "a".repeat(64), randomUUID()];
    const sql = `SELECT app.operator_billing_adjustment($1,$2,NULL,$3,$4,$5,'Synthetic',$6,$7,$8,$9) AS result`;
    await query("SET LOCAL ROLE wasalx_platform_operations_client");
    const result = await value(sql, args);
    assert.deepEqual(await value(sql, args), { ...result, duplicate: true });
    await query("RESET ROLE");
    return result.targetId;
  };
  const pending = (id) =>
    value("SELECT renewal_remaining_minor::text AS result FROM billing_adjustment_ledger WHERE id=$1", [id]);
  const sequence = () => value("SELECT next_invoice_number::int AS result FROM billing_settings");
  await query("BEGIN");
  try {
    await query("SET LOCAL TIME ZONE 'UTC'");
    await query(`UPDATE billing_settings SET tax_basis_points=1500, sar_per_usd=3.0018,
      seller_address=jsonb_set(seller_address,'{country}','"SA"'), abroad_tax_treatment='ZERO_RATED'`);
    const yearlyPlan = await value(
      `WITH p AS (INSERT INTO billing_plans(plan_key,self_service,state)
      VALUES($1,false,'ACTIVE') RETURNING id)
      INSERT INTO billing_plan_versions(plan_id,version,name_en,name_ar,currency,price_minor,billing_interval,created_by)
      SELECT id,1,'Yearly','سنوي','USD',16000,'YEAR',$2 FROM p RETURNING id AS result`,
      ["yearly-" + annual.slice(0, 8), actor],
    );
    for (const [tenant, plan] of [
      [monthly, monthlyPlan],
      [annual, yearlyPlan],
      [free, freePlan],
      [bare, freePlan],
    ]) {
      await query("INSERT INTO tenants(id,name,slug,state) VALUES($1,'Synthetic',$2,'ACTIVE')", [
        tenant,
        "renew-" + tenant.slice(0, 8),
      ]);
      await query(
        `INSERT INTO tenant_subscriptions(tenant_id,plan_version_id,state,anchor_at,current_period_start,current_period_end)
        SELECT $1,$2,'ACTIVE',due-duration,due-duration,due FROM (
          SELECT CASE WHEN $3 THEN '2024-02-01T00:00Z'::timestamptz ELSE now() END AS due,
            app.billing_period_length(billing_interval) AS duration FROM billing_plan_versions WHERE id=$2
        ) dates`,
        [tenant, plan, tenant === monthly],
      );
    }
    await query(
      `INSERT INTO tenant_billing_profiles(tenant_id,legal_name,address,billing_email)
      VALUES($1,'Synthetic','{"country":"AE"}','billing@example.invalid')`,
      [free],
    );

    await addon(4000); // No order.
    await enroll(monthly, await addon(5000), 500, null, 0, null); // A quote only.
    const recurring = await addon(500, "YEAR");
    await enroll(monthly, recurring, 600, "MONTH");
    const once = await addon(100, "ONE_TIME");
    await enroll(monthly, once);
    await enroll(monthly, await addon(800, "YEAR"));
    await enroll(monthly, await addon(900, "MONTH", "USD"));
    const retired = await addon(700);
    await enroll(monthly, retired);
    await query("UPDATE billing_addons SET state='RETIRED' WHERE id=$1", [retired]);
    await enroll(annual, await addon(667, "YEAR", "USD"));
    await enroll(annual, await addon(200, "MONTH", "USD"));
    await enroll(free, recurring, null, "MONTH");
    await adjust(free, "DEBIT", 11);
    const debit = await adjust(monthly, "DEBIT", 34);
    const credit = await adjust(monthly, "CREDIT", 25);
    const foreignCurrency = await adjust(monthly, "DEBIT", 900, "USD");
    const historical = await adjust(monthly, "DEBIT", 1000);
    // NULL is the unchanged value of the new column on all pre-upgrade rows.
    await query("UPDATE billing_adjustment_ledger SET renewal_remaining_minor=NULL WHERE id=$1", [historical]);
    await query("UPDATE tenant_billing_addon_terms SET effective_at='2024-02-01T00:00Z' WHERE tenant_id=$1", [monthly]);
    await query("UPDATE billing_adjustment_ledger SET created_at='2024-02-01T00:00Z' WHERE tenant_id=$1", [monthly]);
    await enroll(monthly, recurring, 690, "MONTH", 1);
    await query(
      "UPDATE tenant_billing_addon_terms SET effective_at='2024-03-01T00:00Z' WHERE tenant_id=$1 AND revision=2",
      [monthly],
    );
    const later = await adjust(monthly, "DEBIT", 10);
    await query("UPDATE billing_adjustment_ledger SET created_at='2024-02-01T00:00:00.001Z' WHERE id=$1", [later]);
    assert.equal(
      await value(
        `SELECT amount_minor::int AS result FROM app.billing_recurring_amounts('2024-02-01T00:00Z')
      WHERE tenant_id=$1`,
        [monthly],
      ),
      10601,
    );

    const offers = await value("SELECT app.operator_billing_addons($1) AS result", [monthly]);
    assert.equal(offers.find((item) => item.id === recurring).billingTerms.priceMinor, 690);
    assert.equal(offers.find((item) => item.id === once).billingTerms.term, "ONE_TIME");
    const before = await sequence();
    await advance();
    const [first] = await invoices(monthly);
    // 10001 + 600 + 100 + 34 - 25. Round the half halala once, on the net amount.
    assert.deepEqual([first.subtotalMinor, first.taxMinor, first.totalMinor], [10710, 1607, 12317]);
    const amounts = (locale) =>
      [first.subtotalMinor, first.taxMinor, first.totalMinor].map((n) =>
        money(n, first.currency, locale).replace(/[\s\u200e\u200f]/gu, ""),
      );
    assert.deepEqual(amounts("en"), ["SAR107.10", "SAR16.07", "SAR123.17"]);
    assert.deepEqual(amounts("ar"), ["١٠٧٫١٠ر.س.", "١٦٫٠٧ر.س.", "١٢٣٫١٧ر.س."]);
    const xml = eInvoiceXml(issuedDocument(first, "invoice"));
    assert.ok(xml.includes('<cbc:PayableAmount currencyID="SAR">123.17<'));
    assert.ok(xml.includes('<cbc:TaxAmount currencyID="SAR">16.07<'));
    assert.equal(await retry(monthly), first.id);
    assert.equal(await pending(debit), "0");
    assert.equal(await pending(credit), "0");
    assert.equal(await pending(later), "10");
    assert.equal(await pending(foreignCurrency), "900");
    assert.equal(await pending(historical), null);

    const [year] = await invoices(annual);
    assert.deepEqual([year.currency, year.subtotalMinor, year.taxMinor, year.totalMinor], ["USD", 16667, 2500, 19167]);
    // 2500 * 3.0018 is exactly 7504.5. Floating multiplication rounds this down.
    assert.equal(issuedDocument(year, "invoice").taxSarMinor, 7505);
    assert.equal(issuedDocument(year, "invoice").totalSarMinor, 57536);
    assert.ok(eInvoiceXml(issuedDocument(year, "invoice")).includes('<cbc:TaxAmount currencyID="SAR">75.05<'));
    const [exported] = await invoices(free);
    assert.deepEqual([exported.taxTreatment, exported.taxMinor, exported.totalMinor], ["ZERO_RATED", 0, 511]);
    assert.deepEqual(await invoices(bare), []);
    assert.equal(await sequence(), before + 3);

    const linked = await adjust(monthly, "DEBIT", 808, "SAR", first.id);
    assert.equal(await pending(linked), null);
    await query("UPDATE billing_adjustment_ledger SET created_at='2024-03-01T00:00Z' WHERE id=$1", [linked]);
    await enroll(monthly, once, 200, "ONE_TIME", 1);
    await query(
      "UPDATE tenant_billing_addon_terms SET effective_at='2024-03-01T00:00Z' WHERE tenant_id=$1 AND addon_id=$2 AND revision=2",
      [monthly, once],
    );
    await advance();
    const [unchanged, second] = await invoices(monthly);
    assert.deepEqual(unchanged, first);
    assert.equal(eInvoiceXml(issuedDocument(unchanged, "invoice")), xml);
    assert.equal(second.subtotalMinor, 10701);
    assert.equal(await pending(later), "0");

    const older = await adjust(monthly, "CREDIT", 500);
    const excess = await adjust(monthly, "CREDIT", 10500);
    await query(
      `UPDATE billing_adjustment_ledger SET created_at=CASE WHEN id=$1
      THEN '2024-03-15T00:00Z'::timestamptz ELSE '2024-04-01T00:00Z'::timestamptz END WHERE id IN ($1,$2)`,
      [older, excess],
    );
    await advance();
    assert.equal(await retry(monthly), null);
    assert.equal(await pending(older), "0");
    assert.equal(await pending(excess), "309");
    assert.equal((await invoices(monthly)).length, 2);
    assert.equal(await sequence(), before + 4);
    await enroll(monthly, recurring, null, null, 2, false);
    await query(
      "UPDATE tenant_billing_addon_terms SET effective_at='2024-05-01T00:00Z' WHERE tenant_id=$1 AND revision=3",
      [monthly],
    );
    await advance();
    assert.equal((await invoices(monthly))[2].subtotalMinor, 9692);
    assert.equal(await pending(excess), "0");

    const rejects = async (run, code) => {
      await query("SAVEPOINT refused");
      await assert.rejects(run(), { code });
      await query("ROLLBACK TO refused");
    };
    await rejects(() => adjust(monthly, "DEBIT", Number.MAX_SAFE_INTEGER), "22003");
    await rejects(() => enroll(monthly, recurring, Number.MAX_SAFE_INTEGER, "MONTH", 3), "23514");
    await rejects(async () => {
      await query("UPDATE billing_settings SET next_invoice_number=9223372036854775807");
      await advance(1); // An unrelated 22003 must escape.
    }, "22003");
    // Either debit fits. Their sum plus VAT does not.
    const amount = 1_600_000_000_000_000;
    const debits = [await adjust(monthly, "DEBIT", amount), await adjust(monthly, "DEBIT", amount)];
    await query("UPDATE billing_adjustment_ledger SET created_at='2024-06-01T00:00Z' WHERE id=ANY($1)", [debits]);
    const move = `UPDATE tenant_subscriptions SET current_period_start=current_period_end,
      current_period_end=current_period_end+interval '1 month' WHERE tenant_id=$1`;
    await rejects(async () => {
      await query(move, [monthly]);
      await retry(monthly);
    }, "22003");
    await rejects(async () => {
      await adjust(annual, "DEBIT", amount, "USD"); // Only the SAR conversion overflows.
      await query(move, [annual]);
      await retry(annual);
    }, "22003");

    await query(
      `UPDATE tenant_subscriptions SET next_plan_version_id=$2,current_period_start=now()-interval '1 month',
      current_period_end=now()-interval '1 day' WHERE tenant_id=$1`,
      [bare, monthlyPlan],
    );
    await advance(1);
    assert.equal(await sequence(), before + 5);
    await advance(1);
    await advance(1);
    assert.equal((await invoices(bare)).length, 1);
    assert.equal((await invoices(monthly)).length, 3);
    assert.equal(await sequence(), before + 6);
    for (const id of debits) assert.equal(await pending(id), String(amount));
    assert.equal(
      await value(
        `SELECT renewal_error AS result FROM tenant_subscriptions
      WHERE tenant_id=$1 AND current_period_end='2024-06-01T00:00Z'`,
        [monthly],
      ),
      "DOCUMENT_RANGE",
    );
    assert.equal(
      await value(
        `SELECT count(*)::int AS result FROM audit_events WHERE tenant_id=$1
      AND action='billing.renewal_blocked' AND new_value->>'reason'='DOCUMENT_RANGE'`,
        [monthly],
      ),
      1,
    );
    const correction = await adjust(monthly, "CREDIT", 2 * amount);
    await advance(1);
    assert.equal((await invoices(monthly))[3].subtotalMinor, 10001);
    for (const id of [...debits, correction]) assert.equal(await pending(id), "0");

    await query(
      "UPDATE billing_plans SET self_service=true WHERE id=(SELECT plan_id FROM billing_plan_versions WHERE id=$1)",
      [freePlan],
    );
    const trial = await value(
      `WITH p AS (INSERT INTO billing_plans(plan_key,self_service,state) VALUES ($1,true,'ACTIVE') RETURNING id)
      INSERT INTO billing_plan_versions(plan_id,version,name_en,name_ar,currency,price_minor,billing_interval,trial_days,created_by)
      SELECT id,1,'Trial','تجربة','SAR',0,'MONTH',7,$2 FROM p RETURNING id AS result`,
      ["trial-" + free.slice(0, 8), actor],
    );
    for (const extra of ["none", "addon", "debit", "operator", "trial"]) {
      const id = randomUUID();
      await query("INSERT INTO tenants(id,name,slug,state) VALUES($1,'Synthetic',$2,'ACTIVE')", [
        id,
        "owner-" + id.slice(0, 8),
      ]);
      const choose = async (version = freePlan, revision = 0) => {
        await owner(id);
        await query("SELECT app.choose_billing_plan($1,$2)", [version, revision]);
        await query("RESET ROLE");
      };
      if (extra === "addon") await enroll(id, recurring, 11, "MONTH");
      if (extra === "debit" || extra === "operator") await adjust(id, "DEBIT", 11);
      if (extra === "operator") {
        await query("SET LOCAL ROLE wasalx_platform_operations_client");
        const args = [id, freePlan, randomUUID(), "a".repeat(64), actor, randomUUID()];
        await query("SELECT app.operator_billing_plan_now($1,$2,0,0,$3,$4,$5,$6)", args);
        await query("RESET ROLE");
        assert.equal((await invoices(id))[0].buyer.email, "");
        continue;
      }
      if (extra === "trial") {
        await choose(trial);
        const late = await adjust(id, "DEBIT", 17);
        await rejects(() => choose(freePlan, 1), "WX428");
        await rejects(() => choose(trial, 1), "WX428");
        await query(
          `UPDATE tenant_subscriptions SET current_period_start=now()-interval '7 days',current_period_end=now() WHERE tenant_id=$1`,
          [id],
        );
        await advance();
        assert.equal(await pending(late), "17");
        assert.equal(
          await value(
            "SELECT renewal_error AS result FROM tenant_subscriptions WHERE tenant_id=$1 AND state='TRIALING'",
            [id],
          ),
          "BUYER_REQUIRED",
        );
        assert.deepEqual(await invoices(id), []);
      } else if (extra !== "none") {
        await rejects(choose, "WX428");
        assert.equal((await query("SELECT FROM tenant_subscriptions WHERE tenant_id=$1", [id])).rowCount, 0);
        assert.deepEqual(await invoices(id), []);
      }
      if (extra !== "none") {
        await owner(id);
        await query("SELECT app.save_billing_profile($1)", [
          {
            expectedRevision: 0,
            legalName: "Synthetic",
            billingEmail: "buyer@example.invalid",
            address: { country: "SA" },
            taxNumber: "",
            registrationNumber: "",
          },
        ]);
        await query("RESET ROLE");
      }
      if (extra === "trial") await advance();
      else await choose();
      const issued = await invoices(id);
      if (extra === "none") assert.deepEqual(issued, []);
      else {
        assert.equal(issued[0].subtotalMinor, extra === "trial" ? 17 : 11);
        assert.equal(issued[0].buyer.email, "buyer@example.invalid");
      }
    }
    assert.deepEqual(
      (
        await query(`SELECT proname FROM pg_proc WHERE pronamespace='app'::regnamespace
        AND proname IN ('operator_billing_addons','operator_billing_addon_override',
          'operator_billing_adjustment','operator_billing_plan_now','billing_effective_addons')
        AND has_function_privilege('wasalx_app',oid,'EXECUTE')`)
      ).rows,
      [],
    );

    assert.equal(
      await value(`SELECT NOT has_function_privilege('wasalx_app',
      'app.billing_recurring_amounts(timestamptz)','EXECUTE') AND NOT has_table_privilege(
      'wasalx_app','tenant_billing_addon_terms','SELECT') AS result`),
      true,
    );
  } finally {
    await query("ROLLBACK");
  }
}
