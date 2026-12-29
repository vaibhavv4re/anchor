-- Standardize Kingfisher 500 ml Can inventory SKUs to Base UOM = CAN (Case of 24).
-- Matches BAR0176-500 (Kingfisher Mild 500 ml Can) which is already stocked and
-- deducted in CAN across Restaurant and Retail flows.
--
-- Idempotent and safe for both existing local DB and fresh LAN server deployments:
--   1. Only flips BAR0177-500, BAR0181-500, BAR0182-500 when they have no existing
--      stock balances in LTR (prevents silently reinterpreting live litre balances).
--   2. Normalizes the single legacy BAR0176-500 OPENING_BALANCE txn UOM typo from
--      'UNIT' to 'CAN' without changing any quantities or financial values.

UPDATE anchor_local_inventory i
SET
  base_uom = 'CAN',
  data = jsonb_set(
    jsonb_set(
      jsonb_set(
        jsonb_set(
          jsonb_set(
            jsonb_set(
              jsonb_set(
                jsonb_set(
                  jsonb_set(
                    jsonb_set(
                      COALESCE(i.data, '{}'::jsonb),
                      '{baseUom}', '"CAN"'::jsonb, true
                    ),
                    '{base_uom}', '"CAN"'::jsonb, true
                  ),
                  '{baseUnit}', '"CAN"'::jsonb, true
                ),
                '{purchaseUom}', '"CASE"'::jsonb, true
              ),
              '{purchase_uom}', '"CASE"'::jsonb, true
            ),
            '{purchaseUnit}', '"CASE"'::jsonb, true
          ),
          '{conversionFactor}', '24'::jsonb, true
        ),
        '{conversion_factor}', '24'::jsonb, true
      ),
      '{displayUnit}', '"CAN"'::jsonb, true
    ),
    '{packSizeMl}', '500'::jsonb, true
  ) || jsonb_build_object(
    'display_unit', 'CAN',
    'contentQuantity', 500,
    'content_quantity', 500,
    'contentUom', 'ML',
    'content_uom', 'ML'
  ),
  updated_at = NOW()
WHERE i.item_code IN ('BAR0177-500', 'BAR0181-500', 'BAR0182-500')
  AND UPPER(COALESCE(i.base_uom, '')) IN ('LTR', 'L')
  AND NOT EXISTS (
    SELECT 1
    FROM anchor_local_stock_balances b
    WHERE b.tenant_id = i.tenant_id
      AND b.item_code = i.item_code
      AND b.quantity <> 0
  );

UPDATE anchor_local_stock_transactions
SET
  uom = 'CAN',
  data = COALESCE(data, '{}'::jsonb) || '{"uom": "CAN"}'::jsonb
WHERE item_code = 'BAR0176-500'
  AND transaction_type = 'OPENING_BALANCE'
  AND UPPER(COALESCE(uom, '')) = 'UNIT';
