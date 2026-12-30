-- Platform health is an operational read model. It contains counts and ages only.
ALTER TABLE public.platform_support_access_requests
  ADD COLUMN assigned_operator_subject text CHECK (
    assigned_operator_subject IS NULL OR (
      length(assigned_operator_subject) BETWEEN 1 AND 255
      AND assigned_operator_subject !~ '[[:cntrl:]]'
    )
  );
CREATE INDEX platform_support_assignee_idx
  ON public.platform_support_access_requests (assigned_operator_subject, created_at DESC);

CREATE OR REPLACE FUNCTION app.operator_list_support_access_global(
  cursor_id uuid, limit_value integer, actor_subject text, audit_request_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,app SET row_security=off AS $$
DECLARE result_value jsonb;
BEGIN
  IF limit_value IS NULL OR limit_value NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid support queue limit' USING ERRCODE='22023';
  END IF;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES(actor_subject,'platform.support_queue_inspected','platform_support_access','all',jsonb_build_object('scope','OPERATIONAL_METADATA'),audit_request_id);
  SELECT jsonb_build_object(
    'items',COALESCE(jsonb_agg(jsonb_build_object(
      'id',s.id,'tenant_id',s.tenant_id,'tenant_name',t.name,'state',s.state,
      'scope',s.scope,'reason',s.reason,'requested_duration_seconds',s.requested_duration_seconds,
      'requested_at',s.requested_at,'request_expires_at',s.request_expires_at,
      'approved_at',s.approved_at,'access_expires_at',s.access_expires_at,
      'revoked_at',s.revoked_at,'version',s.version,
      'assigned_operator_subject',s.assigned_operator_subject
    ) ORDER BY s.created_at DESC,s.id DESC),'[]'::jsonb),
    'next_cursor',(SELECT s2.id FROM public.platform_support_access_requests s2
      WHERE (cursor_id IS NULL OR (s2.created_at,s2.id) < (SELECT c.created_at,c.id FROM public.platform_support_access_requests c WHERE c.id=cursor_id))
      ORDER BY s2.created_at DESC,s2.id DESC OFFSET limit_value LIMIT 1)
  ) INTO result_value
  FROM (
    SELECT s.* FROM public.platform_support_access_requests s
    WHERE cursor_id IS NULL OR (s.created_at,s.id) < (SELECT c.created_at,c.id FROM public.platform_support_access_requests c WHERE c.id=cursor_id)
    ORDER BY s.created_at DESC,s.id DESC LIMIT limit_value
  ) s JOIN public.tenants t ON t.id=s.tenant_id;
  RETURN result_value;
END $$;

CREATE OR REPLACE FUNCTION app.operator_assign_support_access(
  support_id uuid, assignee_subject text, actor_subject text, audit_request_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,app SET row_security=off AS $$
DECLARE changed public.platform_support_access_requests%ROWTYPE;
BEGIN
  IF assignee_subject IS NOT NULL AND (length(assignee_subject) NOT BETWEEN 1 AND 255 OR assignee_subject ~ '[[:cntrl:]]') THEN
    RAISE EXCEPTION 'invalid support assignee' USING ERRCODE='22023';
  END IF;
  UPDATE public.platform_support_access_requests SET assigned_operator_subject=assignee_subject,updated_at=now()
    WHERE id=support_id RETURNING * INTO changed;
  IF changed.id IS NULL THEN RAISE EXCEPTION 'support access request not found' USING ERRCODE='P0002'; END IF;
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES(actor_subject,'platform.support_assignment_changed','platform_support_access',support_id::text,
      jsonb_build_object('assigned_operator_subject',assignee_subject),audit_request_id);
  RETURN jsonb_build_object('id',changed.id,'assigned_operator_subject',changed.assigned_operator_subject,'updated_at',changed.updated_at);
END $$;

CREATE OR REPLACE FUNCTION app.operator_platform_health(actor_subject text, audit_request_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,app SET row_security=off AS $$
DECLARE result_value jsonb;
BEGIN
  INSERT INTO public.platform_operations_audit_events(operator_subject,action,target_type,target_id,safe_metadata,request_id)
    VALUES(actor_subject,'platform.health_inspected','platform','all',jsonb_build_object('scope','OPERATIONAL_METADATA'),audit_request_id);
  WITH queues AS (
    SELECT 'inbound'::text service,count(*) FILTER (WHERE status IN ('ACCEPTED','PROCESSING'))::bigint depth,
      COALESCE(extract(epoch FROM now()-min(received_at) FILTER (WHERE status IN ('ACCEPTED','PROCESSING'))),0)::bigint oldest_job_age_seconds,
      0::bigint lease_age_seconds,count(*) FILTER (WHERE status IN ('FAILED','REJECTED'))::bigint failures,count(*)::bigint total,
      0::bigint dlq_count FROM public.event_inbox
    UNION ALL SELECT 'delivery',count(*) FILTER (WHERE state IN ('QUEUED','SENDING','FAILED_RETRYABLE')),COALESCE(extract(epoch FROM now()-min(available_at) FILTER (WHERE state IN ('QUEUED','SENDING','FAILED_RETRYABLE'))),0)::bigint,
      COALESCE(extract(epoch FROM now()-min(updated_at) FILTER (WHERE lease_expires_at IS NOT NULL)),0)::bigint,
      count(*) FILTER (WHERE state IN ('FAILED_RETRYABLE','FAILED_TERMINAL','OUTCOME_UNKNOWN')),count(*)::bigint,
      count(*) FILTER (WHERE state IN ('FAILED_TERMINAL','OUTCOME_UNKNOWN'))::bigint FROM public.delivery_outbox
    UNION ALL SELECT 'connection',count(*) FILTER (WHERE state IN ('QUEUED','RUNNING','FAILED_RETRYABLE')),COALESCE(extract(epoch FROM now()-min(available_at) FILTER (WHERE state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))),0)::bigint,
      COALESCE(extract(epoch FROM now()-min(created_at) FILTER (WHERE lease_expires_at IS NOT NULL)),0)::bigint,
      count(*) FILTER (WHERE state IN ('FAILED_RETRYABLE','FAILED_TERMINAL')),count(*)::bigint,count(*) FILTER (WHERE state='FAILED_TERMINAL')::bigint FROM public.connection_operations
    UNION ALL SELECT 'privacy',count(*) FILTER (WHERE state IN ('QUEUED','RUNNING','FAILED_RETRYABLE')),COALESCE(extract(epoch FROM now()-min(available_at) FILTER (WHERE state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))),0)::bigint,
      COALESCE(extract(epoch FROM now()-min(created_at) FILTER (WHERE lease_expires_at IS NOT NULL)),0)::bigint,
      count(*) FILTER (WHERE state IN ('FAILED_RETRYABLE','FAILED_TERMINAL')),count(*)::bigint,count(*) FILTER (WHERE state='FAILED_TERMINAL')::bigint FROM public.privacy_jobs
    UNION ALL SELECT 'notification_email',count(*) FILTER (WHERE state IN ('PENDING','SENDING','FAILED_RETRYABLE')),COALESCE(extract(epoch FROM now()-min(available_at) FILTER (WHERE state IN ('PENDING','SENDING','FAILED_RETRYABLE'))),0)::bigint,
      COALESCE(extract(epoch FROM now()-min(created_at) FILTER (WHERE lease_expires_at IS NOT NULL)),0)::bigint,
      count(*) FILTER (WHERE state IN ('FAILED_RETRYABLE','FAILED_TERMINAL')),count(*)::bigint,count(*) FILTER (WHERE state='FAILED_TERMINAL')::bigint FROM public.notification_emails
  ), matrix AS (
    SELECT jsonb_agg(jsonb_build_object('service',service,'status',CASE WHEN depth>0 AND oldest_job_age_seconds>900 THEN 'degraded' ELSE 'operational' END,
      'queue_depth',depth,'oldest_job_age_seconds',oldest_job_age_seconds,'failure_rate',CASE WHEN total=0 THEN 0 ELSE round(failures::numeric/total,4) END,
      'lease_age_seconds',lease_age_seconds,'dlq_count',dlq_count) ORDER BY service) value FROM queues
  ), connectors AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('tenant_id',tenant_id,'connection_id',id,'state',state,'reason',action_reason) ORDER BY tenant_id,id),'[]'::jsonb) value
      FROM public.connections WHERE state IN ('DEGRADED','ACTION_REQUIRED','FAILED'))
  SELECT jsonb_build_object(
    'version','v1','observed_at',now(),'services',(SELECT value FROM matrix),
    'degraded_connectors',(SELECT value FROM connectors),
    'provisioning_failures',COALESCE((SELECT jsonb_agg(jsonb_build_object('tenant_id',tenant_id,'status',status,'error_code',error_code,'updated_at',updated_at) ORDER BY updated_at DESC)
      FROM public.provisioning_operations WHERE status IN ('FAILED','FAILED_RETRYABLE')),'[]'::jsonb),
    'remediation_links',jsonb_build_array(
      jsonb_build_object('key','queues','href','/platform#health'),
      jsonb_build_object('key','connectors','href','/platform#tenants'),
      jsonb_build_object('key','provisioning','href','/platform#tenants')
    )
  ) INTO result_value;
  RETURN result_value;
END $$;

REVOKE ALL ON FUNCTION app.operator_list_support_access_global(uuid,integer,text,text),app.operator_assign_support_access(uuid,text,text,text),app.operator_platform_health(text,text) FROM PUBLIC,wasalx_app,wasalx_provisioner;
GRANT EXECUTE ON FUNCTION app.operator_list_support_access_global(uuid,integer,text,text),app.operator_assign_support_access(uuid,text,text,text),app.operator_platform_health(text,text) TO wasalx_support_client,wasalx_platform_operations_client;
