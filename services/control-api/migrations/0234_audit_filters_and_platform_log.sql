-- The first part of an action names its area; packages/core/src/audit-areas.ts maps parts to areas.
CREATE FUNCTION app.audit_action_root(action text)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE LEAKPROOF
SET search_path = pg_catalog
RETURN CASE
  WHEN starts_with(action,'bot_action.') THEN 'bot_action'
  WHEN starts_with(action,'workspace_email.') THEN 'workspace_email'
  ELSE split_part(translate(action,'_','.'),'.',1)
END;

-- Worker mode changes were recorded only beside the workers. Copy them to the operators' log.
CREATE FUNCTION app.audit_waha_worker_mode()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app, pg_temp
AS $$
BEGIN
  INSERT INTO public.platform_operations_audit_events
    (operator_subject,action,target_type,target_id,safe_metadata,request_id,created_at)
  SELECT left(regexp_replace(NEW.actor_id,'[[:cntrl:]]','','g'),255),'platform.worker_mode_changed','waha_worker',
         left(regexp_replace(worker.worker_key,'[[:cntrl:]]','','g'),255),
         NEW.safe_metadata||jsonb_build_object('reason',NEW.reason),'waha-worker-event:'||NEW.id::text,NEW.created_at
    FROM public.waha_workers worker WHERE worker.id=NEW.waha_worker_id;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.audit_waha_worker_mode() FROM PUBLIC;

CREATE TRIGGER waha_worker_mode_audit
AFTER INSERT ON public.waha_worker_events
FOR EACH ROW WHEN (NEW.action='worker.mode_changed' AND NEW.actor_type='PLATFORM_OPERATOR')
EXECUTE FUNCTION app.audit_waha_worker_mode();

INSERT INTO public.platform_operations_audit_events
  (operator_subject,action,target_type,target_id,safe_metadata,request_id,created_at)
SELECT left(regexp_replace(event.actor_id,'[[:cntrl:]]','','g'),255),'platform.worker_mode_changed','waha_worker',
       left(regexp_replace(worker.worker_key,'[[:cntrl:]]','','g'),255),
       event.safe_metadata||jsonb_build_object('reason',event.reason),'waha-worker-event:'||event.id::text,event.created_at
  FROM public.waha_worker_events event JOIN public.waha_workers worker ON worker.id=event.waha_worker_id
 WHERE event.action='worker.mode_changed' AND event.actor_type='PLATFORM_OPERATOR';

-- Everything platform operators did: their own log, plus the actions that were recorded only in the
-- affected organization's log. No other organization activity is returned.
CREATE FUNCTION app.operator_platform_audit(
  actor_subject text,
  audit_request_id text,
  tenant_filter uuid,
  operator_filter text,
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
     OR (cursor_time IS NULL)<>(cursor_id IS NULL) OR from_value>=to_value THEN
    RAISE EXCEPTION 'invalid platform audit request' USING ERRCODE='22023';
  END IF;

  WITH own AS (
    SELECT event.id,event.created_at,event.operator_subject,event.action,event.target_type,event.target_id,
           event.safe_metadata AS details,event.request_id,
           COALESCE(event.safe_metadata->>'tenantId',event.safe_metadata->>'tenant_id',
             CASE WHEN event.target_type IN ('tenant','workspace') THEN event.target_id END) AS tenant_text
      FROM public.platform_operations_audit_events event
     WHERE (cursor_id IS NULL OR (event.created_at,event.id)<(cursor_time,cursor_id))
       AND (from_value IS NULL OR event.created_at>=from_value)
       AND (to_value IS NULL OR event.created_at<to_value)
       AND (operator_filter IS NULL OR event.operator_subject=operator_filter)
       AND (tenant_filter IS NULL OR tenant_filter::text=COALESCE(event.safe_metadata->>'tenantId',
         event.safe_metadata->>'tenant_id',CASE WHEN event.target_type IN ('tenant','workspace') THEN event.target_id END))
       AND (include_reads OR event.action!~'(_inspected|[.](viewed|read|list|listed|receipts|inspected))$')
     ORDER BY event.created_at DESC,event.id DESC LIMIT result_limit+1
  ), organization AS (
    SELECT event.id,event.created_at,event.actor_id,event.action,event.target_type,event.target_id,
           event.new_value AS details,event.request_id,event.tenant_id::text
      FROM public.audit_events event
     WHERE event.actor_type='PLATFORM_OPERATOR'
       AND (cursor_id IS NULL OR (event.created_at,event.id)<(cursor_time,cursor_id))
       AND (from_value IS NULL OR event.created_at>=from_value)
       AND (to_value IS NULL OR event.created_at<to_value)
       AND (operator_filter IS NULL OR event.actor_id=operator_filter)
       AND (tenant_filter IS NULL OR event.tenant_id=tenant_filter)
       AND (include_reads OR event.action!~'(_inspected|[.](viewed|read|list|listed|receipts|inspected))$')
       -- One change may be recorded in both logs under the same request; list it once.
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
      'is_self',visible.operator_subject=actor_subject,
      'action',visible.action,'target_type',visible.target_type,'target_id',visible.target_id,
      'tenant_id',tenant.id,'tenant_name',tenant.name,'details',visible.details,'request_id',visible.request_id
    ) ORDER BY visible.created_at DESC,visible.id DESC),'[]'::jsonb),
    'next_cursor',CASE WHEN (SELECT count(*) FROM merged)>result_limit THEN (
      SELECT jsonb_build_object('time',last.created_at,'id',last.id) FROM visible last
       ORDER BY last.created_at,last.id LIMIT 1) END
  ) INTO result_value
    FROM visible LEFT JOIN public.tenants tenant ON tenant.id::text=lower(visible.tenant_text);

  IF exporting OR cursor_id IS NULL THEN
    INSERT INTO public.platform_operations_audit_events
      (operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES (actor_subject,CASE WHEN exporting THEN 'platform.audit_exported' ELSE 'platform.audit_inspected' END,
      'platform_audit','all',jsonb_strip_nulls(jsonb_build_object(
        'tenant_id',tenant_filter,'operator_filter',operator_filter,'from',from_value,'to',to_value,
        'rows',jsonb_array_length(result_value->'items'))),audit_request_id);
  END IF;
  RETURN result_value;
END;
$$;

REVOKE ALL ON FUNCTION app.operator_platform_audit(
  text,text,uuid,text,boolean,timestamptz,timestamptz,timestamptz,uuid,integer,boolean
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.operator_platform_audit(
  text,text,uuid,text,boolean,timestamptz,timestamptz,timestamptz,uuid,integer,boolean
) TO wasalx_platform_operations_client;
