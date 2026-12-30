BEGIN;

-- Platform-authored status is deliberately separate from tenant notifications. The
-- portal can read the active public projection without exposing operator drafts.
CREATE TABLE public.platform_status_components (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  component_key text NOT NULL UNIQUE CHECK (component_key ~ '^[a-z][a-z0-9_-]{1,63}$'),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  name_en text NOT NULL CHECK (length(name_en) BETWEEN 1 AND 120 AND name_en !~ '[[:cntrl:]]'),
  name_ar text NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 120 AND name_ar !~ '[[:cntrl:]]'),
  description_en text NOT NULL CHECK (length(description_en) BETWEEN 1 AND 400 AND description_en !~ '[[:cntrl:]]'),
  description_ar text NOT NULL CHECK (length(description_ar) BETWEEN 1 AND 400 AND description_ar !~ '[[:cntrl:]]'),
  state text NOT NULL CHECK (state IN ('OPERATIONAL','DEGRADED','OUTAGE','MAINTENANCE')),
  position integer NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 999),
  updated_by text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 255),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.platform_status_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  component_key text REFERENCES public.platform_status_components(component_key) ON DELETE SET NULL,
  state text NOT NULL CHECK (state IN ('INVESTIGATING','IDENTIFIED','MONITORING','RESOLVED')),
  title_en text NOT NULL CHECK (length(title_en) BETWEEN 1 AND 160 AND title_en !~ '[[:cntrl:]]'),
  title_ar text NOT NULL CHECK (length(title_ar) BETWEEN 1 AND 160 AND title_ar !~ '[[:cntrl:]]'),
  body_en text NOT NULL CHECK (length(body_en) BETWEEN 1 AND 2000 AND body_en !~ '[[:cntrl:]]'),
  body_ar text NOT NULL CHECK (length(body_ar) BETWEEN 1 AND 2000 AND body_ar !~ '[[:cntrl:]]'),
  started_at timestamptz NOT NULL, resolved_at timestamptz,
  updated_by text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 255), updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((state='RESOLVED')=(resolved_at IS NOT NULL))
);
CREATE INDEX platform_status_incidents_active_idx ON public.platform_status_incidents (started_at DESC,id DESC) WHERE state<>'RESOLVED';
CREATE TABLE public.platform_maintenance_windows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  title_en text NOT NULL CHECK (length(title_en) BETWEEN 1 AND 160 AND title_en !~ '[[:cntrl:]]'),
  title_ar text NOT NULL CHECK (length(title_ar) BETWEEN 1 AND 160 AND title_ar !~ '[[:cntrl:]]'),
  body_en text NOT NULL CHECK (length(body_en) BETWEEN 1 AND 2000 AND body_en !~ '[[:cntrl:]]'),
  body_ar text NOT NULL CHECK (length(body_ar) BETWEEN 1 AND 2000 AND body_ar !~ '[[:cntrl:]]'),
  starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL, time_zone text NOT NULL,
  updated_by text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 255), updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at>starts_at), CHECK (length(time_zone) BETWEEN 1 AND 64 AND time_zone ~ '^[A-Za-z0-9_+/-]+$')
);
CREATE INDEX platform_maintenance_active_idx ON public.platform_maintenance_windows (starts_at,ends_at,id);
CREATE TABLE public.platform_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  scope text NOT NULL CHECK (scope IN ('GLOBAL','TENANT')),
  tenant_id uuid REFERENCES public.tenants(id) ON DELETE CASCADE,
  title_en text NOT NULL CHECK (length(title_en) BETWEEN 1 AND 160 AND title_en !~ '[[:cntrl:]]'),
  title_ar text NOT NULL CHECK (length(title_ar) BETWEEN 1 AND 160 AND title_ar !~ '[[:cntrl:]]'),
  body_en text NOT NULL CHECK (length(body_en) BETWEEN 1 AND 2000 AND body_en !~ '[[:cntrl:]]'),
  body_ar text NOT NULL CHECK (length(body_ar) BETWEEN 1 AND 2000 AND body_ar !~ '[[:cntrl:]]'),
  starts_at timestamptz NOT NULL, ends_at timestamptz, auto_clear_at timestamptz,
  acknowledgement_required boolean NOT NULL DEFAULT false,
  updated_by text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 255), updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope='TENANT')=(tenant_id IS NOT NULL)), CHECK (ends_at IS NULL OR ends_at>starts_at),
  CHECK (auto_clear_at IS NULL OR auto_clear_at>=starts_at)
);
CREATE INDEX platform_notices_target_idx ON public.platform_notices (tenant_id,starts_at DESC,id DESC);
CREATE TABLE public.platform_notice_acknowledgements (
  notice_id uuid NOT NULL REFERENCES public.platform_notices(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  acknowledged_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (notice_id,tenant_id,user_id),
  FOREIGN KEY (tenant_id,user_id) REFERENCES public.tenant_memberships(tenant_id,user_id) ON DELETE CASCADE
);
ALTER TABLE public.platform_notice_acknowledgements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_notice_acknowledgements FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_notice_ack_tenant ON public.platform_notice_acknowledgements
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.platform_status_components,public.platform_status_incidents,public.platform_maintenance_windows,public.platform_notices,public.platform_notice_acknowledgements FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT SELECT,INSERT ON public.platform_notice_acknowledgements TO wasalx_app;

CREATE FUNCTION app.public_status_overview() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT jsonb_build_object(
    'components',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'key',component_key,'version',version,'name',jsonb_build_object('en',name_en,'ar',name_ar),'description',jsonb_build_object('en',description_en,'ar',description_ar),'state',state,'position',position,'updatedAt',updated_at) ORDER BY position,id) FROM platform_status_components),'[]'::jsonb),
    'incidents',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'version',version,'componentKey',component_key,'state',state,'title',jsonb_build_object('en',title_en,'ar',title_ar),'body',jsonb_build_object('en',body_en,'ar',body_ar),'startedAt',started_at,'resolvedAt',resolved_at,'updatedAt',updated_at) ORDER BY started_at DESC,id DESC) FROM platform_status_incidents WHERE state<>'RESOLVED' AND started_at<=now()),'[]'::jsonb),
    'maintenance',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'version',version,'title',jsonb_build_object('en',title_en,'ar',title_ar),'body',jsonb_build_object('en',body_en,'ar',body_ar),'startsAt',starts_at,'endsAt',ends_at,'timeZone',time_zone,'updatedAt',updated_at) ORDER BY starts_at,id) FROM platform_maintenance_windows WHERE ends_at>=now()),'[]'::jsonb),
    'notices',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'version',version,'scope',scope,'tenantId',tenant_id,'title',jsonb_build_object('en',title_en,'ar',title_ar),'body',jsonb_build_object('en',body_en,'ar',body_ar),'startsAt',starts_at,'endsAt',ends_at,'autoClearAt',auto_clear_at,'acknowledgementRequired',acknowledgement_required,'acknowledgedAt',NULL) ORDER BY starts_at DESC,id DESC) FROM platform_notices WHERE scope='GLOBAL' AND starts_at<=now() AND (ends_at IS NULL OR ends_at>now())),'[]'::jsonb)
  )
$$;

CREATE FUNCTION app.tenant_status_notices(user_value uuid, cursor_value uuid, limit_value integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE result jsonb; tenant_value uuid:=app.current_tenant_id();
BEGIN
  IF limit_value IS NULL OR limit_value NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'invalid status notice list' USING ERRCODE='22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM tenant_memberships WHERE tenant_id=tenant_value AND user_id=user_value AND state='ACTIVE') THEN
    RAISE EXCEPTION 'status notice user is not a workspace member' USING ERRCODE='42501';
  END IF;
  WITH rows AS (
    SELECT notice.*,ack.acknowledged_at FROM platform_notices notice
    LEFT JOIN platform_notice_acknowledgements ack ON ack.notice_id=notice.id AND ack.tenant_id=tenant_value AND ack.user_id=user_value
    WHERE (notice.scope='GLOBAL' OR notice.tenant_id=tenant_value) AND notice.starts_at<=now()
      AND (notice.ends_at IS NULL OR notice.ends_at>now()) AND (notice.auto_clear_at IS NULL OR notice.auto_clear_at>now())
      AND (cursor_value IS NULL OR (notice.starts_at,notice.id)<(SELECT starts_at,id FROM platform_notices WHERE id=cursor_value))
    ORDER BY notice.starts_at DESC,notice.id DESC LIMIT limit_value+1
  ), shown AS (SELECT * FROM rows ORDER BY starts_at DESC,id DESC LIMIT limit_value)
  SELECT jsonb_build_object('items',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'version',version,'scope',scope,'tenantId',tenant_id,'title',jsonb_build_object('en',title_en,'ar',title_ar),'body',jsonb_build_object('en',body_en,'ar',body_ar),'startsAt',starts_at,'endsAt',ends_at,'autoClearAt',auto_clear_at,'acknowledgementRequired',acknowledgement_required,'acknowledgedAt',acknowledged_at) ORDER BY starts_at DESC,id DESC) FROM shown),'[]'::jsonb),'nextCursor',CASE WHEN (SELECT count(*) FROM rows)>limit_value THEN (SELECT id FROM shown ORDER BY starts_at,id LIMIT 1) ELSE NULL END) INTO result;
  RETURN result;
END $$;

CREATE FUNCTION app.acknowledge_status_notice(notice_value uuid,user_value uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE tenant_value uuid:=app.current_tenant_id(); saved timestamptz;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tenant_memberships WHERE tenant_id=tenant_value AND user_id=user_value AND state='ACTIVE') THEN RAISE EXCEPTION 'status notice user is not a workspace member' USING ERRCODE='42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM platform_notices WHERE id=notice_value AND acknowledgement_required AND (scope='GLOBAL' OR tenant_id=tenant_value)) THEN RAISE EXCEPTION 'status notice is unavailable' USING ERRCODE='P0002'; END IF;
  INSERT INTO platform_notice_acknowledgements(notice_id,tenant_id,user_id) VALUES(notice_value,tenant_value,user_value)
  ON CONFLICT(notice_id,tenant_id,user_id) DO UPDATE SET acknowledged_at=EXCLUDED.acknowledged_at RETURNING acknowledged_at INTO saved;
  INSERT INTO audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,new_value,request_id)
    VALUES(tenant_value,'USER',user_value::text,'platform_notice.acknowledged','platform_notice',notice_value::text,jsonb_build_object('acknowledgedAt',saved), 'status-notice');
  RETURN jsonb_build_object('id',notice_value,'acknowledgedAt',saved);
END $$;

-- One JSON mutation endpoint keeps operator UI additions small while every write
-- still gets optimistic concurrency and an immutable platform audit event.
CREATE FUNCTION app.operator_save_status_record(kind_value text,id_value uuid,expected_version bigint,payload jsonb,actor_value text,request_value text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE next_version bigint; result jsonb;
BEGIN
  IF kind_value NOT IN ('component','incident','maintenance','notice') OR jsonb_typeof(payload)<>'object' THEN RAISE EXCEPTION 'status record is invalid' USING ERRCODE='22023'; END IF;
  IF kind_value='component' THEN
    INSERT INTO platform_status_components(id,component_key,name_en,name_ar,description_en,description_ar,state,position,updated_by)
      VALUES(id_value,payload->>'key',payload->>'nameEn',payload->>'nameAr',payload->>'descriptionEn',payload->>'descriptionAr',payload->>'state',COALESCE((payload->>'position')::int,0),actor_value)
      ON CONFLICT(id) DO UPDATE SET component_key=EXCLUDED.component_key,name_en=EXCLUDED.name_en,name_ar=EXCLUDED.name_ar,description_en=EXCLUDED.description_en,description_ar=EXCLUDED.description_ar,state=EXCLUDED.state,position=EXCLUDED.position,version=platform_status_components.version+1,updated_by=actor_value,updated_at=now() WHERE platform_status_components.version=expected_version
      RETURNING version INTO next_version;
    IF next_version IS NULL THEN RAISE EXCEPTION 'status component version conflict' USING ERRCODE='40001'; END IF;
    result:=jsonb_build_object('id',id_value,'kind',kind_value,'version',next_version);
  ELSIF kind_value='incident' THEN
    INSERT INTO platform_status_incidents(id,component_key,state,title_en,title_ar,body_en,body_ar,started_at,resolved_at,updated_by)
      VALUES(id_value,NULLIF(payload->>'componentKey',''),payload->>'state',payload->>'titleEn',payload->>'titleAr',payload->>'bodyEn',payload->>'bodyAr',(payload->>'startedAt')::timestamptz,NULLIF(payload->>'resolvedAt','')::timestamptz,actor_value)
      ON CONFLICT(id) DO UPDATE SET component_key=EXCLUDED.component_key,state=EXCLUDED.state,title_en=EXCLUDED.title_en,title_ar=EXCLUDED.title_ar,body_en=EXCLUDED.body_en,body_ar=EXCLUDED.body_ar,started_at=EXCLUDED.started_at,resolved_at=EXCLUDED.resolved_at,version=platform_status_incidents.version+1,updated_by=actor_value,updated_at=now() WHERE platform_status_incidents.version=expected_version
      RETURNING version INTO next_version;
    IF next_version IS NULL THEN RAISE EXCEPTION 'status incident version conflict' USING ERRCODE='40001'; END IF;
    result:=jsonb_build_object('id',id_value,'kind',kind_value,'version',next_version);
  ELSIF kind_value='maintenance' THEN
    IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name=payload->>'timeZone') THEN RAISE EXCEPTION 'maintenance time zone is invalid' USING ERRCODE='22023'; END IF;
    INSERT INTO platform_maintenance_windows(id,title_en,title_ar,body_en,body_ar,starts_at,ends_at,time_zone,updated_by)
      VALUES(id_value,payload->>'titleEn',payload->>'titleAr',payload->>'bodyEn',payload->>'bodyAr',(payload->>'startsAt')::timestamptz,(payload->>'endsAt')::timestamptz,payload->>'timeZone',actor_value)
      ON CONFLICT(id) DO UPDATE SET title_en=EXCLUDED.title_en,title_ar=EXCLUDED.title_ar,body_en=EXCLUDED.body_en,body_ar=EXCLUDED.body_ar,starts_at=EXCLUDED.starts_at,ends_at=EXCLUDED.ends_at,time_zone=EXCLUDED.time_zone,version=platform_maintenance_windows.version+1,updated_by=actor_value,updated_at=now() WHERE platform_maintenance_windows.version=expected_version
      RETURNING version INTO next_version;
    IF next_version IS NULL THEN RAISE EXCEPTION 'maintenance window version conflict' USING ERRCODE='40001'; END IF;
    result:=jsonb_build_object('id',id_value,'kind',kind_value,'version',next_version);
  ELSE
    INSERT INTO platform_notices(id,scope,tenant_id,title_en,title_ar,body_en,body_ar,starts_at,ends_at,auto_clear_at,acknowledgement_required,updated_by)
      VALUES(id_value,payload->>'scope',NULLIF(payload->>'tenantId','')::uuid,payload->>'titleEn',payload->>'titleAr',payload->>'bodyEn',payload->>'bodyAr',(payload->>'startsAt')::timestamptz,NULLIF(payload->>'endsAt','')::timestamptz,NULLIF(payload->>'autoClearAt','')::timestamptz,COALESCE((payload->>'acknowledgementRequired')::boolean,false),actor_value)
      ON CONFLICT(id) DO UPDATE SET scope=EXCLUDED.scope,tenant_id=EXCLUDED.tenant_id,title_en=EXCLUDED.title_en,title_ar=EXCLUDED.title_ar,body_en=EXCLUDED.body_en,body_ar=EXCLUDED.body_ar,starts_at=EXCLUDED.starts_at,ends_at=EXCLUDED.ends_at,auto_clear_at=EXCLUDED.auto_clear_at,acknowledgement_required=EXCLUDED.acknowledgement_required,version=platform_notices.version+1,updated_by=actor_value,updated_at=now() WHERE platform_notices.version=expected_version
      RETURNING version INTO next_version;
    IF next_version IS NULL THEN RAISE EXCEPTION 'status notice version conflict' USING ERRCODE='40001'; END IF;
    result:=jsonb_build_object('id',id_value,'kind',kind_value,'version',next_version);
  END IF;
  INSERT INTO platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES(actor_value,'status.'||kind_value||'.saved','platform_status',id_value::text,jsonb_build_object('version',next_version),request_value);
  RETURN result;
END $$;

CREATE FUNCTION app.operator_status_snapshot() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT jsonb_build_object(
    'components',COALESCE((SELECT jsonb_agg(to_jsonb(row) ORDER BY position,id) FROM (SELECT id,component_key AS key,version,name_en,name_ar,description_en,description_ar,state,position,updated_at FROM platform_status_components) row),'[]'::jsonb),
    'incidents',COALESCE((SELECT jsonb_agg(to_jsonb(row) ORDER BY started_at DESC,id) FROM (SELECT id,version,component_key,state,title_en,title_ar,body_en,body_ar,started_at,resolved_at,updated_at FROM platform_status_incidents) row),'[]'::jsonb),
    'maintenance',COALESCE((SELECT jsonb_agg(to_jsonb(row) ORDER BY starts_at DESC,id) FROM (SELECT id,version,title_en,title_ar,body_en,body_ar,starts_at,ends_at,time_zone,updated_at FROM platform_maintenance_windows) row),'[]'::jsonb),
    'notices',COALESCE((SELECT jsonb_agg(to_jsonb(row) ORDER BY starts_at DESC,id) FROM (SELECT id,version,scope,tenant_id,title_en,title_ar,body_en,body_ar,starts_at,ends_at,auto_clear_at,acknowledgement_required,updated_at FROM platform_notices) row),'[]'::jsonb)
  )
$$;

GRANT EXECUTE ON FUNCTION app.public_status_overview() TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.tenant_status_notices(uuid,uuid,integer),app.acknowledge_status_notice(uuid,uuid) TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.operator_save_status_record(text,uuid,bigint,jsonb,text,text) TO wasalx_platform_operations_client;
GRANT EXECUTE ON FUNCTION app.operator_status_snapshot() TO wasalx_platform_operations_client;

COMMIT;
