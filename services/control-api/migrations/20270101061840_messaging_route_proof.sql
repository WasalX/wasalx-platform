-- The credential set already owns retention, RLS, membership binding and the
-- unique reservation. A NULL route_id means no writer has claimed the proof.
ALTER TABLE public.messaging_credential_stages
  ADD COLUMN route_token_sha256 text CHECK (route_token_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN route_id uuid,
  ADD CONSTRAINT messaging_route_proof_shape CHECK (
    (route_token_sha256 IS NULL AND route_id IS NULL) OR
    (route_token_sha256 IS NOT NULL AND fields=ARRAY['primary'] AND
      (route_id IS NOT NULL OR state IN ('WRITING','DELETING')))
  );

-- Claim in a committed transaction before the first sidecar call. Even if
-- the acknowledgement is lost the reference must never be reused.
CREATE FUNCTION app.claim_messaging_route_id() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF OLD.route_token_sha256 IS NULL OR OLD.route_id IS NOT NULL OR OLD.owner_id IS NULL
     OR OLD.state<>'WRITING' OR NEW.state<>'WRITING' OR OLD.expires_at<=clock_timestamp() THEN
    RAISE EXCEPTION 'messaging route unavailable' USING ERRCODE='40001';
  END IF;
  NEW.route_id := gen_random_uuid();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.claim_messaging_route_id() FROM PUBLIC;
CREATE TRIGGER messaging_route_claim BEFORE UPDATE OF route_id
  ON public.messaging_credential_stages FOR EACH ROW EXECUTE FUNCTION app.claim_messaging_route_id();
GRANT INSERT(route_token_sha256), UPDATE(route_id) ON public.messaging_credential_stages TO wasalx_app;
