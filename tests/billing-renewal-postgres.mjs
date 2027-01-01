import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { money } from "../app/billing/presentation.ts";
import { issuedDocument } from "../services/control-api/dist/billing-document.js";
import { eInvoiceXml } from "../services/control-api/dist/billing-einvoice.js";

// Keep a single transaction clock. Backdate the monthly fixture to exercise
// catch-up, including decisions made after an overdue period had already begun.
export async function verifyCommercialRenewals(admin, monthlyPlan, freePlan) {
  // Bind each template substitution as a PostgreSQL parameter.
  const query = (parts, ...args) =>
    admin.query(
      parts.reduce((sql, part, i) => sql + "$" + i + part),
      args,
    );
  const value = async (...args) => (await query(...args)).rows[0].result;
  const actor = "renewal-test";
  const hash = "a".repeat(64);
  const tenant = async () => {
    const id = randomUUID();
    await query`INSERT INTO tenants(id,name,slug,state)
      VALUES(${id},'Synthetic',${"renew-" + id.slice(0, 8)},'ACTIVE')`;
    return id;
  };
  const plan = (prefix, selfService, currency, price, term, trial) =>
    value`WITH p AS (INSERT INTO billing_plans(plan_key,self_service,state)
      VALUES(${prefix + "-" + randomUUID().slice(0, 8)},${selfService},'ACTIVE') RETURNING id)
      INSERT INTO billing_plan_versions(plan_id,version,name_en,name_ar,currency,price_minor,billing_interval,trial_days,created_by)
      SELECT id,1,'Synthetic','تجربة',${currency},${price},${term},${trial},${actor} FROM p RETURNING id AS result`;
  const advance = async (batch = 50) => {
    await query`SET LOCAL ROLE wasalx_metering_ingest_client`;
    await query`SELECT app.advance_billing_periods(${batch})`;
    await query`RESET ROLE`;
  };
  const retry = (id) =>
    value`SELECT app.issue_billing_invoice(tenant_id,plan_version_id,current_period_start,current_period_end) AS result
       FROM tenant_subscriptions WHERE tenant_id=${id}`;
  const owner = async (id) => {
    await query`SET LOCAL ROLE wasalx_app`;
    await query`SELECT set_config('app.tenant_id',${id},true)`;
  };
  const invoices = async (id) => {
    await owner(id);
    const page =
      await value`SELECT app.tenant_billing_invoices(NULL,50) AS result`;
    await query`RESET ROLE`;
    return page.invoices.sort((a, b) =>
      a.periodStart.localeCompare(b.periodStart),
    );
  };
  const addon = async (price, term = "MONTH", currency = "SAR") => {
    const id = randomUUID();
    await query`INSERT INTO billing_addons(id,addon_key,name_en,name_ar,unit_price_minor,currency,term)
      VALUES(${id},${"addon-" + id.slice(0, 8)},'Synthetic','إضافة',${price},${currency},${term})`;
    return id;
  };
  const enroll = async (id, item, price, term, rev = 0, billable = true) => {
    await query`SET LOCAL ROLE wasalx_platform_operations_client`;
    await query`SELECT app.operator_billing_addon_override(
      ${id},${item},${price ?? null},NULL,${term ?? null},${rev},${actor},${randomUUID()},${billable})`;
    await query`RESET ROLE`;
  };
  const adjust = async (id, kind, amount, currency = "SAR", invoice = null) => {
    const key = randomUUID();
    const request = randomUUID();
    const submit = () => value`SELECT app.operator_billing_adjustment(
      ${id},${invoice},NULL,${kind},${amount},${currency},'Synthetic',${actor},${key},${hash},${request}) AS result`;
    await query`SET LOCAL ROLE wasalx_platform_operations_client`;
    const result = await submit();
    assert.deepEqual(await submit(), { ...result, duplicate: true });
    await query`RESET ROLE`;
    return result.targetId;
  };
  const pending = (id) =>
    value`SELECT renewal_remaining_minor::text AS result FROM billing_adjustment_ledger WHERE id=${id}`;
  const sequence = () =>
    value`SELECT next_invoice_number::int AS result FROM billing_settings`;
  const backdate = (date, ...ids) =>
    query`UPDATE billing_adjustment_ledger SET created_at=${date} WHERE id=ANY(${ids})`;
  await query`BEGIN`;
  try {
    await query`SET LOCAL TIME ZONE 'UTC'`;
    await query`UPDATE billing_settings SET tax_basis_points=1500, sar_per_usd=3.0018,
      seller_address=jsonb_set(seller_address,'{country}','"SA"'), abroad_tax_treatment='ZERO_RATED'`;
    const monthly = await tenant();
    const annual = await tenant();
    const free = await tenant();
    const bare = await tenant();
    const yearlyPlan = await plan("yearly", false, "USD", 16000, "YEAR", 0);
    for (const [id, version] of [
      [monthly, monthlyPlan],
      [annual, yearlyPlan],
      [free, freePlan],
      [bare, freePlan],
    ]) {
      await query`INSERT INTO tenant_subscriptions(tenant_id,plan_version_id,state,anchor_at,current_period_start,current_period_end)
        SELECT ${id},id,'ACTIVE',due-duration,due-duration,due FROM (
          SELECT id, CASE WHEN ${id === monthly} THEN '2024-02-01T00:00Z'::timestamptz ELSE now() END AS due,
            app.billing_period_length(billing_interval) AS duration FROM billing_plan_versions WHERE id=${version}
        ) dates`;
    }
    await query`INSERT INTO tenant_billing_profiles(tenant_id,legal_name,address,billing_email)
      VALUES(${free},'Synthetic','{"country":"AE"}','billing@example.invalid')`;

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
    await query`UPDATE billing_addons SET state='RETIRED' WHERE id=${retired}`;
    await enroll(annual, await addon(667, "YEAR", "USD"));
    await enroll(annual, await addon(200, "MONTH", "USD"));
    await enroll(free, recurring, null, "MONTH");
    await adjust(free, "DEBIT", 11);
    const debit = await adjust(monthly, "DEBIT", 34);
    const credit = await adjust(monthly, "CREDIT", 25);
    const foreignCurrency = await adjust(monthly, "DEBIT", 900, "USD");
    const historical = await adjust(monthly, "DEBIT", 1000);
    // NULL is the unchanged value of the new column on all pre-upgrade rows.
    await query`UPDATE billing_adjustment_ledger SET renewal_remaining_minor=NULL WHERE id=${historical}`;
    await query`UPDATE tenant_billing_addon_terms SET effective_at='2024-02-01T00:00Z' WHERE tenant_id=${monthly}`;
    await query`UPDATE billing_adjustment_ledger SET created_at='2024-02-01T00:00Z' WHERE tenant_id=${monthly}`;
    await enroll(monthly, recurring, 690, "MONTH", 1);
    await query`UPDATE tenant_billing_addon_terms SET effective_at='2024-03-01T00:00Z' WHERE tenant_id=${monthly} AND revision=2`;
    const later = await adjust(monthly, "DEBIT", 10);
    await backdate("2024-02-01T00:00:00.001Z", later);
    const recurringMinor = await value`SELECT amount_minor::int AS result
      FROM app.billing_recurring_amounts('2024-02-01T00:00Z') WHERE tenant_id=${monthly}`;
    assert.equal(recurringMinor, 10601);

    const offers =
      await value`SELECT app.operator_billing_addons(${monthly}) AS result`;
    const terms = (id) => offers.find((item) => item.id === id).billingTerms;
    assert.equal(terms(recurring).priceMinor, 690);
    assert.equal(terms(once).term, "ONE_TIME");
    const before = await sequence();
    await advance();
    const [first] = await invoices(monthly);
    // 10001 + 600 + 100 + 34 - 25. Round the half halala once, on the net amount.
    const totals = ({ subtotalMinor, taxMinor, totalMinor }) => [
      subtotalMinor,
      taxMinor,
      totalMinor,
    ];
    assert.deepEqual(totals(first), [10710, 1607, 12317]);
    const amounts = (locale) =>
      totals(first).map((n) =>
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
    assert.equal(year.currency, "USD");
    assert.deepEqual(totals(year), [16667, 2500, 19167]);
    // 2500 * 3.0018 is exactly 7504.5. Floating multiplication rounds this down.
    const document = issuedDocument(year, "invoice");
    assert.equal(document.taxSarMinor, 7505);
    assert.equal(document.totalSarMinor, 57536);
    assert.ok(
      eInvoiceXml(document).includes('<cbc:TaxAmount currencyID="SAR">75.05<'),
    );
    const [exported] = await invoices(free);
    assert.deepEqual(
      [exported.taxTreatment, exported.taxMinor, exported.totalMinor],
      ["ZERO_RATED", 0, 511],
    );
    assert.deepEqual(await invoices(bare), []);
    assert.equal(await sequence(), before + 3);

    const linked = await adjust(monthly, "DEBIT", 808, "SAR", first.id);
    assert.equal(await pending(linked), null);
    await backdate("2024-03-01T00:00Z", linked);
    await enroll(monthly, once, 200, "ONE_TIME", 1);
    await query`UPDATE tenant_billing_addon_terms SET effective_at='2024-03-01T00:00Z' WHERE tenant_id=${monthly} AND addon_id=${once} AND revision=2`;
    await advance();
    const [unchanged, second] = await invoices(monthly);
    assert.deepEqual(unchanged, first);
    assert.equal(eInvoiceXml(issuedDocument(unchanged, "invoice")), xml);
    assert.equal(second.subtotalMinor, 10701);
    assert.equal(await pending(later), "0");

    const older = await adjust(monthly, "CREDIT", 500);
    const excess = await adjust(monthly, "CREDIT", 10500);
    await backdate("2024-03-15T00:00Z", older);
    await backdate("2024-04-01T00:00Z", excess);
    await advance();
    assert.equal(await retry(monthly), null);
    assert.equal(await pending(older), "0");
    assert.equal(await pending(excess), "309");
    assert.equal((await invoices(monthly)).length, 2);
    assert.equal(await sequence(), before + 4);
    await enroll(monthly, recurring, null, null, 2, false);
    await query`UPDATE tenant_billing_addon_terms SET effective_at='2024-05-01T00:00Z' WHERE tenant_id=${monthly} AND revision=3`;
    await advance();
    assert.equal((await invoices(monthly))[2].subtotalMinor, 9692);
    assert.equal(await pending(excess), "0");

    const rejects = async (run, code) => {
      await query`SAVEPOINT refused`;
      await assert.rejects(run(), { code });
      await query`ROLLBACK TO refused`;
    };
    await rejects(
      () => adjust(monthly, "DEBIT", Number.MAX_SAFE_INTEGER),
      "22003",
    );
    await rejects(
      () => enroll(monthly, recurring, Number.MAX_SAFE_INTEGER, "MONTH", 3),
      "23514",
    );
    await rejects(async () => {
      await query`UPDATE billing_settings SET next_invoice_number=9223372036854775807`;
      await advance(1); // An unrelated 22003 must escape.
    }, "22003");
    // Either debit fits. Their sum plus VAT does not.
    const amount = 1_600_000_000_000_000;
    const debits = [
      await adjust(monthly, "DEBIT", amount),
      await adjust(monthly, "DEBIT", amount),
    ];
    await backdate("2024-06-01T00:00Z", ...debits);
    const issueNext = async (id) => {
      await query`UPDATE tenant_subscriptions SET current_period_start=current_period_end,
        current_period_end=current_period_end+interval '1 month' WHERE tenant_id=${id}`;
      await retry(id);
    };
    await rejects(() => issueNext(monthly), "22003");
    await rejects(async () => {
      await adjust(annual, "DEBIT", amount, "USD"); // Only the SAR conversion overflows.
      await issueNext(annual);
    }, "22003");

    await query`UPDATE tenant_subscriptions SET next_plan_version_id=${monthlyPlan},current_period_start=now()-interval '1 month',
      current_period_end=now()-interval '1 day' WHERE tenant_id=${bare}`;
    await advance(1);
    assert.equal(await sequence(), before + 5);
    await advance(1);
    await advance(1);
    assert.equal((await invoices(bare)).length, 1);
    assert.equal((await invoices(monthly)).length, 3);
    assert.equal(await sequence(), before + 6);
    for (const id of debits) assert.equal(await pending(id), String(amount));
    const error =
      await value`SELECT renewal_error AS result FROM tenant_subscriptions
      WHERE tenant_id=${monthly} AND current_period_end='2024-06-01T00:00Z'`;
    assert.equal(error, "DOCUMENT_RANGE");
    const blocked =
      await value`SELECT count(*)::int AS result FROM audit_events WHERE tenant_id=${monthly}
      AND action='billing.renewal_blocked' AND new_value->>'reason'='DOCUMENT_RANGE'`;
    assert.equal(blocked, 1);
    const correction = await adjust(monthly, "CREDIT", 2 * amount);
    await advance(1);
    assert.equal((await invoices(monthly))[3].subtotalMinor, 10001);
    for (const id of [...debits, correction])
      assert.equal(await pending(id), "0");

    await query`UPDATE billing_plans SET self_service=true WHERE id=(SELECT plan_id FROM billing_plan_versions WHERE id=${freePlan})`;
    const trial = await plan("trial", true, "SAR", 0, "MONTH", 7);
    for (const extra of ["none", "addon", "debit", "operator", "trial"]) {
      const id = await tenant();
      const choose = async (version = freePlan, revision = 0) => {
        await owner(id);
        await query`SELECT app.choose_billing_plan(${version},${revision})`;
        await query`RESET ROLE`;
      };
      if (extra === "addon") await enroll(id, recurring, 11, "MONTH");
      if (extra === "debit" || extra === "operator")
        await adjust(id, "DEBIT", 11);
      if (extra === "operator") {
        await query`SET LOCAL ROLE wasalx_platform_operations_client`;
        await query`SELECT app.operator_billing_plan_now(
          ${id},${freePlan},0,0,${randomUUID()},${hash},${actor},${randomUUID()})`;
        await query`RESET ROLE`;
        assert.equal((await invoices(id))[0].buyer.email, "");
        continue;
      }
      if (extra === "trial") {
        await choose(trial);
        const late = await adjust(id, "DEBIT", 17);
        await rejects(() => choose(freePlan, 1), "WX428");
        await rejects(() => choose(trial, 1), "WX428");
        await query`UPDATE tenant_subscriptions SET current_period_start=now()-interval '7 days',current_period_end=now() WHERE tenant_id=${id}`;
        await advance();
        assert.equal(await pending(late), "17");
        const reason =
          await value`SELECT renewal_error AS result FROM tenant_subscriptions
          WHERE tenant_id=${id} AND state='TRIALING'`;
        assert.equal(reason, "BUYER_REQUIRED");
      } else if (extra !== "none") {
        await rejects(choose, "WX428");
        const subscriptions =
          await query`SELECT FROM tenant_subscriptions WHERE tenant_id=${id}`;
        assert.equal(subscriptions.rowCount, 0);
      }
      if (extra !== "none") {
        assert.deepEqual(await invoices(id), []);
        await owner(id);
        const profile = {
          expectedRevision: 0,
          legalName: "Synthetic",
          billingEmail: "buyer@example.invalid",
          address: { country: "SA" },
          taxNumber: "",
          registrationNumber: "",
        };
        await query`SELECT app.save_billing_profile(${profile})`;
        await query`RESET ROLE`;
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
        await query`SELECT proname FROM pg_proc WHERE pronamespace='app'::regnamespace
        AND proname IN ('operator_billing_addons','operator_billing_addon_override',
          'operator_billing_adjustment','operator_billing_plan_now','billing_effective_addons')
        AND has_function_privilege('wasalx_app',oid,'EXECUTE')`
      ).rows,
      [],
    );

    assert.equal(
      await value`SELECT NOT has_function_privilege('wasalx_app',
      'app.billing_recurring_amounts(timestamptz)','EXECUTE') AND NOT has_table_privilege(
      'wasalx_app','tenant_billing_addon_terms','SELECT') AS result`,
      true,
    );
  } finally {
    await query`ROLLBACK`;
  }
}
