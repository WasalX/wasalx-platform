-- Staff alerts. Any code that changes tenant data queues one row in
-- notification_events, inside its own transaction. The control API then turns
-- queued rows into one alert per person and an email where that person wants it.

CREATE TABLE notification_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('RAISE','RESOLVE')),
  kind text NOT NULL CHECK (length(kind) <= 100 AND kind ~ '^[a-z][a-z_]*\.[a-z][a-z_]*$'),
  dedupe_key text NOT NULL CHECK (
    length(dedupe_key) BETWEEN 1 AND 200 AND dedupe_key !~ '[[:cntrl:]]'
  ),
  params jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(params)='object' AND pg_column_size(params) <= 2048
  ),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_events_tenant_idx ON notification_events (tenant_id,id);

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  kind text NOT NULL,
  dedupe_key text NOT NULL,
  params jsonb NOT NULL DEFAULT '{}'::jsonb,
  in_app boolean NOT NULL DEFAULT true,
  occurrences integer NOT NULL DEFAULT 1 CHECK (occurrences > 0),
  raised_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  FOREIGN KEY (tenant_id,user_id)
    REFERENCES tenant_memberships(tenant_id,user_id) ON DELETE CASCADE
);
-- A problem that is raised again while it is open counts on the same alert.
CREATE UNIQUE INDEX notifications_open_idx
  ON notifications (tenant_id,user_id,kind,dedupe_key) WHERE resolved_at IS NULL;
CREATE INDEX notifications_person_idx
  ON notifications (tenant_id,user_id,raised_at DESC,id DESC) WHERE in_app;
CREATE INDEX notifications_age_idx ON notifications (raised_at);

CREATE TABLE notification_preferences (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  kind text NOT NULL,
  in_app boolean NOT NULL,
  email boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,user_id,kind),
  FOREIGN KEY (tenant_id,user_id)
    REFERENCES tenant_memberships(tenant_id,user_id) ON DELETE CASCADE
);

-- The address is not stored here. The mailer receives it only when it claims a job.
CREATE TABLE notification_emails (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  notification_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK (
    state IN ('PENDING','SENDING','SENT','FAILED_RETRYABLE','FAILED_TERMINAL','CANCELLED')
  ),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_id uuid,
  lease_expires_at timestamptz,
  fencing_token bigint NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  provider_message_id text CHECK (length(provider_message_id) BETWEEN 1 AND 512),
  error_code text CHECK (length(error_code) BETWEEN 1 AND 100),
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id,notification_id)
    REFERENCES notifications(tenant_id,id) ON DELETE CASCADE,
  CHECK ((state='SENDING') = (lease_id IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK ((state='SENT') = (sent_at IS NOT NULL))
);
CREATE UNIQUE INDEX notification_emails_unsent_idx
  ON notification_emails (tenant_id,notification_id)
  WHERE state IN ('PENDING','SENDING','FAILED_RETRYABLE');
CREATE INDEX notification_emails_notification_idx
  ON notification_emails (tenant_id,notification_id,created_at DESC);
CREATE INDEX notification_emails_claim_idx
  ON notification_emails (available_at)
  WHERE state IN ('PENDING','SENDING','FAILED_RETRYABLE');

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'notification_events','notifications','notification_preferences','notification_emails'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id())',
      table_name
    );
    -- Migrations 0005 and 0008 grant broad defaults on every new table.
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC,wasalx_app,wasalx_provisioner',table_name);
  END LOOP;
END
$$;

GRANT SELECT,DELETE ON notification_events TO wasalx_app;
GRANT SELECT,INSERT,DELETE ON notifications TO wasalx_app;
GRANT UPDATE (params,in_app,occurrences,raised_at,read_at,resolved_at) ON notifications TO wasalx_app;
GRANT SELECT,INSERT ON notification_preferences TO wasalx_app;
GRANT UPDATE (in_app,email,updated_at) ON notification_preferences TO wasalx_app;
GRANT SELECT (id,tenant_id,notification_id,state,created_at),
  INSERT (tenant_id,notification_id,available_at) ON notification_emails TO wasalx_app;

GRANT INSERT ON notification_events TO wasalx_tenant_admin_writer;
GRANT SELECT ON notification_events,notifications TO wasalx_tenant_admin_writer;
GRANT SELECT,UPDATE ON notification_emails TO wasalx_tenant_admin_writer;
GRANT SELECT ON quarantine_records TO wasalx_tenant_admin_writer;

-- The way in for application code and for other SQL functions.
CREATE FUNCTION app.raise_notification(kind_value text,key_value text,params_value jsonb DEFAULT '{}'::jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
  INSERT INTO public.notification_events (tenant_id,action,kind,dedupe_key,params)
  VALUES (app.current_tenant_id(),'RAISE',kind_value,key_value,params_value);
$$;
CREATE FUNCTION app.resolve_notification(kind_value text,key_value text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
  INSERT INTO public.notification_events (tenant_id,action,kind,dedupe_key)
  VALUES (app.current_tenant_id(),'RESOLVE',kind_value,key_value);
$$;

CREATE FUNCTION app.pending_notification_tenants()
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT pending.tenant_id FROM (
    SELECT DISTINCT event.tenant_id FROM public.notification_events event
    UNION
    SELECT DISTINCT old.tenant_id FROM public.notifications old
     WHERE old.raised_at < now()-interval '90 days'
  ) pending LIMIT 100;
$$;

-- These triggers take the tenant from the changed row, because operator and
-- maintenance functions change some of these tables without a tenant context.
CREATE FUNCTION app.notify_connection_state()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE failing constant text[] := ARRAY['ACTION_REQUIRED','FAILED','DEGRADED'];
BEGIN
  IF NEW.state=ANY(failing) AND NOT OLD.state=ANY(failing) THEN
    INSERT INTO public.notification_events (tenant_id,action,kind,dedupe_key,params)
    VALUES (NEW.tenant_id,'RAISE','connection.attention',NEW.id::text,
      jsonb_build_object('name',left(regexp_replace(NEW.name,'[[:cntrl:]]',' ','g'),120)));
  ELSIF NEW.state IN ('WORKING','PAUSED','REVOKED') THEN
    INSERT INTO public.notification_events (tenant_id,action,kind,dedupe_key)
    VALUES (NEW.tenant_id,'RESOLVE','connection.attention',NEW.id::text);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER connection_state_notification AFTER UPDATE OF state ON connections
FOR EACH ROW WHEN (OLD.state IS DISTINCT FROM NEW.state)
EXECUTE FUNCTION app.notify_connection_state();

CREATE FUNCTION app.notify_review_state()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  IF NEW.state='OPEN' THEN
    IF TG_OP='UPDATE' AND OLD.state='OPEN' THEN RETURN NULL; END IF;
    -- A rejected reply already raises message.not_sent.
    IF NEW.reason_code NOT IN ('OUTBOUND_MEDIA_REJECTED','PROVIDER_DELIVERY_FAILED') THEN
      INSERT INTO public.notification_events (tenant_id,action,kind,dedupe_key)
      VALUES (NEW.tenant_id,'RAISE','message.needs_review','reviews');
    END IF;
  ELSIF TG_OP='UPDATE' AND OLD.state='OPEN' AND NOT EXISTS (
    SELECT 1 FROM public.quarantine_records review
     WHERE review.tenant_id=NEW.tenant_id AND review.state='OPEN'
  ) THEN
    INSERT INTO public.notification_events (tenant_id,action,kind,dedupe_key)
    VALUES (NEW.tenant_id,'RESOLVE','message.needs_review','reviews');
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER review_state_notification AFTER INSERT OR UPDATE OF state ON quarantine_records
FOR EACH ROW EXECUTE FUNCTION app.notify_review_state();

CREATE FUNCTION app.notify_support_access_state()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  IF NEW.state='PENDING' THEN
    IF TG_OP='INSERT' THEN
      INSERT INTO public.notification_events (tenant_id,action,kind,dedupe_key)
      VALUES (NEW.tenant_id,'RAISE','support.access_requested',NEW.id::text);
    END IF;
  ELSIF TG_OP='UPDATE' AND OLD.state='PENDING' THEN
    INSERT INTO public.notification_events (tenant_id,action,kind,dedupe_key)
    VALUES (NEW.tenant_id,'RESOLVE','support.access_requested',NEW.id::text);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER support_access_state_notification
AFTER INSERT OR UPDATE OF state ON platform_support_access_requests
FOR EACH ROW EXECUTE FUNCTION app.notify_support_access_state();

CREATE FUNCTION app.pending_notification_email_tenants(batch_size integer)
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT job.tenant_id FROM public.notification_emails job
   WHERE (job.state IN ('PENDING','FAILED_RETRYABLE') AND job.available_at<=now())
      OR (job.state='SENDING' AND job.lease_expires_at<now())
   GROUP BY job.tenant_id ORDER BY min(job.available_at)
   LIMIT least(greatest(batch_size,1),100);
$$;

CREATE FUNCTION app.claim_notification_emails(worker_id uuid,batch_size integer)
RETURNS TABLE (
  id uuid,tenant_id uuid,attempts integer,fencing_token bigint,recipient_email text,
  workspace_name text,kind text,params jsonb,occurrences integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
#variable_conflict use_column
DECLARE tenant_value uuid := app.current_tenant_id();
BEGIN
  IF worker_id IS NULL OR batch_size NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid notification email claim' USING ERRCODE='22023';
  END IF;

  -- The provider may already have accepted an abandoned send, so it is not repeated.
  UPDATE public.notification_emails job
     SET state='FAILED_TERMINAL',lease_id=NULL,lease_expires_at=NULL,
         error_code='EMAIL_PROVIDER_OUTCOME_UNKNOWN',updated_at=now()
   WHERE job.tenant_id=tenant_value AND job.state='SENDING' AND job.lease_expires_at<now();

  -- Nobody needs an email about a problem that is over, already seen or a day old.
  UPDATE public.notification_emails job
     SET state='CANCELLED',updated_at=now()
    FROM public.notifications alert
    JOIN public.tenant_memberships member
      ON member.tenant_id=alert.tenant_id AND member.user_id=alert.user_id
   WHERE job.tenant_id=tenant_value AND job.state IN ('PENDING','FAILED_RETRYABLE')
     AND job.available_at<=now()
     AND alert.tenant_id=job.tenant_id AND alert.id=job.notification_id
     AND (alert.resolved_at IS NOT NULL OR alert.read_at IS NOT NULL
       OR member.state<>'ACTIVE' OR job.created_at<now()-interval '1 day');

  RETURN QUERY
  WITH candidates AS (
    SELECT job.id FROM public.notification_emails job
     WHERE job.tenant_id=tenant_value AND job.state IN ('PENDING','FAILED_RETRYABLE')
       AND job.available_at<=now()
     ORDER BY job.available_at,job.id LIMIT batch_size
     FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE public.notification_emails job
       SET state='SENDING',attempts=job.attempts+1,lease_id=worker_id,
           lease_expires_at=now()+interval '60 seconds',fencing_token=job.fencing_token+1,
           error_code=NULL,updated_at=now()
      FROM candidates WHERE job.id=candidates.id
    RETURNING job.id,job.tenant_id,job.attempts,job.fencing_token,job.notification_id
  )
  SELECT claimed.id,claimed.tenant_id,claimed.attempts,claimed.fencing_token,lower(person.email),
         tenant.name,alert.kind,alert.params,alert.occurrences
    FROM claimed
    JOIN public.notifications alert ON alert.tenant_id=claimed.tenant_id AND alert.id=claimed.notification_id
    JOIN public.users person ON person.id=alert.user_id
    JOIN public.tenants tenant ON tenant.id=claimed.tenant_id;
END;
$$;

CREATE FUNCTION app.complete_notification_email(
  job_id uuid,worker_id uuid,fencing_token_value bigint,provider_message_id_value text
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  UPDATE public.notification_emails
     SET state='SENT',sent_at=now(),provider_message_id=provider_message_id_value,
         lease_id=NULL,lease_expires_at=NULL,updated_at=now()
   WHERE tenant_id=app.current_tenant_id() AND id=job_id AND state='SENDING'
     AND lease_id=worker_id AND fencing_token=fencing_token_value;
  RETURN FOUND;
END;
$$;

CREATE FUNCTION app.fail_notification_email(
  job_id uuid,worker_id uuid,fencing_token_value bigint,retryable boolean,
  error_code_value text,next_attempt_at timestamptz
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  UPDATE public.notification_emails
     SET state=CASE WHEN retryable THEN 'FAILED_RETRYABLE' ELSE 'FAILED_TERMINAL' END,
         available_at=CASE WHEN retryable THEN next_attempt_at ELSE available_at END,
         error_code=left(error_code_value,100),
         lease_id=NULL,lease_expires_at=NULL,updated_at=now()
   WHERE tenant_id=app.current_tenant_id() AND id=job_id AND state='SENDING'
     AND lease_id=worker_id AND fencing_token=fencing_token_value;
  RETURN FOUND;
END;
$$;

DO $$
DECLARE signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'raise_notification(text,text,jsonb)','resolve_notification(text,text)',
    'pending_notification_tenants()','notify_connection_state()','notify_review_state()',
    'notify_support_access_state()','pending_notification_email_tenants(integer)',
    'claim_notification_emails(uuid,integer)','complete_notification_email(uuid,uuid,bigint,text)',
    'fail_notification_email(uuid,uuid,bigint,boolean,text,timestamptz)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION app.%s OWNER TO wasalx_tenant_admin_writer',signature);
    EXECUTE format('REVOKE ALL ON FUNCTION app.%s FROM PUBLIC',signature);
  END LOOP;
END
$$;
GRANT EXECUTE ON FUNCTION app.raise_notification(text,text,jsonb),app.resolve_notification(text,text)
  TO wasalx_app,wasalx_connector_worker,wasalx_platform_operations_client;
GRANT EXECUTE ON FUNCTION app.pending_notification_tenants() TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.pending_notification_email_tenants(integer),
  app.claim_notification_emails(uuid,integer),app.complete_notification_email(uuid,uuid,bigint,text),
  app.fail_notification_email(uuid,uuid,bigint,boolean,text,timestamptz)
  TO wasalx_invitation_mailer;
