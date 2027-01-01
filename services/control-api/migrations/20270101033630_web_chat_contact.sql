-- Optional, unverified contact context. It expires and is erased with the session.
ALTER TABLE public.web_chat_sessions
  ADD COLUMN contact_name text CHECK (length(contact_name) BETWEEN 1 AND 128 AND contact_name !~ '[[:cntrl:]]'),
  ADD COLUMN contact_email text CHECK (length(contact_email) BETWEEN 1 AND 254 AND contact_email !~ '[[:cntrl:][:space:]]');
GRANT SELECT (contact_name,contact_email) ON public.web_chat_sessions TO wasalx_connector_worker;

-- The shared public resolver starts with a digest before it knows the tenant.
CREATE INDEX messaging_active_route_digest ON public.messaging_webhook_routes (route_token_hash)
  WHERE state='ACTIVE';
