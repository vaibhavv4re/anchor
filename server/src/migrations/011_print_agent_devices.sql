-- Release 1 (011): Dedicated Windows Print Agent device identities & sessions

CREATE TABLE IF NOT EXISTS anchor_local_print_agents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  device_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  hostname TEXT,
  credential_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
  last_seen_at TIMESTAMPTZ,
  last_ip TEXT,
  rotated_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_print_agents_status ON anchor_local_print_agents(tenant_id, status);

CREATE TABLE IF NOT EXISTS anchor_local_device_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES anchor_local_tenants(id),
  device_record_id TEXT NOT NULL REFERENCES anchor_local_print_agents(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_anchor_local_device_sessions_token ON anchor_local_device_sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_anchor_local_device_sessions_device ON anchor_local_device_sessions(device_record_id);
