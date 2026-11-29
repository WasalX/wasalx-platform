ALTER TABLE group_bindings
  ADD COLUMN after_hours_zammad_group_id text
    CHECK (after_hours_zammad_group_id ~ '^[1-9][0-9]{0,9}$'),
  ADD COLUMN after_hours_acknowledgement_template text
    CHECK (
      length(after_hours_acknowledgement_template) BETWEEN 1 AND 1000
      AND btrim(after_hours_acknowledgement_template, E' \t\r\n') <> ''
      AND translate(after_hours_acknowledgement_template, E'\t\r\n', '') !~ '[[:cntrl:]]'
    ),
  ADD CONSTRAINT group_bindings_after_hours_requires_calendar
    CHECK (
      business_hours_mode = 'ZAMMAD_CALENDAR'
      OR (after_hours_zammad_group_id IS NULL AND after_hours_acknowledgement_template IS NULL)
    );

ALTER TABLE case_correlations
  ADD COLUMN after_hours_acknowledgement_template text
    CHECK (length(after_hours_acknowledgement_template) BETWEEN 1 AND 1000);

CREATE OR REPLACE FUNCTION app.record_group_binding_version(
  binding_id_value uuid,
  revision_value bigint,
  changed_by_value uuid,
  request_id_value text
)
RETURNS void
LANGUAGE plpgsql
SET search_path=pg_catalog,public,app AS $$
BEGIN
  INSERT INTO group_binding_versions (
    tenant_id,group_binding_id,revision,snapshot,snapshot_sha256,changed_by,request_id
  )
  SELECT binding.tenant_id,binding.id,binding.revision,snapshot.value,
         encode(digest(snapshot.value::text,'sha256'),'hex'),changed_by_value,request_id_value
    FROM group_bindings binding
    JOIN whatsapp_groups group_record
      ON group_record.tenant_id=binding.tenant_id AND group_record.id=binding.whatsapp_group_id
   CROSS JOIN LATERAL (SELECT jsonb_build_object(
     'displayName',COALESCE(group_record.wasalx_name,group_record.display_name),
     'ruleSetId',binding.rule_set_id,'zammadGroupId',binding.zammad_group_id,
     'defaultPriority',binding.default_priority,'assignmentMode',binding.assignment_mode,
     'fixedOwnerId',binding.fixed_owner_id,'slaPolicyId',binding.sla_policy_id,
     'businessHoursMode',binding.business_hours_mode,'businessHoursCalendarId',binding.business_hours_calendar_id,
     'acknowledgementTemplate',binding.acknowledgement_template,'agentPrefix',binding.agent_prefix,
     'agentIdentityPlacement',binding.agent_identity_placement,'maxIdentifiers',binding.max_identifiers,
     'mediaEnabled',binding.media_enabled,'retentionDays',binding.retention_days,'state',binding.state
   ) || jsonb_strip_nulls(jsonb_build_object(
     'afterHoursZammadGroupId',binding.after_hours_zammad_group_id,
     'afterHoursAcknowledgementTemplate',binding.after_hours_acknowledgement_template
   )) AS value) snapshot
   WHERE binding.tenant_id=app.current_tenant_id()
     AND binding.id=binding_id_value AND binding.revision=revision_value
     AND (changed_by_value IS NULL OR EXISTS (
       SELECT 1 FROM tenant_memberships membership
        WHERE membership.tenant_id=binding.tenant_id AND membership.user_id=changed_by_value
     ));
  IF NOT FOUND THEN RAISE EXCEPTION 'Group binding revision could not be captured'; END IF;
END
$$;
