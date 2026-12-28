-- Read one period of Meta cost assessments by its dates. The 0175 body compared
-- COALESCE(assessment.delivered_at, delivery.created_at), which no index can serve, so every report
-- read all of the workspace's deliveries. An assessment still belongs to the period of its provider
-- delivery time, or of its delivery's creation when there is none. The result is unchanged.
CREATE OR REPLACE FUNCTION app.meta_cost_usage_snapshot(tenant_value uuid,account_value uuid,from_value timestamptz,to_value timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,public,app,pg_temp AS $$
  WITH selected AS MATERIALIZED (
    SELECT a.id,a.delivery_id,a.account_id,a.purpose,a.evidence_mode,
      CASE WHEN a.evidence_redacted_at IS NULL THEN a.state ELSE 'UNATTRIBUTED' END state,
      CASE WHEN a.evidence_redacted_at IS NULL THEN a.reason ELSE 'EVIDENCE_REDACTED' END reason,a.delivered,a.reported_free,
      a.delivered_at,a.created_at,a.tariff_version_id,a.currency,a.minor_units,a.rounding,
      CASE WHEN a.evidence_redacted_at IS NULL THEN a.unrounded_amount END unrounded_amount,
      CASE WHEN a.evidence_redacted_at IS NULL THEN a.amount END amount,
      a.receipt_set_sha256,a.evidence_redacted_at,t.effective_from,t.effective_to,
      a.input_sha256,a.admission_sha256,a.admission_digest_format,a.payment_mode,a.payer_state
    FROM (
      SELECT dated.* FROM meta_cost_assessments dated
       WHERE dated.tenant_id=tenant_value AND dated.delivered_at>=from_value AND dated.delivered_at<to_value
      UNION ALL
      SELECT undated.* FROM delivery_outbox d
        JOIN meta_cost_assessments undated ON undated.tenant_id=d.tenant_id AND undated.delivery_id=d.id
       WHERE d.tenant_id=tenant_value AND undated.delivered_at IS NULL
         AND d.created_at>=from_value AND d.created_at<to_value
    ) a
    LEFT JOIN meta_cost_tariff_versions t ON t.tenant_id=a.tenant_id AND t.id=a.tariff_version_id
    WHERE a.tenant_id=tenant_value AND tenant_value=app.current_tenant_id()
      AND a.account_id IS NOT DISTINCT FROM account_value
      AND NOT EXISTS(SELECT 1 FROM meta_cost_assessments n WHERE n.tenant_id=a.tenant_id AND n.predecessor_id=a.id)
    UNION ALL
    SELECT NULL::uuid,d.id,NULL::uuid,p.purpose,'UNKNOWN','UNATTRIBUTED','NO_HISTORICAL_ASSESSMENT',
      d.state IN ('DELIVERED','READ'),false,NULL::timestamptz,d.created_at,NULL::uuid,NULL::text,NULL::smallint,NULL::text,
      NULL::numeric,NULL::numeric,NULL::text,d.content_redacted_at,NULL::timestamptz,NULL::timestamptz,
      NULL::text,NULL::text,NULL::text,'UNKNOWN','UNKNOWN'
    FROM delivery_outbox d JOIN connections c ON c.tenant_id=d.tenant_id AND c.id=d.connection_id
    CROSS JOIN (VALUES('UPSTREAM_REFERENCE'),('CUSTOMER_TARIFF')) p(purpose)
    WHERE d.tenant_id=tenant_value AND tenant_value=app.current_tenant_id() AND account_value IS NULL AND c.provider='META'
      AND d.created_at>=from_value AND d.created_at<to_value
      AND NOT EXISTS(SELECT 1 FROM meta_cost_assessments a WHERE a.tenant_id=d.tenant_id AND a.delivery_id=d.id AND a.purpose=p.purpose)
    ORDER BY delivery_id,purpose LIMIT 10001
  ), summary AS (
    SELECT count(*) selected_count,encode(digest(COALESCE(jsonb_agg(jsonb_build_array(id,delivery_id,purpose,receipt_set_sha256,evidence_redacted_at)
      ORDER BY delivery_id,purpose)::text,'[]'),'sha256'),'hex') selected_sha256 FROM selected
  ), totals AS (
    SELECT purpose,evidence_mode,currency,minor_units,rounding,tariff_version_id,effective_from,effective_to,
      count(*) quantity,sum(unrounded_amount) unrounded,
      CASE WHEN rounding='LINE' THEN sum(amount)
        WHEN from_value<=effective_from AND to_value>=effective_to THEN round(sum(unrounded_amount),minor_units)
        ELSE NULL END total,
      rounding='PERIOD' AND (from_value>effective_from OR to_value<effective_to) partial_period
    FROM selected WHERE state='ESTIMATED' GROUP BY purpose,evidence_mode,currency,minor_units,rounding,tariff_version_id,effective_from,effective_to
  ), coverage AS (
    SELECT purpose,evidence_mode,count(*) effects,count(*) FILTER(WHERE delivered) delivered,
      count(*) FILTER(WHERE reported_free) reported_free,count(*) FILTER(WHERE state='ESTIMATED') estimated,
      count(*) FILTER(WHERE state<>'ESTIMATED' OR evidence_redacted_at IS NOT NULL) unresolved
    FROM selected GROUP BY purpose,evidence_mode
  ) SELECT jsonb_build_object('complete',selected_count<=10000,'selectedCount',selected_count,'selectedSha256',selected_sha256,
    'from',from_value,'to',to_value,'accountId',account_value,
    'rows',CASE WHEN selected_count>10000 THEN '[]'::jsonb ELSE COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'id',id,'deliveryId',delivery_id,'accountId',account_id,'purpose',purpose,'evidenceMode',evidence_mode,'state',state,'reason',reason,
      'delivered',delivered,'reportedFree',reported_free,'deliveredAt',delivered_at,'observedAt',created_at,
      'tariffVersionId',tariff_version_id,'currency',currency,'minorUnits',minor_units,'rounding',rounding,
      'inputSha256',input_sha256,'receiptSetSha256',receipt_set_sha256,'admissionSha256',admission_sha256,
      'admissionDigestFormat',admission_digest_format,'paymentMode',payment_mode,'payerState',payer_state,
      'timeBasis',CASE WHEN delivered_at IS NOT NULL THEN 'PROVIDER_DELIVERED_TIMESTAMP' ELSE 'UNKNOWN' END,
      'unroundedAmount',unrounded_amount::text,'amount',amount::text,'evidenceRedacted',evidence_redacted_at IS NOT NULL)
      ORDER BY delivery_id,purpose) FROM selected),'[]'::jsonb) END,
    'totals',CASE WHEN selected_count>10000 THEN '[]'::jsonb ELSE COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'purpose',purpose,'evidenceMode',evidence_mode,'currency',currency,'minorUnits',minor_units,'rounding',rounding,
      'tariffVersionId',tariff_version_id,'periodFrom',effective_from,'periodTo',effective_to,
      'quantity',quantity,'unroundedAmount',unrounded::text,'amount',total::text,'partialPeriod',partial_period)
      ORDER BY purpose,evidence_mode,currency,tariff_version_id) FROM totals),'[]'::jsonb) END,
    'coverage',CASE WHEN selected_count>10000 THEN '[]'::jsonb ELSE COALESCE((SELECT jsonb_agg(to_jsonb(coverage) ORDER BY purpose,evidence_mode) FROM coverage),'[]'::jsonb) END)
  FROM summary
$$;
