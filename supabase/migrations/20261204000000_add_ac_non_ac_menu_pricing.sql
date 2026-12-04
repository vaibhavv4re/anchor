-- Add optional AC / Non-AC price slots without changing legacy prices.
-- Existing products and orders remain untouched. Variant-specific prices are
-- stored as optional keys in the existing data.variants JSONB objects by the app.
--
-- NULL pricing_mode intentionally leaves existing dining areas unmapped until
-- an administrator explicitly assigns AC or NON_AC.

ALTER TABLE public.kitchen_menu_items
  ADD COLUMN IF NOT EXISTS selling_price_ac numeric,
  ADD COLUMN IF NOT EXISTS selling_price_non_ac numeric;

ALTER TABLE public.dining_areas
  ADD COLUMN IF NOT EXISTS pricing_mode text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'dining_areas_pricing_mode_check'
      AND conrelid = 'public.dining_areas'::regclass
  ) THEN
    ALTER TABLE public.dining_areas
      ADD CONSTRAINT dining_areas_pricing_mode_check
      CHECK (pricing_mode IS NULL OR pricing_mode IN ('AC', 'NON_AC'));
  END IF;
END
$$;

COMMENT ON COLUMN public.kitchen_menu_items.selling_price_ac IS
  'Optional AC-area selling price. Legacy selling_price remains unchanged.';
COMMENT ON COLUMN public.kitchen_menu_items.selling_price_non_ac IS
  'Optional Non-AC-area selling price. Legacy selling_price remains unchanged.';
COMMENT ON COLUMN public.dining_areas.pricing_mode IS
  'Explicit menu pricing mode for area-based price selection: AC or NON_AC. NULL means not yet configured.';
