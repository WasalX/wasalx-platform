-- Durable, redacted request metadata for tenant and platform security audit records.
ALTER TABLE public.audit_events
  ADD COLUMN trace_id text,
  ADD COLUMN client_ip text,
  ADD COLUMN user_agent text,
  ADD COLUMN outcome text NOT NULL DEFAULT 'SUCCESS',
  ADD COLUMN failure_code text,
  ADD COLUMN event_source text NOT NULL DEFAULT 'control_api',
  ADD COLUMN impersonator_subject text;

ALTER TABLE public.audit_events
  ADD CONSTRAINT audit_events_trace_id_safe CHECK (trace_id IS NULL OR (length(trace_id) BETWEEN 1 AND 255 AND trace_id !~ '[[:cntrl:]]')),
  ADD CONSTRAINT audit_events_client_ip_safe CHECK (client_ip IS NULL OR (length(client_ip) BETWEEN 1 AND 64 AND client_ip !~ '[[:cntrl:]]')),
  ADD CONSTRAINT audit_events_user_agent_safe CHECK (user_agent IS NULL OR (length(user_agent) BETWEEN 1 AND 512 AND user_agent !~ '[[:cntrl:]]')),
  ADD CONSTRAINT audit_events_outcome_valid CHECK (outcome IN ('SUCCESS','DENIED','FAILED')),
  ADD CONSTRAINT audit_events_failure_code_safe CHECK (failure_code IS NULL OR (length(failure_code) BETWEEN 1 AND 100 AND failure_code !~ '[[:cntrl:]]')),
  ADD CONSTRAINT audit_events_event_source_safe CHECK (length(event_source) BETWEEN 1 AND 100 AND event_source !~ '[[:cntrl:]]'),
  ADD CONSTRAINT audit_events_impersonator_subject_safe CHECK (impersonator_subject IS NULL OR (length(impersonator_subject) BETWEEN 1 AND 255 AND impersonator_subject !~ '[[:cntrl:]]'));

ALTER TABLE public.platform_operations_audit_events
  ADD COLUMN trace_id text,
  ADD COLUMN client_ip text,
  ADD COLUMN user_agent text,
  ADD COLUMN outcome text NOT NULL DEFAULT 'SUCCESS',
  ADD COLUMN failure_code text,
  ADD COLUMN event_source text NOT NULL DEFAULT 'control_api',
  ADD COLUMN impersonator_subject text;

ALTER TABLE public.platform_operations_audit_events
  ADD CONSTRAINT platform_audit_trace_id_safe CHECK (trace_id IS NULL OR (length(trace_id) BETWEEN 1 AND 255 AND trace_id !~ '[[:cntrl:]]')),
  ADD CONSTRAINT platform_audit_client_ip_safe CHECK (client_ip IS NULL OR (length(client_ip) BETWEEN 1 AND 64 AND client_ip !~ '[[:cntrl:]]')),
  ADD CONSTRAINT platform_audit_user_agent_safe CHECK (user_agent IS NULL OR (length(user_agent) BETWEEN 1 AND 512 AND user_agent !~ '[[:cntrl:]]')),
  ADD CONSTRAINT platform_audit_outcome_valid CHECK (outcome IN ('SUCCESS','DENIED','FAILED')),
  ADD CONSTRAINT platform_audit_failure_code_safe CHECK (failure_code IS NULL OR (length(failure_code) BETWEEN 1 AND 100 AND failure_code !~ '[[:cntrl:]]')),
  ADD CONSTRAINT platform_audit_event_source_safe CHECK (length(event_source) BETWEEN 1 AND 100 AND event_source !~ '[[:cntrl:]]'),
  ADD CONSTRAINT platform_audit_impersonator_subject_safe CHECK (impersonator_subject IS NULL OR (length(impersonator_subject) BETWEEN 1 AND 255 AND impersonator_subject !~ '[[:cntrl:]]'));

CREATE INDEX audit_events_trace_id_idx ON public.audit_events (tenant_id, trace_id) WHERE trace_id IS NOT NULL;
CREATE INDEX platform_operations_audit_trace_id_idx ON public.platform_operations_audit_events (trace_id) WHERE trace_id IS NOT NULL;
GRANT USAGE ON SCHEMA public TO wasalx_platform_operations_client;
GRANT INSERT ON public.platform_operations_audit_events TO wasalx_app;
GRANT INSERT ON public.platform_operations_audit_events TO wasalx_platform_operations_client;
