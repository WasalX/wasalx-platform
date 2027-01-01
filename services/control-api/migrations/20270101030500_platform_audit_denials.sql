-- Undo 0281's general-purpose grants. Only the owning operations may record
-- successful actions. Denial reporters cannot supply an operator or tenant.
REVOKE INSERT ON public.platform_operations_audit_events
  FROM PUBLIC, wasalx_app, wasalx_platform_operations_client, wasalx_connector_worker;
REVOKE USAGE ON SCHEMA public FROM wasalx_platform_operations_client;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'wasalx_denial_writer') THEN
    CREATE ROLE wasalx_denial_writer NOLOGIN NOBYPASSRLS;
  END IF;
END $$;
ALTER ROLE wasalx_denial_writer NOLOGIN NOSUPERUSER NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO wasalx_denial_writer;
GRANT USAGE, CREATE ON SCHEMA app TO wasalx_denial_writer;
GRANT INSERT (operator_subject, action, target_type, target_id, request_id,
              trace_id, client_ip, user_agent, outcome, failure_code)
  ON public.platform_operations_audit_events TO wasalx_denial_writer;

-- Use separate entry points so function grants also separate the two action
-- namespaces, including when clients use SET ROLE. The table bounds request
-- metadata and supplies the empty details, event source and immutable chain.
CREATE FUNCTION app.record_api_denial(
  event_action text, request_value text, trace_value text, client_network cidr, agent_value text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET timezone = 'UTC' AS $$
BEGIN
  IF trace_value IS NULL OR masklen(client_network) <> (CASE family(client_network) WHEN 4 THEN 24 ELSE 64 END) THEN
    RAISE EXCEPTION 'invalid denial metadata' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.platform_operations_audit_events
    (operator_subject, action, target_type, target_id, request_id,
     trace_id, client_ip, user_agent, outcome, failure_code)
  SELECT actor, action, target_kind, target, request_value,
         trace_value, client_network::text, agent_value, 'DENIED', reason
    FROM (VALUES
      ('auth.guard', 'auth.missing_or_invalid_credentials', 'authentication', 'unknown', 'missing_or_invalid_credentials'),
      ('auth.guard', 'auth.api_key_rejected', 'authentication', 'unknown', 'api_key_rejected'),
      ('unknown', 'api_key.scope_denied', 'authorization', 'api_key', 'api_key_scope_denied'),
      ('unknown', 'permission.denied', 'authorization', 'route', 'permission_denied'),
      ('public-rate-limit', 'rate_limit.public_denied', 'rate_limit', coalesce(client_network::text, 'unknown'), 'rate_limited')
    ) AS events(actor, action, target_kind, target, reason)
   WHERE action = event_action;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid API denial' USING ERRCODE = '42501';
  END IF;
END $$;

CREATE FUNCTION app.record_operator_denial(
  event_action text, request_value text, trace_value text, client_network cidr, agent_value text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET timezone = 'UTC' AS $$
BEGIN
  IF trace_value IS NULL OR masklen(client_network) <> (CASE family(client_network) WHEN 4 THEN 24 ELSE 64 END) THEN
    RAISE EXCEPTION 'invalid denial metadata' USING ERRCODE = '22023';
  END IF;
  IF event_action IS NULL OR event_action NOT IN
    ('operator.tenant_header_forbidden', 'operator.claims_rejected', 'operator.permission_denied') THEN
    RAISE EXCEPTION 'invalid operator denial' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.platform_operations_audit_events
    (operator_subject, action, target_type, target_id, request_id,
     trace_id, client_ip, user_agent, outcome, failure_code)
  VALUES ('anonymous', event_action, 'platform_operator', 'unknown', request_value,
          trace_value, client_network::text, agent_value, 'DENIED', split_part(event_action, '.', 2));
END $$;

REVOKE ALL ON FUNCTION app.record_api_denial(text,text,text,cidr,text),
  app.record_operator_denial(text,text,text,cidr,text) FROM PUBLIC;
ALTER FUNCTION app.record_api_denial(text,text,text,cidr,text) OWNER TO wasalx_denial_writer;
ALTER FUNCTION app.record_operator_denial(text,text,text,cidr,text) OWNER TO wasalx_denial_writer;
REVOKE CREATE ON SCHEMA app FROM wasalx_denial_writer;
GRANT EXECUTE ON FUNCTION app.record_api_denial(text,text,text,cidr,text) TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.record_operator_denial(text,text,text,cidr,text) TO wasalx_platform_operations_client;
