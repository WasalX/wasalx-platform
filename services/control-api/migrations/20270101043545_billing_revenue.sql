-- Operator pages span tenants, unlike the existing tenant/due date index.
CREATE INDEX billing_invoices_open_due_page_idx
  ON public.billing_invoices (due_at, id) WHERE state = 'OPEN';

CREATE OR REPLACE FUNCTION app.operator_billing_revenue(
  cursor_value uuid, limit_value integer, actor_value text, request_value text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET row_security = off AS $$
DECLARE
  page_size integer := least(greatest(limit_value, 1), 200);
  result jsonb;
BEGIN
  INSERT INTO public.platform_operations_audit_events
    (operator_subject, action, target_type, target_id, safe_metadata, request_id)
  VALUES (actor_value, 'billing.revenue_inspected', 'billing_revenue', 'platform',
          jsonb_build_object('limit', limit_value), request_value);

  -- Annualize first. Round only once per currency, never per subscription.
  WITH recurring AS (
    SELECT r.currency,
           sum(r.amount_minor * CASE r.billing_interval WHEN 'MONTH' THEN 12 ELSE 1 END) AS annual
      FROM app.billing_recurring_amounts(now()) r
      JOIN public.tenant_subscriptions s
        ON s.tenant_id = r.tenant_id AND s.plan_version_id = r.plan_version_id
     WHERE s.state IN ('ACTIVE', 'PAST_DUE')
     GROUP BY r.currency
  ), aging AS (
    SELECT currency,
           sum(total_minor - paid_minor) FILTER (WHERE due_at > now()) AS current_minor,
           sum(total_minor - paid_minor) FILTER (WHERE due_at <= now()) AS past_due
      FROM public.billing_invoices
     WHERE state = 'OPEN'
     GROUP BY currency
  ), totals AS (
    SELECT jsonb_object_agg(currency, round(coalesce(annual, 0) / 12)) AS mrr,
           jsonb_object_agg(currency, coalesce(annual, 0)) AS arr,
           jsonb_object_agg(currency, coalesce(current_minor, 0)) AS current_minor,
           jsonb_object_agg(currency, coalesce(past_due, 0)) AS past_due
      FROM (VALUES ('SAR'), ('USD')) AS currencies(currency)
      LEFT JOIN recurring USING (currency)
      LEFT JOIN aging USING (currency)
  ), candidates AS (
    SELECT i.id, i.tenant_id, i.currency, i.total_minor - i.paid_minor AS due_minor, i.due_at
      FROM public.billing_invoices i
     WHERE i.state = 'OPEN'
       AND (cursor_value IS NULL OR (i.due_at, i.id) >
            (SELECT due_at, id FROM public.billing_invoices WHERE id = cursor_value))
     ORDER BY i.due_at, i.id
     LIMIT page_size + 1
  ), shown AS (
    SELECT * FROM candidates ORDER BY due_at, id LIMIT page_size
  )
  SELECT jsonb_build_object(
    'mrrMinor', totals.mrr, 'arrMinor', totals.arr,
    'arAging', jsonb_build_object('current', totals.current_minor, 'pastDue', totals.past_due),
    'delinquency', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'invoiceId', d.id, 'tenantId', d.tenant_id, 'tenantName', t.name,
        'currency', d.currency, 'dueMinor', d.due_minor, 'dueAt', d.due_at,
        'nextAction', CASE WHEN d.due_at <= now() THEN 'Contact payer' ELSE 'Monitor' END,
        'suspensionState', s.lifecycle_state
      ) ORDER BY d.due_at, d.id)
      FROM shown d
      JOIN public.tenants t ON t.id = d.tenant_id
      LEFT JOIN public.tenant_subscriptions s ON s.tenant_id = d.tenant_id
    ), '[]'::jsonb),
    'nextCursor', CASE WHEN (SELECT count(*) FROM candidates) > page_size THEN
      (SELECT id FROM shown ORDER BY due_at DESC, id DESC LIMIT 1) END
  ) INTO result FROM totals;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION app.operator_billing_revenue(uuid, integer, text, text)
  FROM PUBLIC, wasalx_app, wasalx_provisioner, wasalx_connector_worker;
