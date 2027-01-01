-- A revision can be replaced by one with identical capabilities. Pin the
-- admitted route, including the exact source message and destination, without
-- copying credentials, addresses or message bodies into another column.
ALTER TABLE public.delivery_outbox ADD COLUMN canonical_route_digest bytea;

-- The worker may lock the catalog and instance through this tenant-bound read
-- without UPDATE grants on either. Only the worker can read the result.
CREATE FUNCTION app.lock_canonical_delivery_route(d public.delivery_outbox)
RETURNS TABLE (binding bytea, route jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT sha256(convert_to(jsonb_build_array(
           d.tenant_id,d.id,d.message_body,d.content_type,d.reply_to_message_id,d.zammad_article_id,
           c.id,c.provider_connection_id,c.secret_reference,r.id,t.id,t.channel_key,a.id,a.provider_key,
           h.id,h.zammad_instance_id,h.zammad_ticket_id,h.zammad_group_id,
           v.id,v.external_conversation_id,m.id,m.external_message_id,m.direction,m.message_type,
           s.id,s.address_type,s.address_value,m.recipient_addresses,m.content
         )::text,'UTF8')),
         jsonb_build_object(
           'tenantId',c.tenant_id,'connectionId',c.id,'revisionId',r.id,'channelType',t.channel_key,
           'connectionVersion',c.version::text,'provider',a.provider_key,'configuration',r.configuration,'secretReference',c.secret_reference,
           'providerConnectionId',c.provider_connection_id,'conversationId',v.external_conversation_id,
           'direction',m.direction,'sender',jsonb_build_object('type',s.address_type,'value',s.address_value),
           'recipients',m.recipient_addresses,'messageType',m.message_type,
           'threadExternalId',m.content->'threadExternalId','commentId',m.content->'commentId',
           'sourceId',m.external_message_id,'sourceTime',m.sent_at)
    FROM public.messaging_connections c
    JOIN public.messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
      AND r.id=c.active_revision_id AND r.state='ACTIVE'
    JOIN public.messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
      AND t.channel_key=d.channel_type AND t.state='ACTIVE'
    JOIN public.messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
      AND a.channel_type_id=t.id AND a.state='ACTIVE'
    JOIN public.messaging_conversations v ON v.tenant_id=c.tenant_id AND v.connection_id=c.id
      AND v.channel_type_id=t.id AND v.id=d.messaging_conversation_record_id
      AND v.external_conversation_id=d.messaging_conversation_id AND v.state='OPEN'
    JOIN public.messaging_ticket_handoffs h ON h.tenant_id=c.tenant_id AND h.messaging_connection_id=c.id
      AND h.messaging_conversation_id=v.id AND h.channel_type_id=t.id
      AND h.zammad_ticket_id=d.zammad_ticket_id AND h.state IN ('OPEN','RESOLVED')
    JOIN public.zammad_instances z ON z.tenant_id=h.tenant_id AND z.id=h.zammad_instance_id AND z.state='WORKING'
    JOIN public.messaging_messages m ON m.tenant_id=c.tenant_id AND m.conversation_id=v.id
      AND m.external_message_id=d.messaging_message_id AND m.redacted_at IS NULL
    JOIN public.messaging_participant_addresses s ON s.tenant_id=c.tenant_id AND s.conversation_id=v.id
      AND s.id=m.sender_address_id
   WHERE c.tenant_id=app.current_tenant_id() AND c.tenant_id=d.tenant_id
     AND c.id=d.messaging_connection_id AND c.state='WORKING' AND c.legacy_connection_id IS NULL
     AND d.connection_id IS NULL AND d.content_redacted_at IS NULL
     AND d.messaging_capability_snapshot=r.capability_snapshot AND r.capability_snapshot=a.capability_snapshot
     AND (v.retention_expires_at IS NULL OR v.retention_expires_at>clock_timestamp())
     AND (m.retention_expires_at IS NULL OR m.retention_expires_at>clock_timestamp())
     AND (s.retention_expires_at IS NULL OR s.retention_expires_at>clock_timestamp())
     AND NOT EXISTS (SELECT 1 FROM public.privacy_job_targets p WHERE p.tenant_id=c.tenant_id
       AND (p.target_type,p.target_id) IN (('MESSAGING_CHANNEL_TYPE',t.id::text),
         ('MESSAGING_PROVIDER_ADAPTER',a.id::text),('MESSAGING_CONNECTION',c.id::text),
         ('MESSAGING_CONNECTION_REVISION',r.id::text),('MESSAGING_CONVERSATION',v.id::text),
         ('MESSAGING_MESSAGE',m.id::text),('MESSAGING_PARTICIPANT_ADDRESS',s.id::text))
       AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))
   FOR SHARE OF c,r,t,a,v,h,z,m,s
$$;

CREATE FUNCTION app.pin_canonical_delivery_route() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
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
