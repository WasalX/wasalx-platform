-- Keep the support queue cursor on the last returned row.
-- The preceding migration's OFFSET cursor pointed at the first omitted row,
-- which the strict-before predicate then skipped on the next request.
CREATE OR REPLACE FUNCTION app.operator_list_support_access_global(
  cursor_id uuid, limit_value integer, actor_subject text, audit_request_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,app SET row_security=off AS $$
DECLARE result_value jsonb;
BEGIN
  IF limit_value IS NULL OR limit_value NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid support queue limit' USING ERRCODE='22023';
  END IF;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES(actor_subject,'platform.support_queue_inspected','platform_support_access','all',jsonb_build_object('scope','OPERATIONAL_METADATA'),audit_request_id);
  WITH page AS (
    SELECT s.*, t.name AS tenant_name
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
    'items',COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'id',r.id,'tenant_id',r.tenant_id,'tenant_name',r.tenant_name,'state',r.state,
      'scope',r.scope,'reason',r.reason,'requested_duration_seconds',r.requested_duration_seconds,
      'requested_at',r.requested_at,'request_expires_at',r.request_expires_at,
      'approved_at',r.approved_at,'access_expires_at',r.access_expires_at,
      'revoked_at',r.revoked_at,'version',r.version,
      'assigned_operator_subject',r.assigned_operator_subject
    ) ORDER BY r.created_at DESC,r.id DESC) FROM returned r),'[]'::jsonb),
    'next_cursor',CASE WHEN (SELECT count(*) FROM page) > limit_value
      THEN (SELECT r.id FROM returned r ORDER BY r.created_at DESC,r.id DESC LIMIT 1)
      ELSE NULL END
  ) INTO result_value;
  RETURN result_value;
END $$;
