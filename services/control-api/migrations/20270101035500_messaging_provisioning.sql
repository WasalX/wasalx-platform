-- A provider cannot issue a scoped credential until the connection ID exists.
-- Existing connections and every transport-capable state still require a secret.
ALTER TABLE public.messaging_connections
  ADD COLUMN provisioning_binding_sha256 text
    CHECK (provisioning_binding_sha256 ~ '^[0-9a-f]{64}$'),
  ALTER COLUMN secret_reference DROP NOT NULL,
  ADD CONSTRAINT messaging_connection_credential_required CHECK (
    secret_reference IS NOT NULL OR (
      provisioning_binding_sha256 IS NOT NULL AND state='PROVISIONING'
      AND legacy_connection_id IS NULL AND provider_connection_id IS NULL
      AND active_revision_id IS NULL
    )
  );
