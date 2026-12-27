-- What a workspace notes about one of its WhatsApp groups. It is kept apart from the
-- history settings, whose audit entries hold the whole row, so the note stays out of them.
CREATE TABLE group_details (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  whatsapp_group_id uuid NOT NULL,
  owner_user_id uuid,
  tags text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(tags)<=50 AND array_position(tags,NULL) IS NULL),
  note text CHECK (char_length(note) BETWEEN 1 AND 500),
  version bigint NOT NULL DEFAULT 1 CHECK (version>0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,whatsapp_group_id),
  FOREIGN KEY (tenant_id,whatsapp_group_id)
    REFERENCES whatsapp_groups(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,owner_user_id)
    REFERENCES tenant_memberships(tenant_id,user_id) ON DELETE SET NULL (owner_user_id)
);
ALTER TABLE group_details ENABLE ROW LEVEL SECURITY;
ALTER TABLE group_details FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON group_details
  USING (tenant_id=app.current_tenant_id())
  WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON group_details FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON group_details TO wasalx_app;
GRANT SELECT,DELETE ON group_details TO wasalx_connector_worker;
GRANT SELECT,UPDATE ON group_details TO wasalx_tenant_admin_writer;

-- Only an active member owns a group. The version moves too, so an open form cannot put the person back.
CREATE FUNCTION app.release_group_ownership() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  UPDATE public.group_details SET owner_user_id=NULL,version=version+1,updated_at=now()
   WHERE tenant_id=OLD.tenant_id AND owner_user_id=OLD.user_id;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION app.release_group_ownership() OWNER TO wasalx_tenant_admin_writer;
REVOKE ALL ON FUNCTION app.release_group_ownership() FROM PUBLIC;
CREATE TRIGGER tenant_memberships_release_groups_on_leave
BEFORE DELETE ON tenant_memberships
FOR EACH ROW EXECUTE FUNCTION app.release_group_ownership();
CREATE TRIGGER tenant_memberships_release_groups_on_suspend
BEFORE UPDATE OF state ON tenant_memberships
FOR EACH ROW WHEN (NEW.state<>'ACTIVE' AND OLD.state='ACTIVE')
EXECUTE FUNCTION app.release_group_ownership();
