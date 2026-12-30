-- Direct bot assignments use the same tenant-owned calendar model as group
-- routing. The reply window is configuration data so each tenant can choose a
-- sensible frequency without changing worker code.
ALTER TABLE bot_assignments
  ADD COLUMN business_hours_mode text NOT NULL DEFAULT 'ALWAYS'
    CHECK (business_hours_mode IN ('ALWAYS','ZAMMAD_CALENDAR')),
  ADD COLUMN business_hours_calendar_id text
    CHECK (business_hours_calendar_id IS NULL OR (length(business_hours_calendar_id) BETWEEN 1 AND 128 AND business_hours_calendar_id !~ '[[:cntrl:]]')),
  ADD COLUMN after_hours_acknowledgement_template text
    CHECK (after_hours_acknowledgement_template IS NULL OR (length(after_hours_acknowledgement_template) BETWEEN 1 AND 1000 AND btrim(after_hours_acknowledgement_template, E' \t\r\n') <> '' AND translate(after_hours_acknowledgement_template, E'\t\r\n', '') !~ '[[:cntrl:]]')),
  ADD COLUMN after_hours_reply_period_minutes integer NOT NULL DEFAULT 1_440
    CHECK (after_hours_reply_period_minutes BETWEEN 1 AND 10_080),
  ADD CONSTRAINT bot_assignments_after_hours_requires_calendar CHECK (
    business_hours_mode = 'ZAMMAD_CALENDAR'
    OR (business_hours_calendar_id IS NULL AND after_hours_acknowledgement_template IS NULL)
  ),
  ADD CONSTRAINT bot_assignments_calendar_requires_id CHECK (
    business_hours_mode = 'ALWAYS' OR business_hours_calendar_id IS NOT NULL
  );

GRANT SELECT ON bot_assignments TO wasalx_connector_worker;
