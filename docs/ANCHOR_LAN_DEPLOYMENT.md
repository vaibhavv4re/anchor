# Anchor LAN Deployment and Operations Plan

**Target deployment:** Selected restaurant Windows PC on the local network  
**Development:** Local Windows 10 workstation  
**Status:** Proposed; installer and deployment implementation not yet built.

## 1. Deployment goals

- Install the Anchor LAN server through a repeatable setup package.
- Run it as a background Windows service, not an Electron desktop window.
- Start automatically after reboot and recover from process failure.
- Serve the LAN PWA and authenticated API over trusted HTTPS.
- Keep the local database durable and backed up.
- Make all authorised devices use the same local server.
- Operate without internet and without any cloud service. Supabase sync is deferred until the final deployment phase.
- Support independent versioning, upgrade and rollback.

## 2. Proposed components on the server PC

1. Anchor LAN server runtime (Node.js service or packaged executable).
2. PostgreSQL local database.
3. LAN HTTP API and WebSocket service.
4. Central print orchestrator and durable print queue.
5. No cloud worker in the MVP. Supabase synchronisation is excluded until the final deployment phase.
6. Health/diagnostic endpoint and structured logs.
7. Backup scheduler and restore tooling.
8. HTTPS certificate and local name resolution configuration.

The exact packaging approach (Windows Service wrapper, packaged Node runtime, container or installer-managed processes) must be selected after a prototype. Do not assume Docker is appropriate for the restaurant PC until its Windows edition, virtualisation support and maintenance needs are verified.

## 3. Client connectivity

- Reserve a stable IP address for the server in the router's DHCP configuration.
- Prefer wired Ethernet for the server and printer-host PCs.
- Connect Captain tablets and workstations to the same trusted LAN.
- Verify router/AP client isolation is disabled for the required devices.
- Provide a local DNS name (example only: `anchor.local`) resolving to the server.
- Use a certificate trusted by every tablet and workstation. PWA installation/service workers require a secure context; raw HTTP to a LAN IP is not the production solution.
- Firewall should allow only required LAN API/WebSocket/HTTPS traffic and administrative access from approved devices.

## 4. Printer topology and routing

Central server routes logical document types:
- KOT -> Kitchen queue
- BOT -> Bar queue
- Customer bill copy -> Cashier queue
- Cashier reports -> Cashier queue

The existing environment has one TVS printer connected to each relevant Windows PC, with printers visible/available on terminals. Exact connection method (USB/local queue versus Windows shared queue), share names, driver versions and access permissions still need confirmation.

Preferred evaluation order:
1. Test whether the server can safely submit jobs to existing Windows shared queues.
2. If not, install a lightweight independent print endpoint on each PC that owns a local printer.
3. Keep document routing and durable queue centrally on the server.
4. Endpoint acknowledges job receipt and Windows spooler submission; this is not proof of physical paper output.
5. Persist job IDs, document type, destination, attempts, timestamps, error and operator reprint action. Use stable idempotency keys to prevent duplicate jobs.

The new print service must not depend on the Anchor Electron application being open.

## 5. Development and release environments

| Environment | App/runtime | Database/cloud |
|---|---|---|
| Existing web production | Current Vercel app | Existing production Supabase |
| LAN local development | Local LAN server/PWA | Local PostgreSQL |
| LAN integration testing | LAN build | Local PostgreSQL only |
| Restaurant pilot | Installed LAN server | Local PostgreSQL only; no Supabase connection |
| LAN production (initial) | Installed LAN server | Local PostgreSQL only |
| Final cloud integration phase | LAN server + sync worker | Local PostgreSQL + controlled Supabase replication |

No production Supabase credentials or service-role key belong in a PWA bundle or Windows client configuration.

## 6. Upgrade strategy

Each release should have:
- Versioned server package and PWA assets.
- Versioned database migrations.
- Pre-upgrade database backup.
- Compatibility check between server, schema and clients.
- Health check after upgrade.
- Rollback plan for application package and database migration.
- Release notes and known issues.
- A maintenance window and clear operator indication when required.

Database migrations should be forward-compatible where practical. Do not automatically roll back destructive schema changes.

## 7. Backup and recovery

- Scheduled local database backups to a separate disk or network destination.
- Optional encrypted backup to a locally attached or LAN-accessible backup target; cloud backup is deferred with Supabase integration.
- Retention policy and disk-space monitoring.
- Restore procedure tested before pilot.
- Durable print queue and all local operational data survive service restarts. No cloud outbox is required in the MVP.
- On startup, run migrations safely, recover queues, verify DB and printer endpoints, then mark server healthy.
- Clients reconnect with backoff and resnapshot state after missed events.

## 8. Security

- Staff PINs must be stored as salted password hashes, never plaintext.
- Local auth must enforce roles/permissions server-side.
- Device enrolment and revocation must be explicit.
- API/WebSocket require authentication and tenant scoping.
- Service secrets are stored server-side with restrictive file/OS permissions.
- Restrict firewall exposure to the restaurant LAN.
- Audit privileged actions, billing changes, cancellations and reprints.
- Plan OS security support: Windows 10 standard support ended in October 2025. Verify ESU/patch status or consider a supported server OS before production.

## 9. Pilot exit criteria

- All required workspaces operate over LAN with internet disconnected.
- Two or more devices can concurrently create/update orders without lost updates.
- KOT/BOT routing and silent printing verified on actual TVS printers.
- Print jobs survive service restart and duplicate retry tests.
- Billing, fiscal calculations, payment records and reports pass parity tests.
- All workflows continue with internet disconnected; no cloud sync is present in the MVP.
- Local backup/restore and restart recovery are demonstrated.
- Supabase replication is tested separately in the final deployment phase.
- Backup restore demonstrated.
- Server reboot and network interruption recovery demonstrated.
- CPU, RAM, disk and response-time measured under representative load.
- Rollback and support runbooks tested.

## 10. Site details still required

- Exact server PC CPU, Windows edition/build and uptime expectations.
- Router model, DHCP access and local DNS capability.
- Tablet models and browser versions.
- TVS printer model/driver and Windows queue/share name on each PC.
- Number of concurrent users/devices and expected order volume.
- Power backup/UPS availability.
- Required backup destination and retention.

## 11. PostgreSQL bundling and zero-configuration Windows installation

Anchor LAN must be distributed as a self-contained offline Windows installer so restaurant owners never install PostgreSQL, create database users, run SQL or install Docker manually.

### 11.1 Redistribution & Packaging Choices

- **PostgreSQL Redistribution License:** The permissive PostgreSQL License permits bundling official Windows x64 binaries (`pgsql/bin/`, `pgsql/lib/`, `pgsql/share/`) inside commercial/proprietary installers with no royalties or copyleft obligations, provided `THIRD_PARTY_NOTICES.txt` includes the PostgreSQL copyright notice.
- **Bundled Runtime:** Official EDB PostgreSQL Windows x64 ZIP archive + Microsoft VC++ x64 Redistributable (`vc_redist.x64.exe /install /quiet /norestart`) + Node.js 22.21.1+ runtime (Node 22.x).
- **Installer Technology:** **Inno Setup 6** (single offline `.exe` installer with Pascal `[Code]` lifecycle orchestration and silent `/VERYSILENT` upgrade support; WiX Toolset v4 remains an option if MSI/GPO is needed later).

### 11.2 Directory Separation (Immutable App vs Persistent Data)

- **Application & Binaries (replaced on upgrade):** `C:\Program Files\Anchor LAN\` (`app\`, `node\`, `pgsql\`, `tools\winsw.exe`)
- **Database, Config, Logs & Backups (preserved across upgrades):** `C:\ProgramData\AnchorLAN\`
  - `pgdata\` — PostgreSQL cluster data directory (never inside the app directory; never deleted on upgrade)
  - `config\server.env` — auto-generated CSPRNG DB credentials and `DATABASE_URL` bound to `127.0.0.1:5432`
  - `backups\` — automated `pg_dump -Fc` daily + pre-upgrade snapshots with SHA-256 checksums
  - `logs\` — rotated service and PostgreSQL logs

### 11.3 Windows Services & Loopback Isolation

- **`AnchorLAN-Postgres`:** Registered via `pg_ctl.exe register -N "AnchorLAN-Postgres" -D "C:\ProgramData\AnchorLAN\pgdata" -S auto`. `postgresql.conf` pins `listen_addresses = '127.0.0.1'` and `pg_hba.conf` enforces `scram-sha-256` on loopback only. PostgreSQL is never exposed to LAN clients.
- **`AnchorLAN-Server`:** Managed via **WinSW** (MIT) or **NSSM** with `DependOnService = AnchorLAN-Postgres` and Windows service failure recovery (`sc failure AnchorLAN-Server reset= 86400 actions= restart/5000/restart/15000/restart/60000`).

### 11.4 Automated 12-Step Install & Upgrade Lifecycle

1. Detect existing `C:\ProgramData\AnchorLAN\pgdata\PG_VERSION` and registered services.
2. If upgrading: stop `AnchorLAN-Server` and run a pre-upgrade `pg_dump -Fc` backup to `C:\ProgramData\AnchorLAN\backups\`.
3. Extract/update immutable Node.js, Anchor app, and PostgreSQL binaries under `C:\Program Files\Anchor LAN\`.
4. On first install only: run `initdb -D pgdata -U postgres --auth=scram-sha-256 --encoding=UTF8 --locale=C`, lock `listen_addresses = '127.0.0.1'`, start temporary PostgreSQL, create restricted non-superuser role `anchor_app` + database `anchor_lan`, and write `C:\ProgramData\AnchorLAN\config\server.env`.
5. Register `AnchorLAN-Postgres` and `AnchorLAN-Server` services with automatic startup and restart recovery.
6. Start services; `AnchorLAN-Server` runs additive migrations (`database.migrate()`) on startup and verifies `/health/ready`.

### 11.5 Backup, Restore & Controlled PostgreSQL Major Upgrades

- **Backup & Diagnostics:** Daily `pg_dump -Fc` with retention pruning (14-day default) + SHA-256 verification and DB health/migration diagnostics endpoint.
- **Restore:** Stop `AnchorLAN-Server` → `pg_restore --clean --if-exists` → start `AnchorLAN-Server` → verify `/health/ready`.
- **Major PG Version Upgrade:** Bundle `pgsql-next\`, take `pg_dumpall`, stop both services, `initdb` `pgdata-next\`, run `pg_upgrade --check` then `pg_upgrade`, swap service binary/data pointer only after `/health/ready` passes, and retain `pgdata-prev\` for rollback.
