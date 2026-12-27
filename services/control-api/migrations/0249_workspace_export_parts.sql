-- A closing export is written in parts, so a workspace of any size can be
-- closed. Each part is an ordinary export request with its own file, download,
-- expiry and deletion; this table only links them and says where each starts.
CREATE TABLE public.privacy_export_parts (
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  -- The request of the first part.
  export_id uuid NOT NULL,
  part_number integer NOT NULL CHECK (part_number>0),
  -- The last key already exported from each list; null means the list is done.
  cursors jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(cursors)='object'),
  next_cursors jsonb CHECK (next_cursors IS NULL OR jsonb_typeof(next_cursors)='object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,request_id),
  UNIQUE (tenant_id,export_id,part_number),
  FOREIGN KEY (tenant_id,request_id) REFERENCES public.privacy_requests(tenant_id,id) ON DELETE CASCADE
);
ALTER TABLE public.privacy_export_parts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_export_parts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.privacy_export_parts
  USING (tenant_id = app.current_tenant_id())
  WITH CHECK (tenant_id = app.current_tenant_id());
REVOKE ALL ON public.privacy_export_parts FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT SELECT ON public.privacy_export_parts TO wasalx_app,wasalx_connector_worker;
GRANT UPDATE (next_cursors) ON public.privacy_export_parts TO wasalx_connector_worker;

CREATE OR REPLACE FUNCTION app.queue_workspace_closure_privacy(
  closure public.workspace_closures,type_value text,key_value text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
DECLARE request_value uuid; disposition_value text;
BEGIN
  disposition_value:=CASE type_value WHEN 'EXPORT' THEN 'EXPORT_ONLY' ELSE 'DELETE_TICKETS' END;
  PERFORM pg_advisory_xact_lock(hashtextextended('privacy:'||closure.tenant_id::text,0));
  INSERT INTO public.privacy_requests (tenant_id,request_type,scope_type,scope_value,scope_sha256,
    disposition,idempotency_key,request_sha256,requested_by_operator)
  VALUES (closure.tenant_id,type_value,'TENANT',closure.tenant_id::text,
    encode(sha256(convert_to('TENANT','UTF8')||'\x00'::bytea||convert_to(closure.tenant_id::text,'UTF8')),'hex'),
    disposition_value,key_value,encode(sha256(convert_to(key_value,'UTF8')),'hex'),closure.requested_by)
  RETURNING id INTO request_value;
  INSERT INTO public.privacy_jobs (tenant_id,request_id,job_type,scope_type,scope_value,disposition,idempotency_key)
  VALUES (closure.tenant_id,request_value,type_value,'TENANT',closure.tenant_id::text,
    disposition_value,'request:'||request_value::text);
  IF type_value='EXPORT' THEN
    INSERT INTO public.privacy_export_parts (tenant_id,request_id,export_id,part_number)
    VALUES (closure.tenant_id,request_value,request_value,1);
  END IF;
  RETURN request_value;
END;
$$;

-- Called with the completion of a part, in the same transaction. The closing
-- then waits for the new part, and stops waiting when nothing is left.
CREATE FUNCTION app.continue_export_parts(request_value uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
DECLARE part public.privacy_export_parts%ROWTYPE; closure public.workspace_closures%ROWTYPE; next_request uuid;
BEGIN
  SELECT finished.* INTO part FROM public.privacy_export_parts finished
    JOIN public.privacy_requests request ON request.tenant_id=finished.tenant_id AND request.id=finished.request_id
   WHERE finished.tenant_id=app.current_tenant_id() AND finished.request_id=request_value
     AND request.state='SUCCEEDED';
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM jsonb_each(part.next_cursors) list WHERE list.value<>'null'::jsonb) THEN
    RETURN;
  END IF;
  SELECT * INTO closure FROM public.workspace_closures
   WHERE tenant_id=part.tenant_id AND export_request_id=part.request_id AND state='EXPORTING' FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  next_request:=app.queue_workspace_closure_privacy(closure,'EXPORT',
    'workspace-closure:'||closure.id::text||':export:'||part.export_id::text||':'||(part.part_number+1)::text);
  UPDATE public.privacy_export_parts
     SET export_id=part.export_id,part_number=part.part_number+1,cursors=part.next_cursors
   WHERE tenant_id=part.tenant_id AND request_id=next_request;
  UPDATE public.workspace_closures SET export_request_id=next_request,updated_at=now() WHERE id=closure.id;
END;
$$;
REVOKE ALL ON FUNCTION app.continue_export_parts(uuid) FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.continue_export_parts(uuid) TO wasalx_connector_worker;

-- Every part is kept for the whole grace period, or returns to the workspace's
-- own export lifetime when the closing is cancelled.
CREATE FUNCTION app.keep_workspace_export_parts()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
BEGIN
  UPDATE public.privacy_export_artifacts artifact
     SET expires_at=CASE NEW.state WHEN 'GRACE' THEN NEW.delete_after
       ELSE LEAST(artifact.expires_at,now()+make_interval(hours=>policy.export_ttl_hours)) END
    FROM public.privacy_export_parts latest
    JOIN public.privacy_export_parts part
      ON part.tenant_id=latest.tenant_id AND part.export_id=latest.export_id
    JOIN public.retention_policies policy ON policy.tenant_id=latest.tenant_id
   WHERE latest.tenant_id=NEW.tenant_id AND latest.request_id=NEW.export_request_id
     AND artifact.tenant_id=part.tenant_id AND artifact.request_id=part.request_id
     AND artifact.expires_at>now();
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.keep_workspace_export_parts() FROM PUBLIC;
CREATE TRIGGER workspace_closures_keep_export_parts
AFTER UPDATE OF state ON public.workspace_closures
FOR EACH ROW WHEN (NEW.state IN ('GRACE','CANCELLED') AND NEW.state<>OLD.state)
EXECUTE FUNCTION app.keep_workspace_export_parts();

CREATE OR REPLACE FUNCTION app.workspace_closure_status(closure_value uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, app
SET row_security = off
AS $$
  SELECT jsonb_build_object(
    'id',closure.id,'tenant_id',closure.tenant_id,'state',closure.state,'grace_days',closure.grace_days,
    'reason',closure.reason,'delete_after',closure.delete_after,'version',closure.version,
    'created_at',closure.created_at,'closed_at',closure.closed_at,
    'export_state',export.state,'export_ready_until',artifact.expires_at,
    'export_parts',COALESCE(parts.total,1),
    -- Downloaded means every part was.
    'export_downloaded_at',COALESCE(parts.downloaded_at,CASE WHEN parts.total IS NULL THEN artifact.downloaded_at END),'deletion_state',deletion.state,
    'attention',CASE
      WHEN closure.state IN ('CLOSED','CANCELLED') THEN NULL
      WHEN closure.state='EXPORTING' AND export.state='FAILED_TERMINAL' THEN
        CASE WHEN export.error_code IN ('EXPORT_SCOPE_TOO_LARGE','EXPORT_SIZE_INVALID')
          THEN 'EXPORT_TOO_LARGE' ELSE 'EXPORT_FAILED' END
      WHEN closure.state='DELETING' AND deletion.state='BLOCKED_LEGAL_HOLD' THEN 'LEGAL_HOLD'
      WHEN closure.state='DELETING' AND deletion.state='FAILED_TERMINAL' THEN 'DELETION_FAILED'
      WHEN closure.state='STOPPING' AND operation.status='FAILED' THEN 'STOP_FAILED'
      WHEN closure.state='GRACE' AND closure.delete_after<=now() AND EXISTS (
        SELECT 1 FROM public.privacy_legal_holds hold WHERE hold.tenant_id=closure.tenant_id
          AND hold.state='ACTIVE' AND (hold.expires_at IS NULL OR hold.expires_at>now())) THEN 'LEGAL_HOLD'
      WHEN closure.state IN ('EXPORTING','GRACE','DELETING') AND tenant.state<>'ACTIVE' THEN 'WORKSPACE_PAUSED'
    END,
    'can_cancel',closure.state IN ('EXPORTING','GRACE'),
    'can_retry',(closure.state='EXPORTING' AND export.state='FAILED_TERMINAL')
      OR (closure.state='DELETING' AND deletion.state IN ('FAILED_TERMINAL','BLOCKED_LEGAL_HOLD'))
  )
  FROM public.workspace_closures closure
  JOIN public.tenants tenant ON tenant.id=closure.tenant_id
  LEFT JOIN public.privacy_requests export
    ON export.tenant_id=closure.tenant_id AND export.id=closure.export_request_id
  LEFT JOIN public.privacy_export_artifacts artifact
    ON artifact.tenant_id=closure.tenant_id AND artifact.request_id=closure.export_request_id
  LEFT JOIN LATERAL (
    SELECT count(*) AS total,
      CASE WHEN bool_and(file.downloaded_at IS NOT NULL) THEN max(file.downloaded_at) END AS downloaded_at
      FROM public.privacy_export_parts latest
      JOIN public.privacy_export_parts part
        ON part.tenant_id=latest.tenant_id AND part.export_id=latest.export_id
      LEFT JOIN public.privacy_export_artifacts file
        ON file.tenant_id=part.tenant_id AND file.request_id=part.request_id
     WHERE latest.tenant_id=closure.tenant_id AND latest.request_id=closure.export_request_id
    HAVING count(*)>0
  ) parts ON true
  LEFT JOIN public.privacy_requests deletion
    ON deletion.tenant_id=closure.tenant_id AND deletion.id=closure.delete_request_id
  LEFT JOIN public.provisioning_operations operation ON operation.tenant_id=closure.tenant_id
  WHERE closure.id=closure_value;
$$;
