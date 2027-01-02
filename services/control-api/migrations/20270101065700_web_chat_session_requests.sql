-- Session erasure must not let a retry recreate the visitor or issue a new
-- bearer. Keep only the creation claim for the lifetime of its revision.
CREATE TABLE public.web_chat_session_requests (
  tenant_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY (tenant_id,revision_id,request_hash),
  FOREIGN KEY (tenant_id,revision_id)
    REFERENCES public.messaging_connection_revisions(tenant_id,id) ON DELETE CASCADE
);

ALTER TABLE public.web_chat_session_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.web_chat_session_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.web_chat_session_requests
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.web_chat_session_requests
  FROM PUBLIC,wasalx_app,wasalx_connector_worker,wasalx_provisioner;
GRANT INSERT ON public.web_chat_session_requests TO wasalx_app;
