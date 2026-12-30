-- Keep operator-owned notices behind the same forced tenant RLS boundary as
-- every other table carrying tenant_id. Global notices remain available only
-- through the SECURITY DEFINER status functions, which are owned by postgres.
ALTER TABLE public.platform_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_notice_tenant ON public.platform_notices
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());
