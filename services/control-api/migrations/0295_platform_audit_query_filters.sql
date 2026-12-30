-- Exact, permission-gated platform audit query. The prior function remains intact for
-- already deployed clients while this additive function adds security denials and filters.
CREATE FUNCTION app.operator_platform_audit_v2(
  actor_subject text,
  audit_request_id text,
  tenant_filter uuid,
  operator_filter text,
  action_filter text,
  outcome_filter text,
  target_type_filter text,
  target_id_filter text,
  include_reads boolean,
  from_value timestamptz,
  to_value timestamptz,
  cursor_time timestamptz,
  cursor_id uuid,
  result_limit integer,
  exporting boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app, pg_temp
SET row_security = off
AS $$
DECLARE result_value jsonb;
BEGIN
  IF result_limit IS NULL OR result_limit NOT BETWEEN 1 AND 10000
     OR (cursor_time IS NULL)<>(cursor_id IS NULL)
     OR (from_value IS NOT NULL AND to_value IS NOT NULL AND from_value>=to_value)
     OR (outcome_filter IS NOT NULL AND outcome_filter NOT IN ('SUCCESS','DENIED','FAILED')) THEN
    RAISE EXCEPTION 'invalid platform audit request' USING ERRCODE='22023';
  END IF;

  WITH own AS (
    SELECT event.id,event.created_at,event.operator_subject,event.action,event.target_type,event.target_id,
           event.safe_metadata AS details,event.request_id,event.outcome,
           COALESCE(event.safe_metadata->>'tenantId',event.safe_metadata->>'tenant_id',
             CASE WHEN event.target_type IN ('tenant','workspace') THEN event.target_id END) AS tenant_text
      FROM public.platform_operations_audit_events event
     WHERE (cursor_id IS NULL OR (event.created_at,event.id)<(cursor_time,cursor_id))
       AND (from_value IS NULL OR event.created_at>=from_value)
       AND (to_value IS NULL OR event.created_at<to_value)
       AND (operator_filter IS NULL OR event.operator_subject=operator_filter)
       AND (action_filter IS NULL OR event.action=action_filter)
       AND (outcome_filter IS NULL OR event.outcome=outcome_filter)
       AND (target_type_filter IS NULL OR event.target_type=target_type_filter)
       AND (target_id_filter IS NULL OR event.target_id=target_id_filter)
       AND (tenant_filter IS NULL OR tenant_filter::text=COALESCE(event.safe_metadata->>'tenantId',
         event.safe_metadata->>'tenant_id',CASE WHEN event.target_type IN ('tenant','workspace') THEN event.target_id END))
       AND (include_reads OR event.action!~'(_inspected|[.](viewed|read|list|listed|receipts|inspected))$')
     ORDER BY event.created_at DESC,event.id DESC LIMIT result_limit+1
  ), organization AS (
    SELECT event.id,event.created_at,event.actor_id AS operator_subject,event.action,event.target_type,event.target_id,
           event.new_value AS details,event.request_id,event.outcome,event.tenant_id::text AS tenant_text
      FROM public.audit_events event
     WHERE (event.actor_type='PLATFORM_OPERATOR' OR event.outcome='DENIED')
       AND (cursor_id IS NULL OR (event.created_at,event.id)<(cursor_time,cursor_id))
       AND (from_value IS NULL OR event.created_at>=from_value)
       AND (to_value IS NULL OR event.created_at<to_value)
       AND (operator_filter IS NULL OR event.actor_id=operator_filter)
       AND (action_filter IS NULL OR event.action=action_filter)
       AND (outcome_filter IS NULL OR event.outcome=outcome_filter)
       AND (target_type_filter IS NULL OR event.target_type=target_type_filter)
       AND (target_id_filter IS NULL OR event.target_id=target_id_filter)
       AND (tenant_filter IS NULL OR event.tenant_id=tenant_filter)
       AND (include_reads OR event.action!~'(_inspected|[.](viewed|read|list|listed|receipts|inspected))$')
       AND NOT EXISTS (SELECT 1 FROM public.platform_operations_audit_events recorded
         WHERE recorded.request_id=event.request_id AND recorded.operator_subject=event.actor_id)
     ORDER BY event.created_at DESC,event.id DESC LIMIT result_limit+1
  ), merged AS (
    SELECT * FROM own UNION ALL SELECT * FROM organization
     ORDER BY created_at DESC,id DESC LIMIT result_limit+1
  ), visible AS (
    SELECT * FROM merged ORDER BY created_at DESC,id DESC LIMIT result_limit
  )
  SELECT jsonb_build_object(
    'items',COALESCE(jsonb_agg(jsonb_build_object(
      'id',visible.id,'created_at',visible.created_at,'operator_subject',visible.operator_subject,
      'operator_name',COALESCE(
        (SELECT operator.display_name FROM public.platform_operators operator WHERE operator.subject=visible.operator_subject),
        (SELECT support.operator_display_name FROM public.platform_support_access_requests support
          WHERE support.operator_subject=visible.operator_subject ORDER BY support.created_at DESC LIMIT 1)),
      'is_self',visible.operator_subject=actor_subject,'action',visible.action,
      'target_type',visible.target_type,'target_id',visible.target_id,'outcome',visible.outcome,
      'tenant_id',tenant.id,'tenant_name',tenant.name,'details',visible.details,'request_id',visible.request_id
    ) ORDER BY visible.created_at DESC,visible.id DESC),'[]'::jsonb),
    'next_cursor',CASE WHEN (SELECT count(*) FROM merged)>result_limit THEN (
      SELECT jsonb_build_object('time',last.created_at,'id',last.id) FROM visible last
       ORDER BY last.created_at,last.id LIMIT 1) END,
    'truncated',(SELECT count(*) FROM merged)>result_limit
  ) INTO result_value
    FROM visible LEFT JOIN public.tenants tenant ON tenant.id::text=lower(visible.tenant_text);

  IF exporting OR cursor_id IS NULL THEN
    INSERT INTO public.platform_operations_audit_events
      (operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES (actor_subject,CASE WHEN exporting THEN 'platform.audit_exported' ELSE 'platform.audit_inspected' END,
      'platform_audit','all',jsonb_strip_nulls(jsonb_build_object(
        'tenant_id',tenant_filter,'operator_filter',operator_filter,'action_filter',action_filter,
        'outcome_filter',outcome_filter,'target_type_filter',target_type_filter,'target_id_filter',target_id_filter,
        'from',from_value,'to',to_value,'rows',jsonb_array_length(result_value->'items'),
        'truncated',result_value->'truncated')),audit_request_id);
  END IF;
  RETURN result_value;
END;
$$;

REVOKE ALL ON FUNCTION app.operator_platform_audit_v2(
  text,text,uuid,text,text,text,text,text,boolean,timestamptz,timestamptz,timestamptz,uuid,integer,boolean
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.operator_platform_audit_v2(
  text,text,uuid,text,text,text,text,text,boolean,timestamptz,timestamptz,timestamptz,uuid,integer,boolean
) TO wasalx_platform_operations_client;
