-- The old predicate can return SQL NULL for a ten-key object with a
-- substituted key. Retain that exact predicate for immutable history only.
ALTER FUNCTION app.is_valid_channel_capabilities(jsonb)
  RENAME TO legacy_delivery_capabilities_check;

-- Keep the original ten-key snapshots intact. Only a complete current
-- ChannelCapabilities projection may supply additional policy fields.
CREATE FUNCTION app.is_valid_channel_capabilities(value jsonb)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE
SET search_path=pg_catalog,public,app,pg_temp
AS $$
DECLARE
  key_count integer;
  field text;
  seconds numeric;
  flags text[] := ARRAY['text','media','location','templates','flows','reactions','groups','direct'];
  windows text[] := ARRAY['customerServiceWindowSeconds'];
BEGIN
  IF value IS NULL THEN RETURN true; END IF;
  IF jsonb_typeof(value) <> 'object' OR octet_length(value::text) > 16384 THEN
    RETURN false;
  END IF;

  SELECT count(*) INTO key_count FROM jsonb_object_keys(value);
  IF key_count NOT IN (10,24)
     OR (value->>'choices' IN ('NONE','BUTTONS','NUMBERED_TEXT')) IS NOT TRUE THEN
    RETURN false;
  END IF;

  IF key_count = 24 THEN
    flags := flags || ARRAY['threads','storyReplies','publicComments','publicCommentReplies',
      'readReceipts','deliveryReceipts','typingIndicators','edits','deletes','userInitiatedOnly','messageTags'];
    windows := array_append(windows,'privateReplyFromCommentWindowSeconds');
    IF (value->>'regionalAvailability' IN ('GLOBAL','REGIONAL_RESTRICTED')) IS NOT TRUE
       OR jsonb_typeof(value->'authModes') IS DISTINCT FROM 'array' THEN
      RETURN false;
    END IF;
    IF jsonb_array_length(value->'authModes') > 9 OR NOT (value->'authModes' <@
       '["LINKED_DEVICE","OAUTH2","INSTAGRAM_LOGIN","PAGE_OAUTH","BOT_TOKEN",
         "API_KEY","WEBHOOK_TOKEN","CUSTOM_HTTP","IMAP_SMTP"]'::jsonb) THEN
      RETURN false;
    END IF;
  END IF;

  -- A missing key must return false, never SQL NULL (which passes CHECK).
  FOREACH field IN ARRAY flags LOOP
    IF jsonb_typeof(value->field) IS DISTINCT FROM 'boolean' THEN RETURN false; END IF;
  END LOOP;
  FOREACH field IN ARRAY windows LOOP
    IF jsonb_typeof(value->field) = 'null' THEN CONTINUE; END IF;
    IF jsonb_typeof(value->field) IS DISTINCT FROM 'number' THEN RETURN false; END IF;
    seconds := (value->>field)::numeric;
    IF seconds < 0 OR seconds > 9007199254740991 OR seconds <> trunc(seconds) THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION app.is_valid_channel_capabilities(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.is_valid_channel_capabilities(jsonb)
  TO wasalx_connector_worker,wasalx_app,wasalx_meta_transition_executor;

-- CHECK runs even on lease, status and redaction updates. Only the old
-- predicate's UNKNOWN case needs grandfathering. The BEFORE INSERT trigger
-- calls the strict validator above, and the UPDATE trigger forbids replacing
-- a snapshot, so no new malformed snapshot can enter through either path.
ALTER TABLE public.delivery_outbox
  DROP CONSTRAINT delivery_outbox_messaging_capability_snapshot_check,
  ADD CONSTRAINT delivery_outbox_messaging_capability_snapshot_check CHECK (
    app.is_valid_channel_capabilities(messaging_capability_snapshot)
    OR app.legacy_delivery_capabilities_check(messaging_capability_snapshot) IS NULL
  );
