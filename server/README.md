# Anchor LAN server foundation

This is the isolated local-server foundation for the anchor-lan branch. It is separate from the existing web and Electron release pipelines.

## Current scope

- Node.js 20+ HTTP process.
- PostgreSQL connection pool and versioned bootstrap migration.
- Liveness and database-readiness health endpoints.
- Loopback-only bind by default; LAN binding requires explicit opt-in.
- Local-only mode. This package does not import Supabase clients, credentials, auth, Realtime or sync workers.
- Initial durable tables for audit events, idempotency keys and print jobs.

**This is not yet a usable restaurant POS server.** Operational API routes deliberately return HTTP 501 until server-side authentication, authorization and transactional domain services are implemented. Do not expose this foundation to a restaurant LAN as a production service yet.

## Prerequisites

- Node.js 20+
- PostgreSQL 15+ running locally
- Dedicated PostgreSQL database and least-privilege application user

## Run

From this directory:

```powershell
Copy-Item .env.example .env
# Edit DATABASE_URL in .env; load environment variables in your shell/service manager.
npm install
npm test
npm start
```

The process reads environment variables directly; it does not load .env automatically. For a quick PowerShell session:

```powershell
$env:DATABASE_URL = "postgresql://anchor_app:YOUR_PASSWORD@127.0.0.1:5432/anchor_local"
npm install
npm test
npm start
```

Health endpoints:
- GET /health/live
- GET /health/ready

Default bind is 127.0.0.1:8787. LAN bind requires HOST=0.0.0.0 and ALLOW_LAN_BIND=true; only do this after authentication, firewall policy and device/network controls are in place.

## Security boundary

Never put a PostgreSQL password or privileged database credential in browser code. Never commit a real .env. Do not open the server port to the public internet. Health endpoints contain no secrets. Operational endpoints remain disabled until the next milestone.
