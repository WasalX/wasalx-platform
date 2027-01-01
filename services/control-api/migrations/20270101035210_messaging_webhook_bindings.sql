-- Do not infer a revision for pre-upgrade routes. Only the legacy projection
-- may resolve those, and only while its original WhatsApp mapping is live.
ALTER TABLE public.messaging_webhook_routes
  ADD COLUMN revision_id uuid,
  ADD COLUMN connection_version bigint,
  ADD COLUMN channel_key text,
  ADD COLUMN provider_key text,
  ADD CONSTRAINT messaging_route_revision_fk FOREIGN KEY (tenant_id,revision_id)
    REFERENCES public.messaging_connection_revisions(tenant_id,id)
    ON DELETE SET NULL (revision_id),
  ADD CONSTRAINT messaging_route_binding_check CHECK (
    num_nonnulls(revision_id,connection_version,channel_key,provider_key)=0 OR
    (connection_version IS NOT NULL AND connection_version>0
     AND channel_key IS NOT NULL AND provider_key IS NOT NULL
     AND (revision_id IS NOT NULL OR state='REVOKED')
     AND provider_path=provider_key)
  );

CREATE INDEX messaging_route_revision_idx ON public.messaging_webhook_routes (tenant_id,revision_id);
CREATE INDEX messaging_route_digest_idx ON public.messaging_webhook_routes (route_token_hash);
CREATE UNIQUE INDEX messaging_route_owner_idx
  ON public.messaging_webhook_routes (tenant_id,connection_id,connection_version)
  WHERE connection_version IS NOT NULL AND state<>'REVOKED';

-- 0289 already enforces tenant, id and version and writes a redacted audit.
-- A privacy deletion may detach a revision but must never downgrade the route
-- to an unbound legacy route. Run before the version check for the FK action.
CREATE FUNCTION app.preserve_messaging_route_binding()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF OLD.revision_id IS NOT NULL AND NEW.revision_id IS NULL AND pg_trigger_depth()>1 THEN
    NEW.state := 'REVOKED';
    NEW.version := OLD.version+1;
    NEW.updated_at := clock_timestamp();
  ELSIF NEW.revision_id IS DISTINCT FROM OLD.revision_id THEN
    RAISE EXCEPTION 'route revision is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.connection_id IS DISTINCT FROM OLD.connection_id
     OR NEW.connection_version IS DISTINCT FROM OLD.connection_version
     OR NEW.channel_key IS DISTINCT FROM OLD.channel_key
     OR NEW.provider_key IS DISTINCT FROM OLD.provider_key
     OR (OLD.state='REVOKED' AND NEW.state<>'REVOKED')
     OR (OLD.connection_version IS NOT NULL AND OLD.state='PAUSED' AND NEW.state='ACTIVE')
     OR (NEW.route_token_hash<>OLD.route_token_hash
         AND (OLD.state<>'ACTIVE' OR NEW.state<>'ACTIVE')) THEN
    RAISE EXCEPTION 'invalid route ownership or state transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.preserve_messaging_route_binding() FROM PUBLIC;
CREATE TRIGGER messaging_webhook_routes_binding BEFORE UPDATE ON public.messaging_webhook_routes
FOR EACH ROW EXECUTE FUNCTION app.preserve_messaging_route_binding();

-- Pre-upgrade WhatsApp tokens have no version pin. Invalidate them on
-- a parent write instead of implicitly following a different revision.
-- A catalog change must also invalidate contexts already handed to intake.
CREATE FUNCTION app.pause_changed_messaging_routes()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.messaging_webhook_routes w
     SET state=CASE WHEN w.connection_version IS NULL THEN 'REVOKED' ELSE 'PAUSED' END,
         version=w.version+1,updated_at=clock_timestamp()
    FROM public.messaging_connections c
   WHERE c.tenant_id=OLD.tenant_id AND w.tenant_id=c.tenant_id AND w.connection_id=c.id
     AND (w.state='ACTIVE' OR (w.state='PAUSED' AND w.connection_version IS NULL))
     AND (w.connection_version IS NOT NULL OR c.legacy_connection_id IS NOT NULL
       OR TG_TABLE_NAME='messaging_connections')
     AND CASE TG_TABLE_NAME
           WHEN 'messaging_connections' THEN c.id=OLD.id AND w.connection_version IS NULL
           WHEN 'messaging_provider_adapters' THEN c.provider_adapter_id=OLD.id
           WHEN 'messaging_channel_types' THEN c.channel_type_id=OLD.id
         END;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.pause_changed_messaging_routes() FROM PUBLIC;
CREATE TRIGGER messaging_unbound_route_change AFTER UPDATE ON public.messaging_connections
FOR EACH ROW WHEN (OLD.legacy_connection_id IS NOT NULL OR NEW.legacy_connection_id IS NOT NULL)
EXECUTE FUNCTION app.pause_changed_messaging_routes();
CREATE TRIGGER messaging_route_adapter_change AFTER UPDATE ON public.messaging_provider_adapters
FOR EACH ROW WHEN ((OLD.provider_key,OLD.channel_type_id,OLD.state,OLD.capability_snapshot,OLD.configuration_schema)
  IS DISTINCT FROM (NEW.provider_key,NEW.channel_type_id,NEW.state,NEW.capability_snapshot,NEW.configuration_schema))
EXECUTE FUNCTION app.pause_changed_messaging_routes();
CREATE TRIGGER messaging_route_channel_change AFTER UPDATE ON public.messaging_channel_types
FOR EACH ROW WHEN ((OLD.channel_key,OLD.state,OLD.default_capabilities)
  IS DISTINCT FROM (NEW.channel_key,NEW.state,NEW.default_capabilities))
EXECUTE FUNCTION app.pause_changed_messaging_routes();

-- The caller has no tenant yet. Reject collisions before filtering on state
-- or provider, so retiring one candidate cannot transfer a token to another.
CREATE FUNCTION app.messaging_route_candidate(provider_value text, token_hash_value text)
RETURNS TABLE (
  tenant_id uuid, connection_id uuid, revision_id uuid, connection_version bigint,
  route_id uuid, route_version bigint, channel_type text, provider text,
  legacy_connection_id uuid, provider_path text, hmac_secret_reference text, legacy_route_key text,
  legacy_working boolean
)
LANGUAGE sql STABLE
SET search_path=pg_catalog,pg_temp
AS $$
  WITH matches AS MATERIALIZED (
    SELECT r.* FROM public.messaging_webhook_routes r
     WHERE r.route_token_hash=token_hash_value LIMIT 2
  ), candidates AS (
    SELECT c.tenant_id,c.id,r.revision_id,r.connection_version,r.id AS route_id,r.version,
           t.channel_key,a.provider_key,c.legacy_connection_id,r.provider_path,
           legacy.hmac_secret_reference,
           CASE WHEN legacy.provider='WAHA' THEN legacy.route_token_sha256 ELSE legacy.external_key END,
           source.state='WORKING' AND s.state='WORKING'
      FROM matches r
      JOIN public.tenants tenant ON tenant.id=r.tenant_id AND tenant.state='ACTIVE'
      JOIN public.messaging_connections c ON c.tenant_id=r.tenant_id AND c.id=r.connection_id
      JOIN public.messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
       AND a.channel_type_id=c.channel_type_id AND a.state='ACTIVE'
      JOIN public.messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
       AND t.state='ACTIVE'
      LEFT JOIN public.messaging_connection_revisions rev ON rev.tenant_id=c.tenant_id
       AND rev.connection_id=c.id AND rev.id=c.active_revision_id AND rev.state='ACTIVE'
      LEFT JOIN public.connections source ON source.tenant_id=c.tenant_id AND source.id=c.legacy_connection_id
       AND source.provider=upper(a.provider_key) AND source.state NOT IN ('PAUSED','REVOKED')
      LEFT JOIN public.webhook_routes legacy ON legacy.tenant_id=source.tenant_id AND legacy.connection_id=source.id
       AND legacy.provider=source.provider AND legacy.state='ACTIVE' AND legacy.reservation_release_id IS NULL
      LEFT JOIN public.provider_sessions s ON s.tenant_id=source.tenant_id AND s.connection_id=source.id
       AND s.ownership_state='ACTIVE' AND s.state NOT IN ('PAUSED','REVOKED')
       AND (legacy.provider<>'META' OR legacy.external_key=s.opaque_session_id)
     WHERE (SELECT count(*) FROM matches)=1
       AND r.state='ACTIVE' AND a.provider_key=provider_value AND c.state='WORKING'
       AND NOT EXISTS (SELECT FROM public.workspace_closures w WHERE w.tenant_id=tenant.id
                        AND w.state IN ('DELETING','STOPPING','STORAGE_REMOVAL_BLOCKED','REMOVING','CLOSED'))
       AND (
         (r.connection_version=c.version AND r.revision_id=rev.id
          AND r.channel_key=t.channel_key AND r.provider_key=a.provider_key)
         OR (r.connection_version IS NULL AND c.legacy_connection_id IS NOT NULL
             AND (c.active_revision_id IS NULL OR rev.id IS NOT NULL))
       )
       AND (
         (c.legacy_connection_id IS NULL AND a.provider_key NOT IN ('waha','meta'))
         OR (t.channel_key='WHATSAPP' AND legacy.id IS NOT NULL AND s.id IS NOT NULL
             AND (rev.configuration->>'legacyConnectionId' IS NULL
                  OR rev.configuration->>'legacyConnectionId'=source.id::text)
             AND (rev.configuration->>'providerSessionId' IS NULL
                  OR rev.configuration->>'providerSessionId'=s.id::text))
       )
     LIMIT 2
  )
  SELECT * FROM candidates WHERE (SELECT count(*) FROM candidates)=1;
$$;
REVOKE ALL ON FUNCTION app.messaging_route_candidate(text,text) FROM PUBLIC;

CREATE FUNCTION app.resolve_active_messaging_webhook_route(provider_value text, token_hash_value text)
RETURNS TABLE (
  tenant_id uuid, connection_id uuid, revision_id uuid, connection_version bigint,
  route_id uuid, route_version bigint, channel_type text, provider text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp
SET row_security=off
AS $$
  SELECT c.tenant_id,c.connection_id,c.revision_id,c.connection_version,
         c.route_id,c.route_version,c.channel_type,c.provider
    FROM app.messaging_route_candidate(provider_value,token_hash_value) c
   WHERE c.revision_id IS NOT NULL AND (c.legacy_connection_id IS NULL OR c.legacy_working);
$$;
REVOKE ALL ON FUNCTION app.resolve_active_messaging_webhook_route(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_active_messaging_webhook_route(text,text) TO wasalx_app;

-- Resolve ownership before signature verification. Only the signed event and
-- locked admission can distinguish lifecycle updates from ordinary traffic.
CREATE OR REPLACE FUNCTION app.resolve_messaging_webhook_route(provider_value text, token_hash_value text)
RETURNS TABLE (
  tenant_id uuid, connection_id uuid, legacy_connection_id uuid, provider text,
  provider_path text, hmac_secret_reference text, legacy_route_key text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp
SET row_security=off
AS $$
  SELECT c.tenant_id,c.legacy_connection_id,c.legacy_connection_id,upper(c.provider),
         c.provider_path,c.hmac_secret_reference,c.legacy_route_key
    FROM app.messaging_route_candidate(lower(provider_value),lower(token_hash_value)) c
   WHERE c.legacy_connection_id IS NOT NULL;
$$;
