-- Keyset paging for the platform account-transition review list (#1056).
-- The one-argument list stays for API instances that predate this migration.
CREATE FUNCTION app.operator_meta_transition_list(tenant_value uuid,cursor_value uuid) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE result jsonb;boundary public.meta_account_transitions;page_size constant integer:=50;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.tenants WHERE id=tenant_value) THEN RAISE EXCEPTION 'Workspace is unavailable' USING ERRCODE='P0002';END IF;
 PERFORM set_config('app.tenant_id',tenant_value::text,true);
 IF cursor_value IS NOT NULL THEN
  SELECT * INTO boundary FROM public.meta_account_transitions
   WHERE tenant_id=tenant_value AND id=cursor_value AND transition_kind='CURRENCY';
  IF boundary.id IS NULL THEN RAISE EXCEPTION 'Transition cursor is unavailable' USING ERRCODE='P0002';END IF;
 END IF;
 WITH page AS (
  SELECT p.id,p.created_at,jsonb_build_object('id',p.id,'name',c.name,'revision',p.revision,'requestedMode',p.requested_mode,
   'sourceCurrency',preview.result#>>'{metaTransitionPreview,current,currency}','targetCurrency',p.target_currency,
   'phase',CASE WHEN p.state='CANCELLED' THEN 'CANCELLED' WHEN p.execution_state='UNPREPARED' THEN 'PREVIEW'
    WHEN p.execution_state='INITIATED' THEN 'IN_PROGRESS' ELSE p.execution_state END) AS value
  FROM public.meta_account_transitions p JOIN public.connections c ON c.tenant_id=p.tenant_id AND c.id=p.initiating_connection_id
  JOIN public.connection_operations preview ON preview.tenant_id=p.tenant_id AND preview.id=p.current_observation_operation_id
  WHERE p.tenant_id=tenant_value AND p.transition_kind='CURRENCY'
   AND (boundary.id IS NULL OR p.created_at<boundary.created_at OR (p.created_at=boundary.created_at AND p.id>boundary.id))
  ORDER BY p.created_at DESC,p.id LIMIT page_size+1
 ), shown AS (
  SELECT * FROM page ORDER BY created_at DESC,id LIMIT page_size
 )
 SELECT jsonb_build_object('tenantId',tenant_value,
  'plans',COALESCE((SELECT jsonb_agg(value ORDER BY created_at DESC,id) FROM shown),'[]'::jsonb),
  'nextCursor',CASE WHEN (SELECT count(*) FROM page)>page_size
   THEN (SELECT id FROM shown ORDER BY created_at,id DESC LIMIT 1) END) INTO result;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION app.operator_meta_transition_list(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.operator_meta_transition_list(uuid,uuid) TO wasalx_platform_operations_client;
