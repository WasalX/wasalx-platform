-- The runner pairs this revision with pending 0296 in one transaction.
-- Already-upgraded installations only need the ledger entry.
DO $prepare$
BEGIN
  IF EXISTS (SELECT 1 FROM public.wasalx_schema_migrations WHERE name = '0296_tenant_lifecycle_closure.sql') THEN
    RETURN;
  END IF;

  -- Fence submissions until 0296 validates its final check and replaces the default.
  LOCK TABLE public.access_requests IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.access_requests WHERE state = 'NEW') THEN
    ALTER TABLE public.access_requests
      DROP CONSTRAINT access_requests_state_check,
      ADD CONSTRAINT access_requests_state_check
        CHECK (state IN ('NEW','PENDING','CONTACTED','ACCEPTED','DECLINED')) NOT VALID;
    UPDATE public.access_requests SET state = 'PENDING' WHERE state = 'NEW';
  END IF;
END;
$prepare$;
