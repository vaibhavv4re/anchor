-- Release 3 (015): Inventory integrity — operation lifecycle states, exception resolution,
-- atomic idempotent reversals, and item-level negative-stock policy.

ALTER TABLE anchor_local_stock_operations
  ADD COLUMN IF NOT EXISTS exception_reason TEXT,
  ADD COLUMN IF NOT EXISTS resolved_by TEXT,
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS resolution_notes TEXT,
  ADD COLUMN IF NOT EXISTS reversal_of_operation_id TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_anchor_local_stock_op_status'
  ) THEN
    ALTER TABLE anchor_local_stock_operations
      ADD CONSTRAINT chk_anchor_local_stock_op_status
      CHECK (status IN ('PENDING', 'POSTED', 'EXCEPTION', 'REVERSED', 'WAIVED_WITH_APPROVAL', 'COMPLETED'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_anchor_local_stock_op_reversal
  ON anchor_local_stock_operations(tenant_id, reversal_of_operation_id)
  WHERE reversal_of_operation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_anchor_local_stock_op_status
  ON anchor_local_stock_operations(tenant_id, status, occurred_at DESC);

ALTER TABLE anchor_local_inventory
  ADD COLUMN IF NOT EXISTS negative_stock_policy TEXT NOT NULL DEFAULT 'ALLOW_WITH_ALERT';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_anchor_local_inv_neg_policy'
  ) THEN
    ALTER TABLE anchor_local_inventory
      ADD CONSTRAINT chk_anchor_local_inv_neg_policy
      CHECK (negative_stock_policy IN ('BLOCK', 'ALLOW_WITH_ALERT'));
  END IF;
END $$;
