-- A cleared override keeps its version for the next edit. Only the
-- unfiltered list should exclude workspaces following the default.
CREATE OR REPLACE FUNCTION app.operator_list_feature_workspaces(
  feature_value text,query_value text,cursor_value uuid,limit_value integer,actor_subject text,audit_request_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result jsonb;
BEGIN
  IF limit_value IS NULL OR limit_value NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'invalid workspace list' USING ERRCODE='22023'; END IF;
  WITH page AS (
    SELECT tenant.id,tenant.name,override.enabled,COALESCE(override.version,0) AS version
      FROM public.tenants tenant LEFT JOIN public.tenant_feature_overrides override
        ON override.tenant_id=tenant.id AND override.feature_key=feature_value
     WHERE (cursor_value IS NULL OR tenant.id>cursor_value)
       AND CASE WHEN query_value IS NULL THEN override.enabled IS NOT NULL
           ELSE strpos(lower(tenant.name),lower(query_value))>0 OR strpos(lower(tenant.slug),lower(query_value))>0 END
     ORDER BY tenant.id LIMIT limit_value+1
  ),shown AS (SELECT * FROM page ORDER BY id LIMIT limit_value)
  SELECT jsonb_build_object(
    'items',COALESCE((SELECT jsonb_agg(jsonb_build_object('tenantId',id,'name',name,'override',enabled,'version',version) ORDER BY id) FROM shown),'[]'::jsonb),
    'nextCursor',CASE WHEN (SELECT count(*) FROM page)>limit_value THEN (SELECT id FROM shown ORDER BY id DESC LIMIT 1) END)
    INTO result;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES(actor_subject,'platform.feature_workspaces_inspected','tenant_collection','all',jsonb_build_object('feature',feature_value,'has_query',query_value IS NOT NULL,'limit',limit_value),audit_request_id);
  RETURN result;
END $$;
