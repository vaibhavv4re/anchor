CREATE TABLE IF NOT EXISTS anchor_local_sync_state (
  table_name TEXT PRIMARY KEY,
  last_synced_at TIMESTAMPTZ,
  last_row_count INTEGER NOT NULL DEFAULT 0,
  total_synced BIGINT NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
