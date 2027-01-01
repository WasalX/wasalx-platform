-- Keep the existing tenant policy, parent cascades, expiry sweep and replay fence.
ALTER TABLE public.messaging_oauth_attempts
  ADD COLUMN sealed_state text CHECK (octet_length(sealed_state) BETWEEN 1 AND 512),
  ADD COLUMN callback_hash text CHECK (callback_hash ~ '^[0-9a-f]{64}$');
GRANT UPDATE (callback_hash) ON public.messaging_oauth_attempts TO wasalx_app;

-- The existing single-use trigger guards consumed. Erase PKCE on that same
-- transition. Only a live callback can subsequently clear its proof, once.
CREATE FUNCTION app.guard_messaging_oauth_callback() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.callback_hash IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid initial callback' USING ERRCODE='22023';
    END IF;
  ELSIF NOT OLD.consumed AND NEW.consumed THEN
    NEW.sealed_state := NULL;
  ELSIF NOT OLD.consumed OR OLD.callback_hash IS NULL OR NEW.callback_hash IS NOT NULL
     OR OLD.expires_at<=clock_timestamp() THEN
    RAISE EXCEPTION 'Invalid callback transition' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.guard_messaging_oauth_callback() FROM PUBLIC;
CREATE TRIGGER messaging_oauth_callback BEFORE INSERT OR UPDATE OF consumed,callback_hash
  ON public.messaging_oauth_attempts FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_oauth_callback();
