-- Keep the canonical lookup expression leakproof so RLS can use it in an index condition.
CREATE FUNCTION app.audit_target_lookup_key(target text)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE LEAKPROOF
SET search_path = pg_catalog
RETURN app.audit_target_key(target);
