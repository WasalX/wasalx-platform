-- Company sign-in supports OIDC and SAML 2.0 through the same verified-domain
-- and step-up policy. Existing providers remain OIDC without a rewrite.
ALTER TABLE tenant_sign_in_providers
  ADD COLUMN protocol text NOT NULL DEFAULT 'oidc'
    CHECK (protocol IN ('oidc','saml')),
  ADD COLUMN saml_entity_id text,
  ADD COLUMN saml_sso_url text,
  ADD COLUMN saml_certificate text;

ALTER TABLE tenant_sign_in_providers
  ADD CONSTRAINT tenant_sign_in_saml_config
  CHECK (
    (protocol='oidc' AND saml_entity_id IS NULL AND saml_sso_url IS NULL AND saml_certificate IS NULL)
    OR (protocol='saml' AND saml_entity_id IS NOT NULL AND saml_sso_url IS NOT NULL AND saml_certificate IS NOT NULL)
  );
