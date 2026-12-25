-- Two-step and session rules are enforced by the control API and the portal on
-- every request, so they apply as soon as an owner saves them. Until now they
-- waited for an attestation that nothing issues.
CREATE FUNCTION app.apply_tenant_sign_in_rules()
RETURNS trigger
LANGUAGE plpgsql
SET search_path=public,pg_temp
AS $$
BEGIN
  NEW.active_mfa_required_roles := NEW.mfa_required_roles;
  NEW.active_session_timeout_minutes := NEW.session_timeout_minutes;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tenant_settings_apply_sign_in_rules
BEFORE UPDATE OF mfa_required_roles,session_timeout_minutes ON tenant_settings
FOR EACH ROW EXECUTE FUNCTION app.apply_tenant_sign_in_rules();

-- Rules that owners already saved start now.
UPDATE tenant_settings
   SET mfa_required_roles=mfa_required_roles
 WHERE active_mfa_required_roles<>mfa_required_roles
    OR active_session_timeout_minutes<>session_timeout_minutes;

-- The workspace's own OpenID Connect provider. The client secret is stored only
-- in the identity provider. These tables replace tenant_settings.sso_*, which
-- the API no longer reads.
CREATE TABLE tenant_sign_in_providers (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100 AND name !~ '[[:cntrl:]]'),
  issuer text NOT NULL CHECK (
    length(issuer) BETWEEN 12 AND 500 AND issuer ~ '^https://' AND issuer !~ '[?#[:space:]]'
  ),
  client_id text NOT NULL CHECK (length(client_id) BETWEEN 1 AND 255 AND client_id !~ '[[:cntrl:][:space:]]'),
  required boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tenant_sign_in_domains (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  domain text NOT NULL CHECK (
    length(domain) BETWEEN 3 AND 253
    AND domain ~ '^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]*[a-z0-9])?$'
  ),
  verification_code text NOT NULL CHECK (verification_code ~ '^[0-9a-f]{32}$'),
  verified_at timestamptz,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,domain)
);
-- One workspace at a time can sign in people at a domain.
CREATE UNIQUE INDEX tenant_sign_in_domains_verified
  ON tenant_sign_in_domains (domain) WHERE verified_at IS NOT NULL;

ALTER TABLE tenant_sign_in_providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_sign_in_providers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_sign_in_providers
  USING (tenant_id = app.current_tenant_id()) WITH CHECK (tenant_id = app.current_tenant_id());
ALTER TABLE tenant_sign_in_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_sign_in_domains FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_sign_in_domains
  USING (tenant_id = app.current_tenant_id()) WITH CHECK (tenant_id = app.current_tenant_id());

CREATE TRIGGER tenant_actor_membership_guard
BEFORE INSERT OR UPDATE OF updated_by ON tenant_sign_in_providers
FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership('updated_by');
CREATE TRIGGER tenant_actor_membership_guard
BEFORE INSERT OR UPDATE OF created_by ON tenant_sign_in_domains
FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership('created_by');

REVOKE ALL ON tenant_sign_in_providers,tenant_sign_in_domains FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON tenant_sign_in_providers,tenant_sign_in_domains TO wasalx_app;
GRANT SELECT ON tenant_sign_in_providers,tenant_sign_in_domains TO wasalx_tenant_admin_writer;

-- The workspace whose company sign-in serves an email domain. It runs before
-- anyone is signed in, so there is no workspace context to compare with. It
-- answers only for domains whose owner proved control of them.
CREATE FUNCTION app.company_sign_in_workspace(domain_value text)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
  SELECT provider.tenant_id
    FROM tenant_sign_in_domains entry
    JOIN tenant_sign_in_providers provider ON provider.tenant_id=entry.tenant_id
    JOIN tenants tenant ON tenant.id=entry.tenant_id
   WHERE entry.domain=lower(domain_value) AND entry.verified_at IS NOT NULL
     AND tenant.state IN ('ACTIVE','PROVISIONING')
$$;

-- Which of a signed-in person's workspaces require company sign-in from them.
-- Like app.resolve_oidc_memberships, it spans workspaces for one verified
-- subject. Owners keep their own sign-in, so a broken provider cannot lock a
-- workspace out.
CREATE FUNCTION app.company_sign_in_required(subject_value text,tenant_ids uuid[])
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
  SELECT membership.tenant_id
    FROM users person
    JOIN tenant_memberships membership ON membership.user_id=person.id
    JOIN tenant_sign_in_providers provider ON provider.tenant_id=membership.tenant_id
    JOIN tenant_sign_in_domains entry ON entry.tenant_id=membership.tenant_id
   WHERE person.oidc_subject=subject_value
     AND membership.tenant_id=ANY(tenant_ids)
     AND membership.role<>'tenant_owner'
     AND provider.required
     AND entry.verified_at IS NOT NULL
     AND entry.domain=lower(split_part(person.email,'@',2))
$$;

ALTER FUNCTION app.company_sign_in_workspace(text) OWNER TO wasalx_tenant_admin_writer;
ALTER FUNCTION app.company_sign_in_required(text,uuid[]) OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.apply_tenant_sign_in_rules() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.company_sign_in_workspace(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.company_sign_in_required(text,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.company_sign_in_workspace(text) TO wasalx_app;
GRANT EXECUTE ON FUNCTION app.company_sign_in_required(text,uuid[]) TO wasalx_app;
