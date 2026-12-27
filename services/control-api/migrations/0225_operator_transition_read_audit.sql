-- Record operator reads of a workspace's account transitions, as the other
-- operator reads do. The unaudited signatures stay for API instances that
-- predate this migration.
CREATE FUNCTION app.operator_meta_transition_list(
  tenant_value uuid, cursor_value uuid, operator_value text, request_value text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE result jsonb;
BEGIN
  result := app.operator_meta_transition_list(tenant_value, cursor_value);
  INSERT INTO public.platform_operations_audit_events
    (operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES (operator_value,'platform.meta_transitions.listed','tenant',tenant_value::text,
    jsonb_build_object('tenantId',tenant_value),request_value);
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION app.operator_meta_transition_list(uuid,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.operator_meta_transition_list(uuid,uuid,text,text) TO wasalx_platform_operations_client;

CREATE FUNCTION app.operator_meta_transition_review(
  tenant_value uuid, plan_value uuid, operator_value text, key_value uuid, request_value text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE result jsonb;
BEGIN
  result := app.operator_meta_transition_review(tenant_value, plan_value, operator_value, key_value);
  INSERT INTO public.platform_operations_audit_events
    (operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES (operator_value,'platform.meta_transition.inspected','meta_account_transition',plan_value::text,
    jsonb_build_object('tenantId',tenant_value),request_value);
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION app.operator_meta_transition_review(uuid,uuid,text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.operator_meta_transition_review(uuid,uuid,text,uuid,text) TO wasalx_platform_operations_client;
