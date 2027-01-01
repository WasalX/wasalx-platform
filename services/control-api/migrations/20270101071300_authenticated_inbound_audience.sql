-- No backfill. Old rows cannot prove the audience of the original event.
ALTER TABLE public.messaging_messages
  ADD COLUMN inbound_source text,
  ADD COLUMN inbound_revision_id uuid,
  ADD COLUMN inbound_binding_sha256 bytea,
  ADD COLUMN inbound_event_sha256 bytea,
  ADD CONSTRAINT messaging_messages_inbound_revision_fk
    FOREIGN KEY (tenant_id,inbound_revision_id)
    REFERENCES public.messaging_connection_revisions(tenant_id,id),
  ADD CONSTRAINT messaging_messages_inbound_source_check CHECK (
    num_nonnulls(inbound_source,inbound_revision_id,inbound_binding_sha256,inbound_event_sha256)=0
    OR (num_nonnulls(inbound_source,inbound_revision_id,inbound_binding_sha256,inbound_event_sha256)=4
      AND direction='INBOUND' AND legacy_normalized_message_id IS NULL AND redacted_at IS NULL
      AND sender_address_id IS NOT NULL AND jsonb_array_length(recipient_addresses)=1
      AND octet_length(inbound_binding_sha256)=32 AND octet_length(inbound_event_sha256)=32
      AND inbound_source IN ('X_DM','X_MENTION','INSTAGRAM_DM','INSTAGRAM_COMMENT',
                             'SLACK_IM','SLACK_CHANNEL','TELEGRAM_PRIVATE','TELEGRAM_GROUP'))
  );

-- Event IDs span conversations. Chat-local message IDs alone cannot fence a
-- replay in another chat. Never log or retain the original webhook envelope.
CREATE UNIQUE INDEX messaging_messages_inbound_event_idx
  ON public.messaging_messages(tenant_id,inbound_event_sha256)
  WHERE inbound_event_sha256 IS NOT NULL;

CREATE FUNCTION app.guard_inbound_audience() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.inbound_source IS NOT NULL AND NOT pg_has_role(current_user,'wasalx_connector_worker','MEMBER') THEN
      RAISE EXCEPTION 'authenticated worker required' USING ERRCODE='42501';
    END IF;
  ELSIF NEW.redacted_at IS NOT NULL THEN
    -- preserve_messaging_message enforces the privacy lease and legal holds.
    NEW.inbound_source := NULL;
    NEW.inbound_revision_id := NULL;
    NEW.inbound_binding_sha256 := NULL;
    NEW.inbound_event_sha256 := NULL;
  ELSIF (NEW.inbound_source,NEW.inbound_revision_id,NEW.inbound_binding_sha256,NEW.inbound_event_sha256)
    IS DISTINCT FROM (OLD.inbound_source,OLD.inbound_revision_id,OLD.inbound_binding_sha256,OLD.inbound_event_sha256) THEN
    RAISE EXCEPTION 'inbound audience is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app.guard_inbound_audience() FROM PUBLIC;
CREATE TRIGGER messaging_messages_audience
  BEFORE INSERT OR UPDATE ON public.messaging_messages
  FOR EACH ROW EXECUTE FUNCTION app.guard_inbound_audience();
