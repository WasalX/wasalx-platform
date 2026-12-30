-- Privacy and audit boundaries for the neutral messaging records. Values that
-- can identify a person or carry provider content never enter audit_events.

ALTER TABLE public.privacy_job_targets
  DROP CONSTRAINT privacy_job_targets_target_type_check;
ALTER TABLE public.privacy_job_targets
  ADD CONSTRAINT privacy_job_targets_target_type_check CHECK (target_type IN (
    'ZAMMAD_TICKET','ZAMMAD_USER','MEDIA_OBJECT','EXPORT_ARTIFACT','EXPORT_OBJECT',
    'NORMALIZED_MESSAGE','DELIVERY','META_DIRECT_ALIAS','META_DIRECT_IDENTITY_EVENT',
    'META_COEXISTENCE_MESSAGE','META_COEXISTENCE_CONTACT','META_COEXISTENCE_EVENT',
    'META_COEXISTENCE_SUBJECT_CUTOFF','META_ROUTING_EVENT','META_ROUTING_ACTION',
    'META_COST_SOURCE','FINANCE_SOURCE_REVIEW','META_COST_RECORD','META_SIGNUP_METADATA',
    'MESSAGING_CHANNEL_TYPE','MESSAGING_PROVIDER_ADAPTER','MESSAGING_CONNECTION',
    'MESSAGING_CONNECTION_REVISION','MESSAGING_WEBHOOK_ROUTE','MESSAGING_CONVERSATION',
    'MESSAGING_PARTICIPANT_ADDRESS','MESSAGING_MESSAGE','MESSAGING_RECEIPT'
  ));

CREATE OR REPLACE FUNCTION app.messaging_privacy_target_authorized(
  kind_value text,
  id_value uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp
SET row_security=off
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.privacy_job_targets target
      JOIN public.privacy_jobs job
        ON job.tenant_id=target.tenant_id AND job.id=target.job_id
     WHERE target.tenant_id=app.current_tenant_id()
       AND target.target_type=kind_value
       AND target.target_id=id_value::text
       AND target.state IN ('PENDING','EXTERNAL_COMPLETE')
       AND job.job_type IN ('DELETE','RETENTION_SWEEP')
       AND job.stage='LOCAL'
       AND job.state='RUNNING'
       AND job.lease_id IS NOT NULL
       AND job.lease_expires_at>=clock_timestamp()
  )
  OR EXISTS (
    SELECT 1
      FROM public.messaging_receipts receipt
     WHERE kind_value='MESSAGING_RECEIPT'
       AND receipt.tenant_id=app.current_tenant_id()
       AND receipt.id=id_value
       AND app.messaging_privacy_target_authorized('MESSAGING_MESSAGE',receipt.message_id)
  )
  OR EXISTS (
    SELECT 1
      FROM public.messaging_messages message
     WHERE kind_value='MESSAGING_MESSAGE'
       AND message.tenant_id=app.current_tenant_id()
       AND message.id=id_value
       AND app.messaging_privacy_target_authorized('MESSAGING_CONVERSATION',message.conversation_id)
  )
  OR EXISTS (
    SELECT 1
      FROM public.messaging_participant_addresses address
     WHERE kind_value='MESSAGING_PARTICIPANT_ADDRESS'
       AND address.tenant_id=app.current_tenant_id()
       AND address.id=id_value
       AND app.messaging_privacy_target_authorized('MESSAGING_CONVERSATION',address.conversation_id)
  )
  OR EXISTS (
    SELECT 1
      FROM public.messaging_conversations conversation
     WHERE kind_value='MESSAGING_CONVERSATION'
       AND conversation.tenant_id=app.current_tenant_id()
       AND conversation.id=id_value
       AND app.messaging_privacy_target_authorized('MESSAGING_CONNECTION',conversation.connection_id)
  )
  OR EXISTS (
    SELECT 1
      FROM public.messaging_webhook_routes route
     WHERE kind_value='MESSAGING_WEBHOOK_ROUTE'
       AND route.tenant_id=app.current_tenant_id()
       AND route.id=id_value
       AND app.messaging_privacy_target_authorized('MESSAGING_CONNECTION',route.connection_id)
  )
  OR EXISTS (
    SELECT 1
      FROM public.messaging_connection_revisions revision
     WHERE kind_value='MESSAGING_CONNECTION_REVISION'
       AND revision.tenant_id=app.current_tenant_id()
       AND revision.id=id_value
       AND app.messaging_privacy_target_authorized('MESSAGING_CONNECTION',revision.connection_id)
  )
$$;

CREATE OR REPLACE FUNCTION app.messaging_privacy_hold_active(
  tenant_value uuid,
  kind_value text,
  id_value uuid
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp
SET row_security=off
AS $$
BEGIN
  IF tenant_value IS DISTINCT FROM app.current_tenant_id() THEN
    RETURN false;
  END IF;

  RETURN (WITH scoped_connections AS (
    SELECT connection.id
      FROM public.messaging_connections connection
     WHERE connection.tenant_id=tenant_value
       AND (
         (kind_value='MESSAGING_CONNECTION' AND connection.id=id_value)
         OR (kind_value='MESSAGING_CHANNEL_TYPE' AND connection.channel_type_id=id_value)
         OR (kind_value='MESSAGING_PROVIDER_ADAPTER' AND connection.provider_adapter_id=id_value)
       )
    UNION
    SELECT revision.connection_id
      FROM public.messaging_connection_revisions revision
     WHERE revision.tenant_id=tenant_value
       AND kind_value='MESSAGING_CONNECTION_REVISION'
       AND revision.id=id_value
    UNION
    SELECT route.connection_id
      FROM public.messaging_webhook_routes route
     WHERE route.tenant_id=tenant_value
       AND kind_value='MESSAGING_WEBHOOK_ROUTE'
       AND route.id=id_value
  ),
  scoped_conversations AS (
    SELECT conversation.id
      FROM public.messaging_conversations conversation
     WHERE conversation.tenant_id=tenant_value
       AND (
         (kind_value='MESSAGING_CONVERSATION' AND conversation.id=id_value)
         OR conversation.connection_id IN (SELECT id FROM scoped_connections)
       )
    UNION
    SELECT conversation.id
      FROM public.messaging_conversations conversation
     WHERE conversation.tenant_id=tenant_value
       AND kind_value='MESSAGING_PARTICIPANT_ADDRESS'
       AND conversation.id=(
         SELECT address.conversation_id
           FROM public.messaging_participant_addresses address
          WHERE address.tenant_id=tenant_value AND address.id=id_value
       )
    UNION
    SELECT message.conversation_id
      FROM public.messaging_messages message
     WHERE message.tenant_id=tenant_value
       AND kind_value='MESSAGING_MESSAGE'
       AND message.id=id_value
    UNION
    SELECT message.conversation_id
      FROM public.messaging_messages message
      JOIN public.messaging_receipts receipt
        ON receipt.tenant_id=message.tenant_id AND receipt.message_id=message.id
     WHERE message.tenant_id=tenant_value
       AND kind_value='MESSAGING_RECEIPT'
       AND receipt.id=id_value
  ),
  scoped_messages AS (
    SELECT message.id, message.tenant_id, message.conversation_id, message.sender_address_id,
           message.legacy_normalized_message_id
      FROM public.messaging_messages message
     WHERE message.tenant_id=tenant_value
       AND (
         (kind_value='MESSAGING_MESSAGE' AND message.id=id_value)
         OR message.conversation_id IN (SELECT id FROM scoped_conversations)
       )
  ),
  scope_values(scope_type,scope_value) AS (
    SELECT 'TENANT',tenant_value::text
    UNION ALL
    SELECT scope.scope_type,id_value::text
      FROM unnest(ARRAY[
        'ZAMMAD_TICKET','REFERENCE','PARTICIPANT','GROUP_BINDING',
        'WHATSAPP_GROUP','ZAMMAD_USER'
      ]::text[]) AS scope(scope_type)
    UNION
    SELECT 'REFERENCE',conversation.external_conversation_id
      FROM public.messaging_conversations conversation
     WHERE conversation.tenant_id=tenant_value
       AND conversation.id IN (SELECT id FROM scoped_conversations)
    UNION
    SELECT 'WHATSAPP_GROUP',conversation.legacy_whatsapp_group_id::text
      FROM public.messaging_conversations conversation
     WHERE conversation.tenant_id=tenant_value
       AND conversation.id IN (SELECT id FROM scoped_conversations)
       AND conversation.legacy_whatsapp_group_id IS NOT NULL
    UNION
    SELECT 'GROUP_BINDING',binding.id::text
      FROM public.group_bindings binding
     WHERE binding.tenant_id=tenant_value
       AND binding.whatsapp_group_id IN (
         SELECT conversation.legacy_whatsapp_group_id
           FROM public.messaging_conversations conversation
          WHERE conversation.tenant_id=tenant_value
            AND conversation.id IN (SELECT id FROM scoped_conversations)
            AND conversation.legacy_whatsapp_group_id IS NOT NULL
       )
    UNION
    SELECT 'PARTICIPANT',address.address_value
      FROM public.messaging_participant_addresses address
     WHERE address.tenant_id=tenant_value
       AND (
         (kind_value='MESSAGING_PARTICIPANT_ADDRESS' AND address.id=id_value)
         OR address.conversation_id IN (SELECT id FROM scoped_conversations)
       )
    UNION
    SELECT 'ZAMMAD_TICKET',link.zammad_ticket_id
      FROM public.message_links link
      JOIN scoped_messages message
        ON message.tenant_id=link.tenant_id
       AND message.legacy_normalized_message_id IS NOT NULL
      JOIN public.normalized_messages normalized
        ON normalized.tenant_id=message.tenant_id
       AND normalized.id=message.legacy_normalized_message_id
       AND normalized.connection_id=link.connection_id
       AND normalized.external_message_id=link.external_message_id
     WHERE link.tenant_id=tenant_value
    UNION
    SELECT 'REFERENCE',correlation.normalized_reference
      FROM public.message_links link
      JOIN scoped_messages message
        ON message.tenant_id=link.tenant_id
       AND message.legacy_normalized_message_id IS NOT NULL
      JOIN public.normalized_messages normalized
        ON normalized.tenant_id=message.tenant_id
       AND normalized.id=message.legacy_normalized_message_id
       AND normalized.connection_id=link.connection_id
       AND normalized.external_message_id=link.external_message_id
      JOIN public.case_correlations correlation
        ON correlation.tenant_id=link.tenant_id
       AND correlation.zammad_ticket_id=link.zammad_ticket_id
     WHERE link.tenant_id=tenant_value
    UNION
    SELECT 'PARTICIPANT',normalized.external_participant_id
      FROM scoped_messages message
      JOIN public.normalized_messages normalized
        ON normalized.tenant_id=message.tenant_id
       AND normalized.id=message.legacy_normalized_message_id
     WHERE normalized.external_participant_id IS NOT NULL
    UNION
    SELECT 'ZAMMAD_USER',normalized.provider_metadata->>'zammad_customer_id'
      FROM scoped_messages message
      JOIN public.normalized_messages normalized
        ON normalized.tenant_id=message.tenant_id
       AND normalized.id=message.legacy_normalized_message_id
     WHERE normalized.provider_metadata->>'zammad_customer_id' IS NOT NULL
  )
  SELECT EXISTS (
    SELECT 1
      FROM public.privacy_legal_holds hold
      JOIN scope_values scope
        ON scope.scope_type=hold.scope_type
       AND hold.scope_sha256=encode(digest(
         convert_to(scope.scope_type,'UTF8') || decode('00','hex') ||
         convert_to(scope.scope_value,'UTF8'),'sha256'),'hex')
     WHERE hold.tenant_id=tenant_value
       AND hold.state='ACTIVE'
       AND (hold.expires_at IS NULL OR hold.expires_at>=clock_timestamp())
  ));
END;
$$;

CREATE OR REPLACE FUNCTION app.guard_messaging_privacy_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp
SET row_security=off
AS $$
DECLARE kind_value text := 'MESSAGING_'||upper(regexp_replace(TG_TABLE_NAME,'^messaging_','',''));
DECLARE row_id uuid;
DECLARE tenant_value uuid;
BEGIN
  kind_value := CASE TG_TABLE_NAME
    WHEN 'messaging_channel_types' THEN 'MESSAGING_CHANNEL_TYPE'
    WHEN 'messaging_provider_adapters' THEN 'MESSAGING_PROVIDER_ADAPTER'
    WHEN 'messaging_connections' THEN 'MESSAGING_CONNECTION'
    WHEN 'messaging_connection_revisions' THEN 'MESSAGING_CONNECTION_REVISION'
    WHEN 'messaging_webhook_routes' THEN 'MESSAGING_WEBHOOK_ROUTE'
    WHEN 'messaging_conversations' THEN 'MESSAGING_CONVERSATION'
    WHEN 'messaging_participant_addresses' THEN 'MESSAGING_PARTICIPANT_ADDRESS'
    WHEN 'messaging_messages' THEN 'MESSAGING_MESSAGE'
    WHEN 'messaging_receipts' THEN 'MESSAGING_RECEIPT'
    ELSE NULL
  END;
  IF TG_OP='INSERT' THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' THEN RETURN NEW; END IF;
  row_id := CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END;
  tenant_value := CASE WHEN TG_OP='DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;

  -- Tenant teardown is an owner-controlled cascade. Normal tenant-scoped
  -- deletes must be admitted by a running, leased privacy job.
  IF NULLIF(current_setting('app.tenant_id',true),'') IS NULL THEN
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.tenants
     WHERE id=tenant_value AND state='DELETING'
  ) THEN
    RETURN OLD;
  END IF;
  IF NOT app.messaging_privacy_target_authorized(kind_value,row_id) THEN
    RAISE EXCEPTION 'messaging privacy mutation requires an admitted privacy target'
      USING ERRCODE='42501';
  END IF;
  IF app.messaging_privacy_hold_active(tenant_value,kind_value,row_id) THEN
    RAISE EXCEPTION 'messaging privacy mutation is blocked by a legal hold'
      USING ERRCODE='55000';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION app.audit_messaging_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp
SET row_security=off
AS $$
DECLARE row_value jsonb;
DECLARE tenant_value uuid;
DECLARE row_id uuid;
DECLARE actor_value text;
DECLARE request_value text;
BEGIN
  row_value := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  tenant_value := (row_value->>'tenant_id')::uuid;
  row_id := (row_value->>'id')::uuid;
  actor_value := COALESCE(NULLIF(current_setting('app.actor_id',true),''),session_user);
  request_value := COALESCE(NULLIF(current_setting('app.request_id',true),''),'messaging-'||row_id::text);
  INSERT INTO public.audit_events (
    tenant_id,actor_type,actor_id,action,target_type,target_id,
    previous_value,new_value,request_id,created_at
  ) VALUES (
    tenant_value,'SYSTEM',left(actor_value,255),'messaging.'||lower(TG_OP),
    TG_TABLE_NAME,row_id::text,
    CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN jsonb_build_object('table',TG_TABLE_NAME,'operation',TG_OP) END,
    CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN jsonb_build_object('table',TG_TABLE_NAME,'operation',TG_OP) END,
    left(request_value,255),clock_timestamp()
  );
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION app.preserve_messaging_revision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path=pg_catalog,public,app,pg_temp
AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF NULLIF(current_setting('app.tenant_id',true),'') IS NULL THEN RETURN OLD; END IF;
    IF NOT app.messaging_privacy_target_authorized('MESSAGING_CONNECTION_REVISION',OLD.id) THEN
      RAISE EXCEPTION 'connection revisions are immutable' USING ERRCODE='42501';
    END IF;
    IF app.messaging_privacy_hold_active(OLD.tenant_id,'MESSAGING_CONNECTION_REVISION',OLD.id) THEN
      RAISE EXCEPTION 'connection revision mutation is blocked by a legal hold'
        USING ERRCODE='55000';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
     OR NEW.revision_no IS DISTINCT FROM OLD.revision_no
     OR NEW.configuration IS DISTINCT FROM OLD.configuration
     OR NEW.capability_snapshot IS DISTINCT FROM OLD.capability_snapshot
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'connection revision identity and snapshots are immutable' USING ERRCODE='23514';
  END IF;
  IF OLD.state='ACTIVE' AND (NEW.state IS DISTINCT FROM OLD.state OR NEW.activated_at IS DISTINCT FROM OLD.activated_at) THEN
    RAISE EXCEPTION 'active connection revisions are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION app.enforce_messaging_version()
RETURNS trigger
LANGUAGE plpgsql
SET search_path=pg_catalog,public,app,pg_temp
AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'messaging row identity is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.version<>OLD.version+1 THEN
    RAISE EXCEPTION 'messaging optimistic concurrency version must increment by one' USING ERRCODE='40001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION app.preserve_messaging_message()
RETURNS trigger
LANGUAGE plpgsql
SET search_path=pg_catalog,public,app,pg_temp
AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id
     OR NEW.external_message_id IS DISTINCT FROM OLD.external_message_id
     OR NEW.direction IS DISTINCT FROM OLD.direction
     OR NEW.sender_address_id IS DISTINCT FROM OLD.sender_address_id
     OR NEW.recipient_addresses IS DISTINCT FROM OLD.recipient_addresses
     OR NEW.message_type IS DISTINCT FROM OLD.message_type
     OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
     OR NEW.received_at IS DISTINCT FROM OLD.received_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'messaging message evidence is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.text_content IS DISTINCT FROM OLD.text_content
     OR NEW.content IS DISTINCT FROM OLD.content
     OR NEW.redacted_at IS DISTINCT FROM OLD.redacted_at THEN
    IF NEW.redacted_at IS NULL
       OR NEW.text_content IS NOT NULL
       OR NEW.content IS DISTINCT FROM '{"redacted":true}'::jsonb
       OR NOT app.messaging_privacy_target_authorized('MESSAGING_MESSAGE',OLD.id) THEN
      RAISE EXCEPTION 'message content redaction requires an admitted privacy target'
        USING ERRCODE='42501';
    END IF;
    IF app.messaging_privacy_hold_active(OLD.tenant_id,'MESSAGING_MESSAGE',OLD.id) THEN
      RAISE EXCEPTION 'message content redaction is blocked by a legal hold'
        USING ERRCODE='55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION app.preserve_messaging_receipt()
RETURNS trigger
LANGUAGE plpgsql
SET search_path=pg_catalog,public,app,pg_temp
AS $$
BEGIN
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'messaging receipts are append-only' USING ERRCODE='42501';
END;
$$;

CREATE TRIGGER messaging_channel_types_privacy
BEFORE DELETE ON public.messaging_channel_types
FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_privacy_mutation();
CREATE TRIGGER messaging_provider_adapters_privacy
BEFORE DELETE ON public.messaging_provider_adapters
FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_privacy_mutation();
CREATE TRIGGER messaging_connections_privacy
BEFORE DELETE ON public.messaging_connections
FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_privacy_mutation();
CREATE TRIGGER messaging_webhook_routes_privacy
BEFORE DELETE ON public.messaging_webhook_routes
FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_privacy_mutation();
CREATE TRIGGER messaging_conversations_privacy
BEFORE DELETE ON public.messaging_conversations
FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_privacy_mutation();
CREATE TRIGGER messaging_participant_addresses_privacy
BEFORE DELETE ON public.messaging_participant_addresses
FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_privacy_mutation();
CREATE TRIGGER messaging_messages_privacy
BEFORE DELETE ON public.messaging_messages
FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_privacy_mutation();
CREATE TRIGGER messaging_receipts_privacy
BEFORE DELETE ON public.messaging_receipts
FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_privacy_mutation();
CREATE TRIGGER messaging_connection_revisions_privacy
BEFORE DELETE ON public.messaging_connection_revisions
FOR EACH ROW EXECUTE FUNCTION app.guard_messaging_privacy_mutation();
CREATE TRIGGER messaging_connection_revisions_immutable
BEFORE UPDATE OR DELETE ON public.messaging_connection_revisions
FOR EACH ROW EXECUTE FUNCTION app.preserve_messaging_revision();
CREATE TRIGGER messaging_messages_immutable
BEFORE UPDATE ON public.messaging_messages
FOR EACH ROW EXECUTE FUNCTION app.preserve_messaging_message();
CREATE TRIGGER messaging_receipts_append_only
BEFORE UPDATE ON public.messaging_receipts
FOR EACH ROW EXECUTE FUNCTION app.preserve_messaging_receipt();

CREATE TRIGGER messaging_connections_version
BEFORE UPDATE ON public.messaging_connections
FOR EACH ROW EXECUTE FUNCTION app.enforce_messaging_version();
CREATE TRIGGER messaging_conversations_version
BEFORE UPDATE ON public.messaging_conversations
FOR EACH ROW EXECUTE FUNCTION app.enforce_messaging_version();
CREATE TRIGGER messaging_webhook_routes_version
BEFORE UPDATE ON public.messaging_webhook_routes
FOR EACH ROW EXECUTE FUNCTION app.enforce_messaging_version();

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'messaging_channel_types','messaging_provider_adapters','messaging_connections',
    'messaging_connection_revisions','messaging_webhook_routes','messaging_conversations',
    'messaging_participant_addresses','messaging_messages','messaging_receipts'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION app.audit_messaging_change()',
      table_name||'_audit',table_name
    );
  END LOOP;
END
$$;

REVOKE ALL ON FUNCTION app.messaging_privacy_target_authorized(text,uuid),
  app.messaging_privacy_hold_active(uuid,text,uuid),app.guard_messaging_privacy_mutation(),
  app.audit_messaging_change(),app.preserve_messaging_revision(),
  app.enforce_messaging_version(),app.preserve_messaging_message(),
  app.preserve_messaging_receipt() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.messaging_privacy_target_authorized(text,uuid),
  app.messaging_privacy_hold_active(uuid,text,uuid) TO wasalx_app,wasalx_connector_worker;
