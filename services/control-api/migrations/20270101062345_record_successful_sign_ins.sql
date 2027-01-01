-- Keep the existing owner and execute grants. The provisioner reads only the
-- staff realm. A company sign-in is scoped to its own workspace, while an
-- explicit null tenantId denotes an account-wide portal sign-in.
CREATE OR REPLACE FUNCTION app.record_sign_in_changes(changes jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(changes) AS item(value)
    CROSS JOIN LATERAL jsonb_to_record(item.value) AS change(id text,subject text,kind text,at timestamptz)
     WHERE change.id IS NULL OR btrim(change.id)=''
       OR change.subject IS NULL OR btrim(change.subject)=''
       OR change.at IS NULL OR NOT isfinite(change.at) OR change.at <= to_timestamp(0)
       OR change.kind IS NULL OR change.kind NOT IN ('password_changed','authenticator_added','signed_in')
       OR (change.kind='signed_in' AND (
         change.id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
         OR NOT (item.value ? 'tenantId') OR change.at > clock_timestamp()
       ))
  ) THEN
    RAISE EXCEPTION 'the sign-in change is invalid' USING ERRCODE='22023';
  END IF;

  -- Preserve 0252's exact IDs for overlapping credential events. For logins
  -- use a tenant-specific UUIDv8 for both keys, never the provider's event ID.
  WITH eligible AS (
    SELECT membership.tenant_id,person.id::text AS actor,change.id,change.kind,change.at,
           membership.tenant_id::text||':'||change.id AS event_key
      FROM jsonb_to_recordset(changes) AS change(id text,subject text,kind text,at timestamptz,"tenantId" uuid)
      JOIN public.users person ON person.oidc_subject=change.subject
      JOIN public.tenant_memberships membership ON membership.user_id=person.id
       AND membership.state='ACTIVE' AND membership.created_at<=change.at
      JOIN public.tenants tenant ON tenant.id=membership.tenant_id
     WHERE change.kind<>'signed_in' OR (
       tenant.state IN ('ACTIVE','PROVISIONING')
       AND (change."tenantId" IS NULL OR change."tenantId"=membership.tenant_id)
     )
  ), identified AS (
    SELECT eligible.*,
           CASE WHEN kind='signed_in' THEN
             overlay(overlay(left(encode(sha256(convert_to('login:'||event_key,'UTF8')),'hex'),32)
               placing '8' from 13) placing '8' from 17)::uuid
           ELSE md5(event_key)::uuid END AS audit_id
      FROM eligible
  )
  INSERT INTO public.audit_events
    (id,tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,created_at,event_source)
  SELECT audit_id,tenant_id,'USER',actor,'account.'||kind,'user',actor,
         CASE WHEN kind='signed_in' THEN audit_id::text ELSE id END,at,
         CASE WHEN kind='signed_in' THEN 'identity_provider' ELSE 'control_api' END
    FROM identified
   -- The chain trigger takes tenant locks. Use the same order on every replica.
   ORDER BY tenant_id,at,audit_id
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.sign_in_history_cursor AS history (recorded_through)
  SELECT max(change.at) FROM jsonb_to_recordset(changes) change(at timestamptz)
  HAVING max(change.at) IS NOT NULL
  ON CONFLICT (singleton) DO UPDATE
    SET recorded_through=greatest(history.recorded_through,EXCLUDED.recorded_through);
END;
$$;
