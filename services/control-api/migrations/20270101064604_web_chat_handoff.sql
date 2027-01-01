-- The worker may lock the source session, never read its credential hashes
-- or update it. The caller holds the canonical route and privacy locks.
CREATE FUNCTION app.lock_web_chat_handoff(source_id uuid,session_id uuid)
RETURNS TABLE(visitor text,recipient_id uuid,valid_until timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
  SELECT w.visitor_address,b.id,least(w.expires_at,b.retention_expires_at)
    FROM public.messaging_messages m
    JOIN public.messaging_conversations v ON v.tenant_id=m.tenant_id AND v.id=m.conversation_id
    JOIN public.messaging_connections c ON c.tenant_id=v.tenant_id AND c.id=v.connection_id
    JOIN public.messaging_connection_revisions r ON r.tenant_id=c.tenant_id
      AND r.connection_id=c.id AND r.id=c.active_revision_id AND r.state='ACTIVE'
    JOIN public.messaging_participant_addresses b ON b.tenant_id=v.tenant_id
      AND b.conversation_id=v.id AND b.address_type='EXTERNAL_ID' AND b.address_value=c.id::text
      AND b.address_sha256=encode(sha256(convert_to(c.id::text,'UTF8')),'hex')
    JOIN public.messaging_participant_addresses a ON a.tenant_id=m.tenant_id
      AND a.conversation_id=v.id AND a.id=m.sender_address_id AND a.address_type='EXTERNAL_ID'
    JOIN public.web_chat_sessions w ON w.tenant_id=c.tenant_id AND w.connection_id=c.id
      AND w.revision_id=c.active_revision_id AND w.connection_version=c.version
      AND w.visitor_address=a.address_value AND w.id=session_id
   WHERE m.tenant_id=app.current_tenant_id() AND m.id=source_id
     AND m.content=jsonb_build_object('webChat',jsonb_build_object('sessionId',w.id))
     AND m.recipient_addresses=jsonb_build_array(jsonb_build_object('type','EXTERNAL_ID','value',c.id))
     AND w.revoked_at IS NULL AND w.issued_at<=m.received_at AND m.received_at<=clock_timestamp()
     AND w.issued_at<=m.created_at AND w.expires_at>clock_timestamp()
     AND w.issued_at<=m.sent_at AND m.sent_at<=clock_timestamp()
     AND EXISTS (
       SELECT FROM jsonb_array_elements(
         CASE WHEN jsonb_typeof(r.configuration->'allowedOrigins')='array'
           THEN r.configuration->'allowedOrigins' ELSE '[]'::jsonb END
       ) AS allowed(origin)
       WHERE jsonb_typeof(origin)='string'
         AND encode(sha256(convert_to(origin#>>'{}','UTF8')),'hex')=w.origin_hash
     )
   FOR SHARE OF w,b
$$;
REVOKE ALL ON FUNCTION app.lock_web_chat_handoff(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_web_chat_handoff(uuid,uuid) TO wasalx_connector_worker;
