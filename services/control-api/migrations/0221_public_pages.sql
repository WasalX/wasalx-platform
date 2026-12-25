-- Public requests for a WasalX workspace. A request belongs to no tenant, so the table is reachable only
-- through these functions: the public API may add a request, and platform operators may work the queue.
CREATE TABLE public.access_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name text NOT NULL CHECK (length(full_name) BETWEEN 1 AND 120 AND full_name !~ '[[:cntrl:]]'),
  email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(email) AND email ~ '^[^[:space:]@]+@[^[:space:]@]+$'),
  organization text NOT NULL CHECK (length(organization) BETWEEN 1 AND 160 AND organization !~ '[[:cntrl:]]'),
  team_size text NOT NULL CHECK (team_size IN ('1-5','6-20','21-50','51+')),
  message text CHECK (length(message) BETWEEN 1 AND 2000),
  locale text NOT NULL CHECK (locale IN ('en','ar')),
  state text NOT NULL DEFAULT 'NEW' CHECK (state IN ('NEW','CONTACTED','ACCEPTED','DECLINED')),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_at timestamptz,
  CHECK ((state IN ('ACCEPTED','DECLINED')) = (closed_at IS NOT NULL))
);
-- One open request per address, so repeated submissions cannot fill the queue.
CREATE UNIQUE INDEX access_requests_open_email ON public.access_requests(email) WHERE closed_at IS NULL;
CREATE INDEX access_requests_queue ON public.access_requests(received_at DESC, id DESC);
CREATE INDEX access_requests_closed ON public.access_requests(closed_at) WHERE closed_at IS NOT NULL;
ALTER TABLE public.access_requests ENABLE ROW LEVEL SECURITY;

-- One budget for the whole form. It never stores a visitor's address or IP.
CREATE TABLE public.access_request_budget (
  singleton boolean PRIMARY KEY CHECK (singleton),
  minute bigint NOT NULL,
  used integer NOT NULL CHECK (used BETWEEN 0 AND 20)
);
INSERT INTO public.access_request_budget VALUES (true, 0, 0);
REVOKE ALL ON public.access_requests, public.access_request_budget
  FROM PUBLIC, wasalx_app, wasalx_connector_worker, wasalx_platform_operations_client;

-- Retention: 90 days after a request is closed, and 365 days for one that nobody closed.
CREATE FUNCTION app.purge_access_requests() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
  DELETE FROM public.access_requests WHERE id IN (
    SELECT id FROM public.access_requests
    WHERE closed_at < clock_timestamp() - interval '90 days' OR received_at < clock_timestamp() - interval '365 days'
    ORDER BY received_at LIMIT 500 FOR UPDATE SKIP LOCKED
  );
$$;

-- Returns nothing, so a caller cannot learn whether an address already has an open request.
CREATE FUNCTION app.submit_access_request(
  name_value text, email_value text, organization_value text, team_size_value text, message_value text, locale_value text
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
DECLARE budget public.access_request_budget%ROWTYPE; current_minute bigint;
BEGIN
  SELECT * INTO STRICT budget FROM public.access_request_budget WHERE singleton FOR UPDATE;
  current_minute := greatest(floor(extract(epoch FROM clock_timestamp()) / 60)::bigint, budget.minute);
  IF budget.minute = current_minute AND budget.used >= 20 THEN
    RAISE EXCEPTION 'Access request limit reached' USING ERRCODE = '54000';
  END IF;
  UPDATE public.access_request_budget
    SET used = CASE WHEN minute = current_minute THEN used + 1 ELSE 1 END, minute = current_minute WHERE singleton;
  PERFORM app.purge_access_requests();
  INSERT INTO public.access_requests(full_name, email, organization, team_size, message, locale)
  VALUES (name_value, email_value, organization_value, team_size_value, message_value, locale_value)
  ON CONFLICT (email) WHERE closed_at IS NULL DO NOTHING;
END;
$$;

CREATE FUNCTION app.operator_list_access_requests(
  actor_subject text, audit_request_id text, open_value boolean, cursor_time timestamptz, cursor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
DECLARE result jsonb;
BEGIN
  PERFORM app.purge_access_requests();
  WITH page AS (
    SELECT * FROM public.access_requests
    WHERE (closed_at IS NULL) = open_value
      AND (cursor_id IS NULL OR (received_at, id) < (cursor_time, cursor_id))
    ORDER BY received_at DESC, id DESC LIMIT 51
  ), visible AS (SELECT * FROM page ORDER BY received_at DESC, id DESC LIMIT 50)
  SELECT jsonb_build_object(
    'items', COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'id', id, 'full_name', full_name, 'email', email, 'organization', organization, 'team_size', team_size,
      'message', message, 'locale', locale, 'state', state, 'version', version,
      'received_at', received_at, 'closed_at', closed_at
    ) ORDER BY received_at DESC, id DESC) FROM visible), '[]'::jsonb),
    'next_cursor', CASE WHEN (SELECT count(*) FROM page) > 50 THEN (
      SELECT to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '_' || id
      FROM visible ORDER BY received_at, id LIMIT 1) END
  ) INTO result;
  INSERT INTO public.platform_operations_audit_events(operator_subject, action, target_type, target_id, safe_metadata, request_id)
  VALUES (actor_subject, 'access_request.list_viewed', 'access_request', 'all', jsonb_build_object('open', open_value), audit_request_id);
  RETURN result;
END;
$$;

CREATE FUNCTION app.operator_set_access_request_state(
  request_value uuid, expected_version bigint, state_value text, actor_subject text, audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
DECLARE current public.access_requests%ROWTYPE;
BEGIN
  SELECT * INTO current FROM public.access_requests WHERE id = request_value FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Access request is unavailable' USING ERRCODE = 'P0002'; END IF;
  -- A retry after a lost response finds its own result.
  IF current.state = state_value AND current.version = expected_version + 1 THEN
    RETURN jsonb_build_object('id', current.id, 'state', current.state, 'version', current.version);
  END IF;
  IF current.version <> expected_version OR current.closed_at IS NOT NULL OR current.state = state_value
    OR state_value NOT IN ('CONTACTED','ACCEPTED','DECLINED') THEN
    RAISE EXCEPTION 'Access request changed' USING ERRCODE = '40001';
  END IF;
  UPDATE public.access_requests SET state = state_value, version = version + 1,
    closed_at = CASE WHEN state_value IN ('ACCEPTED','DECLINED') THEN clock_timestamp() END
    WHERE id = request_value;
  INSERT INTO public.platform_operations_audit_events(operator_subject, action, target_type, target_id, safe_metadata, request_id)
  VALUES (actor_subject, 'access_request.state_changed', 'access_request', request_value::text,
    jsonb_build_object('from', current.state, 'to', state_value, 'version', expected_version + 1), audit_request_id);
  RETURN jsonb_build_object('id', request_value, 'state', state_value, 'version', expected_version + 1);
END;
$$;

CREATE FUNCTION app.operator_delete_access_request(request_value uuid, actor_subject text, audit_request_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
BEGIN
  DELETE FROM public.access_requests WHERE id = request_value;
  IF FOUND THEN
    INSERT INTO public.platform_operations_audit_events(operator_subject, action, target_type, target_id, safe_metadata, request_id)
    VALUES (actor_subject, 'access_request.deleted', 'access_request', request_value::text, '{}'::jsonb, audit_request_id);
  END IF;
  RETURN jsonb_build_object('id', request_value, 'deleted', true);
END;
$$;

-- One coarse word for the public status page: no worker names, counts or tenants.
-- 'unused' means this installation runs no group messaging, so the page leaves the service out.
CREATE FUNCTION app.public_messaging_state() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
  SELECT CASE WHEN count(*) = 0 THEN 'unused' WHEN count(*) = count(*) FILTER (WHERE healthy) THEN 'operational'
    WHEN count(*) FILTER (WHERE healthy) = 0 THEN 'outage' ELSE 'degraded' END
  FROM (
    SELECT health_state = 'HEALTHY' AND last_heartbeat_at IS NOT NULL
      AND last_heartbeat_at >= now() - make_interval(secs => heartbeat_ttl_seconds) AS healthy
    FROM public.waha_workers WHERE lifecycle_state = 'ACTIVE'
  ) workers;
$$;

REVOKE ALL ON FUNCTION app.purge_access_requests(), app.submit_access_request(text,text,text,text,text,text),
  app.operator_list_access_requests(text,text,boolean,timestamptz,uuid),
  app.operator_set_access_request_state(uuid,bigint,text,text,text),
  app.operator_delete_access_request(uuid,text,text), app.public_messaging_state()
  FROM PUBLIC, wasalx_app, wasalx_connector_worker, wasalx_platform_operations_client;
GRANT EXECUTE ON FUNCTION app.submit_access_request(text,text,text,text,text,text), app.purge_access_requests(),
  app.public_messaging_state() TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.operator_list_access_requests(text,text,boolean,timestamptz,uuid),
  app.operator_set_access_request_state(uuid,bigint,text,text,text),
  app.operator_delete_access_request(uuid,text,text) TO wasalx_platform_operations_client;

-- Terms, privacy policy and company details for the public pages. Every save adds a version and none is changed.
-- They describe the whole installation, so they belong to no tenant. Until a first save the portal shows its own default.
CREATE TABLE public.public_site_versions (
  kind text NOT NULL CHECK (kind IN ('company','terms','privacy')),
  version integer NOT NULL CHECK (version > 0),
  content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object' AND octet_length(content::text) <= 131072),
  effective_from date,
  created_by text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 255),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (kind, version),
  CHECK ((kind = 'company') = (effective_from IS NULL))
);
ALTER TABLE public.public_site_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.public_site_versions
  FROM PUBLIC, wasalx_app, wasalx_connector_worker, wasalx_platform_operations_client;

-- The newest version whose date has come, by UTC date. A later save replaces a scheduled version that has not started.
CREATE FUNCTION app.public_site() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
  SELECT COALESCE(jsonb_object_agg(kind, jsonb_build_object(
    'version', version, 'content', content, 'effectiveFrom', effective_from)), '{}'::jsonb)
  FROM (
    SELECT DISTINCT ON (kind) kind, version, content, effective_from FROM public.public_site_versions
    WHERE effective_from IS NULL OR effective_from <= (now() AT TIME ZONE 'UTC')::date
    ORDER BY kind, version DESC
  ) live;
$$;

CREATE FUNCTION app.operator_public_site() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
  SELECT jsonb_build_object('live', app.public_site(), 'latest', COALESCE(jsonb_object_agg(kind, jsonb_build_object(
    'version', version, 'content', content, 'effectiveFrom', effective_from)), '{}'::jsonb))
  FROM (
    SELECT DISTINCT ON (kind) kind, version, content, effective_from FROM public.public_site_versions
    ORDER BY kind, version DESC
  ) latest;
$$;

CREATE FUNCTION app.operator_public_site_history(kind_value text, before_version integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
  WITH page AS (
    SELECT version, effective_from, created_at FROM public.public_site_versions
    WHERE kind = kind_value AND (before_version IS NULL OR version < before_version)
    ORDER BY version DESC LIMIT 21
  ), visible AS (SELECT * FROM page ORDER BY version DESC LIMIT 20)
  SELECT jsonb_build_object(
    'items', COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'version', version, 'effectiveFrom', effective_from, 'savedAt', created_at) ORDER BY version DESC) FROM visible), '[]'::jsonb),
    'nextCursor', CASE WHEN (SELECT count(*) FROM page) > 20 THEN (SELECT min(version) FROM visible) END);
$$;

CREATE FUNCTION app.operator_public_site_version(kind_value text, version_value integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
DECLARE result jsonb;
BEGIN
  SELECT jsonb_build_object('version', version, 'content', content, 'effectiveFrom', effective_from) INTO result
    FROM public.public_site_versions WHERE kind = kind_value AND version = version_value;
  IF result IS NULL THEN RAISE EXCEPTION 'Public text version is unavailable' USING ERRCODE = 'P0002'; END IF;
  RETURN result;
END;
$$;

CREATE FUNCTION app.operator_save_public_site(
  kind_value text, expected_version integer, content_value jsonb, effective_value date, actor_subject text, audit_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, app, pg_temp SET row_security = off AS $$
DECLARE latest public.public_site_versions%ROWTYPE; next_version integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('public_site:' || kind_value, 0));
  SELECT * INTO latest FROM public.public_site_versions WHERE kind = kind_value ORDER BY version DESC LIMIT 1;
  -- A retry after a lost response finds its own result.
  IF latest.version = expected_version + 1 AND latest.content = content_value
    AND latest.effective_from IS NOT DISTINCT FROM effective_value AND latest.created_by = actor_subject THEN
    RETURN jsonb_build_object('version', latest.version);
  END IF;
  IF COALESCE(latest.version, 0) <> expected_version THEN
    RAISE EXCEPTION 'Public text changed' USING ERRCODE = '40001';
  END IF;
  IF effective_value < (now() AT TIME ZONE 'UTC')::date THEN
    RAISE EXCEPTION 'Effective date has passed' USING ERRCODE = '22008';
  END IF;
  next_version := expected_version + 1;
  INSERT INTO public.public_site_versions(kind, version, content, effective_from, created_by)
  VALUES (kind_value, next_version, content_value, effective_value, actor_subject);
  INSERT INTO public.platform_operations_audit_events(operator_subject, action, target_type, target_id, safe_metadata, request_id)
  VALUES (actor_subject, 'public_site.version_saved', 'public_site', kind_value,
    jsonb_strip_nulls(jsonb_build_object('version', next_version, 'effective_from', effective_value)), audit_request_id);
  RETURN jsonb_build_object('version', next_version);
END;
$$;

REVOKE ALL ON FUNCTION app.public_site(), app.operator_public_site(), app.operator_public_site_history(text,integer),
  app.operator_public_site_version(text,integer), app.operator_save_public_site(text,integer,jsonb,date,text,text)
  FROM PUBLIC, wasalx_app, wasalx_connector_worker, wasalx_platform_operations_client;
GRANT EXECUTE ON FUNCTION app.public_site() TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.operator_public_site(), app.operator_public_site_history(text,integer),
  app.operator_public_site_version(text,integer), app.operator_save_public_site(text,integer,jsonb,date,text,text)
  TO wasalx_platform_operations_client;
