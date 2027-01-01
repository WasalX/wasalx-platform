-- A 1024-character WAHA ID can exceed a btree key in UTF-8. Index a
-- fixed-size key but store and compare the complete, unmodified identity.
CREATE UNIQUE INDEX messaging_messages_external_identity_idx
  ON public.messaging_messages (tenant_id,conversation_id,digest(external_message_id,'sha256'));

ALTER TABLE public.messaging_messages
  DROP CONSTRAINT messaging_messages_tenant_id_conversation_id_external_messa_key,
  DROP CONSTRAINT messaging_messages_external_message_id_check,
  ADD CONSTRAINT messaging_messages_external_message_id_check CHECK (
    length(external_message_id) BETWEEN 1 AND 1024 AND external_message_id !~ '[[:cntrl:]]'
  );
