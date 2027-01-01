-- The intent ID is the canonical message ID. No body, provider address, token,
-- or error is copied. A committed attempt is recovery-only, even after a crash.
CREATE TABLE public.messaging_handoff_intents (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  route_digest text NOT NULL CHECK (route_digest ~ '^[0-9a-f]{64}$'),
  attempt_id uuid,
  customer_id text CHECK (customer_id ~ '^[1-9][0-9]{0,15}$'),
  ticket_id text CHECK (ticket_id ~ '^[1-9][0-9]{0,15}$'),
  handoff_id uuid,
  article_id text CHECK (article_id ~ '^[1-9][0-9]{0,15}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  discarded_at timestamptz CHECK (discarded_at IS NULL OR attempt_id IS NULL),
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,id) REFERENCES public.messaging_messages(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,conversation_id) REFERENCES public.messaging_conversations(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,handoff_id) REFERENCES public.messaging_ticket_handoffs(tenant_id,id) ON DELETE CASCADE,
  CHECK ((attempt_id IS NULL) = (customer_id IS NULL)),
  CHECK ((completed_at IS NULL AND article_id IS NULL AND handoff_id IS NULL) OR
         (completed_at IS NOT NULL AND ticket_id IS NOT NULL AND article_id IS NOT NULL AND handoff_id IS NOT NULL AND attempt_id IS NOT NULL))
);
CREATE UNIQUE INDEX messaging_handoff_unconfirmed_idx
  ON public.messaging_handoff_intents (tenant_id,conversation_id)
  WHERE attempt_id IS NOT NULL AND completed_at IS NULL;
CREATE INDEX messaging_handoff_intents_conversation_idx
  ON public.messaging_handoff_intents (tenant_id,conversation_id,created_at,id)
  WHERE completed_at IS NULL AND discarded_at IS NULL;
CREATE INDEX messaging_handoff_intents_ticket_idx
  ON public.messaging_handoff_intents (tenant_id,handoff_id,completed_at DESC);
ALTER TABLE public.messaging_handoff_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messaging_handoff_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.messaging_handoff_intents
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.messaging_handoff_intents FROM PUBLIC;
GRANT SELECT,INSERT (tenant_id,id,conversation_id,route_digest),
  UPDATE (discarded_at,attempt_id,customer_id,ticket_id,handoff_id,article_id,completed_at)
  ON public.messaging_handoff_intents TO wasalx_connector_worker;
CREATE TRIGGER messaging_handoff_intents_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.messaging_handoff_intents
  FOR EACH ROW EXECUTE FUNCTION app.audit_messaging_change();
CREATE TRIGGER messaging_ticket_handoffs_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.messaging_ticket_handoffs
  FOR EACH ROW EXECUTE FUNCTION app.audit_messaging_change();

-- Lock read-only catalog and instance rows without granting worker UPDATE.
CREATE FUNCTION app.lock_handoff_catalog(channel_id uuid,adapter_id uuid,capabilities jsonb)
RETURNS TABLE(channel_key text,provider_key text,instance_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET row_security=on AS $$
  SELECT t.channel_key,a.provider_key,z.id
    FROM public.messaging_channel_types t
    JOIN public.messaging_provider_adapters a ON a.tenant_id=t.tenant_id AND a.channel_type_id=t.id
    JOIN public.zammad_instances z ON z.tenant_id=t.tenant_id AND z.state='WORKING'
   WHERE t.tenant_id=app.current_tenant_id() AND t.id=channel_id AND a.id=adapter_id
     AND t.state='ACTIVE' AND a.state='ACTIVE' AND a.capability_snapshot=capabilities
     AND t.channel_key NOT IN ('WHATSAPP','EMAIL')
   FOR SHARE OF t,a,z
$$;
REVOKE ALL ON FUNCTION app.lock_handoff_catalog(uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_handoff_catalog(uuid,uuid,jsonb) TO wasalx_connector_worker;
