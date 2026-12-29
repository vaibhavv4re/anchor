-- Retail invoices are a first-class invoice class in the LAN retail workspace.
-- The original billing migration only allowed restaurant fiscal classes and
-- rejected valid Retail invoice inserts with PostgreSQL 23514.
-- Additive constraint replacement: existing rows and invoice data are untouched.

ALTER TABLE anchor_local_invoices
  DROP CONSTRAINT IF EXISTS anchor_local_invoices_bill_class_check;

ALTER TABLE anchor_local_invoices
  ADD CONSTRAINT anchor_local_invoices_bill_class_check
  CHECK (bill_class IN ('FOOD', 'BAR', 'COMBINED', 'RETAIL'));
