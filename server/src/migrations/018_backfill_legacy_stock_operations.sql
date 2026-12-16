-- Migration 018: Backfill anchor_local_stock_operations for pre-Release-3
-- anchor_local_stock_transactions rows that have an operation_id without
-- a corresponding operation header, preventing 23505 duplicate inserts on replay.

INSERT INTO anchor_local_stock_operations (
  id,
  tenant_id,
  operation_id,
  operation_type,
  status,
  reference_type,
  reference_id,
  reference_line_id,
  recipe_id,
  recipe_version,
  occurred_at,
  performed_by,
  metadata
)
SELECT
  'op-legacy-' || md5(t.tenant_id || ':' || t.operation_id) AS id,
  t.tenant_id,
  t.operation_id,
  COALESCE(NULLIF(MAX(t.transaction_type), ''), 'SALE_CONSUMPTION') AS operation_type,
  'POSTED' AS status,
  COALESCE(NULLIF(MAX(t.reference_type), ''), 'ORDER_LINE') AS reference_type,
  COALESCE(NULLIF(MAX(t.reference_id), ''), t.operation_id) AS reference_id,
  MAX(t.reference_line_id) AS reference_line_id,
  MAX(t.recipe_id) AS recipe_id,
  COALESCE(NULLIF(MAX(t.recipe_version), ''), 'v1.0') AS recipe_version,
  COALESCE(MIN(t.occurred_at), NOW()) AS occurred_at,
  COALESCE(NULLIF(MAX(t.performed_by), ''), 'System') AS performed_by,
  '{"backfilledFromLegacyTransactions":true}'::jsonb AS metadata
FROM anchor_local_stock_transactions t
LEFT JOIN anchor_local_stock_operations o
  ON o.tenant_id = t.tenant_id AND o.operation_id = t.operation_id
WHERE t.operation_id IS NOT NULL
  AND o.operation_id IS NULL
GROUP BY t.tenant_id, t.operation_id
ON CONFLICT (tenant_id, operation_id) DO NOTHING;
