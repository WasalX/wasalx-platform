-- WhatsApp templates written in the portal, and what Meta answered for each
-- WhatsApp Business account. Numbers of one account share its templates.
CREATE TABLE message_templates (
 id uuid NOT NULL DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 name text NOT NULL CHECK(name ~ '^[a-z0-9_]+$' AND length(name)<=512),
 language text NOT NULL CHECK(language ~ '^[a-z]{2,3}(_[A-Z]{2})?$'),
 category text NOT NULL CHECK(category IN('UTILITY','MARKETING')),
 content jsonb NOT NULL CHECK(jsonb_typeof(content)='object' AND octet_length(content::text)<=65536),
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),
 UNIQUE(tenant_id,name,language)
);
CREATE INDEX message_templates_list_idx ON message_templates(tenant_id,created_at DESC,id DESC);
ALTER TABLE message_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_templates FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON message_templates
 USING(tenant_id=app.current_tenant_id()) WITH CHECK(tenant_id=app.current_tenant_id());
GRANT SELECT,INSERT,UPDATE,DELETE ON message_templates TO wasalx_app;

-- One row per template and account. A running row is written before the request
-- leaves, so a lost answer is never mistaken for a template that was not sent.
CREATE TABLE message_template_submissions (
 tenant_id uuid NOT NULL,
 template_id uuid NOT NULL,
 account_id text NOT NULL CHECK(account_id ~ '^[0-9]{1,32}$'),
 attempt_id uuid NOT NULL,
 state text NOT NULL CHECK(state IN('RUNNING','SUBMITTED','FAILED','OUTCOME_UNKNOWN')),
 submitted_revision integer NOT NULL CHECK(submitted_revision>0),
 expires_at timestamptz NOT NULL,
 error_code text CHECK(error_code ~ '^[A-Z_]{1,64}$'),
 provider_template_id text CHECK(provider_template_id ~ '^[0-9]{1,32}$'),
 provider_status text CHECK(provider_status ~ '^[A-Z_]{1,32}$'),
 provider_status_at timestamptz,
 provider_category text CHECK(provider_category ~ '^[A-Z_]{1,32}$'),
 provider_reason text CHECK(provider_reason ~ '^[A-Z_]{1,64}$'),
 provider_quality text CHECK(provider_quality ~ '^[A-Z_]{1,32}$'),
 PRIMARY KEY(tenant_id,template_id,account_id),
 FOREIGN KEY(tenant_id,template_id) REFERENCES message_templates(tenant_id,id) ON DELETE CASCADE,
 CHECK((state IN('FAILED','OUTCOME_UNKNOWN'))=(error_code IS NOT NULL)),
 CHECK((provider_status IS NULL)=(provider_status_at IS NULL))
);
ALTER TABLE message_template_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_template_submissions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON message_template_submissions
 USING(tenant_id=app.current_tenant_id()) WITH CHECK(tenant_id=app.current_tenant_id());
GRANT SELECT,INSERT,UPDATE ON message_template_submissions TO wasalx_app;
