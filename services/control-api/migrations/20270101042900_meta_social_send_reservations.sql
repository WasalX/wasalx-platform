-- The canonical dispatcher locks the outbox through POST. Reference its
-- already committed attempt instead, avoiding a conflicting FK key-share lock
-- on the outbox from the independent reservation transaction.
CREATE TABLE public.meta_social_send_reservations (
  tenant_id uuid NOT NULL,
  delivery_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  request_sha256 text CHECK (request_sha256 ~ '^[a-f0-9]{64}$'),
  private_reply_sha256 text CHECK (private_reply_sha256 ~ '^[a-f0-9]{64}$'),
  graph_id text CHECK (length(graph_id) BETWEEN 1 AND 512 AND graph_id !~ '[[:space:]]'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,delivery_id),
  UNIQUE (tenant_id,attempt_id),
  FOREIGN KEY (tenant_id,attempt_id) REFERENCES public.delivery_attempts(tenant_id,id) ON DELETE CASCADE,
  CHECK (request_sha256 IS NOT NULL OR graph_id IS NULL)
);
CREATE UNIQUE INDEX meta_social_one_private_reply
  ON public.meta_social_send_reservations (tenant_id,private_reply_sha256)
  WHERE private_reply_sha256 IS NOT NULL;
ALTER TABLE public.meta_social_send_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meta_social_send_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.meta_social_send_reservations
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.meta_social_send_reservations
  FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;
GRANT SELECT, INSERT (tenant_id,delivery_id,attempt_id,request_sha256,private_reply_sha256),
  UPDATE (graph_id) ON public.meta_social_send_reservations TO wasalx_connector_worker;

-- Redact alongside the outbox, retaining only the opaque single-use fence
-- until the parent attempt is removed. No content or peer IDs are copied.
CREATE FUNCTION app.redact_meta_social_reservation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  UPDATE public.meta_social_send_reservations SET request_sha256=NULL,graph_id=NULL
    WHERE tenant_id=NEW.tenant_id AND delivery_id=NEW.id;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.redact_meta_social_reservation() FROM PUBLIC,wasalx_app;
CREATE TRIGGER redact_meta_social_reservation AFTER UPDATE OF content_redacted_at ON public.delivery_outbox
  FOR EACH ROW WHEN (OLD.content_redacted_at IS NULL AND NEW.content_redacted_at IS NOT NULL
                     AND OLD.channel_type IN ('INSTAGRAM','MESSENGER'))
  EXECUTE FUNCTION app.redact_meta_social_reservation();
