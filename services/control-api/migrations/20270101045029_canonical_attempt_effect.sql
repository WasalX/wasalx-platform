-- Pin the exact sending row, even after privacy removes both provider IDs.
-- The existing (tenant_id,id) key on attempts is unique since 0175.
ALTER TABLE public.delivery_outbox
  ADD COLUMN canonical_effect_attempt_id uuid,
  ADD COLUMN canonical_effect_xid xid8,
  ADD CONSTRAINT delivery_canonical_effect_attempt_fk
    FOREIGN KEY (tenant_id,canonical_effect_attempt_id) REFERENCES public.delivery_attempts(tenant_id,id);
CREATE INDEX delivery_canonical_effect_attempt_idx ON public.delivery_outbox (tenant_id,canonical_effect_attempt_id)
  WHERE canonical_effect_attempt_id IS NOT NULL;
CREATE INDEX delivery_canonical_effect_xid_idx ON public.delivery_outbox (canonical_effect_xid,tenant_id)
  WHERE canonical_effect_xid IS NOT NULL;

-- 0137's digest function is STRICT. A native delivery has no legacy connection,
-- so bind its evidence to the messaging connection instead. Never switch a
-- delivery between the two authorities, including when clearing evidence.
CREATE OR REPLACE FUNCTION app.preserve_delivery_external_message_digest()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,app,pg_temp AS $$
DECLARE expected_digest text;
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.canonical_effect_attempt_id IS NOT NULL OR NEW.canonical_effect_xid IS NOT NULL OR (NEW.connection_id IS NULL AND
       (NEW.external_message_id IS NOT NULL OR NEW.external_message_id_sha256 IS NOT NULL
        OR NEW.state IN ('SENT','DELIVERED','READ'))) THEN
      RAISE EXCEPTION 'Caller cannot insert canonical provider evidence' USING ERRCODE='23514';
    END IF;
    IF NEW.external_message_id IS NOT NULL THEN
      NEW.external_message_id_sha256:=app.delivery_external_message_sha256(
        NEW.tenant_id,NEW.connection_id,NEW.external_message_id
      );
    END IF;
    RETURN NEW;
  END IF;
  IF (OLD.connection_id IS NULL) <> (NEW.connection_id IS NULL) THEN
    RAISE EXCEPTION 'Delivery connection authority is immutable' USING ERRCODE='23514';
  END IF;
  IF (NEW.canonical_effect_attempt_id,NEW.canonical_effect_xid)
     IS DISTINCT FROM (OLD.canonical_effect_attempt_id,OLD.canonical_effect_xid) THEN
    RAISE EXCEPTION 'Canonical effect attempt is immutable' USING ERRCODE='23514';
  END IF;
  IF OLD.canonical_effect_xid=pg_current_xact_id_if_assigned() THEN
    RAISE EXCEPTION 'Canonical acceptance cannot be changed before commit' USING ERRCODE='23514';
  END IF;
  -- A receipt may advance delivery status or report terminal failure. It
  -- cannot reopen an accepted send or change which attempt was accepted.
  IF OLD.canonical_effect_attempt_id IS NOT NULL AND (
       NEW.attempts<>OLD.attempts OR (NEW.state<>OLD.state AND NOT (
         (OLD.state='SENT' AND NEW.state IN ('DELIVERED','READ','FAILED_TERMINAL'))
         OR (OLD.state='DELIVERED' AND NEW.state='READ')))) THEN
    RAISE EXCEPTION 'Canonical effect cannot be reassigned or reopened' USING ERRCODE='23514';
  END IF;
  IF NEW.connection_id IS NULL AND NEW.messaging_connection_id IS DISTINCT FROM OLD.messaging_connection_id THEN
    RAISE EXCEPTION 'Delivery messaging connection is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.connection_id IS NULL AND NEW.external_message_id IS DISTINCT FROM OLD.external_message_id THEN
    IF NEW.external_message_id IS NULL THEN
      IF NEW.content_redacted_at IS NULL OR NOT app.meta_direct_privacy_target_authorized('DELIVERY',OLD.id::text) THEN
        RAISE EXCEPTION 'Canonical provider evidence requires privacy redaction' USING ERRCODE='23514';
      END IF;
    ELSIF NOT pg_has_role(current_user,'wasalx_connector_worker','MEMBER')
       OR OLD.external_message_id IS NOT NULL OR OLD.external_message_id_sha256 IS NOT NULL
       OR OLD.state<>'SENDING' OR OLD.lease_id IS NULL OR OLD.lease_expires_at IS NULL
       OR OLD.lease_expires_at<=transaction_timestamp() OR NEW.attempts<>OLD.attempts
       OR NEW.state<>'SENT' OR NEW.lease_id IS NOT NULL OR NEW.lease_expires_at IS NOT NULL
       OR NEW.safe_error IS NOT NULL OR NEW.content_redacted_at IS NOT NULL
       OR length(NEW.external_message_id) NOT BETWEEN 1 AND 512
       OR NEW.external_message_id ~ '[[:cntrl:]]|^[[:space:]]|[[:space:]]$'
       OR NEW.external_message_id=NEW.id::text THEN
      RAISE EXCEPTION 'Canonical provider evidence requires a worker success' USING ERRCODE='23514';
    ELSE
      SELECT a.id INTO NEW.canonical_effect_attempt_id FROM public.delivery_attempts a
        WHERE a.tenant_id=OLD.tenant_id AND a.delivery_id=OLD.id AND a.attempt_number=OLD.attempts
          AND a.state='SENDING' AND a.finished_at IS NULL AND a.external_message_id IS NULL
        FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Canonical provider evidence requires a sending attempt' USING ERRCODE='23514';
      END IF;
      NEW.canonical_effect_xid:=pg_current_xact_id();
    END IF;
  END IF;
  IF NEW.connection_id IS NULL AND NEW.state IN ('SENT','DELIVERED','READ')
     AND (NEW.canonical_effect_attempt_id IS NULL OR (NEW.external_message_id IS NULL AND NEW.content_redacted_at IS NULL)) THEN
    RAISE EXCEPTION 'Canonical success requires provider evidence' USING ERRCODE='23514';
  END IF;
  IF OLD.external_message_id_sha256 IS NOT NULL
     AND NEW.external_message_id_sha256 IS DISTINCT FROM OLD.external_message_id_sha256 THEN
    RAISE EXCEPTION 'delivery external-message digest is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.external_message_id IS NOT NULL THEN
    expected_digest:=app.delivery_external_message_sha256(
      NEW.tenant_id,COALESCE(NEW.connection_id,NEW.messaging_connection_id),NEW.external_message_id
    );
    IF OLD.external_message_id_sha256 IS NOT NULL
       AND OLD.external_message_id_sha256 IS DISTINCT FROM expected_digest THEN
      RAISE EXCEPTION 'delivery external-message identity is immutable' USING ERRCODE='23514';
    END IF;
    NEW.external_message_id_sha256:=expected_digest;
  ELSE
    NEW.external_message_id_sha256:=OLD.external_message_id_sha256;
  END IF;
  RETURN NEW;
END;
$$;

-- 0137 already covers every external ID change. Also guard updates that
-- leave it untouched, including counter-only writes after redaction.
CREATE TRIGGER delivery_canonical_effect_immutable
BEFORE UPDATE ON public.delivery_outbox
FOR EACH ROW WHEN (OLD.external_message_id IS NOT DISTINCT FROM NEW.external_message_id
  AND (OLD.connection_id IS NULL OR NEW.canonical_effect_attempt_id IS DISTINCT FROM OLD.canonical_effect_attempt_id
    OR NEW.canonical_effect_xid IS DISTINCT FROM OLD.canonical_effect_xid))
EXECUTE FUNCTION app.preserve_delivery_external_message_digest();

-- Workers have no general channel or adapter catalog access. Read only the
-- current tenant's stored delivery, never a caller-supplied row. VOLATILE sees
-- the outbox update in the worker's data-modifying CTE before the attempt.
CREATE FUNCTION app.canonical_attempt_route_matches(delivery_value uuid)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.delivery_outbox d
    JOIN public.messaging_connections c
      ON c.tenant_id=d.tenant_id AND c.id=d.messaging_connection_id
      AND c.legacy_connection_id IS NULL AND c.state='WORKING'
    JOIN public.messaging_connection_revisions r
      ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.id=c.active_revision_id
      AND r.state='ACTIVE' AND r.capability_snapshot=d.messaging_capability_snapshot
    JOIN public.messaging_channel_types t
      ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id AND t.channel_key=d.channel_type AND t.state='ACTIVE'
    JOIN public.messaging_provider_adapters a
      ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id AND a.channel_type_id=t.id
      AND a.state='ACTIVE' AND a.provider_key NOT IN ('meta','waha') AND a.capability_snapshot=r.capability_snapshot
    JOIN public.messaging_conversations v
      ON v.tenant_id=c.tenant_id AND v.connection_id=c.id AND v.channel_type_id=t.id
      AND v.id=d.messaging_conversation_record_id AND v.external_conversation_id=d.messaging_conversation_id
      AND v.state='OPEN' AND v.legacy_whatsapp_group_id IS NULL
    JOIN public.messaging_ticket_handoffs h
      ON h.tenant_id=c.tenant_id AND h.messaging_connection_id=c.id AND h.messaging_conversation_id=v.id
      AND h.channel_type_id=t.id AND h.zammad_ticket_id=d.zammad_ticket_id AND h.state IN ('OPEN','RESOLVED')
    JOIN public.zammad_instances z
      ON z.tenant_id=h.tenant_id AND z.id=h.zammad_instance_id AND z.state='WORKING'
    JOIN public.messaging_messages m
      ON m.tenant_id=v.tenant_id AND m.conversation_id=v.id
      AND m.id=(SELECT (array_agg(candidate.id))[1] FROM public.messaging_messages candidate
        WHERE candidate.tenant_id=v.tenant_id AND candidate.conversation_id=v.id AND (
          candidate.id=CASE WHEN d.messaging_message_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
            THEN d.messaging_message_id::uuid END OR candidate.external_message_id=d.messaging_message_id)
        HAVING count(*)=1)
      AND m.redacted_at IS NULL AND m.legacy_normalized_message_id IS NULL
    JOIN public.messaging_participant_addresses sender
      ON sender.tenant_id=v.tenant_id AND sender.conversation_id=v.id AND sender.id=m.sender_address_id
    JOIN public.messaging_participant_addresses dest
      ON dest.tenant_id=v.tenant_id AND dest.conversation_id=v.id AND jsonb_array_length(m.recipient_addresses)=1
      AND dest.address_type=m.recipient_addresses#>>'{0,type}' AND dest.address_value=m.recipient_addresses#>>'{0,value}'
      AND dest.address_sha256=encode(public.digest(m.recipient_addresses#>>'{0,value}','sha256'),'hex')
    WHERE d.tenant_id=app.current_tenant_id() AND d.id=delivery_value AND d.connection_id IS NULL
      AND d.content_redacted_at IS NULL AND d.delivery_origin='TICKET' AND d.request_sha256 IS NOT NULL
      AND d.zammad_article_id ~ '^[1-9][0-9]{0,15}$' AND d.batch_id IS NULL
      AND d.meta_billing_snapshot IS NULL AND d.meta_billing_snapshot_sha256 IS NULL
      AND (v.retention_expires_at IS NULL OR v.retention_expires_at>transaction_timestamp())
      AND (m.retention_expires_at IS NULL OR m.retention_expires_at>transaction_timestamp())
      AND (sender.retention_expires_at IS NULL OR sender.retention_expires_at>transaction_timestamp())
      AND (dest.retention_expires_at IS NULL OR dest.retention_expires_at>transaction_timestamp())
      AND NOT EXISTS (SELECT 1 FROM public.delivery_ticket_links link
        WHERE link.tenant_id=d.tenant_id AND link.delivery_id=d.id AND link.zammad_ticket_id<>h.zammad_ticket_id)
      AND NOT app.delivery_has_active_privacy_target(d.id)
      AND NOT EXISTS (SELECT 1 FROM public.privacy_job_targets p WHERE p.tenant_id=d.tenant_id
        AND (p.target_type,p.target_id) IN (('MESSAGING_CHANNEL_TYPE',t.id::text),
          ('MESSAGING_PROVIDER_ADAPTER',a.id::text),('MESSAGING_CONNECTION',c.id::text),
          ('MESSAGING_CONNECTION_REVISION',r.id::text),('MESSAGING_CONVERSATION',v.id::text),
          ('MESSAGING_MESSAGE',m.id::text),('MESSAGING_PARTICIPANT_ADDRESS',sender.id::text),
          ('MESSAGING_PARTICIPANT_ADDRESS',dest.id::text))
        AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))
    FOR SHARE OF c,r,t,a,v,h,z,m,sender,dest
  )
$$;
REVOKE ALL ON FUNCTION app.canonical_attempt_route_matches(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.canonical_attempt_route_matches(uuid) TO wasalx_connector_worker;

-- Check the final rows, not just the outbox image in the worker's modifying
-- CTE. No later statement may detach the route or fence it before commit.
CREATE FUNCTION app.check_canonical_effect_pair() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.delivery_outbox d
    JOIN public.delivery_attempts a ON a.tenant_id=d.tenant_id AND a.delivery_id=d.id
      AND a.id=d.canonical_effect_attempt_id AND a.attempt_number=d.attempts
    WHERE d.tenant_id=NEW.tenant_id AND d.id=NEW.id AND d.canonical_effect_attempt_id=NEW.canonical_effect_attempt_id
      AND d.state='SENT' AND a.state='SENT' AND a.finished_at=NEW.updated_at
      AND d.external_message_id=NEW.external_message_id AND a.external_message_id=d.external_message_id
      AND d.external_message_id_sha256=NEW.external_message_id_sha256
      AND d.lease_id IS NULL AND d.lease_expires_at IS NULL AND d.safe_error IS NULL AND a.safe_error IS NULL
      AND app.canonical_attempt_route_matches(d.id)
  ) THEN
    RAISE EXCEPTION 'Canonical success requires a matching accepted attempt' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.check_canonical_effect_pair() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER delivery_canonical_effect_pair AFTER UPDATE ON public.delivery_outbox
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.canonical_effect_attempt_id IS NULL AND NEW.canonical_effect_attempt_id IS NOT NULL)
  EXECUTE FUNCTION app.check_canonical_effect_pair();

-- SET CONSTRAINTS can drain the deferred event before COMMIT. Recheck the
-- route after any later write to its inputs, once per statement. The full
-- transaction ID survives savepoints and excludes subsequent privacy jobs.
CREATE FUNCTION app.recheck_canonical_effect_routes() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
BEGIN
  IF EXISTS (
    SELECT FROM public.delivery_outbox d
    WHERE d.canonical_effect_xid=pg_current_xact_id_if_assigned()
      AND (d.tenant_id IS DISTINCT FROM NULLIF(current_setting('app.tenant_id',true),'')::uuid
        OR NOT app.canonical_attempt_route_matches(d.id))
  ) THEN
    RAISE EXCEPTION 'Canonical success requires a matching accepted attempt' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.recheck_canonical_effect_routes() FROM PUBLIC;
DO $$ DECLARE relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'messaging_ticket_handoffs','zammad_instances','delivery_ticket_links','privacy_jobs','privacy_job_targets',
    'messaging_connections','messaging_connection_revisions','messaging_channel_types','messaging_provider_adapters',
    'messaging_conversations','messaging_messages','messaging_participant_addresses'
  ] LOOP
    EXECUTE format('CREATE TRIGGER canonical_effect_route_guard AFTER INSERT OR UPDATE OR DELETE ON public.%I
      FOR EACH STATEMENT EXECUTE FUNCTION app.recheck_canonical_effect_routes()',relation_name);
  END LOOP;
END $$;

-- Keep 0170's invoker rights, worker check, identity, billing and redaction
-- guards. Only the native route may finish without a legacy connection.
CREATE OR REPLACE FUNCTION app.preserve_meta_attempt_effect() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  IF OLD.meta_billing_admission IS NOT NULL AND NOT(OLD.meta_billing_admission ? 'redacted') THEN
   RAISE EXCEPTION 'Meta attempted request evidence must be retained' USING ERRCODE='55000'; END IF;
  IF EXISTS (SELECT 1 FROM public.delivery_outbox d WHERE d.tenant_id=OLD.tenant_id AND d.id=OLD.delivery_id
    AND d.canonical_effect_attempt_id=OLD.id) THEN
   RAISE EXCEPTION 'Canonical attempted request evidence must be retained' USING ERRCODE='55000'; END IF;
  RETURN OLD;
 END IF;
 IF TG_OP='INSERT' THEN
  IF NEW.external_message_id IS NOT NULL THEN RAISE EXCEPTION 'Caller cannot insert provider effect evidence' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF OLD.state='SENT' AND
    (NEW.id,NEW.tenant_id,NEW.delivery_id,NEW.attempt_number,NEW.state,NEW.started_at,NEW.finished_at,NEW.safe_error)
    IS DISTINCT FROM (OLD.id,OLD.tenant_id,OLD.delivery_id,OLD.attempt_number,OLD.state,OLD.started_at,OLD.finished_at,OLD.safe_error)
    AND EXISTS (SELECT 1 FROM public.delivery_outbox d WHERE d.tenant_id=OLD.tenant_id AND d.id=OLD.delivery_id
      AND d.canonical_effect_attempt_id=OLD.id) THEN
  RAISE EXCEPTION 'Canonical accepted attempt is immutable' USING ERRCODE='23514'; END IF;
 IF (OLD.meta_billing_admission IS NOT NULL OR NEW.meta_billing_admission IS NOT NULL
  OR OLD.external_message_id IS NOT NULL OR NEW.external_message_id IS NOT NULL)
  AND (NEW.id,NEW.tenant_id,NEW.delivery_id,NEW.attempt_number) IS DISTINCT FROM (OLD.id,OLD.tenant_id,OLD.delivery_id,OLD.attempt_number) THEN
  RAISE EXCEPTION 'Retained attempt identity is immutable' USING ERRCODE='23514'; END IF;
 IF NEW.external_message_id IS NOT DISTINCT FROM OLD.external_message_id THEN RETURN NEW; END IF;
 IF OLD.external_message_id IS NULL AND NEW.external_message_id IS NOT NULL THEN
  IF NOT pg_has_role(current_user,'wasalx_connector_worker','MEMBER') THEN
   RAISE EXCEPTION 'Only the connector worker may record provider effect evidence' USING ERRCODE='23514'; END IF;
  IF OLD.state='SENDING' AND OLD.finished_at IS NULL
   AND (NEW.id,NEW.tenant_id,NEW.delivery_id,NEW.attempt_number) IS NOT DISTINCT FROM (OLD.id,OLD.tenant_id,OLD.delivery_id,OLD.attempt_number)
   AND NEW.state IN('SENT','DELIVERED','READ') AND NEW.finished_at IS NOT NULL
   AND EXISTS(SELECT 1 FROM delivery_outbox d WHERE d.tenant_id=NEW.tenant_id AND d.id=NEW.delivery_id
     AND d.state IN('SENT','DELIVERED','READ') AND d.external_message_id=NEW.external_message_id
     AND d.attempts=OLD.attempt_number
     AND CASE WHEN d.connection_id IS NULL THEN
       d.tenant_id=app.current_tenant_id() AND d.canonical_effect_attempt_id=OLD.id
       AND d.state='SENT' AND NEW.state='SENT'
       AND app.lock_current_active_tenant_for_event_admission()
       AND NEW.finished_at=d.updated_at AND NEW.finished_at=transaction_timestamp()
       AND d.attempts>0 AND d.lease_id IS NULL AND d.lease_expires_at IS NULL
       AND d.safe_error IS NULL AND NEW.safe_error IS NULL
       AND OLD.meta_billing_admission IS NULL AND NEW.meta_billing_admission IS NULL
       AND OLD.meta_billing_admission_sha256 IS NULL AND NEW.meta_billing_admission_sha256 IS NULL
       AND OLD.meta_template_admission IS NULL AND NEW.meta_template_admission IS NULL
       AND d.external_message_id_sha256=app.delivery_external_message_sha256(
         d.tenant_id,d.messaging_connection_id,NEW.external_message_id)
       AND app.canonical_attempt_route_matches(d.id)
     ELSE EXISTS(SELECT 1 FROM connections c WHERE c.tenant_id=d.tenant_id AND c.id=d.connection_id
       AND (c.provider<>'META' OR (OLD.meta_billing_admission->>'claim'='MESSAGES_REQUEST_ADMITTED'
         AND OLD.meta_billing_admission->>'attemptId'=OLD.id::text
         AND OLD.meta_billing_admission->>'attemptNumber'=OLD.attempt_number::text
         AND OLD.meta_billing_admission->>'deliveryId'=d.id::text
         AND OLD.meta_billing_admission->'snapshot' IS NOT DISTINCT FROM COALESCE(d.meta_billing_snapshot,'null'::jsonb)))) END)
     THEN RETURN NEW; END IF;
 END IF;
 IF NEW.external_message_id IS NULL AND app.meta_direct_privacy_target_authorized('DELIVERY',OLD.delivery_id::text)
  AND EXISTS(SELECT 1 FROM delivery_outbox delivery WHERE delivery.tenant_id=OLD.tenant_id AND delivery.id=OLD.delivery_id
    AND delivery.state NOT IN('SENDING','OUTCOME_UNKNOWN')
    AND NOT(delivery.state='CLAIMED' AND delivery.lease_expires_at>=clock_timestamp())) THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'Provider effect evidence is immutable' USING ERRCODE='23514';
END; $$;
