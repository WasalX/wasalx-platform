-- Product releases: what changed in each version. One row is the only source
-- for the operator console and for every workspace. It holds no tenant data.
CREATE TABLE public.platform_releases (
  id uuid PRIMARY KEY,
  major integer NOT NULL CHECK (major BETWEEN 0 AND 9999),
  minor integer NOT NULL CHECK (minor BETWEEN 0 AND 9999),
  patch integer NOT NULL CHECK (patch BETWEEN 0 AND 9999),
  released_on date NOT NULL,
  title_en text NOT NULL CHECK (length(title_en) BETWEEN 1 AND 160 AND title_en !~ '[[:cntrl:]]'),
  title_ar text NOT NULL CHECK (length(title_ar) BETWEEN 1 AND 160 AND title_ar !~ '[[:cntrl:]]'),
  notes jsonb NOT NULL CHECK (jsonb_typeof(notes)='array' AND octet_length(notes::text)<=131072),
  state text NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT','PUBLISHED')),
  published_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (major,minor,patch),
  CHECK (state='DRAFT' OR (published_at IS NOT NULL AND jsonb_array_length(notes)>0))
);

-- Workspaces read published rows only; drafts stay with the operators. The policy
-- names no role, so a backup also restores where the runtime roles do not exist.
ALTER TABLE public.platform_releases ENABLE ROW LEVEL SECURITY;
CREATE POLICY published_releases ON public.platform_releases FOR SELECT
  USING (state='PUBLISHED');
REVOKE ALL ON public.platform_releases FROM PUBLIC;
GRANT SELECT ON public.platform_releases TO wasalx_app;

CREATE FUNCTION app.platform_release_json(row_value public.platform_releases) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT jsonb_build_object('id',row_value.id,
    'number',row_value.major||'.'||row_value.minor||'.'||row_value.patch,
    'releasedOn',to_char(row_value.released_on,'YYYY-MM-DD'),
    'title',jsonb_build_object('en',row_value.title_en,'ar',row_value.title_ar),
    'notes',row_value.notes,'state',row_value.state,'version',row_value.version,
    'updatedAt',row_value.updated_at)
$$;

CREATE FUNCTION app.operator_list_releases(cursor_value uuid,limit_value integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE boundary public.platform_releases;result jsonb;
BEGIN
  IF limit_value IS NULL OR limit_value NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid release list' USING ERRCODE='22023';
  END IF;
  IF cursor_value IS NOT NULL THEN
    SELECT * INTO boundary FROM public.platform_releases WHERE id=cursor_value;
    IF boundary.id IS NULL THEN RAISE EXCEPTION 'release cursor is unavailable' USING ERRCODE='P0002'; END IF;
  END IF;
  WITH page AS (
    SELECT release FROM public.platform_releases release
     WHERE cursor_value IS NULL
        OR (release.major,release.minor,release.patch)<(boundary.major,boundary.minor,boundary.patch)
     ORDER BY release.major DESC,release.minor DESC,release.patch DESC LIMIT limit_value+1
  ), shown AS (
    SELECT release FROM page
     ORDER BY (release).major DESC,(release).minor DESC,(release).patch DESC LIMIT limit_value
  )
  SELECT jsonb_build_object(
    'items',COALESCE((SELECT jsonb_agg(app.platform_release_json(release)
      ORDER BY (release).major DESC,(release).minor DESC,(release).patch DESC) FROM shown),'[]'::jsonb),
    'nextCursor',CASE WHEN (SELECT count(*) FROM page)>limit_value THEN
      (SELECT (release).id FROM shown ORDER BY (release).major,(release).minor,(release).patch LIMIT 1) END)
  INTO result;
  RETURN result;
END $$;

-- The caller picks the id, so a create that is sent again returns the same row.
CREATE FUNCTION app.operator_save_release(
  id_value uuid,expected_version bigint,major_value integer,minor_value integer,patch_value integer,
  released_value date,title_en_value text,title_ar_value text,notes_value jsonb,
  actor_subject text,audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE current_row public.platform_releases;saved public.platform_releases;
BEGIN
  SELECT * INTO current_row FROM public.platform_releases WHERE id=id_value FOR UPDATE;
  -- The same content again changes nothing: a repeated request after a lost answer.
  IF current_row.id IS NOT NULL
     AND current_row.version=COALESCE(expected_version,0)+1
     AND (current_row.major,current_row.minor,current_row.patch,current_row.released_on,
          current_row.title_en,current_row.title_ar,current_row.notes)
       =(major_value,minor_value,patch_value,released_value,title_en_value,title_ar_value,notes_value) THEN
    RETURN app.platform_release_json(current_row);
  END IF;
  IF (current_row.id IS NULL)<>(expected_version IS NULL)
     OR current_row.version<>expected_version THEN
    RAISE EXCEPTION 'release version conflict' USING ERRCODE='40001';
  END IF;
  IF current_row.id IS NULL THEN
    INSERT INTO public.platform_releases(id,major,minor,patch,released_on,title_en,title_ar,notes)
    VALUES(id_value,major_value,minor_value,patch_value,released_value,title_en_value,title_ar_value,notes_value)
    RETURNING * INTO saved;
  ELSE
    UPDATE public.platform_releases SET major=major_value,minor=minor_value,patch=patch_value,
      released_on=released_value,title_en=title_en_value,title_ar=title_ar_value,notes=notes_value,
      version=platform_releases.version+1,updated_at=now()
     WHERE id=id_value RETURNING * INTO saved;
  END IF;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,CASE WHEN current_row.id IS NULL THEN 'release.created' ELSE 'release.updated' END,
    'release',id_value::text,jsonb_build_object('number',major_value||'.'||minor_value||'.'||patch_value,
      'state',saved.state,'version',saved.version),audit_request_id);
  RETURN app.platform_release_json(saved);
END $$;

CREATE FUNCTION app.operator_set_release_state(
  id_value uuid,expected_version bigint,state_value text,actor_subject text,audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE saved public.platform_releases;
BEGIN
  IF state_value IS NULL OR state_value NOT IN ('DRAFT','PUBLISHED') THEN
    RAISE EXCEPTION 'invalid release state' USING ERRCODE='22023';
  END IF;
  SELECT * INTO saved FROM public.platform_releases WHERE id=id_value FOR UPDATE;
  IF saved.id IS NULL THEN RAISE EXCEPTION 'release not found' USING ERRCODE='P0002'; END IF;
  IF saved.state=state_value AND saved.version=expected_version+1 THEN RETURN app.platform_release_json(saved); END IF;
  IF saved.version IS DISTINCT FROM expected_version OR saved.state=state_value THEN
    RAISE EXCEPTION 'release version conflict' USING ERRCODE='40001';
  END IF;
  IF state_value='PUBLISHED' AND jsonb_array_length(saved.notes)=0 THEN
    RAISE EXCEPTION 'a published release needs a note' USING ERRCODE='22023';
  END IF;
  UPDATE public.platform_releases SET state=state_value,version=platform_releases.version+1,updated_at=now(),
    published_at=CASE WHEN state_value='PUBLISHED' THEN COALESCE(published_at,now()) ELSE published_at END
   WHERE id=id_value RETURNING * INTO saved;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,CASE state_value WHEN 'PUBLISHED' THEN 'release.published' ELSE 'release.unpublished' END,
    'release',id_value::text,jsonb_build_object('number',saved.major||'.'||saved.minor||'.'||saved.patch,
      'version',saved.version),audit_request_id);
  RETURN app.platform_release_json(saved);
END $$;

CREATE FUNCTION app.operator_delete_release(
  id_value uuid,expected_version bigint,actor_subject text,audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE removed public.platform_releases;
BEGIN
  SELECT * INTO removed FROM public.platform_releases WHERE id=id_value FOR UPDATE;
  IF removed.id IS NULL THEN RAISE EXCEPTION 'release not found' USING ERRCODE='P0002'; END IF;
  IF removed.version IS DISTINCT FROM expected_version OR removed.state<>'DRAFT' THEN
    RAISE EXCEPTION 'release version conflict' USING ERRCODE='40001';
  END IF;
  DELETE FROM public.platform_releases WHERE id=id_value;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES(actor_subject,'release.deleted','release',id_value::text,
    jsonb_build_object('number',removed.major||'.'||removed.minor||'.'||removed.patch),audit_request_id);
  RETURN jsonb_build_object('id',id_value,'deleted',true);
END $$;

-- Every workspace shares one WasalX installation; its help desk and add-on are
-- installed per workspace, so these are the versions that can differ.
CREATE FUNCTION app.operator_list_workspace_versions(cursor_value uuid,limit_value integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=off AS $$
DECLARE result jsonb;
BEGIN
  IF limit_value IS NULL OR limit_value NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid workspace list' USING ERRCODE='22023';
  END IF;
  WITH page AS (
    SELECT tenant.id,tenant.name,instance.version AS help_desk,
           operation.step_results#>>'{package,package_version}' AS add_on
      FROM public.tenants tenant
      LEFT JOIN public.zammad_instances instance ON instance.tenant_id=tenant.id
      LEFT JOIN public.provisioning_operations operation ON operation.tenant_id=tenant.id
     WHERE cursor_value IS NULL OR tenant.id>cursor_value
     ORDER BY tenant.id LIMIT limit_value+1
  ), shown AS (SELECT * FROM page ORDER BY id LIMIT limit_value)
  SELECT jsonb_build_object(
    'items',COALESCE((SELECT jsonb_agg(jsonb_build_object('tenantId',id,'name',name,
      'helpDesk',help_desk,'addOn',add_on) ORDER BY id) FROM shown),'[]'::jsonb),
    'nextCursor',CASE WHEN (SELECT count(*) FROM page)>limit_value THEN (SELECT id FROM shown ORDER BY id DESC LIMIT 1) END)
  INTO result;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION app.platform_release_json(public.platform_releases),
  app.operator_list_releases(uuid,integer),
  app.operator_list_workspace_versions(uuid,integer),
  app.operator_save_release(uuid,bigint,integer,integer,integer,date,text,text,jsonb,text,text),
  app.operator_set_release_state(uuid,bigint,text,text,text),
  app.operator_delete_release(uuid,bigint,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.operator_list_releases(uuid,integer),
  app.operator_list_workspace_versions(uuid,integer),
  app.operator_save_release(uuid,bigint,integer,integer,integer,date,text,text,jsonb,text,text),
  app.operator_set_release_state(uuid,bigint,text,text,text),
  app.operator_delete_release(uuid,bigint,text,text) TO wasalx_platform_operations_client;
