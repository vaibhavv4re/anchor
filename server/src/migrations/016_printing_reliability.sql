-- Release 4 (016): Printing reliability — job claim leases, uncertain outcomes,
-- spooler acceptance tracking, and revision-aware dispatch.

ALTER TABLE anchor_local_print_jobs
  ADD COLUMN IF NOT EXISTS claimed_by_device_id TEXT,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS outcome_uncertain BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS dispatch_sequence INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS spooler_accepted_at TIMESTAMPTZ;

ALTER TABLE anchor_local_print_jobs
  DROP CONSTRAINT IF EXISTS anchor_local_print_jobs_status_check;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_anchor_local_print_jobs_status'
  ) THEN
    ALTER TABLE anchor_local_print_jobs
      ADD CONSTRAINT chk_anchor_local_print_jobs_status
      CHECK (status IN ('QUEUED', 'DISPATCHED', 'SPOOLER_ACCEPTED', 'PRINTED', 'FAILED', 'OUTCOME_UNCERTAIN'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_anchor_local_print_jobs_lease
  ON anchor_local_print_jobs(tenant_id, status, lease_expires_at)
  WHERE status = 'DISPATCHED';
