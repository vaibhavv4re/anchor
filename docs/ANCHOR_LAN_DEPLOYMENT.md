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
| LAN production (initial) | Installed LAN server | Local PostgreSQL only |\n| Final cloud integration phase | LAN server + sync worker | Local PostgreSQL + controlled Supabase replication |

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
- All workflows continue with internet disconnected; no cloud sync is present in the MVP.\n- Local backup/restore and restart recovery are demonstrated.\n- Supabase replication is tested separately in the final deployment phase.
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
