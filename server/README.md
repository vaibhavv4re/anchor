# Anchor LAN local server

Isolated local-only server work on `anchor-lan`. It does not import Supabase, cloud auth, cloud Realtime or sync workers. PostgreSQL on the restaurant LAN is the only authority in this phase.

## Implemented first vertical slice

- Versioned local PostgreSQL schema for tenant/staff credentials, sessions, dining areas/tables, menu items, table sessions, orders, production tickets and audit events.
- PIN authentication using salted scrypt hashes; opaque bearer tokens are stored only as SHA-256 hashes and expire after 12 hours.
- Authenticated local APIs for staff identity, floor data, menu data, seating a table, confirming an order and reading Kitchen/Bar queues.
- Order creation is transactionally persisted, server-prices items from the local menu, splits Kitchen and Bar tickets, and supports an idempotency key.
- Server binds to loopback by default. LAN binding is deliberately not enabled until TLS, authorization coverage, firewall rules and acceptance tests are complete.

This is a first operational vertical slice, **not full Anchor parity**. Billing/settlement, full KDS/BDS state transitions, admin configuration, inventory, reports, printing agent integration, backup/restore, tablet UI and production deployment packaging are still outstanding. Do not use it for live service.

## Requirements

- Node.js 20+
- PostgreSQL 15+
- A dedicated local database and least-privilege PostgreSQL application user

## Install and run (PowerShell)

```powershell
cd server
$env:DATABASE_URL = "postgresql://anchor_app:YOUR_PASSWORD@127.0.0.1:5432/anchor_local"
npm install
npm test
npm start
```

The server applies versioned local migrations on startup. It does not load `.env` automatically.

## Provisioning

Provisioning/seed import is not included yet. The next setup utility must create the first tenant/admin and import the restaurant's dining areas, tables, staff and menu from an explicit local export. Do not manually insert plaintext PINs; use `hashPin` from `src/security.mjs` when provisioning staff.

## API implemented

- `POST /api/auth/login` — body `{ "pin": "..." }`
- `POST /api/auth/logout` — authenticated
- `GET /api/me` — authenticated
- `GET /api/floor` — authenticated
- `GET /api/menu` — authenticated
- `POST /api/sessions` — authenticated waiter/manager/admin/owner; body `{ "tableId": "..." }`
- `POST /api/orders` — authenticated waiter/manager/admin/owner; requires `sessionId`, `items: [{ "itemCode": "...", "quantity": 1 }]` and unique `idempotencyKey`
- `GET /api/production/queue?station=KITCHEN|BAR` — authenticated

Every API request is local; no cloud fallback exists. Price and item identity are resolved from the server-side local menu, not trusted from client-supplied prices.

## Security and deployment boundary

Never put a PostgreSQL password or privileged database credential in browser code. Never commit a real `.env`. Do not open the server port to the public internet. Keep the loopback default. LAN binding must wait for HTTPS, a complete authorization matrix, network/firewall controls and multi-device acceptance tests. Existing production Supabase/Vercel and Electron workflows are untouched.
