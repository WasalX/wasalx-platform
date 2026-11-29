ALTER TABLE public.platform_metering_operator_requests
  DROP CONSTRAINT platform_metering_operator_requests_operator_subject_check,
  ADD CONSTRAINT platform_metering_operator_requests_operator_subject_check CHECK (
    operator_subject !~ '[[:cntrl:]]'
    AND CASE WHEN action = 'WAHA_WORKER_MODE' THEN length(btrim(operator_subject)) BETWEEN 1 AND 320
             ELSE length(operator_subject) BETWEEN 1 AND 255
        END
  ) NOT VALID;

ALTER TABLE public.platform_metering_operator_requests
  VALIDATE CONSTRAINT platform_metering_operator_requests_operator_subject_check;
