-- A draft may be published without interrupting its live predecessor.
-- Existing adapters and revisions retain their original null publication marker.
ALTER TABLE public.messaging_connection_revisions ADD COLUMN published_at timestamptz;

CREATE OR REPLACE FUNCTION app.preserve_messaging_revision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path=pg_catalog,public,app,pg_temp
AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF NULLIF(current_setting('app.tenant_id',true),'') IS NULL THEN RETURN OLD; END IF;
    IF NOT app.messaging_privacy_target_authorized('MESSAGING_CONNECTION_REVISION',OLD.id) THEN
      RAISE EXCEPTION 'connection revisions are immutable' USING ERRCODE='42501';
    END IF;
    IF app.messaging_privacy_hold_active(OLD.tenant_id,'MESSAGING_CONNECTION_REVISION',OLD.id) THEN
      RAISE EXCEPTION 'connection revision mutation is blocked by a legal hold'
        USING ERRCODE='55000';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
     OR NEW.revision_no IS DISTINCT FROM OLD.revision_no
     OR NEW.configuration IS DISTINCT FROM OLD.configuration
     OR NEW.capability_snapshot IS DISTINCT FROM OLD.capability_snapshot
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'connection revision identity and snapshots are immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.published_at IS DISTINCT FROM OLD.published_at
     AND NOT (OLD.published_at IS NULL AND OLD.state='DRAFT' AND NEW.state='DRAFT') THEN
    RAISE EXCEPTION 'revision publication is immutable' USING ERRCODE='23514';
  END IF;
  IF OLD.state='RETIRED' AND OLD.published_at IS NOT NULL AND NEW.state<>'RETIRED' THEN
    RAISE EXCEPTION 'retired revisions cannot be reused' USING ERRCODE='23514';
  END IF;
  IF OLD.state='ACTIVE' AND (NEW.state IS DISTINCT FROM OLD.state OR NEW.activated_at IS DISTINCT FROM OLD.activated_at) THEN
    -- Only permit retirement after the locked parent has selected a newer
    -- published successor. The one-active unique index remains in force.
    IF OLD.published_at IS NOT NULL AND NEW.state='RETIRED' AND EXISTS (
      SELECT 1 FROM public.messaging_connections c
      JOIN public.messaging_connection_revisions successor
        ON successor.tenant_id=c.tenant_id AND successor.connection_id=c.id
       AND successor.id=c.active_revision_id
      WHERE c.tenant_id=OLD.tenant_id AND c.id=OLD.connection_id
        AND successor.state='DRAFT' AND successor.published_at IS NOT NULL
        AND successor.revision_no>OLD.revision_no
    ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'active connection revisions are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
