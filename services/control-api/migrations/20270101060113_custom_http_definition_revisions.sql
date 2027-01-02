-- A definition is editable only by appending another draft. It is never a
-- delivery revision, does not consume the reservation and grants no authority.
CREATE TABLE public.custom_http_definition_revisions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  revision_no bigint NOT NULL CHECK (revision_no>0),
  configuration jsonb NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,connection_id,revision_no),
  FOREIGN KEY (tenant_id,connection_id)
    REFERENCES public.messaging_connections(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,created_by)
    REFERENCES public.tenant_memberships(tenant_id,user_id) ON DELETE SET NULL (created_by)
);
CREATE INDEX custom_http_definition_creator ON public.custom_http_definition_revisions(tenant_id,created_by)
  WHERE created_by IS NOT NULL;

ALTER TABLE public.custom_http_definition_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.custom_http_definition_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.custom_http_definition_revisions
  USING (tenant_id=app.current_tenant_id()) WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON public.custom_http_definition_revisions
  FROM PUBLIC,wasalx_app,wasalx_connector_worker,wasalx_provisioner;
GRANT SELECT,INSERT(tenant_id,id,connection_id,revision_no,configuration,created_by),UPDATE(published_at)
  ON public.custom_http_definition_revisions TO wasalx_app;
GRANT SELECT(tenant_id,id,connection_id,revision_no,created_by,created_at,published_at)
  ON public.custom_http_definition_revisions TO wasalx_connector_worker;

-- The application schema validates transport semantics. Independently fence
-- the persisted envelope, credential slots and arbitrary JSON templates here.
CREATE FUNCTION app.check_custom_http_definition() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  config jsonb := NEW.configuration;
  definition jsonb := config->'definition';
  auth jsonb := definition->'auth';
  slots text[];
  field text;
  ref text;
  refs text[] := '{}';
  public_definition jsonb;
  reference_pattern text := '^secret://'||NEW.tenant_id||'/connections/'||NEW.connection_id||
    '/custom_http/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
BEGIN
  IF octet_length(config::text)>65536 OR jsonb_typeof(config) IS DISTINCT FROM 'object'
     OR config->'schemaVersion' IS DISTINCT FROM '1'::jsonb
     OR jsonb_typeof(definition) IS DISTINCT FROM 'object'
     OR jsonb_typeof(auth) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'invalid custom HTTP definition envelope' USING ERRCODE='23514';
  END IF;
  IF config-ARRAY['schemaVersion','definition','webhookSecretRef']<>'{}'
     OR definition-ARRAY['identity','channelKind','capabilities','auth','outbound','inbound','mappings','limits']<>'{}'
     OR jsonb_typeof(definition->'channelKind') IS DISTINCT FROM 'string'
     OR jsonb_typeof(definition#>'{outbound,url}') IS DISTINCT FROM 'string'
     OR jsonb_typeof(definition#>'{outbound,headers}') IS DISTINCT FROM 'object'
     OR jsonb_typeof(definition#>'{inbound,signatureHeader}')<>'string'
     OR EXISTS (SELECT FROM unnest(ARRAY['identity','capabilities','outbound','inbound','mappings']) k
                 WHERE jsonb_typeof(definition->k) IS DISTINCT FROM 'object') THEN
    RAISE EXCEPTION 'invalid custom HTTP definition fields' USING ERRCODE='23514';
  END IF;

  slots := CASE auth->>'scheme'
    WHEN 'BEARER' THEN ARRAY['token']
    WHEN 'API_KEY_HEADER' THEN ARRAY['key']
    WHEN 'BASIC' THEN ARRAY['username','password']
    WHEN 'HMAC' THEN ARRAY['secret']
    WHEN 'OAUTH2_CLIENT_CREDENTIALS' THEN ARRAY['clientId','clientSecret']
  END;
  IF slots IS NULL OR auth-slots-ARRAY['scheme','header','algorithm','signatureHeader',
       'timestampHeader','tokenUrl','scopes']<>'{}' THEN
    RAISE EXCEPTION 'invalid custom HTTP credential slots' USING ERRCODE='23514';
  END IF;
  FOREACH field IN ARRAY array_append(slots,'webhook') LOOP
    ref := CASE WHEN field='webhook' THEN config->>'webhookSecretRef' ELSE auth->>field END;
    IF ref IS NULL OR ref !~ reference_pattern OR ref=ANY(refs) THEN
      RAISE EXCEPTION 'invalid custom HTTP credential reference' USING ERRCODE='23514';
    END IF;
    refs := array_append(refs,ref);
  END LOOP;

  public_definition := jsonb_set(definition,'{auth}',auth-slots);
  IF EXISTS (
       SELECT FROM jsonb_each(definition#>'{outbound,headers}') h
        WHERE jsonb_typeof(h.value)<>'string'
           OR lower(h.key) IN (lower(auth->>'header'),lower(auth->>'signatureHeader'))
     )
     OR EXISTS (
       SELECT FROM jsonb_each(auth-slots) field_value
        WHERE CASE WHEN field_value.key='scopes'
          THEN jsonb_typeof(field_value.value)<>'array'
            OR jsonb_path_exists(field_value.value,'$[*] ? (@.type() != "string")')
          ELSE jsonb_typeof(field_value.value)<>'string' END
     )
     OR public_definition::text ~* 'secret://|\m(bearer|basic)[[:space:]]+[^[:space:]]|-----BEGIN [A-Z ]*PRIVATE KEY'
     OR EXISTS (
       SELECT FROM unnest(ARRAY[definition#>>'{outbound,url}',auth->>'tokenUrl']) url
       WHERE url !~* '^https://[^/?#@[:space:]]+([/?]|$)' OR url ~ '[#[:cntrl:]]'
     )
     OR EXISTS (
       WITH query_keys AS (
         -- Split before decoding so escaped delimiters stay inside a single name.
         SELECT replace(split_part(param,'=',1),'+',' ') AS raw_key
         FROM unnest(ARRAY[definition#>>'{outbound,url}',auth->>'tokenUrl']) url
         CROSS JOIN LATERAL string_to_table(substring(url FROM '\?(.*)$'),'&') param
       ), keys AS (
         -- The inbound signature header setting holds a public header name.
         SELECT k AS name, true AS template
         FROM jsonb_path_query((public_definition-'auth')#-'{inbound,signatureHeader}',
                               'strict $.** ? (@.type() == "object")') obj
         CROSS JOIN LATERAL jsonb_object_keys(obj) k
         UNION ALL
         -- A scalar default can also supply a credential via its RFC 6901 target.
         SELECT replace(replace(part,'~1','/'),'~0','~'), true
         FROM jsonb_path_query(definition,'$.mappings.*[*].target') target
         CROSS JOIN LATERAL string_to_table(target#>>'{}','/') part
         UNION ALL
         SELECT CASE WHEN strpos(raw_key,'%')=0 THEN raw_key ELSE (
           SELECT convert_from(string_agg(
             coalesce(decode(piece[1],'hex'),convert_to(piece[2],'UTF8')), ''::bytea ORDER BY pos
           ),'UTF8')
           FROM regexp_matches(raw_key,'%([a-fA-F0-9]{2})|([^%]+|%)','g') WITH ORDINALITY AS m(piece,pos)
         ) END, false
         FROM query_keys
       ), normalized AS (
         -- Mirror core/client-routing hasCredentialFields, independent of the DB locale.
         SELECT regexp_replace(lower(replace(normalize(name,NFKC),'İ','i') COLLATE "C"),
                               '[^a-z0-9]','','g') AS key, template FROM keys
       )
       SELECT FROM normalized
       WHERE key IN ('auth','pwd','sig','key')
          OR key ~ 'token|secret|password|passwd|credential|authorization|apikey|accesskey|privatekey|signature|accessid'
          OR (template AND key ~ 'sample|preview|cookie')
     ) THEN
    RAISE EXCEPTION 'unsafe custom HTTP definition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
EXCEPTION WHEN character_not_in_repertoire OR untranslatable_character THEN
  RAISE EXCEPTION 'invalid custom HTTP query encoding' USING ERRCODE='23514';
END $$;
REVOKE ALL ON FUNCTION app.check_custom_http_definition() FROM PUBLIC;

CREATE FUNCTION app.guard_custom_http_definition() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  latest bigint;
BEGIN
  IF TG_OP='DELETE' THEN
    -- Only the connection FK cascades. The existing parent BEFORE DELETE
    -- guard checks the leased target and legal holds while it is still visible.
    IF pg_trigger_depth()<2 OR EXISTS (
      SELECT FROM public.messaging_connections WHERE tenant_id=OLD.tenant_id AND id=OLD.connection_id
    ) THEN
      RAISE EXCEPTION 'delete definitions through their connection' USING ERRCODE='42501';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.created_by IS NULL OR NEW.published_at IS NOT NULL THEN
      RAISE EXCEPTION 'an attributed draft is required' USING ERRCODE='23514';
    END IF;
  ELSE
    -- Allow membership offboarding to clear attribution, even on a published row.
    IF pg_trigger_depth()>1 AND NEW.created_by IS NULL AND OLD.created_by IS NOT NULL
       AND (to_jsonb(NEW)-'created_by')=(to_jsonb(OLD)-'created_by') THEN RETURN NEW; END IF;
    IF OLD.published_at IS NOT NULL OR NEW.published_at IS NULL
       OR NOT isfinite(NEW.published_at) OR NEW.published_at<OLD.created_at
       OR (to_jsonb(NEW)-'published_at')<>(to_jsonb(OLD)-'published_at') THEN
      RAISE EXCEPTION 'only one publication of a draft is allowed' USING ERRCODE='23514';
    END IF;
  END IF;

  -- Serialize expected+1 claims with publication and shared provisioning.
  -- The unique key also arbitrates transactions using older snapshots.
  PERFORM FROM public.messaging_connections c
    JOIN public.messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
      AND a.channel_type_id=c.channel_type_id AND a.provider_key='custom_http' AND a.state='ACTIVE'
    JOIN public.messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
      AND t.channel_key=NEW.configuration#>>'{definition,channelKind}' AND t.state='ACTIVE'
   WHERE c.tenant_id=NEW.tenant_id AND c.id=NEW.connection_id AND c.legacy_connection_id IS NULL
     AND c.state IN ('PROVISIONING','WORKING','PAUSED')
   FOR UPDATE OF c FOR SHARE OF a,t;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'custom HTTP definition owner unavailable' USING ERRCODE='23514';
  END IF;
  SELECT coalesce(max(revision_no),0) INTO latest FROM public.custom_http_definition_revisions
    WHERE tenant_id=NEW.tenant_id AND connection_id=NEW.connection_id;
  IF NEW.revision_no<>latest+(CASE WHEN TG_OP='INSERT' THEN 1 ELSE 0 END) THEN
    RAISE EXCEPTION 'custom HTTP definition revision changed' USING ERRCODE='40001';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.guard_custom_http_definition() FROM PUBLIC;

CREATE TRIGGER custom_http_definition_privacy BEFORE INSERT OR UPDATE OR DELETE
  ON public.custom_http_definition_revisions FOR EACH STATEMENT EXECUTE FUNCTION app.lock_privacy_scoped_write();
CREATE TRIGGER custom_http_definition_check BEFORE INSERT ON public.custom_http_definition_revisions
  FOR EACH ROW EXECUTE FUNCTION app.check_custom_http_definition();
CREATE TRIGGER custom_http_definition_guard BEFORE INSERT OR UPDATE OR DELETE ON public.custom_http_definition_revisions
  FOR EACH ROW EXECUTE FUNCTION app.guard_custom_http_definition();
CREATE TRIGGER tenant_actor_membership_guard BEFORE INSERT OR UPDATE OF tenant_id,created_by
  ON public.custom_http_definition_revisions FOR EACH ROW EXECUTE FUNCTION app.enforce_bot_action_actor_membership('created_by');
CREATE TRIGGER custom_http_definition_audit AFTER INSERT OR UPDATE OR DELETE
  ON public.custom_http_definition_revisions FOR EACH ROW EXECUTE FUNCTION app.audit_messaging_change();
