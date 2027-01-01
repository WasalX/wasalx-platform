-- A committed survey article must not be admitted as an ordinary agent reply
-- if delayed communication loses or changes its original deadline.
ALTER TABLE direct_native_reply_intents ADD COLUMN rating_sha256 text
  CHECK (rating_sha256 IS NULL OR rating_sha256 ~ '^[a-f0-9]{64}$');

CREATE FUNCTION app.preserve_native_rating_digest() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  IF NEW.rating_sha256 IS DISTINCT FROM OLD.rating_sha256 THEN
    RAISE EXCEPTION 'Native rating digest is immutable' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER direct_native_rating_immutable BEFORE UPDATE OF rating_sha256 ON direct_native_reply_intents
  FOR EACH ROW EXECUTE FUNCTION app.preserve_native_rating_digest();

-- Retrying must preserve the original proof. Normal privacy redaction clears
-- the entire delivery content and makes that row permanently undispatchable.
CREATE FUNCTION app.preserve_delivery_rating() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  IF OLD.bot_content->>'type'='rating' AND NEW.bot_content IS DISTINCT FROM OLD.bot_content
    AND NOT (NEW.content_redacted_at IS NOT NULL AND NEW.bot_content IS NULL) THEN
    RAISE EXCEPTION 'Delivery rating is immutable' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER delivery_rating_immutable BEFORE UPDATE OF bot_content ON delivery_outbox
  FOR EACH ROW EXECUTE FUNCTION app.preserve_delivery_rating();

REVOKE ALL ON FUNCTION app.preserve_delivery_rating(), app.preserve_native_rating_digest() FROM PUBLIC;
-- The worker can see only the tenant-scoped fields needed to veto a reopened ticket.
GRANT SELECT (tenant_id,zammad_instance_id,zammad_ticket_id,transitioned_at,lifecycle_state)
  ON zammad_ticket_state_events TO wasalx_connector_worker;
