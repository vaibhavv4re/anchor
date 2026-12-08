-- Safe additive upgrade for installations that already applied migration 002.
ALTER TABLE anchor_local_orders ADD COLUMN IF NOT EXISTS request_hash TEXT;
