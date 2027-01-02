-- Keep only the original source and delivery-scoped binding while the SMS body survives.
CREATE TABLE public.sms_delivery_owners (
  tenant_id uuid NOT NULL, id uuid NOT NULL, source_id uuid NOT NULL,
  recipient_binding bytea NOT NULL CHECK (octet_length(recipient_binding)=32),
  PRIMARY KEY (tenant_id,id,source_id,recipient_binding),
  FOREIGN KEY (tenant_id,id) REFERENCES public.delivery_outbox(tenant_id,id) ON DELETE CASCADE
);
ALTER TABLE public.sms_delivery_owners ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_delivery_owners FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sms_delivery_owners
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.sms_delivery_owners FROM PUBLIC,wasalx_app,wasalx_provisioner,wasalx_connector_worker;
GRANT SELECT,INSERT,DELETE ON public.sms_delivery_owners TO wasalx_connector_worker;
CREATE TRIGGER sms_owner_privacy BEFORE INSERT OR DELETE ON public.sms_delivery_owners
  FOR EACH STATEMENT EXECUTE FUNCTION app.lock_privacy_scoped_write();
CREATE TRIGGER sms_owner_audit AFTER INSERT OR DELETE ON public.sms_delivery_owners
  FOR EACH ROW EXECUTE FUNCTION app.audit_messaging_change();
