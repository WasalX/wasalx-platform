-- The worker can neither update sessions (required for FOR SHARE) nor read
-- origin/token hashes. Lock only the sending visitor's live session through
-- the outbox commit, without granting either privilege.
CREATE FUNCTION app.lock_web_chat_reply_session(
  session_value uuid, connection_value uuid, revision_value uuid,
  version_value bigint, visitor_value text, source_time timestamptz
) RETURNS TABLE (id uuid, expires_at timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT s.id,s.expires_at
    FROM public.web_chat_sessions s
    JOIN public.messaging_connections c ON c.tenant_id=s.tenant_id AND c.id=s.connection_id
      AND c.active_revision_id=s.revision_id AND c.version=s.connection_version
    JOIN public.messaging_connection_revisions r ON r.tenant_id=c.tenant_id
      AND r.connection_id=c.id AND r.id=c.active_revision_id
   WHERE s.tenant_id=app.current_tenant_id() AND s.id=session_value
     AND s.connection_id=connection_value AND s.revision_id=revision_value
     AND s.connection_version=version_value AND s.visitor_address=visitor_value
     AND c.state='WORKING' AND r.state='ACTIVE' AND s.revoked_at IS NULL
     AND s.issued_at<=source_time AND source_time<=clock_timestamp()
     AND s.expires_at>clock_timestamp()
     AND EXISTS (
       SELECT FROM jsonb_array_elements_text(r.configuration->'allowedOrigins') AS allowed(origin)
       WHERE encode(sha256(convert_to(allowed.origin,'UTF8')),'hex')=s.origin_hash
     )
   FOR SHARE OF s
$$;
REVOKE ALL ON FUNCTION app.lock_web_chat_reply_session(uuid,uuid,uuid,bigint,text,timestamptz)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_web_chat_reply_session(uuid,uuid,uuid,bigint,text,timestamptz)
  TO wasalx_connector_worker;
