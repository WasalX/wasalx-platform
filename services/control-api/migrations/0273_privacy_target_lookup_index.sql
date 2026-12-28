-- wasalx:non-transactional
-- Whether a message, media file or person was ever selected for privacy deletion, without knowing the job.
-- It has no state condition, because the Business app capture check counts a target in any state.
CREATE INDEX CONCURRENTLY IF NOT EXISTS privacy_job_targets_target_lookup_idx
  ON public.privacy_job_targets (tenant_id, target_type, target_id);
