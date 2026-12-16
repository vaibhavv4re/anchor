-- Release 2 (013): Canonical request fingerprint on settlements for strict idempotency validation

ALTER TABLE anchor_local_settlements
  ADD COLUMN IF NOT EXISTS request_fingerprint TEXT;
