BEGIN;

-- Null means each person's own browser language or time zone.
ALTER TABLE tenant_settings
  ADD COLUMN default_locale text CHECK (default_locale IN ('en','ar')),
  ADD COLUMN time_zone text CHECK (
    length(time_zone) BETWEEN 1 AND 64 AND time_zone ~ '^[A-Za-z0-9_+/-]+$'
  ),
  ADD COLUMN contact_email text CHECK (
    length(contact_email) BETWEEN 3 AND 320 AND contact_email !~ '[[:space:][:cntrl:]]'
  );

-- Replaces app.update_tenant_workspace, which stays for the previous API release.
-- A save that leaves the sign-in policy alone keeps that policy verified.
CREATE FUNCTION app.save_tenant_workspace(
  expected_version_value bigint,
  name_value text,
  slug_value text,
  accent_color_value text,
  default_theme_value text,
  group_disclosure_enabled_value boolean,
  group_disclosure_message_value text,
  sso_enforcement_requested_value boolean,
  sso_provider_name_value text,
  sso_issuer_value text,
  sso_email_domains_value text[],
  mfa_required_roles_value text[],
  session_timeout_minutes_value integer,
  privileged_reauth_minutes_value integer,
  support_access_requires_approval_value boolean,
  default_locale_value text,
  time_zone_value text,
  contact_email_value text,
  actor_id_value uuid
)
RETURNS TABLE (
  tenant_id uuid,name text,slug text,accent_color text,default_theme text,
  group_disclosure_enabled boolean,group_disclosure_message text,
  sso_enforcement_state text,sso_provider_name text,sso_issuer text,
  sso_email_domains text[],mfa_required_roles text[],session_timeout_minutes integer,
  privileged_reauth_minutes integer,support_access_requires_approval boolean,
  security_policy_state text,policy_verified_at timestamptz,
  policy_verification_evidence_sha256 text,
  default_locale text,time_zone text,contact_email text,
  version bigint,updated_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
DECLARE
  tenant_value uuid := app.current_tenant_id();
  current_row tenant_settings%ROWTYPE;
  policy_changed boolean;
BEGIN
  SELECT settings.* INTO current_row FROM tenant_settings settings
   WHERE settings.tenant_id=tenant_value AND settings.version=expected_version_value
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace version conflict' USING ERRCODE='40001';
  END IF;

  policy_changed :=
    sso_enforcement_requested_value IS DISTINCT FROM (current_row.sso_enforcement_state<>'DISABLED')
    OR sso_provider_name_value IS DISTINCT FROM current_row.sso_provider_name
    OR sso_issuer_value IS DISTINCT FROM current_row.sso_issuer
    OR NOT (sso_email_domains_value @> current_row.sso_email_domains
      AND sso_email_domains_value <@ current_row.sso_email_domains)
    OR NOT (mfa_required_roles_value @> current_row.mfa_required_roles
      AND mfa_required_roles_value <@ current_row.mfa_required_roles)
    OR session_timeout_minutes_value IS DISTINCT FROM current_row.session_timeout_minutes
    OR privileged_reauth_minutes_value IS DISTINCT FROM current_row.privileged_reauth_minutes
    OR support_access_requires_approval_value IS DISTINCT FROM current_row.support_access_requires_approval;

  UPDATE tenants
     SET name=name_value,slug=slug_value,updated_at=now()
   WHERE id=tenant_value;

  RETURN QUERY
  UPDATE tenant_settings AS settings
     SET accent_color=accent_color_value,
         default_theme=default_theme_value,
         group_disclosure_enabled=group_disclosure_enabled_value,
         group_disclosure_message=group_disclosure_message_value,
         sso_enforcement_state=CASE
           WHEN NOT policy_changed THEN settings.sso_enforcement_state
           WHEN sso_enforcement_requested_value THEN 'REQUESTED'
           ELSE 'DISABLED' END,
         sso_provider_name=sso_provider_name_value,
         sso_issuer=sso_issuer_value,
         sso_email_domains=sso_email_domains_value,
         mfa_required_roles=mfa_required_roles_value,
         session_timeout_minutes=session_timeout_minutes_value,
         privileged_reauth_minutes=privileged_reauth_minutes_value,
         support_access_requires_approval=support_access_requires_approval_value,
         security_policy_state=CASE WHEN policy_changed THEN 'REQUESTED' ELSE settings.security_policy_state END,
         policy_verified_at=CASE WHEN policy_changed THEN NULL ELSE settings.policy_verified_at END,
         policy_verification_evidence_sha256=CASE WHEN policy_changed THEN NULL
           ELSE settings.policy_verification_evidence_sha256 END,
         default_locale=default_locale_value,
         time_zone=time_zone_value,
         contact_email=contact_email_value,
         version=settings.version+1,
         updated_by=actor_id_value,
         updated_at=now()
   WHERE settings.tenant_id=tenant_value
   RETURNING settings.tenant_id,name_value,slug_value,settings.accent_color,
     settings.default_theme,settings.group_disclosure_enabled,
     settings.group_disclosure_message,settings.sso_enforcement_state,
     settings.sso_provider_name,settings.sso_issuer,settings.sso_email_domains,
     settings.mfa_required_roles,settings.session_timeout_minutes,
     settings.privileged_reauth_minutes,settings.support_access_requires_approval,
     settings.security_policy_state,settings.policy_verified_at,
     settings.policy_verification_evidence_sha256,settings.default_locale,
     settings.time_zone,settings.contact_email,settings.version,settings.updated_at;
END;
$$;

ALTER FUNCTION app.save_tenant_workspace(
  bigint,text,text,text,text,boolean,text,boolean,text,text,text[],text[],integer,integer,boolean,text,text,text,uuid
) OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.save_tenant_workspace(
  bigint,text,text,text,text,boolean,text,boolean,text,text,text[],text[],integer,integer,boolean,text,text,text,uuid
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.save_tenant_workspace(
  bigint,text,text,text,text,boolean,text,boolean,text,text,text[],text[],integer,integer,boolean,text,text,text,uuid
) TO wasalx_app;

COMMIT;
