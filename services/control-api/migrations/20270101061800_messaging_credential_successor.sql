-- Detach receipts through the same cleanup fence as parent deletion. Never
-- grant the application UPDATE(owner_id), direct deletion or cleanup access.
CREATE FUNCTION app.release_messaging_credential_pairs() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=off AS $$
BEGIN
  IF TG_TABLE_NAME='messaging_connections' THEN
    -- A WRITING receipt still waits for the sidecar deadline. Other sets
    -- become claimable only when the revocation commits.
    UPDATE public.messaging_credential_stages s SET owner_id=NULL
      WHERE s.tenant_id=NEW.tenant_id AND s.owner_id=NEW.id
        AND cardinality(s.fields)=2 AND s.fields @> ARRAY['primary','refresh'];
  ELSE
    -- Only a bound successor that the published connection now uses can
    -- release its predecessor. Ignore unrelated credential shapes.
    UPDATE public.messaging_credential_stages s SET owner_id=NULL
      FROM public.messaging_connections c
      JOIN public.messaging_connection_revisions r
        ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.id=c.active_revision_id
      WHERE c.tenant_id=NEW.tenant_id AND c.id=NEW.owner_id AND c.state='WORKING'
        AND c.legacy_connection_id IS NULL AND c.version=NEW.connection_version+1
        AND r.state='ACTIVE' AND isfinite(r.published_at) AND r.published_at<=clock_timestamp()
        AND r.configuration->'oauth'->>'provider'=NEW.provider
        AND r.configuration->'oauth'->>'primaryId'=NEW.credential_ids[1]::text
        AND r.configuration->'oauth'->>'refreshId'=NEW.credential_ids[2]::text
        AND c.secret_reference='secret://'||c.tenant_id||'/connections/'||c.id||'/'||NEW.provider||'/'||NEW.credential_ids[1]
        AND s.tenant_id=c.tenant_id AND s.owner_id=c.id AND s.provider=NEW.provider
        AND s.state='BOUND' AND s.connection_version<NEW.connection_version
        AND cardinality(s.fields)=2 AND s.fields @> ARRAY['primary','refresh']
        AND NOT (s.credential_ids && NEW.credential_ids);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.release_messaging_credential_pairs() FROM PUBLIC;
CREATE TRIGGER messaging_pair_replaced AFTER UPDATE OF state ON public.messaging_credential_stages
  FOR EACH ROW WHEN (OLD.state='READY' AND NEW.state='BOUND' AND NEW.fields=ARRAY['primary','refresh'])
  EXECUTE FUNCTION app.release_messaging_credential_pairs();
CREATE TRIGGER messaging_pair_revoked AFTER UPDATE OF state ON public.messaging_connections
  FOR EACH ROW WHEN (OLD.state<>'REVOKED' AND NEW.state='REVOKED' AND NEW.legacy_connection_id IS NULL)
  EXECUTE FUNCTION app.release_messaging_credential_pairs();
CREATE TRIGGER messaging_pair_release_audit AFTER UPDATE OF owner_id ON public.messaging_credential_stages
  FOR EACH ROW WHEN (OLD.owner_id IS NOT NULL AND NEW.owner_id IS NULL
    AND cardinality(NEW.fields)=2 AND NEW.fields @> ARRAY['primary','refresh'])
  EXECUTE FUNCTION app.audit_messaging_change();
