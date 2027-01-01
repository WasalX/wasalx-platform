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
  IF OLD.state='DRAFT' AND OLD.published_at IS NOT NULL AND NEW.state='RETIRED' THEN
    RAISE EXCEPTION 'a published draft must be activated before retirement' USING ERRCODE='23514';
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

-- The parent is selected first, then the predecessor retires, then the draft
-- becomes ACTIVE. Validate both ends at commit, even if the writer has changed
-- its tenant setting. Only the triggering row supplies the tenant and connection.
CREATE FUNCTION app.check_messaging_revision_selection()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=pg_catalog,pg_temp
SET row_security=off
AS $$
DECLARE
  parent_id uuid;
  selected_id uuid;
  retired_no bigint;
  current_selection record;
BEGIN
  IF TG_TABLE_NAME='messaging_connections' THEN
    parent_id := NEW.id;
    selected_id := NEW.active_revision_id;
  ELSE
    parent_id := NEW.connection_id;
    IF NEW.state='RETIRED' THEN retired_no := NEW.revision_no; END IF;
  END IF;

  SELECT c.active_revision_id,r.id,r.published_at,r.revision_no INTO current_selection
    FROM public.messaging_connections c
    LEFT JOIN public.messaging_connection_revisions r
      ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.state='ACTIVE'
   WHERE c.tenant_id=NEW.tenant_id AND c.id=parent_id
   FOR NO KEY UPDATE OF c;
  IF NOT FOUND THEN RETURN NULL; END IF; -- Parent removed by privacy cleanup.

  -- Legacy adapters can create an unmarked ACTIVE row before linking it.
  IF (current_selection.active_revision_id IS NOT NULL OR current_selection.published_at IS NOT NULL)
     AND current_selection.active_revision_id IS DISTINCT FROM current_selection.id THEN
    RAISE EXCEPTION 'connection must select its own active revision' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='messaging_connection_revisions' AND (
    current_selection.published_at IS NULL OR current_selection.revision_no<=retired_no
  ) THEN
    RAISE EXCEPTION 'published revision requires an active published successor' USING ERRCODE='23514';
  END IF;

  -- A second pointer write cannot hide a skipped activation. A completed
  -- activation can itself have been superseded within this transaction.
  IF selected_id IS NOT NULL AND selected_id IS DISTINCT FROM current_selection.id
     AND NOT EXISTS (
       SELECT 1 FROM public.messaging_connection_revisions r
        WHERE r.tenant_id=NEW.tenant_id AND r.connection_id=parent_id AND r.id=selected_id
          AND r.state='RETIRED' AND r.published_at IS NOT NULL
     ) THEN
    RAISE EXCEPTION 'selected revision was never activated' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.check_messaging_revision_selection() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER messaging_connection_selection
AFTER INSERT OR UPDATE OF active_revision_id ON public.messaging_connections
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION app.check_messaging_revision_selection();

CREATE CONSTRAINT TRIGGER messaging_revision_selection
AFTER INSERT OR UPDATE OF state ON public.messaging_connection_revisions
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW.published_at IS NOT NULL AND NEW.state IN ('ACTIVE','RETIRED'))
EXECUTE FUNCTION app.check_messaging_revision_selection();
