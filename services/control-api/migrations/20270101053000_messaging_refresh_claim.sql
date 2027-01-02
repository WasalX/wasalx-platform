-- The forced-RLS revision owns the replay fence, including after a crash.
-- Retirement and privacy deletion follow the ordinary revision lifecycle.
ALTER TABLE public.messaging_connection_revisions
  ADD COLUMN refresh_claim_sha256 text CHECK (refresh_claim_sha256 ~ '^[a-f0-9]{64}$'),
  ADD COLUMN refresh_claim_deadline timestamptz,
  ADD CONSTRAINT messaging_refresh_claim_pair CHECK (
    (refresh_claim_sha256 IS NULL) = (refresh_claim_deadline IS NULL)
    AND isfinite(refresh_claim_deadline)
  );

-- Republished metadata cannot revive a previously claimed credential slot.
CREATE UNIQUE INDEX messaging_refresh_slot_once ON public.messaging_connection_revisions
  (tenant_id,connection_id,(configuration->'oauth'->>'refreshId'))
  WHERE refresh_claim_sha256 IS NOT NULL;

CREATE FUNCTION app.guard_messaging_refresh_claim() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.refresh_claim_sha256 IS NULL THEN RETURN NEW; END IF;
  ELSIF OLD.refresh_claim_sha256 IS NULL AND OLD.state='ACTIVE'
    AND OLD.published_at IS NOT NULL AND NEW.state='ACTIVE'
    AND NEW.refresh_claim_deadline>clock_timestamp() THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'refresh claim unavailable' USING ERRCODE='23514';
END $$;
REVOKE ALL ON FUNCTION app.guard_messaging_refresh_claim() FROM PUBLIC;
CREATE TRIGGER messaging_refresh_claim_once
  BEFORE INSERT OR UPDATE OF refresh_claim_sha256,refresh_claim_deadline
  ON public.messaging_connection_revisions
  FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_refresh_claim();
