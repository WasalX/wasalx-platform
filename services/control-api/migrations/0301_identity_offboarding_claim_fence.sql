-- Fence late identity-provider results from a reclaimed offboarding lease.
ALTER TABLE identity_offboarding_jobs
  ADD COLUMN claim_token uuid;

-- Any pre-migration in-flight worker has no verifiable claim. Force it to lose
-- the fence while allowing the normal claim query to issue a fresh token.
UPDATE identity_offboarding_jobs
   SET claim_token=gen_random_uuid()
 WHERE state='PROCESSING' AND claim_token IS NULL;
