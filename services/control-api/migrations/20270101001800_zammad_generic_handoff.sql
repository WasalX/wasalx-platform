-- Preserve provider-neutral handoff identity alongside the legacy Zammad route
-- and bind neutral Zammad tickets to tenant-owned messaging connections and conversations.

CREATE TABLE public.messaging_ticket_handoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  messaging_connection_id uuid NOT NULL,
  messaging_conversation_id uuid NOT NULL,
  channel_type_id uuid NOT NULL,
  zammad_instance_id uuid NOT NULL,
  zammad_ticket_id text NOT NULL CHECK (zammad_ticket_id ~ '^[1-9][0-9]{0,15}$'),
  zammad_group_id text CHECK (
    zammad_group_id IS NULL OR zammad_group_id ~ '^[1-9][0-9]{0,15}$'
  ),
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN','RESOLVED','DETACHED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, zammad_instance_id, zammad_ticket_id),
  CONSTRAINT messaging_ticket_handoffs_connection_tenant_fk
    FOREIGN KEY (tenant_id, messaging_connection_id)
    REFERENCES public.messaging_connections(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT messaging_ticket_handoffs_conversation_tenant_fk
    FOREIGN KEY (tenant_id, messaging_conversation_id)
    REFERENCES public.messaging_conversations(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT messaging_ticket_handoffs_channel_tenant_fk
    FOREIGN KEY (tenant_id, channel_type_id)
    REFERENCES public.messaging_channel_types(tenant_id, id),
  CONSTRAINT messaging_ticket_handoffs_zammad_instance_tenant_fk
    FOREIGN KEY (tenant_id, zammad_instance_id)
    REFERENCES public.zammad_instances(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX messaging_ticket_handoffs_connection_conversation_idx
  ON public.messaging_ticket_handoffs (
    tenant_id, messaging_connection_id, messaging_conversation_id
  );

CREATE INDEX messaging_ticket_handoffs_ticket_idx
  ON public.messaging_ticket_handoffs (tenant_id, zammad_ticket_id);

ALTER TABLE public.messaging_ticket_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messaging_ticket_handoffs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.messaging_ticket_handoffs
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());

REVOKE ALL ON public.messaging_ticket_handoffs FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON public.messaging_ticket_handoffs
  TO wasalx_app, wasalx_connector_worker;

ALTER TABLE public.delivery_outbox
  ALTER COLUMN connection_id DROP NOT NULL,
  DROP CONSTRAINT delivery_outbox_one_route,
  ADD COLUMN messaging_connection_id uuid,
  ADD COLUMN messaging_conversation_record_id uuid,
  ADD COLUMN channel_type text,
  ADD COLUMN messaging_conversation_id text,
  ADD COLUMN messaging_message_id text,
  ADD CONSTRAINT delivery_outbox_messaging_connection_tenant_fk
    FOREIGN KEY (tenant_id, messaging_connection_id)
    REFERENCES public.messaging_connections(tenant_id, id),
  ADD CONSTRAINT delivery_outbox_messaging_conversation_tenant_fk
    FOREIGN KEY (tenant_id, messaging_conversation_record_id)
    REFERENCES public.messaging_conversations(tenant_id, id),
  ADD CONSTRAINT delivery_outbox_channel_type_check CHECK (
    channel_type IS NULL OR channel_type ~ '^[A-Z][A-Z0-9_]{0,63}$'
  ),
  ADD CONSTRAINT delivery_outbox_messaging_conversation_check CHECK (
    messaging_conversation_id IS NULL OR (
      length(messaging_conversation_id) BETWEEN 1 AND 512
      AND btrim(messaging_conversation_id) = messaging_conversation_id
      AND messaging_conversation_id !~ '[[:cntrl:]]'
    )
  ),
  ADD CONSTRAINT delivery_outbox_messaging_message_check CHECK (
    messaging_message_id IS NULL OR (
      length(messaging_message_id) BETWEEN 1 AND 512
      AND btrim(messaging_message_id) = messaging_message_id
      AND messaging_message_id !~ '[[:cntrl:]]'
    )
  ),
  ADD CONSTRAINT delivery_outbox_generic_handoff_shape CHECK (
    (channel_type IS NULL AND messaging_conversation_id IS NULL AND messaging_message_id IS NULL)
    OR (channel_type IS NOT NULL AND messaging_conversation_id IS NOT NULL)
  ),
  ADD CONSTRAINT delivery_outbox_one_route CHECK (
    (content_redacted_at IS NULL AND (
      (group_binding_id IS NOT NULL)::integer +
      (bot_conversation_id IS NOT NULL)::integer +
      (group_workspace_group_id IS NOT NULL)::integer +
      (messaging_conversation_record_id IS NOT NULL)::integer = 1
    ))
    OR (
      content_redacted_at IS NOT NULL
      AND group_binding_id IS NULL
      AND bot_conversation_id IS NULL
      AND group_workspace_group_id IS NULL
      AND messaging_conversation_record_id IS NULL
    )
  ),
  ADD CONSTRAINT delivery_outbox_route_connection_match CHECK (
    (
      content_redacted_at IS NULL
      AND (group_binding_id IS NOT NULL OR bot_conversation_id IS NOT NULL OR group_workspace_group_id IS NOT NULL)
      AND connection_id IS NOT NULL
    )
    OR (
      content_redacted_at IS NULL
      AND messaging_conversation_record_id IS NOT NULL
      AND messaging_connection_id IS NOT NULL
      AND channel_type IS NOT NULL
      AND messaging_conversation_id IS NOT NULL
    )
    OR (
      content_redacted_at IS NOT NULL
      AND (connection_id IS NOT NULL OR messaging_connection_id IS NOT NULL)
      AND group_binding_id IS NULL
      AND bot_conversation_id IS NULL
      AND group_workspace_group_id IS NULL
      AND messaging_conversation_record_id IS NULL
      AND channel_type IS NULL
      AND messaging_conversation_id IS NULL
      AND messaging_message_id IS NULL
    )
  );

CREATE INDEX delivery_outbox_messaging_conversation_idx
  ON public.delivery_outbox (tenant_id, messaging_conversation_id, created_at DESC, id DESC)
  WHERE messaging_conversation_id IS NOT NULL;

CREATE INDEX delivery_outbox_messaging_connection_idx
  ON public.delivery_outbox (tenant_id, messaging_connection_id, created_at DESC, id DESC)
  WHERE messaging_connection_id IS NOT NULL;

CREATE OR REPLACE FUNCTION app.snapshot_delivery_capabilities()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=pg_catalog,public,app,pg_temp
AS $$
BEGIN
  IF NEW.messaging_capability_snapshot IS NULL THEN
    SELECT revision.capability_snapshot
      INTO NEW.messaging_capability_snapshot
      FROM public.messaging_connections connection
      JOIN public.messaging_connection_revisions revision
        ON revision.tenant_id = connection.tenant_id
       AND revision.connection_id = connection.id
       AND revision.state = 'ACTIVE'
     WHERE connection.tenant_id = NEW.tenant_id
       AND (
         (NEW.messaging_connection_id IS NOT NULL AND connection.id = NEW.messaging_connection_id)
         OR (NEW.messaging_connection_id IS NULL AND connection.legacy_connection_id = NEW.connection_id)
       )
     ORDER BY revision.revision_no DESC
     LIMIT 1;
  END IF;
  IF NEW.messaging_capability_snapshot IS NOT NULL
     AND NOT app.is_valid_channel_capabilities(NEW.messaging_capability_snapshot) THEN
    RAISE EXCEPTION 'delivery capability snapshot is invalid' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

GRANT SELECT, INSERT, UPDATE ON public.delivery_outbox TO wasalx_app;
