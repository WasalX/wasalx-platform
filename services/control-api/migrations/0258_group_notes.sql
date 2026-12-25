-- Notes that staff leave for each other in a WhatsApp group chat. They have their own table, apart
-- from normalized_messages and delivery_outbox, so nothing that reads or sends messages can meet one.
CREATE TABLE group_notes (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- The ID that the writer's screen chose, so repeating a request never adds a second note.
  id uuid NOT NULL,
  whatsapp_group_id uuid NOT NULL,
  author_user_id uuid,
  -- The name at the time of writing; it stays when that person leaves, as on sent messages.
  author_name text NOT NULL CHECK (char_length(author_name) BETWEEN 1 AND 320),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4096),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,whatsapp_group_id)
    REFERENCES whatsapp_groups(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,author_user_id)
    REFERENCES tenant_memberships(tenant_id,user_id) ON DELETE SET NULL (author_user_id)
);
CREATE INDEX group_notes_thread ON group_notes (tenant_id,whatsapp_group_id,created_at DESC,id DESC);
ALTER TABLE group_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE group_notes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON group_notes
  USING (tenant_id=app.current_tenant_id())
  WITH CHECK (tenant_id=app.current_tenant_id());
REVOKE ALL ON group_notes FROM PUBLIC;
GRANT SELECT,INSERT ON group_notes TO wasalx_app;
GRANT SELECT,DELETE ON group_notes TO wasalx_connector_worker;
