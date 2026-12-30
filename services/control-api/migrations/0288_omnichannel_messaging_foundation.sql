-- Provider-neutral messaging foundation. Existing WhatsApp tables remain the
-- compatibility projection and are intentionally not altered here.

CREATE TABLE public.messaging_channel_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  channel_key text NOT NULL CHECK (
    channel_key ~ '^[A-Z][A-Z0-9_]{0,63}$'
  ),
  display_name text NOT NULL CHECK (
    length(display_name) BETWEEN 1 AND 256 AND display_name !~ '[[:cntrl:]]'
  ),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE','RETIRED')),
  default_capabilities jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(default_capabilities)='object'
    AND octet_length(default_capabilities::text)<=16384
  ),
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,channel_key)
);

CREATE TABLE public.messaging_provider_adapters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  channel_type_id uuid NOT NULL,
  provider_key text NOT NULL CHECK (
    provider_key ~ '^[a-z][a-z0-9_-]{0,63}$'
  ),
  display_name text NOT NULL CHECK (
    length(display_name) BETWEEN 1 AND 256 AND display_name !~ '[[:cntrl:]]'
  ),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE','RETIRED')),
  capability_snapshot jsonb NOT NULL CHECK (
    jsonb_typeof(capability_snapshot)='object'
    AND octet_length(capability_snapshot::text)<=16384
  ),
  configuration_schema jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(configuration_schema)='object'
    AND octet_length(configuration_schema::text)<=16384
  ),
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,channel_type_id,provider_key),
  CONSTRAINT messaging_provider_adapters_channel_tenant_fk
    FOREIGN KEY (tenant_id,channel_type_id)
    REFERENCES public.messaging_channel_types(tenant_id,id) ON DELETE RESTRICT
);

CREATE TABLE public.messaging_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  channel_type_id uuid NOT NULL,
  provider_adapter_id uuid NOT NULL,
  legacy_connection_id uuid,
  name text NOT NULL CHECK (
    length(name) BETWEEN 1 AND 256 AND name !~ '[[:cntrl:]]'
  ),
  provider_connection_id text CHECK (
    provider_connection_id IS NULL OR (
      length(provider_connection_id) BETWEEN 1 AND 512
      AND provider_connection_id !~ '[[:cntrl:]]'
    )
  ),
  secret_reference text NOT NULL CHECK (
    length(secret_reference) BETWEEN 10 AND 2000
    AND secret_reference LIKE 'secret://%'
    AND secret_reference !~ '[[:cntrl:]]'
  ),
  state text NOT NULL DEFAULT 'PROVISIONING' CHECK (
    state IN ('PROVISIONING','AWAITING_AUTH','CONNECTING','WORKING','DEGRADED',
              'ACTION_REQUIRED','FAILED','PAUSED','REVOKED')
  ),
  active_revision_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  last_provider_event_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,provider_adapter_id,provider_connection_id),
  CONSTRAINT messaging_connections_channel_tenant_fk
    FOREIGN KEY (tenant_id,channel_type_id)
    REFERENCES public.messaging_channel_types(tenant_id,id) ON DELETE RESTRICT,
  CONSTRAINT messaging_connections_adapter_tenant_fk
    FOREIGN KEY (tenant_id,provider_adapter_id)
    REFERENCES public.messaging_provider_adapters(tenant_id,id) ON DELETE RESTRICT,
  CONSTRAINT messaging_connections_legacy_tenant_fk
    FOREIGN KEY (tenant_id,legacy_connection_id)
    REFERENCES public.connections(tenant_id,id) ON DELETE SET NULL (legacy_connection_id)
);

CREATE TABLE public.messaging_connection_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  revision_no bigint NOT NULL CHECK (revision_no>0),
  state text NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT','ACTIVE','RETIRED')),
  configuration jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(configuration)='object'
    AND octet_length(configuration::text)<=65536
  ),
  capability_snapshot jsonb NOT NULL CHECK (
    jsonb_typeof(capability_snapshot)='object'
    AND octet_length(capability_snapshot::text)<=16384
  ),
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  activated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,connection_id,revision_no),
  CONSTRAINT messaging_connection_revisions_connection_tenant_fk
    FOREIGN KEY (tenant_id,connection_id)
    REFERENCES public.messaging_connections(tenant_id,id) ON DELETE CASCADE,
  CONSTRAINT messaging_connection_revisions_created_by_tenant_fk
    FOREIGN KEY (tenant_id,created_by)
    REFERENCES public.tenant_memberships(tenant_id,user_id) ON DELETE SET NULL (created_by),
  CONSTRAINT messaging_connection_revisions_activation_check CHECK (
    (state='ACTIVE' AND activated_at IS NOT NULL)
    OR (state IN ('DRAFT','RETIRED') AND activated_at IS NULL)
  )
);

ALTER TABLE public.messaging_connections
  ADD CONSTRAINT messaging_connections_active_revision_tenant_fk
    FOREIGN KEY (tenant_id,active_revision_id)
    REFERENCES public.messaging_connection_revisions(tenant_id,id)
    ON DELETE SET NULL (active_revision_id);

CREATE UNIQUE INDEX messaging_connection_revisions_one_active_idx
  ON public.messaging_connection_revisions (tenant_id,connection_id)
  WHERE state='ACTIVE';

CREATE TABLE public.messaging_webhook_routes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  route_token_hash text NOT NULL CHECK (route_token_hash ~ '^[0-9a-f]{64}$'),
  provider_path text NOT NULL CHECK (
    length(provider_path) BETWEEN 1 AND 512
    AND provider_path !~ '[[:cntrl:][:space:]]'
  ),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE','PAUSED','REVOKED')),
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,route_token_hash),
  CONSTRAINT messaging_webhook_routes_connection_tenant_fk
    FOREIGN KEY (tenant_id,connection_id)
    REFERENCES public.messaging_connections(tenant_id,id) ON DELETE CASCADE
);

CREATE TABLE public.messaging_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  channel_type_id uuid NOT NULL,
  legacy_whatsapp_group_id uuid,
  external_conversation_id text NOT NULL CHECK (
    length(external_conversation_id) BETWEEN 1 AND 512
    AND external_conversation_id !~ '[[:cntrl:]]'
  ),
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN','CLOSED','ARCHIVED')),
  subject text CHECK (
    subject IS NULL OR (length(subject) BETWEEN 1 AND 512 AND subject !~ '[[:cntrl:]]')
  ),
  started_at timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz,
  closed_at timestamptz,
  retention_expires_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,connection_id,external_conversation_id),
  CONSTRAINT messaging_conversations_connection_tenant_fk
    FOREIGN KEY (tenant_id,connection_id)
    REFERENCES public.messaging_connections(tenant_id,id) ON DELETE CASCADE,
  CONSTRAINT messaging_conversations_channel_tenant_fk
    FOREIGN KEY (tenant_id,channel_type_id)
    REFERENCES public.messaging_channel_types(tenant_id,id) ON DELETE RESTRICT,
  CONSTRAINT messaging_conversations_legacy_group_tenant_fk
    FOREIGN KEY (tenant_id,legacy_whatsapp_group_id)
    REFERENCES public.whatsapp_groups(tenant_id,id) ON DELETE SET NULL (legacy_whatsapp_group_id),
  CONSTRAINT messaging_conversations_state_clock_check CHECK (
    (state='CLOSED' AND closed_at IS NOT NULL)
    OR (state IN ('OPEN','ARCHIVED') AND closed_at IS NULL)
  )
);

CREATE TABLE public.messaging_participant_addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  address_type text NOT NULL CHECK (address_type IN ('PHONE','EMAIL','USERNAME','EXTERNAL_ID')),
  address_value text NOT NULL CHECK (
    length(address_value) BETWEEN 1 AND 1024 AND address_value !~ '[[:cntrl:]]'
  ),
  address_sha256 text NOT NULL CHECK (address_sha256 ~ '^[0-9a-f]{64}$'),
  display_name text CHECK (
    display_name IS NULL OR (length(display_name) BETWEEN 1 AND 256 AND display_name !~ '[[:cntrl:]]')
  ),
  is_primary boolean NOT NULL DEFAULT false,
  retention_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,conversation_id,address_type,address_sha256),
  CONSTRAINT messaging_participant_addresses_conversation_tenant_fk
    FOREIGN KEY (tenant_id,conversation_id)
    REFERENCES public.messaging_conversations(tenant_id,id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX messaging_participant_addresses_primary_idx
  ON public.messaging_participant_addresses (tenant_id,conversation_id,address_type)
  WHERE is_primary;

CREATE TABLE public.messaging_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  legacy_normalized_message_id uuid,
  external_message_id text NOT NULL CHECK (
    length(external_message_id) BETWEEN 1 AND 512
    AND external_message_id !~ '[[:cntrl:]]'
  ),
  direction text NOT NULL CHECK (direction IN ('INBOUND','OUTBOUND')),
  sender_address_id uuid,
  recipient_addresses jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
    jsonb_typeof(recipient_addresses)='array'
    AND jsonb_array_length(recipient_addresses) BETWEEN 1 AND 10000
    AND octet_length(recipient_addresses::text)<=1048576
  ),
  message_type text NOT NULL CHECK (
    message_type IN ('TEXT','MEDIA','LOCATION','CHOICE','TEMPLATE','FLOW','REACTION','UNSUPPORTED')
  ),
  text_content text CHECK (text_content IS NULL OR length(text_content)<=65536),
  content jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(content)='object' AND octet_length(content::text)<=1048576
  ),
  sent_at timestamptz NOT NULL,
  received_at timestamptz,
  retention_expires_at timestamptz,
  redacted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,conversation_id,external_message_id),
  CONSTRAINT messaging_messages_conversation_tenant_fk
    FOREIGN KEY (tenant_id,conversation_id)
    REFERENCES public.messaging_conversations(tenant_id,id) ON DELETE CASCADE,
  CONSTRAINT messaging_messages_sender_tenant_fk
    FOREIGN KEY (tenant_id,sender_address_id)
    REFERENCES public.messaging_participant_addresses(tenant_id,id) ON DELETE SET NULL (sender_address_id),
  CONSTRAINT messaging_messages_legacy_normalized_tenant_fk
    FOREIGN KEY (tenant_id,legacy_normalized_message_id)
    REFERENCES public.normalized_messages(tenant_id,id) ON DELETE SET NULL (legacy_normalized_message_id),
  CONSTRAINT messaging_messages_redaction_check CHECK (
    (redacted_at IS NULL)
    OR (text_content IS NULL AND content='{"redacted":true}'::jsonb)
  )
);

CREATE TABLE public.messaging_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  message_id uuid NOT NULL,
  external_message_id text NOT NULL CHECK (
    length(external_message_id) BETWEEN 1 AND 512
    AND external_message_id !~ '[[:cntrl:]]'
  ),
  status text NOT NULL CHECK (status IN ('SENT','DELIVERED','READ','FAILED')),
  provider_status text CHECK (
    provider_status IS NULL OR (length(provider_status) BETWEEN 1 AND 128 AND provider_status !~ '[[:cntrl:]]')
  ),
  error_code text CHECK (
    error_code IS NULL OR (length(error_code) BETWEEN 1 AND 128 AND error_code !~ '[[:cntrl:]]')
  ),
  received_at timestamptz NOT NULL,
  safe_metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(safe_metadata)='object'
    AND octet_length(safe_metadata::text)<=4096
    AND safe_metadata::text !~* '"(body|payload|text|url|token|secret|authorization|phone|recipient|address)"[[:space:]]*:'
  ),
  retention_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,message_id,status),
  CONSTRAINT messaging_receipts_message_tenant_fk
    FOREIGN KEY (tenant_id,message_id)
    REFERENCES public.messaging_messages(tenant_id,id) ON DELETE CASCADE
);

CREATE INDEX messaging_connections_state_idx
  ON public.messaging_connections (tenant_id,state,updated_at DESC);
CREATE INDEX messaging_webhook_routes_connection_idx
  ON public.messaging_webhook_routes (tenant_id,connection_id,state);
CREATE INDEX messaging_conversations_activity_idx
  ON public.messaging_conversations (tenant_id,last_message_at DESC,created_at DESC,id DESC);
CREATE INDEX messaging_conversations_retention_idx
  ON public.messaging_conversations (tenant_id,retention_expires_at,id)
  WHERE retention_expires_at IS NOT NULL;
CREATE INDEX messaging_participant_addresses_lookup_idx
  ON public.messaging_participant_addresses (tenant_id,address_type,address_sha256);
CREATE INDEX messaging_participant_addresses_retention_idx
  ON public.messaging_participant_addresses (tenant_id,retention_expires_at,id)
  WHERE retention_expires_at IS NOT NULL;
CREATE INDEX messaging_messages_timeline_idx
  ON public.messaging_messages (tenant_id,conversation_id,sent_at DESC,id DESC);
CREATE INDEX messaging_messages_retention_idx
  ON public.messaging_messages (tenant_id,retention_expires_at,id)
  WHERE retention_expires_at IS NOT NULL;
CREATE INDEX messaging_receipts_message_time_idx
  ON public.messaging_receipts (tenant_id,message_id,received_at DESC,id DESC);
CREATE INDEX messaging_receipts_retention_idx
  ON public.messaging_receipts (tenant_id,retention_expires_at,id)
  WHERE retention_expires_at IS NOT NULL;

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'messaging_channel_types','messaging_provider_adapters','messaging_connections',
    'messaging_connection_revisions','messaging_webhook_routes','messaging_conversations',
    'messaging_participant_addresses','messaging_messages','messaging_receipts'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id())',
      table_name
    );
  END LOOP;
END
$$;

REVOKE ALL ON public.messaging_channel_types,public.messaging_provider_adapters,
  public.messaging_connections,public.messaging_connection_revisions,
  public.messaging_webhook_routes,public.messaging_conversations,
  public.messaging_participant_addresses,public.messaging_messages,
  public.messaging_receipts FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.messaging_channel_types,
  public.messaging_provider_adapters,public.messaging_connections,
  public.messaging_connection_revisions,public.messaging_webhook_routes,
  public.messaging_conversations,public.messaging_participant_addresses,
  public.messaging_messages,public.messaging_receipts TO wasalx_app;
GRANT SELECT,INSERT,UPDATE ON public.messaging_connections,
  public.messaging_connection_revisions,public.messaging_webhook_routes,
  public.messaging_conversations,public.messaging_participant_addresses,
  public.messaging_messages,public.messaging_receipts TO wasalx_connector_worker;
