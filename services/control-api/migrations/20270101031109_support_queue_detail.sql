-- Shared allowlist for global inspection. Compute elapsed deadlines without
-- changing another operator's request or returning either party's free text.
CREATE FUNCTION app.support_queue_status(s public.platform_support_access_requests)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT jsonb_build_object(
    'id',s.id,'tenant_id',s.tenant_id,'scope',s.scope,
    'state',CASE WHEN (s.state='PENDING' AND s.request_expires_at<=now())
                   OR (s.state='APPROVED' AND s.access_expires_at<=now())
                 THEN 'EXPIRED' ELSE s.state END,
    'requested_duration_seconds',s.requested_duration_seconds,
    'requested_at',s.requested_at,'request_expires_at',s.request_expires_at,
    'approved_at',s.approved_at,'access_expires_at',s.access_expires_at,
    'revoked_at',s.revoked_at,'version',s.version
  )
$$;
REVOKE ALL ON FUNCTION app.support_queue_status(public.platform_support_access_requests) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.support_queue_status(public.platform_support_access_requests) TO wasalx_support_executor;

-- Preserve the requester-only status, overview and cancellation functions.
CREATE FUNCTION app.operator_get_support_access_global(
  support_id uuid, actor_subject text, audit_request_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET row_security=off AS $$
DECLARE result_value jsonb;
BEGIN
  SELECT app.support_queue_status(s) INTO result_value
    FROM public.platform_support_access_requests s
   WHERE s.id=support_id AND s.operator_subject<>actor_subject;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO public.audit_events (
    tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id
  ) VALUES (
    (result_value->>'tenant_id')::uuid,'PLATFORM_OPERATOR',actor_subject,
    'support_access.status_inspected','platform_support_access',support_id::text,
    jsonb_build_object('state',result_value->>'state','source','global_queue'),audit_request_id
  );
  RETURN result_value;
END $$;

GRANT CREATE ON SCHEMA app TO wasalx_support_executor;
ALTER FUNCTION app.operator_get_support_access_global(uuid,text,text) OWNER TO wasalx_support_executor;
REVOKE CREATE ON SCHEMA app FROM wasalx_support_executor;
REVOKE ALL ON FUNCTION app.operator_get_support_access_global(uuid,text,text)
  FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_provisioning_client;
GRANT EXECUTE ON FUNCTION app.operator_get_support_access_global(uuid,text,text) TO wasalx_support_client;

CREATE OR REPLACE FUNCTION app.operator_list_support_access_global(
  cursor_id uuid, limit_value integer, actor_subject text, audit_request_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET row_security=off AS $$
DECLARE result_value jsonb;
BEGIN
  IF limit_value IS NULL OR limit_value NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid support queue limit' USING ERRCODE='22023';
  END IF;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES(actor_subject,'platform.support_queue_inspected','platform_support_access','all',jsonb_build_object('scope','OPERATIONAL_METADATA'),audit_request_id);
  WITH page AS (
    SELECT s.id,s.created_at,app.support_queue_status(s)
      || jsonb_build_object('tenant_name',t.name,'assigned_operator_subject',s.assigned_operator_subject,
                            'is_requester',s.operator_subject=actor_subject)
      || CASE WHEN s.operator_subject=actor_subject THEN jsonb_build_object('reason',s.reason)
              ELSE '{}'::jsonb END AS item
      FROM public.platform_support_access_requests s
      JOIN public.tenants t ON t.id=s.tenant_id
     WHERE cursor_id IS NULL OR (s.created_at,s.id) < (
       SELECT c.created_at,c.id FROM public.platform_support_access_requests c WHERE c.id=cursor_id
     )
     ORDER BY s.created_at DESC,s.id DESC
     LIMIT (limit_value + 1)
  ), returned AS (
    SELECT * FROM page ORDER BY created_at DESC,id DESC LIMIT limit_value
  )
  SELECT jsonb_build_object(
    'items',COALESCE((SELECT jsonb_agg(r.item ORDER BY r.created_at DESC,r.id DESC) FROM returned r),'[]'::jsonb),
    'next_cursor',CASE WHEN (SELECT count(*) FROM page) > limit_value
      THEN (SELECT r.id FROM returned r ORDER BY r.created_at DESC,r.id DESC LIMIT 1)
      ELSE NULL END
  ) INTO result_value;
  RETURN result_value;
END $$;
