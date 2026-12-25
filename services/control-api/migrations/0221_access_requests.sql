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
