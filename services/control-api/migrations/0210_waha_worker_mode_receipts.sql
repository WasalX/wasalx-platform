-- Reuse the platform receipt store for this operation, which has no tenant.
ALTER TABLE public.platform_metering_operator_requests
  DROP CONSTRAINT platform_metering_operator_requests_action_check,
  DROP CONSTRAINT platform_metering_operator_requests_operator_subject_check,
  ADD CONSTRAINT platform_metering_operator_requests_action_check CHECK (
    action IN (
      'SET_QUOTA','CREATE_RATE','META_COST_DRAFT','META_COST_ACTIVATE','META_COST_REASSESS',
      'META_STATEMENT_RESERVE','META_STATEMENT_REVIEW','META_STATEMENT_PREVIEW','META_STATEMENT_PUBLISH',
      'META_FINANCE_RETENTION','META_SOURCE_RECONCILE','META_SOURCE_PRIVACY_REVIEW'
    ) OR (action = 'WAHA_WORKER_MODE' AND tenant_id IS NULL)
  ),
  ADD CONSTRAINT platform_metering_operator_requests_operator_subject_check CHECK (
    CASE WHEN action = 'WAHA_WORKER_MODE' THEN length(btrim(operator_subject)) BETWEEN 1 AND 320
         ELSE length(operator_subject) BETWEEN 1 AND 255 AND operator_subject !~ '[[:cntrl:]]'
    END
  );

CREATE FUNCTION app.set_waha_worker_mode(
  configured_worker_key text,
  expected_version bigint,
  requested_lifecycle_state text,
  requested_rollout_mode text,
  requested_canary_limit integer,
  operator_subject text,
  change_reason text,
  request_key text
)
RETURNS TABLE (worker app.waha_worker_summary, observed_at timestamptz, replayed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app, pg_temp
SET row_security = off
AS $$
DECLARE
  receipt_key text;
  request_hash text;
  receipt_id uuid;
  receipt public.platform_metering_operator_requests%ROWTYPE;
  worker_result app.waha_worker_summary;
  observed_at_value timestamptz := statement_timestamp();
BEGIN
  IF request_key IS NOT NULL THEN
    IF length(request_key) NOT BETWEEN 1 AND 255 OR request_key ~ '[[:space:][:cntrl:]]' THEN
      RAISE EXCEPTION 'invalid idempotency key' USING ERRCODE = '22023';
    END IF;
    receipt_key := 'waha-worker-mode:' || encode(public.digest(
      jsonb_build_array(operator_subject, request_key)::text, 'sha256'), 'hex');
    request_hash := encode(public.digest(jsonb_build_array(
      configured_worker_key, expected_version, requested_lifecycle_state,
      requested_rollout_mode, requested_canary_limit, change_reason
    )::text, 'sha256'), 'hex');

    INSERT INTO public.platform_metering_operator_requests
      (idempotency_key, request_sha256, action, operator_subject)
    VALUES (receipt_key, request_hash, 'WAHA_WORKER_MODE', operator_subject)
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id, created_at INTO receipt_id, observed_at_value;

    IF receipt_id IS NULL THEN
      SELECT * INTO receipt
        FROM public.platform_metering_operator_requests
       WHERE idempotency_key = receipt_key;
      IF receipt.action IS DISTINCT FROM 'WAHA_WORKER_MODE'
         OR receipt.operator_subject IS DISTINCT FROM operator_subject
         OR receipt.request_sha256 IS DISTINCT FROM request_hash THEN
        RAISE EXCEPTION 'idempotency key belongs to another worker mode request' USING ERRCODE = '23505';
      END IF;
      RETURN QUERY SELECT jsonb_populate_record(NULL::app.waha_worker_summary, receipt.response),
                          receipt.created_at, true;
      RETURN;
    END IF;
  END IF;

  SELECT * INTO worker_result FROM app.set_waha_worker_mode(
    configured_worker_key, expected_version, requested_lifecycle_state, requested_rollout_mode,
    requested_canary_limit, operator_subject, change_reason
  );
  IF NOT FOUND THEN
    -- A rejected version or missing worker must leave the key available.
    DELETE FROM public.platform_metering_operator_requests WHERE id = receipt_id;
    RETURN;
  END IF;
  IF receipt_id IS NOT NULL THEN
    UPDATE public.platform_metering_operator_requests SET response = to_jsonb(worker_result) WHERE id = receipt_id;
  END IF;
  RETURN QUERY SELECT worker_result, observed_at_value, false;
END;
$$;

REVOKE ALL ON FUNCTION app.set_waha_worker_mode(text,bigint,text,text,integer,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.set_waha_worker_mode(text,bigint,text,text,integer,text,text,text)
  TO wasalx_waha_operator_client;
