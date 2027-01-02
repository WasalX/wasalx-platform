import assert from "node:assert/strict";

// Both callers own a transaction so the operator role and effective time stay local.
export async function seedBillingRevenue(admin) {
  await admin.query(`
    INSERT INTO tenants(id, name, slug, state, created_at, updated_at)
    SELECT ('41000000-2000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
           'Revenue ' || n, 'revenue-' || n, 'ACTIVE', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z'
      FROM generate_series(1, 7) n;

    INSERT INTO billing_plans(plan_key, state, self_service)
    SELECT slug, 'ACTIVE', false FROM tenants WHERE slug IN
      ('revenue-1', 'revenue-2', 'revenue-3', 'revenue-4');

    INSERT INTO billing_plan_versions
      (plan_id, version, name_en, name_ar, currency, price_minor, billing_interval, created_by)
    SELECT p.id, 1, p.plan_key, 'خطة', v.currency, v.price, v.term, 'billing-test'
      FROM billing_plans p JOIN (VALUES
        ('revenue-1', 'SAR', 12003, 'YEAR'),
        ('revenue-2', 'SAR', 12003, 'YEAR'),
        ('revenue-3', 'USD', 501, 'MONTH'),
        ('revenue-4', 'USD', 6001, 'YEAR')
      ) v(key, currency, price, term) ON v.key = p.plan_key;

    INSERT INTO tenant_subscriptions
      (tenant_id, plan_version_id, state, lifecycle_state, anchor_at, current_period_start, current_period_end)
    SELECT t.id, v.id, s.state, s.lifecycle, '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z', '2099-01-01T00:00:00Z'
      FROM (VALUES
        (1, 1, 'PAST_DUE', 'SUSPENDED'),
        (2, 2, 'ACTIVE', 'ACTIVE'),
        (3, 3, 'ACTIVE', 'RECOVERED'),
        (4, 4, 'ACTIVE', 'ACTIVE'),
        (5, 3, 'CANCELLED', 'SUSPENDED'),
        (6, 4, 'TRIALING', 'TRIAL')
      ) s(workspace, plan, state, lifecycle)
      JOIN tenants t ON t.slug = 'revenue-' || s.workspace
      JOIN billing_plans p ON p.plan_key = 'revenue-' || s.plan
      JOIN billing_plan_versions v ON v.plan_id = p.id;

    INSERT INTO billing_adjustment_ledger(tenant_id, kind, amount_minor, currency, reason, actor_subject)
    SELECT t.id, l.kind, l.amount, l.currency, 'One-time posting', 'billing-test'
      FROM (VALUES (1, 'CREDIT', 1234, 'SAR'), (3, 'DEBIT', 567, 'USD')) l(workspace, kind, amount, currency)
      JOIN tenants t ON t.slug = 'revenue-' || l.workspace;

    -- Reverse insertion order and identical due dates across the page boundary.
    INSERT INTO billing_invoices(id, tenant_id, invoice_number, plan_version_id, currency,
      subtotal_minor, tax_basis_points, tax_minor, tax_treatment, total_minor, paid_minor,
      sar_rate, period_start, period_end, issued_at, due_at, seller, buyer)
    SELECT ('41000000-1000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
           t.id, 'REV-' || n, v.id, v.currency, 1000 + n, 0, 0, 'STANDARD', 1000 + n, 100,
           1, '2018-01-01'::date + n, '2018-01-02'::date + n, '2019-01-01T00:00:00Z',
           CASE WHEN n = 202 THEN '2099-01-01T00:00:00Z' ELSE '2020-01-01T00:00:00Z' END::timestamptz,
           '{}', '{}'
      FROM generate_series(202, 1, -1) n
      JOIN tenants t ON t.slug = CASE WHEN n = 202 THEN 'revenue-7' ELSE 'revenue-1' END
      JOIN billing_plans p ON p.plan_key = CASE WHEN n = 202 THEN 'revenue-3' ELSE 'revenue-1' END
      JOIN billing_plan_versions v ON v.plan_id = p.id;
  `);

  const { rows } = await admin.query(`
    INSERT INTO billing_addons(addon_key, name_en, name_ar, unit_price_minor, currency, term)
    SELECT 'rev-' || key, key, 'إضافة', price, currency, term
      FROM (VALUES
        ('annual', 1200, 'SAR', 'YEAR'), ('monthly', 9999, 'USD', 'MONTH'),
        ('once', 900, 'SAR', 'ONE_TIME'), ('wrong-currency', 800, 'USD', 'YEAR'),
        ('wrong-interval', 700, 'SAR', 'MONTH'), ('disabled', 600, 'SAR', 'YEAR'),
        ('future', 400, 'SAR', 'YEAR'), ('retired', 300, 'SAR', 'YEAR')
      ) a(key, price, currency, term)
    RETURNING addon_key, id
  `);
  const addons = new Map(rows.map(({ addon_key, id }) => [addon_key, id]));
  const annual = "41000000-2000-4000-8000-000000000001";
  const monthly = "41000000-2000-4000-8000-000000000003";
  const totals = async () => {
    const { mrrMinor, arrMinor } = (
      await admin.query(
        "SELECT app.operator_billing_revenue(NULL,1,'billing-test','rev-totals') AS result",
      )
    ).rows[0].result;
    return { mrrMinor, arrMinor };
  };
  await admin.query("SET LOCAL ROLE wasalx_platform_operations_client");
  const before = await totals();
  await admin.query(
    "SELECT app.operator_billing_addon_override($1,$2,500,NULL,NULL,0,'billing-test','rev-quote')",
    [monthly, addons.get("rev-monthly")],
  );
  assert.deepEqual(
    await totals(),
    before,
    "a quote alone has no recurring value",
  );

  const activate = async (
    tenant,
    key,
    price = null,
    revision = 0,
    billable = true,
  ) =>
    (
      await admin.query(
        "SELECT app.operator_billing_addon_override($1,$2,$3,NULL,NULL,$4,'billing-test',$5,$6) AS result",
        [tenant, addons.get(key), price, revision, key, billable],
      )
    ).rows[0].result;
  const agreed = await activate(annual, "rev-annual");
  assert.equal(agreed.priceMinor, 1200);
  assert.equal(agreed.term, "YEAR");
  assert.deepEqual(
    await totals(),
    {
      mrrMinor: { ...before.mrrMinor, SAR: before.mrrMinor.SAR + 100 },
      arrMinor: { ...before.arrMinor, SAR: before.arrMinor.SAR + 1200 },
    },
    "the annual catalog agreement only changes SAR",
  );
  await activate(monthly, "rev-monthly", 25, 1);
  const activated = {
    mrrMinor: { SAR: before.mrrMinor.SAR + 100, USD: before.mrrMinor.USD + 25 },
    arrMinor: {
      SAR: before.arrMinor.SAR + 1200,
      USD: before.arrMinor.USD + 300,
    },
  };
  assert.deepEqual(
    await totals(),
    activated,
    "only the matching currency increases",
  );

  await activate(annual, "rev-once");
  await activate(annual, "rev-wrong-currency");
  await activate(annual, "rev-wrong-interval");
  await activate(annual, "rev-disabled", null, 0, false);
  assert.deepEqual(
    await totals(),
    activated,
    "one-time and ineligible terms are excluded",
  );
  await activate(annual, "rev-future");
  await activate(annual, "rev-retired");
  await admin.query("RESET ROLE");
  // Change the live catalog after agreement. Only the agreed price and term count.
  await admin.query(`
    UPDATE billing_addons SET unit_price_minor=2400, term='MONTH' WHERE addon_key='rev-annual';
    UPDATE billing_addons SET state='RETIRED' WHERE addon_key='rev-retired';
    UPDATE tenant_billing_addon_terms SET effective_at=now()+interval '1 year'
      WHERE addon_id=(SELECT id FROM billing_addons WHERE addon_key='rev-future');
  `);
  await admin.query("SET LOCAL ROLE wasalx_platform_operations_client");
  assert.deepEqual(
    await totals(),
    activated,
    "agreed terms survive catalog edits, future and retired terms do not count",
  );
  await admin.query("RESET ROLE");
}
