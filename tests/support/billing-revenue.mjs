// Shared by the rollback-only PostgreSQL case and the isolated signed operator portal.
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

    -- Activate two qualifying overrides through the same operator path as renewal.
    -- Also enroll one-time, mismatched and disabled terms, and leave one quote unapproved.
    INSERT INTO billing_addons(addon_key, name_en, name_ar, unit_price_minor, currency, term)
    SELECT 'rev-' || key, key, 'إضافة', 9999, currency, term
      FROM (VALUES
        ('annual', 'SAR', 'YEAR'), ('monthly', 'USD', 'MONTH'),
        ('once', 'SAR', 'ONE_TIME'), ('wrong-currency', 'USD', 'YEAR'),
        ('wrong-interval', 'SAR', 'MONTH'), ('disabled', 'SAR', 'YEAR'),
        ('quote', 'USD', 'MONTH')
      ) a(key, currency, term);

    SELECT app.operator_billing_addon_override(
      t.id, a.id, o.price, NULL, NULL, 0, 'billing-test', 'rev-' || o.key, o.billable
    ) FROM (VALUES
        ('annual', 1, 1200, true), ('monthly', 3, 25, true),
        ('once', 1, 900, true), ('wrong-currency', 1, 800, true),
        ('wrong-interval', 1, 700, true), ('disabled', 1, 600, false),
        ('quote', 3, 500, NULL)
      ) o(key, workspace, price, billable)
      JOIN tenants t ON t.slug = 'revenue-' || o.workspace
      JOIN billing_addons a ON a.addon_key = 'rev-' || o.key;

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
}
