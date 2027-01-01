-- Reuse the forced-RLS, tenant-FK attempt. A dispatch rollback must not
-- erase a request that may already have reached the provider.
ALTER TABLE public.delivery_attempts
  ADD COLUMN tiktok_reply_deadline timestamptz,
  ADD COLUMN tiktok_reply_subject bytea;

CREATE INDEX delivery_attempts_tiktok_window_idx ON public.delivery_attempts
  (tenant_id,tiktok_reply_subject,tiktok_reply_deadline DESC)
  WHERE tiktok_reply_deadline IS NOT NULL;

-- The subject is a tenant/account-scoped digest, never a raw address. Erasing
-- it leaves an unattributed charge until the window closes. No FK to a
-- deletable conversation, address or source message can refund a send.
CREATE FUNCTION app.guard_tiktok_reply_claim() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.tiktok_reply_deadline IS NULL AND NEW.tiktok_reply_subject IS NULL THEN RETURN NEW; END IF;
  ELSIF OLD.tiktok_reply_deadline IS NULL AND NEW.tiktok_reply_deadline IS NULL
    AND NEW.tiktok_reply_subject IS NULL THEN RETURN NEW;
  ELSIF (NEW.tenant_id,NEW.id,NEW.delivery_id,NEW.attempt_number) IS NOT DISTINCT FROM
        (OLD.tenant_id,OLD.id,OLD.delivery_id,OLD.attempt_number) THEN
    IF OLD.tiktok_reply_deadline IS NULL AND octet_length(NEW.tiktok_reply_subject)=32
      AND pg_has_role(current_user,'wasalx_connector_worker','MEMBER')
      AND OLD.state='SENDING' AND OLD.finished_at IS NULL AND OLD.external_message_id IS NULL
      AND EXISTS (SELECT 1 FROM public.delivery_outbox d
        WHERE d.tenant_id=OLD.tenant_id AND d.id=OLD.delivery_id AND d.attempts=OLD.attempt_number
          AND d.state='SENDING' AND d.channel_type='TIKTOK' AND d.content_redacted_at IS NULL
          AND d.lease_expires_at=NEW.tiktok_reply_deadline AND d.lease_expires_at>clock_timestamp())
    THEN RETURN NEW; END IF;
    IF NEW.tiktok_reply_deadline=OLD.tiktok_reply_deadline AND (
      NEW.tiktok_reply_subject IS NOT DISTINCT FROM OLD.tiktok_reply_subject OR
      (NEW.tiktok_reply_subject IS NULL AND EXISTS (
        SELECT 1 FROM public.delivery_outbox WHERE tenant_id=OLD.tenant_id
          AND id=OLD.delivery_id AND content_redacted_at IS NOT NULL))
    ) THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'TikTok delivery claim is immutable' USING ERRCODE='23514';
END $$;

CREATE TRIGGER tiktok_reply_claim_guard BEFORE INSERT OR UPDATE OF
  id,tenant_id,delivery_id,attempt_number,tiktok_reply_subject,tiktok_reply_deadline
  ON public.delivery_attempts FOR EACH ROW EXECUTE FUNCTION app.guard_tiktok_reply_claim();

-- Block direct and cascading deletes alike. Workspace removal is the
-- existing tenant FK cascade and may destroy all of its receipts together.
CREATE FUNCTION app.retain_tiktok_reply_claim() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.tenants WHERE id=OLD.tenant_id) THEN
    RAISE EXCEPTION 'TikTok delivery claim is immutable' USING ERRCODE='23514';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER tiktok_reply_claim_retention BEFORE DELETE ON public.delivery_attempts
  FOR EACH ROW WHEN (OLD.tiktok_reply_deadline IS NOT NULL)
  EXECUTE FUNCTION app.retain_tiktok_reply_claim();

CREATE FUNCTION app.redact_tiktok_reply_claim() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  UPDATE public.delivery_attempts SET tiktok_reply_subject=NULL
    WHERE tenant_id=NEW.tenant_id AND delivery_id=NEW.id AND tiktok_reply_subject IS NOT NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER tiktok_reply_delivery_redaction AFTER UPDATE OF content_redacted_at ON public.delivery_outbox
  FOR EACH ROW WHEN (OLD.channel_type='TIKTOK' AND OLD.content_redacted_at IS NULL AND NEW.content_redacted_at IS NOT NULL)
  EXECUTE FUNCTION app.redact_tiktok_reply_claim();

CREATE TRIGGER tiktok_reply_claim_audit AFTER UPDATE OF tiktok_reply_subject ON public.delivery_attempts
  FOR EACH ROW WHEN (OLD.tiktok_reply_subject IS DISTINCT FROM NEW.tiktok_reply_subject)
  EXECUTE FUNCTION app.audit_messaging_change();

-- Permit the worker to check and lock the provider catalog without direct
-- access to either catalog table.
CREATE FUNCTION app.lock_tiktok_catalog(channel_id uuid,adapter_id uuid,snapshot jsonb)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT true FROM public.messaging_channel_types t
    JOIN public.messaging_provider_adapters a ON a.tenant_id=t.tenant_id AND a.channel_type_id=t.id
    WHERE t.tenant_id=app.current_tenant_id() AND t.id=channel_id AND t.channel_key='TIKTOK'
      AND t.state='ACTIVE' AND a.id=adapter_id AND a.provider_key='tiktok'
      AND a.state='ACTIVE' AND a.capability_snapshot=snapshot
    FOR SHARE OF t,a
$$;
REVOKE ALL ON FUNCTION app.guard_tiktok_reply_claim(),app.redact_tiktok_reply_claim(),
  app.retain_tiktok_reply_claim(),app.lock_tiktok_catalog(uuid,uuid,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_tiktok_catalog(uuid,uuid,jsonb) TO wasalx_connector_worker;
