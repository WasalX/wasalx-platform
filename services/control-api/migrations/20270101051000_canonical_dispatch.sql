-- A revision can be replaced by one with identical capabilities. Pin the
-- admitted route, including the exact source message and destination, without
-- copying credentials, addresses or message bodies into another column.
ALTER TABLE public.delivery_outbox ADD COLUMN canonical_route_digest bytea;

-- The worker may lock the catalog and instance through this tenant-bound read
-- without UPDATE grants on either. Only the worker can read the result.
CREATE FUNCTION app.lock_canonical_delivery_route(d public.delivery_outbox)
RETURNS TABLE (binding bytea, route jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
  SELECT sha256(convert_to(jsonb_build_array(
           d.tenant_id,d.id,d.request_sha256,d.message_body,d.content_type,d.reply_to_message_id,d.zammad_article_id,
           c.id,c.version,c.provider_connection_id,c.secret_reference,r.id,c.channel_type_id,k.channel_key,c.provider_adapter_id,k.provider_key,
           i.route_digest,i.article_id,extract(epoch FROM m.sent_at),h.id,h.zammad_instance_id,h.zammad_ticket_id,h.zammad_group_id,
           v.id,v.external_conversation_id,d.messaging_message_id,m.id,m.external_message_id,m.direction,m.message_type,
           s.id,s.address_type,s.address_value,dest.id,m.recipient_addresses,m.content
         )::text,'UTF8')),
         jsonb_build_object(
           'tenantId',c.tenant_id,'connectionId',c.id,'revisionId',r.id,'channelType',k.channel_key,
           'connectionVersion',c.version::text,'provider',k.provider_key,'configuration',r.configuration,'secretReference',c.secret_reference,
           'providerConnectionId',c.provider_connection_id,'conversationId',v.external_conversation_id,
           'direction',m.direction,'sender',jsonb_build_object('type',s.address_type,'value',s.address_value),
           'recipients',m.recipient_addresses,'messageType',m.message_type,
           'threadExternalId',m.content->'threadExternalId','commentId',m.content->'commentId',
           'sourceId',m.external_message_id,'sourceTime',m.sent_at)
    FROM public.messaging_connections c
    JOIN public.messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
      AND r.id=c.active_revision_id AND r.state='ACTIVE'
    JOIN LATERAL app.lock_handoff_catalog(c.channel_type_id,c.provider_adapter_id,r.capability_snapshot) k
      ON k.channel_key=d.channel_type
    JOIN public.zammad_instances z ON z.tenant_id=c.tenant_id AND z.id=k.instance_id AND z.state='WORKING'
    JOIN public.messaging_conversations v ON v.tenant_id=c.tenant_id AND v.connection_id=c.id
      AND v.channel_type_id=c.channel_type_id AND v.id=d.messaging_conversation_record_id
      AND v.external_conversation_id=d.messaging_conversation_id AND v.state='OPEN' AND v.legacy_whatsapp_group_id IS NULL
    JOIN public.messaging_ticket_handoffs h ON h.tenant_id=c.tenant_id AND h.messaging_connection_id=c.id
      AND h.messaging_conversation_id=v.id AND h.channel_type_id=c.channel_type_id
      AND h.zammad_group_id=r.configuration->'zammadHandoff'->>'groupId'
      AND h.zammad_ticket_id=d.zammad_ticket_id AND h.state IN ('OPEN','RESOLVED') AND h.zammad_instance_id=k.instance_id
    JOIN public.messaging_messages m ON m.tenant_id=c.tenant_id AND m.conversation_id=v.id
      AND m.redacted_at IS NULL AND m.legacy_normalized_message_id IS NULL
      -- Ingress returns a row UUID. Existing ticket articles can carry the
      -- provider ID instead. Never choose between two different matches.
      AND m.id=(SELECT (array_agg(candidate.id))[1] FROM public.messaging_messages candidate
        WHERE candidate.tenant_id=v.tenant_id AND candidate.conversation_id=v.id AND (
          candidate.id=CASE WHEN d.messaging_message_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
            THEN d.messaging_message_id::uuid END
          OR (public.digest(candidate.external_message_id,'sha256')=public.digest(d.messaging_message_id,'sha256')
              AND candidate.external_message_id=d.messaging_message_id))
        HAVING count(*)=1)
    JOIN public.messaging_handoff_intents i ON i.tenant_id=m.tenant_id AND i.id=m.id AND i.conversation_id=v.id
      AND i.handoff_id=h.id AND i.ticket_id=h.zammad_ticket_id AND i.completed_at IS NOT NULL AND i.article_id IS NOT NULL
    JOIN public.messaging_participant_addresses s ON s.tenant_id=c.tenant_id AND s.conversation_id=v.id
      AND s.id=m.sender_address_id
    JOIN public.messaging_participant_addresses dest ON dest.tenant_id=c.tenant_id AND dest.conversation_id=v.id
      AND jsonb_array_length(m.recipient_addresses)=1 AND dest.address_type=m.recipient_addresses#>>'{0,type}'
      AND dest.address_value=m.recipient_addresses#>>'{0,value}'
      AND dest.address_sha256=encode(public.digest(m.recipient_addresses#>>'{0,value}','sha256'),'hex')
      AND (dest.retention_expires_at IS NULL OR dest.retention_expires_at>clock_timestamp())
   WHERE c.tenant_id=app.current_tenant_id() AND c.tenant_id=d.tenant_id
     AND c.id=d.messaging_connection_id AND c.state='WORKING' AND c.legacy_connection_id IS NULL
     -- Reproduce the handoff identity from enqueueCanonicalZammadHandoff before pinning or sending.
     AND i.route_digest=encode(sha256(convert_to(jsonb_build_array('canonical',c.tenant_id,c.id,r.id,v.id,c.version,
       c.channel_type_id,k.channel_key,c.provider_adapter_id,k.provider_key,z.id,z.base_url,
       r.configuration->'zammadHandoff'->>'groupId',v.external_conversation_id,s.id,s.address_type,
       s.address_value)::text,'UTF8')),'hex')
     AND d.connection_id IS NULL AND d.content_redacted_at IS NULL
     AND d.delivery_origin='TICKET' AND d.zammad_article_id ~ '^[1-9][0-9]{0,15}$'
     AND d.request_sha256 IS NOT NULL AND d.bot_content IS NULL AND cardinality(d.mentions)=0
     AND NOT EXISTS (SELECT 1 FROM public.delivery_ticket_links link WHERE link.tenant_id=d.tenant_id
       AND link.delivery_id=d.id AND link.zammad_ticket_id<>h.zammad_ticket_id)
     AND d.messaging_capability_snapshot=r.capability_snapshot
     AND (v.retention_expires_at IS NULL OR v.retention_expires_at>clock_timestamp())
     AND (m.retention_expires_at IS NULL OR m.retention_expires_at>clock_timestamp())
     AND (s.retention_expires_at IS NULL OR s.retention_expires_at>clock_timestamp())
     AND NOT EXISTS (SELECT 1 FROM public.privacy_job_targets p WHERE p.tenant_id=c.tenant_id
       AND (p.target_type,p.target_id) IN (('MESSAGING_CHANNEL_TYPE',c.channel_type_id::text),
         ('MESSAGING_PROVIDER_ADAPTER',c.provider_adapter_id::text),('MESSAGING_CONNECTION',c.id::text),
         ('MESSAGING_CONNECTION_REVISION',r.id::text),('MESSAGING_CONVERSATION',v.id::text),
         ('MESSAGING_MESSAGE',m.id::text),('MESSAGING_PARTICIPANT_ADDRESS',s.id::text),
         ('MESSAGING_PARTICIPANT_ADDRESS',dest.id::text))
       AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))
   FOR SHARE OF c,r,z,v,h,m,i,s,dest
$$;

CREATE FUNCTION app.pin_canonical_delivery_route() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    SELECT binding INTO NEW.canonical_route_digest FROM app.lock_canonical_delivery_route(NEW);
  ELSIF NEW.content_redacted_at IS NOT NULL THEN
    NEW.canonical_route_digest:=NULL;
  ELSIF NEW.canonical_route_digest IS DISTINCT FROM OLD.canonical_route_digest
    OR NEW.messaging_conversation_record_id IS DISTINCT FROM OLD.messaging_conversation_record_id THEN
    RAISE EXCEPTION 'Canonical delivery route is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;

-- Alphabetical order after delivery_outbox_capability_snapshot. Old queued
-- deliveries have no proof of their original route and cannot be sent.
CREATE TRIGGER delivery_outbox_pin_route BEFORE INSERT ON public.delivery_outbox
  FOR EACH ROW WHEN (NEW.messaging_conversation_record_id IS NOT NULL OR NEW.canonical_route_digest IS NOT NULL)
  EXECUTE FUNCTION app.pin_canonical_delivery_route();
CREATE TRIGGER delivery_outbox_preserve_route BEFORE UPDATE OF canonical_route_digest,content_redacted_at,messaging_conversation_record_id
  ON public.delivery_outbox FOR EACH ROW EXECUTE FUNCTION app.pin_canonical_delivery_route();

REVOKE ALL ON FUNCTION app.lock_canonical_delivery_route(public.delivery_outbox),
  app.pin_canonical_delivery_route() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_canonical_delivery_route(public.delivery_outbox) TO wasalx_connector_worker;

CREATE INDEX delivery_canonical_destination_idx ON public.delivery_outbox
  (tenant_id,messaging_conversation_record_id,created_at,id)
  WHERE messaging_conversation_record_id IS NOT NULL
    AND state IN ('QUEUED','FAILED_RETRYABLE','CLAIMED','SENDING','OUTCOME_UNKNOWN','BLOCKED');
