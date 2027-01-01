-- Restore canonical tenant actor-membership enforcement on
-- privacy_request_extensions.extended_by introduced in 0305.
-- Active tenant members are permitted, platform operator extensions
-- (extended_by IS NULL, extended_by_operator IS NOT NULL) continue to pass,
-- and cross-tenant or inactive user attribution fails closed.
CREATE TRIGGER tenant_actor_membership_guard
BEFORE INSERT OR UPDATE OF tenant_id, extended_by ON public.privacy_request_extensions
FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership('extended_by');

-- Restore Zammad-user export support on privacy_requests accidentally narrowed
-- when 0305 recreated privacy_requests_request_disposition_check to add CORRECTION.
ALTER TABLE public.privacy_requests
  DROP CONSTRAINT IF EXISTS privacy_requests_request_disposition_check,
  ADD CONSTRAINT privacy_requests_request_disposition_check CHECK (
    (request_type='EXPORT' AND disposition='EXPORT_ONLY')
    OR (request_type='DELETE' AND disposition='DELETE_TICKETS' AND scope_type<>'ZAMMAD_USER')
    OR (request_type='DELETE' AND disposition='ZAMMAD_USER_DATA_PRIVACY' AND scope_type='ZAMMAD_USER')
    OR (request_type='CORRECTION' AND disposition='CORRECTION')
  );

-- Keep operator-owned access requests behind the same forced tenant RLS
-- boundary as every other table carrying tenant_id (added in 0296). Public
-- submission and platform operator queue functions remain SECURITY DEFINER
-- with row_security = off, and direct table privileges remain revoked.
ALTER TABLE public.access_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.access_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.access_requests
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());
