-- Operators sign in through the platform identity realm. What each one may do
-- is assigned here, from the console. An operator without a role can do nothing.

CREATE TABLE public.platform_operators (
  subject text PRIMARY KEY CHECK (
    length(subject) BETWEEN 1 AND 255 AND subject !~ '[[:cntrl:]]'
  ),
  -- Unknown only for an operator who has not signed in since roles were added.
  email text CHECK (length(email) BETWEEN 1 AND 320),
  display_name text CHECK (length(display_name) BETWEEN 1 AND 255),
  roles text[] NOT NULL DEFAULT '{}' CHECK (
    cardinality(roles) <= 16 AND array_position(roles,NULL) IS NULL
  ),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by text,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX platform_operators_page_idx
  ON public.platform_operators (COALESCE(lower(email),''),subject);
REVOKE ALL ON public.platform_operators FROM PUBLIC,wasalx_app,wasalx_provisioner;

-- Until now every operator could do everything. Those who already worked here
-- keep that work, so an upgrade locks nobody out. Giving roles and closing a
-- workspace are new, and stay with the owner.
INSERT INTO public.platform_operators (subject,roles,first_seen_at,last_seen_at)
SELECT operator_subject,ARRAY['workspace_manager','support','finance','reviewer'],min(created_at),max(created_at)
  FROM public.platform_operations_audit_events
 WHERE operator_subject NOT LIKE 'system:%'
 GROUP BY operator_subject;

-- Returns the roles of a verified operator and records their first sign-in.
-- While no owner exists, the operator named in the installation's settings
-- becomes the owner; nobody becomes one by signing in first.
CREATE FUNCTION app.resolve_platform_operator(
  actor_subject text,actor_email text,actor_name text,named_owner boolean,audit_request_id text
)
RETURNS text[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
DECLARE current_row public.platform_operators%ROWTYPE;
BEGIN
  SELECT * INTO current_row FROM public.platform_operators WHERE subject=actor_subject;
  IF current_row.subject IS NULL THEN
    INSERT INTO public.platform_operators (subject,email,display_name)
    VALUES (actor_subject,left(actor_email,320),left(actor_name,255))
    ON CONFLICT (subject) DO NOTHING;
    IF FOUND THEN
      INSERT INTO public.platform_operations_audit_events
        (operator_subject,action,target_type,target_id,request_id)
      VALUES (actor_subject,'platform.operator_registered','platform_operator',actor_subject,audit_request_id);
    END IF;
  ELSIF current_row.last_seen_at<now()-interval '5 minutes'
     OR current_row.email IS DISTINCT FROM left(actor_email,320)
     OR current_row.display_name IS DISTINCT FROM left(actor_name,255) THEN
    UPDATE public.platform_operators
       SET email=left(actor_email,320),display_name=left(actor_name,255),last_seen_at=now()
     WHERE subject=actor_subject;
  END IF;
  IF named_owner AND NOT EXISTS (SELECT 1 FROM public.platform_operators WHERE 'platform_owner'=ANY(roles)) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('platform-operators',0));
    IF NOT EXISTS (SELECT 1 FROM public.platform_operators WHERE 'platform_owner'=ANY(roles)) THEN
      UPDATE public.platform_operators
         SET roles=ARRAY['platform_owner'],version=version+1,updated_at=now()
       WHERE subject=actor_subject;
      INSERT INTO public.platform_operations_audit_events
        (operator_subject,action,target_type,target_id,safe_metadata,request_id)
      VALUES (actor_subject,'platform.first_owner_assigned','platform_operator',actor_subject,
        jsonb_build_object('roles',jsonb_build_array('platform_owner')),audit_request_id);
    END IF;
  END IF;
  RETURN (SELECT roles FROM public.platform_operators WHERE subject=actor_subject);
END;
$$;

CREATE FUNCTION app.operator_list_platform_operators(
  actor_subject text,audit_request_id text,cursor_value text DEFAULT NULL,result_limit integer DEFAULT 50
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
DECLARE result_value jsonb; cursor_email text;
BEGIN
  IF result_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid operator page' USING ERRCODE='22023';
  END IF;
  IF cursor_value IS NOT NULL THEN
    SELECT COALESCE(lower(email),'') INTO cursor_email FROM public.platform_operators WHERE subject=cursor_value;
    IF cursor_email IS NULL THEN
      RAISE EXCEPTION 'invalid operator page' USING ERRCODE='22023';
    END IF;
  END IF;
  WITH selected AS (
    SELECT * FROM public.platform_operators
     WHERE cursor_value IS NULL OR (COALESCE(lower(email),''),subject)>(cursor_email,cursor_value)
     ORDER BY COALESCE(lower(email),''),subject LIMIT result_limit+1
  ), visible AS (
    SELECT * FROM selected ORDER BY COALESCE(lower(email),''),subject LIMIT result_limit
  )
  SELECT jsonb_build_object(
    'items',COALESCE(jsonb_agg(jsonb_build_object(
      'subject',subject,'email',email,'display_name',display_name,'roles',to_jsonb(roles),
      'version',version,'last_seen_at',last_seen_at
    ) ORDER BY COALESCE(lower(email),''),subject),'[]'::jsonb),
    'next_cursor',CASE WHEN (SELECT count(*) FROM selected)>result_limit
      THEN (SELECT subject FROM visible ORDER BY COALESCE(lower(email),'') DESC,subject DESC LIMIT 1) END
  ) INTO result_value FROM visible;
  INSERT INTO public.platform_operations_audit_events
    (operator_subject,action,target_type,target_id,request_id)
  VALUES (actor_subject,'platform.operators_inspected','platform_operator','all',audit_request_id);
  RETURN result_value;
END;
$$;

CREATE FUNCTION app.operator_set_platform_operator_roles(
  target_subject text,expected_version bigint,roles_value text[],actor_subject text,audit_request_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
DECLARE current_row public.platform_operators%ROWTYPE; previous_roles text[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('platform-operators',0));
  -- Checked again under the lock: the actor may have lost the role since the request began.
  IF NOT EXISTS (SELECT 1 FROM public.platform_operators
    WHERE subject=actor_subject AND 'platform_owner'=ANY(roles)) THEN
    RAISE EXCEPTION 'platform owner role is required' USING ERRCODE='42501';
  END IF;
  SELECT * INTO current_row FROM public.platform_operators WHERE subject=target_subject FOR UPDATE;
  IF current_row.subject IS NULL THEN
    RAISE EXCEPTION 'platform operator not found' USING ERRCODE='P0002';
  END IF;
  IF current_row.version<>expected_version THEN
    RAISE EXCEPTION 'platform operator version conflict' USING ERRCODE='40001';
  END IF;
  IF 'platform_owner'=ANY(current_row.roles) AND NOT ('platform_owner'=ANY(roles_value))
     AND NOT EXISTS (SELECT 1 FROM public.platform_operators
       WHERE subject<>target_subject AND 'platform_owner'=ANY(roles)) THEN
    RAISE EXCEPTION 'the last platform owner must keep the role' USING ERRCODE='55000';
  END IF;
  previous_roles:=current_row.roles;
  UPDATE public.platform_operators
     SET roles=roles_value,version=version+1,updated_by=actor_subject,updated_at=now()
   WHERE subject=target_subject RETURNING * INTO current_row;
  INSERT INTO public.platform_operations_audit_events
    (operator_subject,action,target_type,target_id,safe_metadata,request_id)
  VALUES (actor_subject,'platform.operator_roles_changed','platform_operator',target_subject,
    jsonb_build_object('previous_roles',to_jsonb(previous_roles),'roles',to_jsonb(current_row.roles),
      'version',current_row.version),audit_request_id);
  RETURN jsonb_build_object('subject',current_row.subject,'roles',to_jsonb(current_row.roles),
    'version',current_row.version);
END;
$$;

REVOKE ALL ON FUNCTION app.resolve_platform_operator(text,text,text,boolean,text),
  app.operator_list_platform_operators(text,text,text,integer),
  app.operator_set_platform_operator_roles(text,bigint,text[],text,text)
  FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.resolve_platform_operator(text,text,text,boolean,text),
  app.operator_list_platform_operators(text,text,text,integer),
  app.operator_set_platform_operator_roles(text,bigint,text[],text,text)
  TO wasalx_platform_operations_client;
