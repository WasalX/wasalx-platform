-- Undo 0281's general-purpose grants. Only the owning operations may record
-- successful actions. Denial reporters cannot choose a tenant or arbitrary actor.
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

-- Request IDs alone are client-controlled and a returning operator has no
-- registration event for this request. Issue a receipt with the role lookup
-- instead of writing a new row on every request. The key never leaves SQL.
CREATE TABLE app.operator_resolution_key (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  key_bytes bytea NOT NULL DEFAULT public.gen_random_bytes(32)
);
REVOKE ALL ON app.operator_resolution_key FROM PUBLIC, wasalx_app,
  wasalx_platform_operations_client, wasalx_connector_worker;
INSERT INTO app.operator_resolution_key DEFAULT VALUES;

CREATE FUNCTION app.operator_resolution_receipt(actor_subject text, request_value text)
RETURNS bytea LANGUAGE sql STABLE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT public.hmac(convert_to(jsonb_build_array(actor_subject, request_value)::text, 'UTF8'),
                     key_bytes, 'sha256') FROM app.operator_resolution_key
$$;
REVOKE ALL ON FUNCTION app.operator_resolution_receipt(text,text) FROM PUBLIC, wasalx_app;
GRANT EXECUTE ON FUNCTION app.operator_resolution_receipt(text,text) TO wasalx_denial_writer;

CREATE FUNCTION app.resolve_operator_for_request(
  actor_subject text, actor_email text, actor_name text, named_owner boolean, request_value text
) RETURNS TABLE(roles text[], receipt bytea) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  roles := app.resolve_platform_operator(actor_subject,actor_email,actor_name,named_owner,request_value);
  IF roles IS NULL THEN
    RAISE EXCEPTION 'operator resolution failed' USING ERRCODE = '42501';
  END IF;
  receipt := app.operator_resolution_receipt(actor_subject,request_value);
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION app.resolve_operator_for_request(text,text,text,boolean,text) FROM PUBLIC, wasalx_app;
GRANT EXECUTE ON FUNCTION app.resolve_operator_for_request(text,text,text,boolean,text)
  TO wasalx_platform_operations_client;

CREATE FUNCTION app.record_operator_denial(
  event_action text, request_value text, trace_value text, client_network cidr, agent_value text,
  actor_subject text DEFAULT NULL, receipt bytea DEFAULT NULL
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
  IF actor_subject IS NOT NULL OR receipt IS NOT NULL THEN
    IF event_action <> 'operator.permission_denied' OR actor_subject IS NULL OR receipt IS NULL
       OR receipt IS DISTINCT FROM app.operator_resolution_receipt(actor_subject,request_value) THEN
      RAISE EXCEPTION 'invalid operator attribution' USING ERRCODE = '42501';
    END IF;
  END IF;
  INSERT INTO public.platform_operations_audit_events
    (operator_subject, action, target_type, target_id, request_id,
     trace_id, client_ip, user_agent, outcome, failure_code)
  VALUES (coalesce(actor_subject, 'anonymous'), event_action, 'platform_operator', 'unknown', request_value,
          trace_value, client_network::text, agent_value, 'DENIED', split_part(event_action, '.', 2));
END $$;

REVOKE ALL ON FUNCTION app.record_api_denial(text,text,text,cidr,text),
  app.record_operator_denial(text,text,text,cidr,text,text,bytea) FROM PUBLIC;
ALTER FUNCTION app.record_api_denial(text,text,text,cidr,text) OWNER TO wasalx_denial_writer;
ALTER FUNCTION app.record_operator_denial(text,text,text,cidr,text,text,bytea) OWNER TO wasalx_denial_writer;
REVOKE CREATE ON SCHEMA app FROM wasalx_denial_writer;
GRANT EXECUTE ON FUNCTION app.record_api_denial(text,text,text,cidr,text) TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.record_operator_denial(text,text,text,cidr,text,text,bytea) TO wasalx_platform_operations_client;
