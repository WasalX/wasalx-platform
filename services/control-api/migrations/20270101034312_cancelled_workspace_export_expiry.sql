-- Keep the deadline with the part, even before upload or after file cleanup.
-- Only the closure transition writes it. Workers can only update next_cursors.
ALTER TABLE public.privacy_export_parts ADD COLUMN cancelled_expires_at timestamptz;

CREATE OR REPLACE FUNCTION app.keep_workspace_export_parts()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app, pg_temp
SET row_security = off
AS $$
DECLARE deadline timestamptz;
BEGIN
  IF NEW.state='CANCELLED' THEN
    -- persistArtifact takes this same lock before touching cleanup or artifact
    -- rows. After waiting, the next statement sees the committed upload. In the
    -- opposite order even workers claimed before cancellation see the cap.
    PERFORM pg_advisory_xact_lock(hashtextextended('privacy:'||NEW.tenant_id::text,0));
    SELECT now()+make_interval(hours=>policy.export_ttl_hours) INTO STRICT deadline
      FROM public.retention_policies policy WHERE policy.tenant_id=NEW.tenant_id;

    UPDATE public.privacy_export_parts part
       SET cancelled_expires_at=LEAST(deadline,file.expires_at)
      FROM public.privacy_export_parts latest
      JOIN public.privacy_export_parts sibling
        ON sibling.tenant_id=latest.tenant_id AND sibling.export_id=latest.export_id
      LEFT JOIN public.privacy_export_artifacts file
        ON file.tenant_id=sibling.tenant_id AND file.request_id=sibling.request_id
     WHERE latest.tenant_id=NEW.tenant_id AND latest.request_id=NEW.export_request_id
       AND part.tenant_id=sibling.tenant_id AND part.request_id=sibling.request_id;
  END IF;

  UPDATE public.privacy_export_artifacts artifact
     SET expires_at=CASE NEW.state WHEN 'GRACE' THEN NEW.delete_after
       ELSE LEAST(artifact.expires_at,part.cancelled_expires_at) END
    FROM public.privacy_export_parts latest
    JOIN public.privacy_export_parts part
      ON part.tenant_id=latest.tenant_id AND part.export_id=latest.export_id
   WHERE latest.tenant_id=NEW.tenant_id AND latest.request_id=NEW.export_request_id
     AND artifact.tenant_id=part.tenant_id AND artifact.request_id=part.request_id
     AND artifact.expires_at>now();
  RETURN NULL;
END;
$$;

-- Existing cancellations have no policy snapshot. Use the tenant's current
-- limit from the original cancellation instant, never extending an earlier expiry.
UPDATE public.privacy_export_parts part
   SET cancelled_expires_at=LEAST(closure.updated_at+make_interval(hours=>policy.export_ttl_hours),
                                  file.expires_at)
  FROM public.workspace_closures closure
  JOIN public.retention_policies policy ON policy.tenant_id=closure.tenant_id
  JOIN public.privacy_export_parts latest
    ON latest.tenant_id=closure.tenant_id AND latest.request_id=closure.export_request_id
  JOIN public.privacy_export_parts sibling
    ON sibling.tenant_id=latest.tenant_id AND sibling.export_id=latest.export_id
  LEFT JOIN public.privacy_export_artifacts file
    ON file.tenant_id=sibling.tenant_id AND file.request_id=sibling.request_id
 WHERE closure.state='CANCELLED'
   AND part.tenant_id=sibling.tenant_id AND part.request_id=sibling.request_id;

UPDATE public.privacy_export_artifacts artifact
   SET expires_at=part.cancelled_expires_at
  FROM public.privacy_export_parts part
 WHERE artifact.tenant_id=part.tenant_id AND artifact.request_id=part.request_id
   AND artifact.expires_at>part.cancelled_expires_at;

-- Cover both halves of INSERT ... ON CONFLICT DO UPDATE, including older
-- workers during rollout. Run with the writer's ordinary tenant permissions.
CREATE FUNCTION app.bound_cancelled_export_expiry()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, app, pg_temp
AS $$
DECLARE deadline timestamptz;
BEGIN
  SELECT part.cancelled_expires_at INTO deadline
    FROM public.privacy_export_parts part
   WHERE part.tenant_id=NEW.tenant_id AND part.request_id=NEW.request_id;
  IF deadline IS NOT NULL THEN
    NEW.expires_at:=LEAST(NEW.expires_at,deadline);
    IF TG_OP='UPDATE' THEN
      NEW.expires_at:=LEAST(NEW.expires_at,OLD.expires_at);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.bound_cancelled_export_expiry() FROM PUBLIC;
CREATE TRIGGER privacy_export_artifacts_cancelled_expiry
BEFORE INSERT OR UPDATE OF expires_at ON public.privacy_export_artifacts
FOR EACH ROW EXECUTE FUNCTION app.bound_cancelled_export_expiry();
