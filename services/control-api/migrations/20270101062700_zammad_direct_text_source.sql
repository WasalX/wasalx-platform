-- The application can ask about a handoff and its original source. Only the
-- worker may see the delivery route, configuration or credential reference.
CREATE FUNCTION app.lock_zammad_reply_source(handoff_value uuid, source_value uuid)
RETURNS boolean
LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER
SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
DECLARE
  source_route public.delivery_outbox;
BEGIN
  IF app.current_tenant_id() IS NULL OR current_setting('transaction_isolation')<>'read committed'
     OR to_regprocedure('app.lock_canonical_delivery_route(public.delivery_outbox)') IS NULL THEN
    RETURN false;
  END IF;

  -- Serialize against handoff creation and confirmation on this conversation.
  PERFORM 1 FROM public.messaging_conversations v JOIN public.messaging_ticket_handoffs h
    ON h.tenant_id=v.tenant_id AND h.messaging_conversation_id=v.id
   WHERE v.tenant_id=app.current_tenant_id() AND h.id=handoff_value FOR UPDATE OF v NOWAIT;
  IF NOT FOUND THEN RETURN false; END IF;

  -- Use the completed inbound article and its immutable handoff evidence for
  -- this read only. No synthetic delivery is inserted and the probe's digest
  -- is discarded. Actual insertion and dispatch pin/check the outbound article.
  SELECT h.tenant_id,h.zammad_ticket_id,i.article_id,i.route_digest,c.id,v.id,
         v.external_conversation_id,m.external_message_id,t.channel_key,r.capability_snapshot
    INTO source_route.tenant_id,source_route.zammad_ticket_id,source_route.zammad_article_id,
         source_route.request_sha256,source_route.messaging_connection_id,
         source_route.messaging_conversation_record_id,source_route.messaging_conversation_id,
         source_route.messaging_message_id,source_route.channel_type,source_route.messaging_capability_snapshot
    FROM public.messaging_ticket_handoffs h
    JOIN public.messaging_handoff_intents i ON i.tenant_id=h.tenant_id AND i.handoff_id=h.id
      AND i.ticket_id=h.zammad_ticket_id AND i.conversation_id=h.messaging_conversation_id
      AND i.id=source_value AND i.completed_at IS NOT NULL AND i.discarded_at IS NULL
    JOIN LATERAL (
      SELECT current_intent.customer_id,current_intent.route_digest FROM public.messaging_handoff_intents current_intent
       WHERE current_intent.tenant_id=h.tenant_id AND current_intent.handoff_id=h.id
       ORDER BY current_intent.completed_at DESC LIMIT 1 FOR SHARE NOWAIT
    ) latest ON latest.customer_id=i.customer_id AND latest.route_digest=i.route_digest
    JOIN public.messaging_conversations v ON v.tenant_id=h.tenant_id AND v.id=h.messaging_conversation_id
    JOIN public.messaging_connections c ON c.tenant_id=v.tenant_id AND c.id=v.connection_id AND c.id=h.messaging_connection_id
    JOIN public.messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.id=c.active_revision_id
    JOIN public.messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
    JOIN public.messaging_messages m ON m.tenant_id=i.tenant_id AND m.id=i.id AND m.conversation_id=v.id
   WHERE h.tenant_id=app.current_tenant_id() AND h.id=handoff_value AND h.state='OPEN'
     AND NOT EXISTS (SELECT FROM public.messaging_ticket_handoffs other
       WHERE other.tenant_id=h.tenant_id AND other.messaging_conversation_id=v.id AND other.id<>h.id)
     AND NOT EXISTS (SELECT FROM public.messaging_handoff_intents pending
       WHERE pending.tenant_id=h.tenant_id AND pending.conversation_id=v.id
         AND pending.attempt_id IS NOT NULL AND pending.completed_at IS NULL)
     AND NOT EXISTS (SELECT FROM public.privacy_jobs j WHERE j.tenant_id=h.tenant_id
       AND j.job_type='DELETE' AND j.state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
     AND NOT EXISTS (SELECT FROM public.privacy_job_targets p JOIN public.privacy_jobs j
       ON j.tenant_id=p.tenant_id AND j.id=p.job_id
       WHERE p.tenant_id=h.tenant_id AND j.job_type IN ('DELETE','RETENTION_SWEEP')
         AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE')
         AND (p.target_type,p.target_id) IN (('ZAMMAD_TICKET',h.zammad_ticket_id),('ZAMMAD_USER',i.customer_id)))
   FOR SHARE OF h,i,v,c,r,t,m NOWAIT;
  IF NOT FOUND THEN RETURN false; END IF;
  source_route.delivery_origin := 'TICKET';
  source_route.mentions := '{}';
  RETURN EXISTS (SELECT FROM app.lock_canonical_delivery_route(source_route) WHERE binding IS NOT NULL);
END $$;

REVOKE ALL ON FUNCTION app.lock_zammad_reply_source(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_zammad_reply_source(uuid,uuid) TO wasalx_app;

-- A later inbound article cannot retarget a queued reply. Privacy redaction
-- clears the entire route under delivery_outbox_route_connection_match.
CREATE FUNCTION app.preserve_zammad_reply_source() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Queued reply source is immutable' USING ERRCODE='23514';
END $$;
REVOKE ALL ON FUNCTION app.preserve_zammad_reply_source() FROM PUBLIC;
CREATE TRIGGER delivery_outbox_preserve_reply_source BEFORE UPDATE OF messaging_message_id ON public.delivery_outbox
  FOR EACH ROW WHEN (OLD.messaging_conversation_record_id IS NOT NULL AND OLD.channel_type NOT IN ('WHATSAPP','EMAIL')
    AND NEW.content_redacted_at IS NULL AND NEW.messaging_message_id IS DISTINCT FROM OLD.messaging_message_id)
  EXECUTE FUNCTION app.preserve_zammad_reply_source();
