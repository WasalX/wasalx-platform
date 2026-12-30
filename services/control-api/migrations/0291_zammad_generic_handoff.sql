-- Preserve provider-neutral handoff identity alongside the legacy Zammad route.
-- Legacy WhatsApp rows remain valid with all three columns NULL.
ALTER TABLE public.delivery_outbox
  ADD COLUMN channel_type text,
  ADD COLUMN messaging_conversation_id text,
  ADD COLUMN messaging_message_id text,
  ADD CONSTRAINT delivery_outbox_channel_type_check CHECK (
    channel_type IS NULL OR channel_type ~ '^[A-Z][A-Z0-9_]{0,63}$'
  ),
  ADD CONSTRAINT delivery_outbox_messaging_conversation_check CHECK (
    messaging_conversation_id IS NULL OR (
      length(messaging_conversation_id) BETWEEN 1 AND 512
      AND messaging_conversation_id !~ '[[:cntrl:]]'
    )
  ),
  ADD CONSTRAINT delivery_outbox_messaging_message_check CHECK (
    messaging_message_id IS NULL OR (
      length(messaging_message_id) BETWEEN 1 AND 512
      AND messaging_message_id !~ '[[:cntrl:]]'
    )
  ),
  ADD CONSTRAINT delivery_outbox_generic_handoff_shape CHECK (
    (channel_type IS NULL AND messaging_conversation_id IS NULL AND messaging_message_id IS NULL)
    OR (channel_type IS NOT NULL AND messaging_conversation_id IS NOT NULL)
  );

CREATE INDEX delivery_outbox_messaging_conversation_idx
  ON public.delivery_outbox (tenant_id, messaging_conversation_id, created_at DESC, id DESC)
  WHERE messaging_conversation_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE ON public.delivery_outbox TO wasalx_app;
