-- A reservation is not a grant. Only the scanner worker can bind stored bytes.
CREATE TABLE public.web_chat_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  visitor_address text NOT NULL CHECK (visitor_address ~ '^(anonymous|verified):[a-f0-9]{64}$'),
  direction text NOT NULL DEFAULT 'INBOUND' CHECK (direction='INBOUND'),
  operation_hash text NOT NULL CHECK (operation_hash ~ '^[a-f0-9]{64}$'),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  mime_type text NOT NULL CHECK (length(mime_type) BETWEEN 1 AND 128),
  byte_size integer NOT NULL CHECK (byte_size>0),
  media_object_id uuid,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL CHECK (expires_at>created_at),
  UNIQUE (tenant_id,connection_id,visitor_address,direction,operation_hash),
  FOREIGN KEY (tenant_id,connection_id) REFERENCES public.messaging_connections(tenant_id,id),
  FOREIGN KEY (tenant_id,media_object_id) REFERENCES public.media_objects(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX web_chat_upload_subject ON public.web_chat_uploads (tenant_id,visitor_address,id);
CREATE INDEX web_chat_upload_media ON public.web_chat_uploads (tenant_id,media_object_id);
CREATE INDEX web_chat_upload_content ON public.web_chat_uploads (tenant_id,content_sha256);
CREATE INDEX web_chat_upload_expiry ON public.web_chat_uploads (tenant_id,expires_at);

CREATE TRIGGER web_chat_upload_privacy_fence BEFORE INSERT OR UPDATE OR DELETE ON public.web_chat_uploads
  FOR EACH STATEMENT EXECUTE FUNCTION app.lock_privacy_scoped_write();

ALTER TABLE public.web_chat_uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.web_chat_uploads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.web_chat_uploads
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());

REVOKE ALL ON public.web_chat_uploads FROM PUBLIC,wasalx_app,wasalx_connector_worker,wasalx_provisioner;
GRANT SELECT,INSERT (tenant_id,connection_id,visitor_address,operation_hash,content_sha256,mime_type,byte_size,expires_at)
  ON public.web_chat_uploads TO wasalx_app;
GRANT SELECT,UPDATE (media_object_id),DELETE ON public.web_chat_uploads TO wasalx_connector_worker;
