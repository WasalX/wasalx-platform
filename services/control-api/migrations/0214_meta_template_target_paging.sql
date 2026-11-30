CREATE FUNCTION app.meta_template_preparation_targets(connection_value uuid,actor_value uuid,app_value text,
 cursor_value uuid,page_limit_value integer) RETURNS jsonb
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE source_frame jsonb;targets jsonb;
BEGIN
 BEGIN
  PERFORM app.meta_transition_actor_current(actor_value);
  source_frame:=app.meta_template_account_frame(connection_value,actor_value,app_value);
  PERFORM app.assert_meta_account_unreserved((source_frame->>'accountId')::uuid);
 EXCEPTION WHEN SQLSTATE '55000' OR SQLSTATE '42501' OR SQLSTATE '55P03' THEN RETURN NULL;
 END;
 IF EXISTS(SELECT 1 FROM public.meta_account_transitions WHERE tenant_id=app.current_tenant_id()
  AND source_account_id=(source_frame->>'accountId')::uuid AND state<>'CANCELLED' AND execution_state<>'RECONCILED_PAUSED') THEN RETURN NULL;END IF;
 SELECT COALESCE(jsonb_agg(jsonb_build_object('id',t.id,'name',t.name) ORDER BY t.id),'[]'::jsonb) INTO targets FROM (
  SELECT DISTINCT c.id,c.name FROM public.meta_connection_account_bindings b
  JOIN public.meta_messaging_accounts a ON a.tenant_id=b.tenant_id AND a.id=b.account_id
  JOIN public.connections c ON c.tenant_id=b.tenant_id AND c.id=b.connection_id
  WHERE b.tenant_id=app.current_tenant_id() AND b.state='ACTIVE' AND b.app_id=app_value AND a.state<>'RETIRED'
   AND a.id<>(source_frame->>'accountId')::uuid AND a.observed_owner_business_id=source_frame->>'observedOwnerBusinessId'
   AND c.provider='META' AND c.state IN('PAUSED','WORKING') AND c.secret_reference=b.secret_reference
   AND NOT EXISTS(SELECT 1 FROM public.meta_account_transition_reservations r WHERE r.tenant_id=a.tenant_id AND r.account_id=a.id AND r.released_at IS NULL)
   AND (cursor_value IS NULL OR c.id>cursor_value)
  ORDER BY c.id LIMIT LEAST(GREATEST(page_limit_value,1),201)) t;
 RETURN jsonb_build_object('accountRevision',(source_frame->>'accountRevision')::bigint,
  'bindingRevision',(source_frame->>'bindingRevision')::bigint,'targets',targets);
END $$;
ALTER FUNCTION app.meta_template_preparation_targets(uuid,uuid,text,uuid,integer) OWNER TO wasalx_meta_transition_executor;
REVOKE ALL ON FUNCTION app.meta_template_preparation_targets(uuid,uuid,text,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.meta_template_preparation_targets(uuid,uuid,text,uuid,integer) TO wasalx_app;

CREATE OR REPLACE FUNCTION app.meta_template_preparation_targets(connection_value uuid,actor_value uuid,app_value text) RETURNS jsonb
 LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
 SELECT app.meta_template_preparation_targets(connection_value,actor_value,app_value,NULL::uuid,200)
$$;
