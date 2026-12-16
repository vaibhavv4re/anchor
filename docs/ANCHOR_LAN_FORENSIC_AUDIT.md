# Anchor LAN — Forensic Audit & Stabilization Plan

**Branch:** `anchor-lan`  
**Status:** Active Stabilization Programme (Pre-Pilot Gate)  
**Target:** Production Restaurant LAN Certification (Releases 1–7)

---

## 1. Confirmed Code-Level Findings

### P0 — Must Fix Before Any Restaurant Pilot

| ID | Area | Finding & Evidence | Target Release |
| :--- | :--- | :--- | :--- |
| **P0-1** | **LAN Binding & Firewall** | `server/ops/bootstrap-postgres.ps1` / `server/src/config.mjs` default to `127.0.0.1`, while `setup-firewall.ps1` opens TCP `4100`. Multi-device tablets/PCs cannot connect unless LAN binding is explicitly configured and subnet-scoped. | Release 5 (& installer verification) |
| **P0-2** | **Generic Collection RBAC Bypass** | `server/src/localApi.mjs` (`/api/collections/:name`, `/api/collections/:name/:id`) checks `SUPPORTED_COLLECTIONS.has(colName)` in `server/src/services/collectionRouter.mjs` without per-collection role authorization for `GET`/`POST`/`PATCH`/`DELETE`. Any authenticated staff role (e.g., Waiter) can mutate `stock_adjustments`, `stock_transfers`, `purchase_orders`, `retail_sales`, `expenses`, `devices`, etc. via direct API calls. | Release 1 |
| **P0-3** | **Payment-to-Invoice Allocation** | `server/src/services/billingService.mjs` (`settleSessionAndIssueInvoices()`, L235) assigns `invoiceId: invoices[0].id` to every payment on mixed Food + Bar bills, misattributing combined settlements to the first invoice. Requires a 1-to-many `payment_allocations` model (`payment -> invoice -> allocated_amount`). | Release 2 |
| **P0-4** | **Silent Inventory Consumption Exceptions** | `server/src/services/inventoryService.mjs` (`consumeInventoryForReadyTicket()`) logs `RECIPE_MISSING_NON_BLOCKING` and skips deduction without persisting an explicit line state (`PENDING`, `POSTED`, `EXCEPTION`, `REVERSED`, `WAIVED_WITH_APPROVAL`). | Release 3 |
| **P0-5** | **Ticket State Machine Bypass** | `server/src/localApi.mjs` exposes both `POST /api/production/tickets/:id/state` (enforces role checks, `QUEUED → PREPARING → READY → SERVED`, and `consumeInventoryForReadyTicket`) and broad `PATCH /api/tickets/:id` (allows direct status/payload overwrite without transition guards or inventory deduction). | Release 1 |
| **P0-6** | **Table-Session Financial State Bypass** | `server/src/localApi.mjs` session `PATCH` allows permitted operational roles (including Waiters) to pass arbitrary `status` / `billStatus` values (e.g. `CLOSED` / `PAID`) outside `settleSessionAndIssueInvoices()`. | Release 1 |
| **P0-7** | **Captain Retry Idempotency Gap** | `server/captain/app.js` (`fireDraftOrder()`, L657) generates `idempotencyKey: crypto.randomUUID()` on every attempt rather than retaining one stable operation ID per draft until confirmed, causing duplicate orders on Wi-Fi retry. | Release 2 |
| **P0-8** | **Financial Year UTC vs IST Boundary** | `server/src/services/billingService.mjs` (`getCurrentFinancialYear()`, L13) uses `getUTCFullYear()` / `getUTCMonth()`. Between `00:00–05:30 IST` on April 1, UTC is still March 31 and allocates invoices to the prior FY. | Release 2 |

### P1 / P2 — Financial, Operational & Sync Reliability

| ID | Area | Finding & Evidence | Target Release |
| :--- | :--- | :--- | :--- |
| **P1-1** | **Print Queue Key Collisions & Lost Leases** | `server/src/services/printService.mjs` (L113) uses `${order.id \|\| ticketId}:${station}:${printer.id}:INITIAL` (collides if items are added/re-dispatched), and `DISPATCHED` jobs lack lease expiry/reclaim if the print agent crashes mid-claim. | Release 4 |
| **P1-2** | **Inventory Operation/Ledger Completeness** | `inventoryService.mjs` inserts `anchor_local_stock_operations` before line transactions; needs explicit status lifecycle, ledger-vs-balance reconciliation query, and controlled reversal/wastage flows. | Release 3 |
| **P1-3** | **Timestamp-Based Cloud Replication Gaps** | `server/src/syncWorker.mjs` uses `WHERE updated_at > last_synced_at`, which can skip same-timestamp rows, misses updates on `created_at`-only tables, and lacks delete tombstones. Replace with a monotonic durable outbox. | Release 6 |
| **P1-4** | **Print Agent Identity & Spooler Semantics** | Print agent currently authenticates with staff PIN rather than dedicated device token; UI should distinguish `Submitted to spooler` / `Spooler accepted` / `Uncertain` / `Failed` / `Manually verified`. | Release 4 |
| **P2-1** | **SSE Resync, Draft Persistence, Modularity & Ops** | Add durable SSE event sequence/resync, persistent Captain drafts, modularize `localApi.mjs` into domain route modules, certify backup/restore automation, and align `README.md` with current architecture. | Releases 5–7 |

---

## 2. Controlled 7-Release Implementation Checklist

### Release 1 — Security & Authorization (P0)
- [ ] Create central RBAC collection permission registry (`server/src/security/collectionPermissions.mjs`) separating `read`, `create`, `update`, `delete` per normalized role and rejecting unknown collections/operations by default.
- [ ] Enforce per-collection RBAC + tenant ownership checks in `server/src/localApi.mjs` for `/api/collections/*` and log sensitive mutations to `anchor_audit_events`.
- [ ] Remove or route `PATCH /api/tickets/:id` through the authoritative `QUEUED → PREPARING → READY → SERVED` transition + `consumeInventoryForReadyTicket` service.
- [ ] Lock down `PATCH /api/sessions/:id` so Waiters can only update permitted operational fields; only `settleSessionAndIssueInvoices()` can set `PAID` and only authorized closure can set `CLOSED`.
- [ ] Add dedicated print-agent device token authentication (decoupled from human staff PINs).
- [ ] **Exit Criteria / Tests:** Direct API calls as Waiter attempting `POST /api/collections/stock_adjustments`, `PATCH /api/tickets/:id` (`READY`), or `PATCH /api/sessions/:id` (`PAID`/`CLOSED`) all return `HTTP 403` / `409`.

### Release 2 — Transaction Integrity (P0)
- [ ] Persist Captain draft orders locally (`localStorage`) with a single stable `operationId` generated once per draft submission and cleared only upon server confirmation.
- [ ] Add `anchor_local_payment_allocations` (migration + `billingService.mjs` update) linking each payment row to one or more invoices (`Food` / `Bar`) where `SUM(allocations) == payment.amount`.
- [ ] Replace `getUTCFullYear()` / `getUTCMonth()` in `billingService.mjs` with a shared `Asia/Kolkata` business-date utility across FY calculation, invoice sequences, daily reports, shifts, and Chopdi.
- [ ] Add settlement replay protection and immutable financial audit records.
- [ ] **Exit Criteria / Tests:** Simulated dropped HTTP response retried 5× creates exactly 1 order; mixed Food+Bar settlement creates exact invoice allocations; `00:01 IST` on April 1 resolves the new FY.

### Release 3 — Inventory Integrity (P1)
- [ ] Add explicit line consumption states (`PENDING`, `POSTED`, `EXCEPTION`, `REVERSED`, `WAIVED_WITH_APPROVAL`) in `inventoryService.mjs` + migration.
- [ ] Surface `EXCEPTION` lines in Inventory Reconciliation with Manager manual resolve/waive workflow.
- [ ] Add ledger-vs-balance reconciliation query (`SUM(stock_transactions) == stock_balances.quantity`) and controlled wastage/reversal operations.
- [ ] **Exit Criteria / Tests:** Concurrent ticket updates and missing-SKU lines never silently disappear from reconciliation.

### Release 4 — Printing Reliability (P1)
- [ ] Add ticket revision/dispatch sequence to print job idempotency keys (supporting add-on orders cleanly).
- [ ] Add durable print agent identity, claim lease + expiry, automatic reclaim of expired `DISPATCHED` jobs, attempt count, and explicit `UNCERTAIN` state before manual reprint.
- [ ] Update `/printers` UI status labels (`Submitted to spooler`, `Spooler accepted`, `Outcome uncertain`, `Failed`, `Manually verified`).
- [ ] **Exit Criteria / Tests:** Crashed agent's `DISPATCHED` job is reclaimed after lease expiry without silent duplicate prints.

### Release 5 — Windows Deployment & Recovery (P1)
- [ ] Align installer/bootstrap scripts for explicit private-LAN interface binding (`HOST`) while keeping PostgreSQL strictly on `127.0.0.1:5432` and restricting firewall TCP `4100` to the private subnet.
- [ ] Certify automated Windows service lifecycle (auto-start on boot, auto-restart on crash), TLS setup, scheduled `pg_dump` backups, and verified restore drill.
- [ ] **Exit Criteria / Tests:** Separate tablet on Wi-Fi connects; off-subnet device is blocked; server & PG recover cleanly after reboot/crash.

### Release 6 — Realtime & Cloud Sync (P2)
- [ ] Add monotonic durable sync outbox table (`anchor_local_outbox`) capturing committed inserts, updates, and delete tombstones.
- [ ] Update `syncWorker.mjs` to stream and acknowledge outbox sequences idempotently instead of `updated_at > cursor`.
- [ ] Add durable SSE event sequence + client reconnect resync.
- [ ] **Exit Criteria / Tests:** Simultaneous same-timestamp updates and deletes replicate accurately to Supabase after network outage.

### Release 7 — Experience, Modularity & Compliance (P2)
- [ ] Modularize `server/src/localApi.mjs` into domain route files.
- [ ] Add Operational Health Center, Chopdi vs ledger reconciliation checks, and EOD reporting parity.
- [ ] Update `README.md` and `docs/ANCHOR_LAN_FORENSIC_AUDIT.md` with final certification results.

---

## 3. Validation Programme
1. **Level 1 — Automated Unit & Integration Tests:** Auth, RBAC matrix (every role × every endpoint), orders, billing allocations, inventory states, print leases, SSE resync, outbox sync, Chopdi, migrations.
2. **Level 2 — Real PostgreSQL 16 Concurrency Tests:** Simultaneous table settlements, simultaneous Captain orders, concurrent ticket transitions, concurrent print-agent claims, and mid-transaction restarts.
3. **Level 3 — Physical Restaurant LAN Acceptance:** Multi-tablet ordering, Kitchen/Bar prep, item-level serving, split Food/Bar settlement, printer disconnect, server restart, internet drop & recovery.
4. **Level 4 — Failure & Recovery Certification:** Windows reboot, Node crash, Wi-Fi drop, internet outage, printer disconnect, print agent crash, power loss during settlement, backup restore drill.

---

## 4. Branching Discipline
- Keep `anchor-lan` as the integration base branch. Do **not** blindly merge `architecture/realtime-modularization` into `anchor-lan`.
- Implement each release on a dedicated branch (e.g., `feat/release-1-security-rbac`), verify all tests pass, review the diff, and merge back into `anchor-lan` only after passing its exit criteria.
