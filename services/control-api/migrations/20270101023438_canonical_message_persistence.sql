-- Extend the 0288 projection to every message kind admitted by the canonical contract.
ALTER TABLE public.messaging_messages
  DROP CONSTRAINT messaging_messages_message_type_check,
  ADD CONSTRAINT messaging_messages_message_type_check CHECK (
    message_type IN ('TEXT','MEDIA','LOCATION','CHOICE','TEMPLATE','FLOW',
                     'REACTION','COMMENT','STORY_REPLY','SYSTEM','UNSUPPORTED')
  );

-- The normalized insert probes this mapping even when the line is unmapped.
CREATE INDEX messaging_connections_working_legacy_idx
  ON public.messaging_connections (tenant_id,legacy_connection_id)
  WHERE state='WORKING' AND legacy_connection_id IS NOT NULL;

-- A legacy message can be projected only once, including across conversations.
CREATE UNIQUE INDEX messaging_messages_legacy_normalized_idx
  ON public.messaging_messages (tenant_id,legacy_normalized_message_id)
  WHERE legacy_normalized_message_id IS NOT NULL;

-- Ingress needs the two catalog identities under tenant RLS, without reading
-- provider configuration or acquiring any catalog write privileges.
GRANT SELECT (tenant_id,id,channel_key,state)
  ON public.messaging_channel_types TO wasalx_connector_worker;
GRANT SELECT (tenant_id,id,channel_type_id,provider_key,state)
  ON public.messaging_provider_adapters TO wasalx_connector_worker;
