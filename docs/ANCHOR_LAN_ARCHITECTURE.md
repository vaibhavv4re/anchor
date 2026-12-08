# Anchor LAN Architecture Blueprint

**Status:** Draft for review  
**Baseline:** `architecture/realtime-modularization`  
**Implementation branch:** `anchor-lan`  
**Repository:** `vaibhavv4re/anchor`

## 1. Product objective

Anchor LAN is a locally operated deployment of Anchor RestaurantOS. It must preserve the existing web product's business capabilities while adding a dedicated tablet-first Captain PWA, local server authority, LAN realtime and centralised silent printing. Supabase synchronisation is explicitly deferred until the final deployment phase.

The existing production web application, production Supabase project, Vercel deployment and Electron release workflow remain unchanged during development and pilot work.

## 2. Non-negotiable principles

1. **Feature parity:** every existing web capability is inventoried and either reused, adapted or explicitly tracked as a gap. No feature is silently dropped.
2. **Local operational authority:** while operating in LAN mode, the local server and local database are authoritative for restaurant transactions.
3. **Internet-independent operation:** Captain, Kitchen, Bar, Cashier and Admin workflows continue over the restaurant LAN when internet/Supabase is unavailable.
4. **Deployability:** a selected Windows 10 PC can be provisioned through a repeatable installer/service deployment, with automatic startup, health checks, backups and documented recovery.
5. **Dedicated Captain PWA:** tablet-first, table-aware order-taking and table management; not simply a scaled desktop view and not a separate install per table.
6. **Central print orchestration:** applications request a document type; the server resolves routing and queues jobs. Windows print endpoints may be needed on PCs hosting locally installed printers.
7. **Independent releases:** LAN builds/deployments are separate from the current web and Electron production pipelines.
8. **Local-only MVP:** no Supabase dependency, cloud worker, cloud credentials or cloud writes in the LAN MVP. Supabase synchronisation is designed and implemented only as the final deployment phase.

## 3. Existing code facts verified on the parent branch

Inspected on `architecture/realtime-modularization`:

- `businessos/platform/platformContainer.js` composes the platform and accepts injected `cloudAdapter`, `localAdapter`, `realtime`, `offlineStore` and `dataGateway` dependencies.
- `businessos/platform/data/dataGateway.js` currently composes `SupabaseDataAdapter` and `OfflineDataAdapter`. It contains an offline journal/retry mechanism and cloud flush logic. It is currently a browser-oriented cloud/offline gateway, not a local-server client or a server-side replication engine.
- `businessos/platform/data/adapters/offlineDataAdapter.js` reads/writes the browser offline store; it is not a shared database across devices.
- `businessos/platform/offline_store/offlineStore.js` uses synchronous memory/localStorage mirrors with IndexedDB write-behind/hydration. This storage is scoped to a browser profile/device and cannot be the restaurant-wide shared operational database.
- `businessos/platform/connectivity/connectivityManager.js` probes the Supabase REST endpoint and currently models connectivity primarily as cloud reachability. LAN reachability and cloud reachability must become separate states.
- `businessos/platform/authentication/authEngine.js` fails closed when server PIN authentication is enabled and the server login endpoint is unavailable. Existing local/dev authentication paths are not a production-ready offline authentication design.
- `businessos/platform/cloud/runtimeConfig.js` centralises Supabase URL/anon key and auth mode; browser runtime configuration must not contain service-role secrets.
- `businessos/platform/realtime/supabaseRealtime.js` uses Supabase Realtime as primary transport, BroadcastChannel for same-device tabs/windows, and REST polling fallback. BroadcastChannel is not cross-device LAN transport.
- `restaurantos/frontend/bootstrap.js` hydrates numerous domain collections from Supabase during startup/login. LAN mode must not accidentally execute cloud hydration as a prerequisite for local boot.
- `index.html` loads SheetJS from jsDelivr. The comment explicitly leaves vendoring it locally as a TODO for a fully offline build.
- `sw.js` caches the app shell and selected static assets, passes Supabase traffic through, and does not create a shared LAN data plane. It currently caches only `/index.html` at install and fills other assets as requested.
- `app.webmanifest` declares the current single PWA identity and root scope. A distinct LAN PWA needs its own manifest, scope, cache namespace and runtime configuration to avoid collision with the existing app.
- `businessos/platform/ordering/orderModel.js` creates orders in browser-side model code, writes to OfflineStore and then DataGateway, and creates random order/correlation identifiers. Server-authoritative creation and stable client idempotency keys need design before moving order creation to LAN.
- `businessos/platform/ordering/productionRoutingEngine.js` splits items into KOT/BOT based on routing/menu/spec data, stores tickets in the order and publishes KOT/BOT events. This domain logic is a reuse candidate, but side effects and persistence need separation from browser globals.
- `package.json` has no declared runtime dependencies and uses Node scripts for checks/tests; `dev`/ `start` use `npx serve .`. Existing tests cover multiple domains including offline replay, auth security, printing and PWA shell.
- `restaurantos/frontend/config/runtime-env.js` is generated and currently sets `AUTH_MODE: "server"`; do not hand-edit generated runtime configuration.

## 4. Target logical architecture

### Local server (restaurant authority)

- HTTP API for application clients.
- Local PostgreSQL database and versioned migrations.
- LAN WebSocket/event transport.
- Local authentication/session and role/permission enforcement.
- Domain application services for orders, sessions, menu snapshots, billing, production routing and audit.
- Central print orchestrator, durable print queue and printer routing configuration.
- No cloud replication worker in the MVP. Local backup/restore is required; cloud sync is deferred.
- Health/diagnostics, structured logs, backup/restore and update management.

### Clients

- Dedicated Captain Tablet PWA.
- Kitchen workspace.
- Bar workspace.
- Cashier workspace.
- Admin workspace.
- Existing Windows PCs can host browser workspaces and, where necessary, a small Windows print endpoint.

All LAN clients use the local server API and WebSocket. They do not independently write restaurant operations to Supabase in LAN mode.

### Printing

The server owns document classification and logical routing:
- KOT -> Kitchen
- BOT -> Bar
- Customer bill copy -> Cashier
- Cashier reports -> Cashier

The exact Windows print transport remains to be selected after inspecting the existing print implementation and the actual Windows printer queue/share configuration. Where a printer is locally installed on a Windows PC, a lightweight endpoint/service on that PC may be required. The endpoint is not the routing authority; it executes a server-issued job against a configured Windows queue and returns spooler/job status. Spooler acceptance must not be represented as proof that paper physically printed.

## 5. Local database and deferred cloud integration

For the entire MVP and local pilot:
- Local PostgreSQL is the only operational database and system of record.
- The application must not require Supabase credentials, endpoints, auth, Realtime or network access to start or operate.
- Do not perform direct or background writes to Supabase, even when internet is available.
- Do not make cloud hydration, cloud health checks or cloud token refresh part of local startup or normal workflows.
- Local backups, restore, audit history and durable queues are required independently of any cloud service.
- Existing production Supabase and Vercel remain untouched.

Final deployment phase only:
- Design and add Supabase synchronisation after local feature parity and LAN reliability are proven.
- Define per-entity ownership, stable IDs, idempotency, transactionally recorded outbox/inbox, versioning and conflict/reconciliation rules.
- Supabase is a replication/remote-access destination, not a second operational writer.
- Test sync against a dedicated staging project before any production connection.
- Never enable uncontrolled dual-writes from web and LAN for the same order, bill or session.

## 6. Network and deployment constraints

- Server should use wired Ethernet and a DHCP reservation/static LAN address.
- Tablets and workstations connect to the same trusted LAN; verify Wi-Fi client isolation is disabled where applicable.
- PWA installation/service workers require a secure context. Plan trusted HTTPS, local DNS name and certificate provisioning for managed tablets. Do not assume a raw HTTP LAN IP supports installable PWA/service-worker behaviour.
- Windows 10 is the requested deployment target, but Windows 10 standard support ended in October 2025. Confirm supported/secured OS status and consider Windows 11 or a supported Linux host for the server if practical.
- One 8 GB / SSD workstation may be adequate for a pilot, but load, disk, uptime, backup and recovery tests are required before production.
- Package local server and dependencies as a repeatable installer/service. PostgreSQL lifecycle, upgrades, backup, restore and rollback must be explicit.

## 7. Architectural boundaries

- Keep shared domain rules in reusable modules where they are deterministic and storage/transport independent.
- Move authoritative transaction orchestration to server-side application services.
- Do not import browser-only globals (`window`, `sessionStorage`, `localStorage`, IndexedDB) into server domain services.
- Keep cloud adapter, local database adapter and LAN API transport separate.
- Keep LAN PWA assets, manifest, service worker and cache namespace separate from existing web PWA.
- Do not merge LAN-only UI, server or deployment code into the parent by routine branch merges.

## 8. Delivery milestones

1. Read-only forensic audit and feature parity inventory.
2. Approve API/event contracts, data ownership and threat model.
3. Local server skeleton, PostgreSQL migrations, health endpoint and test harness.
4. Local auth, device registration and LAN realtime.
5. Shared domain services and transaction/idempotency model.
6. Dedicated Captain PWA and LAN client integration.
7. Central print orchestrator and Windows print endpoint prototype.
8. Staging Supabase replication and recovery tests.
9. Full restaurant simulation and load/soak tests.
10. Controlled on-site local-only pilot.\n11. Final deployment phase: Supabase replication design, staging validation and controlled production enablement.

## 9. Open decisions / not yet verified

- Complete current web feature inventory and UI entry points.
- Full database schema/migration history and RLS policies.
- Existing print-agent source, supported Windows print transport and printer share names.
- Exact TVS printer models, driver versions and queue names.
- Exact Windows 10 PC CPU models and whether the chosen server PC can remain powered on.
- Tablet models/browser versions and local certificate provisioning approach.
- Required simultaneous device count, order volume and retention/backup objectives.
- Existing production web/Electron coexistence and cutover policy.

**No application code, production database or production deployment has been changed as part of this blueprint.**
