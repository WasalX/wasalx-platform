-- Close lifecycle enforcement gaps left by the initial dunning migration.
-- Queued deliveries and existing workspace rows must cross the same server-side
-- lifecycle boundary as newly inserted rows.

CREATE OR REPLACE FUNCTION app.enforce_billing_claim() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp AS $$
BEGIN
  PERFORM app.billing_lifecycle_guard(NEW.tenant_id,true);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS billing_lifecycle_claim_guard ON public.delivery_outbox;
CREATE TRIGGER billing_lifecycle_claim_guard BEFORE UPDATE OF state ON public.delivery_outbox
  FOR EACH ROW WHEN (
    OLD.state IS DISTINCT FROM NEW.state
    AND NEW.state IN ('CLAIMED','SENDING')
  ) EXECUTE FUNCTION app.enforce_billing_claim();

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'connections','group_bindings','rule_sets','whatsapp_groups',
    'tenant_memberships','tenant_invitations'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS billing_lifecycle_update_guard ON public.%I',table_name);
    EXECUTE format(
      'CREATE TRIGGER billing_lifecycle_update_guard BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION app.enforce_billing_lifecycle()',
      table_name
    );
    EXECUTE format('DROP TRIGGER IF EXISTS billing_lifecycle_delete_guard ON public.%I',table_name);
    EXECUTE format(
      'CREATE TRIGGER billing_lifecycle_delete_guard BEFORE DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION app.enforce_billing_delete()',
      table_name
    );
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION app.enforce_billing_claim() FROM PUBLIC;
