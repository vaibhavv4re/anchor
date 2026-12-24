# Anchor LAN — Release 7 Engineering Charter

**Status:** Approved — implementation contract
**Baseline:** `integration/releases-1-6` @ `c1399a6aa0b4c3c0df1344664d5255237a9f8f74` (`lan-v1.0.0-rc.6`)
**Recovery baseline:** `integration/releases-1-6-backup` @ `c1399a6aa0b4c3c0df1344664d5255237a9f8f74`
**Active Release 7 line:** `integration/release-7-production`
**Audit baseline:** Release 7 Forensic Audit Report, 24 Dec 2026
**Change status:** Charter documentation added on `integration/release-7-production`; no runtime implementation, migration, or production database change has been made.

---

## 1. Release philosophy and scope boundaries

### 1.1 Release philosophy and branch governance

**Release 1–6 is the protected recovery baseline.** It remains frozen at the verified Release 1–6 commit for comparison, recovery and rollback. It is not an active development branch.

**Release 7 is Anchor LAN's new production benchmark.** It is the only normal development and production-release line for this programme, with a target of 10/10 production readiness. The Windows production release will be built from Release 7 after certification.

| Line | Branch | Role |
|---|---|---|
| Protected baseline | `integration/releases-1-6` | Frozen Release 1–6 reference at `c1399a6` |
| Protected recovery reference | `integration/releases-1-6-backup` | Backup of the exact Release 1–6 baseline commit |
| Active Release 7 line | `integration/release-7-production` | New production benchmark and integration line |
| Stage branches | `feat/r7-0-ci-baseline`, `feat/r7-1-financial-integrity`, `feat/r7-2-operational-integrity`, `feat/r7-3-realtime`, `feat/r7-4-replication`, and remaining `feat/r7-*` stages | Stage-scoped development branches merged only after stage acceptance and full regression gates |

```text
integration/releases-1-6
        │
        ├── integration/releases-1-6-backup       Protected recovery reference
        │
        └── integration/release-7-production      Release 7 integration line
                │
                ├── feat/r7-0-ci-baseline
                ├── feat/r7-1-financial-integrity
                ├── feat/r7-2-operational-integrity
                ├── feat/r7-3-realtime
                ├── feat/r7-4-replication
                └── remaining R7 stages
                        │
                        ▼
                R7 production certification
                        │
                        ▼
                Windows production installer
                        │
                        ▼
                Anchor LAN Release 7
```

Engineering rules:

1. Release 1–6 is not the active development branch.
2. Release 7 is the only normal development and production-release line for this programme.
3. Every feature must preserve local-first architecture and existing proven functionality.
4. We target production certification, not merely passing tests.
5. Windows installation and upgrade reliability are part of Release 7, not an afterthought.
6. No production Windows installer is built from an uncertified Release 7 candidate.
7. Release 1–6 remains available as a recovery reference.
8. Branch creation and charter documentation are separate from runtime implementation. No defect is fixed merely because branches and governance documentation are being established.
9. The Windows LAN installer and the separate Electron desktop application workflow remain independently controlled unless the latter is explicitly brought into Release 7 scope.

### 1.2 Agreed boundaries

1. **Local PostgreSQL is the sole operational authority.**
2. **Supabase remains optional, outbound-only replication.** No cloud-originated write path may overwrite local state.
3. **Release 1–6 behaviour is frozen** unless a confirmed Release 7 defect requires a narrowly scoped change.
4. **Financial and operational state changes have canonical, audited write paths.**
5. **Historical financial records are never silently rewritten.**
6. **Every defect has a reproducible test and acceptance criterion.**
7. **Migrations are additive and backward-compatible** unless explicitly approved otherwise.
8. **No implementation begins without an independently approved stage scope; stage branches are created only after that approval.**
9. **A fix is closed only after its regression and acceptance tests pass.**

### 1.3 Freeze rule

A change is permitted only when:

- It is linked to a registered finding (`D-xx`) or approved certification requirement.
- The scope is limited to that finding or stage.
- It includes a reproducing test and acceptance test.
- It preserves existing Release 1–6 regression behaviour.
- It has a documented reason and rollback consideration.

**Prohibited without separate explicit approval:**

- Architectural rewrites.
- Replacement of local-first authority with cloud-first behaviour.
- Opportunistic refactoring outside the finding.
- Destructive schema changes.
- Broad UI or workspace redesign.
- Silent changes to financial history.
- Changing the Electron desktop release workflow outside its own branch.

### 1.4 Stage merge rule

**No stage is merged merely because its own tests pass.** A stage is mergeable only when:

- Its targeted tests pass.
- The entire existing Release 1–6 regression suite passes alongside it.
- CI is green with mandatory PostgreSQL tests.
- No unexplained skips remain.
- Migration and rollback implications are reviewed.
- Documentation and finding-register status are updated.

### 1.5 Acceptance evidence and field validation

Release 7 distinguishes three evidence categories:

| Category | Validation method |
|---|---|
| Product correctness | Automated tests, code review, database integrity checks |
| Deployment readiness | Installation, upgrade, configuration, service startup and recovery checks |
| Real-world operational readiness | Validation on actual restaurant hardware and network during deployment |

The objective is to eliminate identified product defects and make Anchor LAN production-ready in the actual restaurant environment. Environmental checks that require the actual deployment site (for example installed Windows Scheduled Task startup, physical printers, or restaurant network/device hardware) are recorded as **pending field validation** and tracked to R7.9. They must not block product-correctness development or stage merges, but Release 7 is not production-ready until they pass during actual deployment.

---

## 2. Approved financial invariants

### 2.1 Bill and invoice rules

1. A bill revision is never financially authoritative until the server recomputes it from order lines, tax configuration, discounts, service charge, and settlement rules.
2. Client-supplied totals are display/request hints only. Mismatch with server recomputation is rejected or deterministically overwritten.
3. An issued invoice's number, line detail, tax breakup, and totals are immutable.
4. Corrections occur only through explicit correction/reissue/credit-note workflows.
5. Every billable path must explicitly reject or govern empty, zero-value, zero-item, and cancelled-only cases.
6. Settlement must always operate on a server-generated authoritative revision.

### 2.2 Payment and settlement rules

1. Payments and allocations are created only inside the authoritative settlement transaction.
2. Allocation totals must reconcile exactly to invoice amounts in integer paise.
3. Cash-register transactions must reconcile to settled payments and invoice totals.
4. Duplicate settlement with the same idempotency key returns the original result; it must not create duplicate payments, allocations, or register entries.
5. Reports must distinguish gross, reversed, and net figures; reversed settlements must not remain counted as active revenue.

### 2.3 D-07 — Two separate operations

**Settlement reversal and invoice correction must never be interchangeable.**

#### Operation A — Settlement reversal

Purpose: compensate the original payment, allocations, and register transaction while preserving historical auditability.

Rules:

- Original settlement, payment, allocation, invoice, and register rows remain preserved and append-only.
- Reversal writes linked compensating records with a distinct idempotency/correlation key.
- Register receives compensating REFUND/reversal accounting entries; original SALE entries are not deleted or rewritten.
- The reversal changes the outstanding balance through linked reversal records, not by deleting original financial records.
- A settlement reversal **must not silently cancel or rewrite an issued invoice**.
- Reopening a session is an explicit, authorised, audited action.
- Re-settlement after reversal creates new authoritative settlement records linked to the reversal; it never reuses or overwrites original settlement identity.

#### Operation B — Invoice correction

Purpose: handle an already-issued invoice that requires a legally and financially correct correction through the appropriate credit-note/reissue workflow.

Rules:

- Uses explicit correction records and statutory correction documents where applicable.
- Original issued invoice remains immutable.
- Correction creates linked credit/debit or service-charge adjustment documents; original invoice is never silently replaced.
- Reissue, if supported, must be explicitly modelled and numbered, not performed by changing an original invoice's status or totals.
- Offline correction issuance must respect the existing rule that statutory numbering cannot be guaranteed offline without the authoritative sequence service.

### 2.4 D-07 schema inspection — existing foundation

The following existing structures were reviewed during charter preparation:

| Table / model | Relevant existing structure | Implication for R7.1 |
|---|---|---|
| `anchor_local_settlements` | `status` `SETTLED`/`REVERSED`; unique active settlement per session; `request_fingerprint`; round-off fields | Reversal currently flips status and permits later settlement; linked reversal records need design |
| `anchor_local_payments` | `status` default `SETTLED`; links to session/invoice/settlement; no reversal columns | Original payment preservation vs reversal marking needs explicit design |
| `anchor_local_payment_allocations` | Links settlement/payment/invoice; `allocation_type` `INVOICE`/`ROUND_OFF`; `allocated_amount > 0`; `ON DELETE CASCADE` | Append-only policy prohibits destructive deletes; reversal representation must be designed carefully |
| `anchor_local_register_transactions` | Unique `(tenant_id, correlation_id, register_id, transaction_type)`; existing compensating REFUND inserts | Good basis for idempotent reversal entries; must prevent duplicates |
| `anchor_local_invoices` | `status` default `ISSUED`; unique active invoice per session and bill class | Must remain immutable on settlement reversal; reissue/correction interaction needs explicit design |
| `anchor_local_invoice_corrections` | Generic correction table with `invoice_id`, `session_id`, `correction_type`, `status`, `data`; exposed through collection router | Existing correction ledger can be reused; currently includes admin delete permission, which conflicts with append-only policy and must be reviewed |
| `invoiceCorrectionModel.js` / `invoiceCorrectionDocumentModel.js` | Existing append-only correction intent, tax recomputation, GST/MVAT credit/debit note and service-charge document models | R7.1 should align with this existing business model rather than invent a parallel correction system |
| Current `reverseSettlement()` | Compensating REFUND register entries, cash-register refund update, settlement → `REVERSED`, audit event; preserves allocations/round-off; no HTTP route found | R7.1 must extend this carefully; no route registration until design approved |

### 2.5 D-07 design gate — must be resolved before coding

Before implementing D-07, an approved D-07 design note must define:

1. Exact reversal record structure: whether reversal records are new tables, linked columns, or both; how original payments and allocations remain immutable while reversal is represented.
2. Whether settlement reversal is full only or permits partial reversal; default recommendation is full settlement reversal only unless approved otherwise.
3. Relationship between reversal, outstanding balance, session state, and new re-settlement.
4. Session reopening states, permissions, audit event, and whether reopening is automatic or a separate authorised action.
5. How reports compute gross vs reversed vs net across settlements, payments, allocations, invoices, and register entries.
6. How `invoice_corrections` remains append-only despite existing collection delete permission.
7. How an invoice correction with net-zero or reissue cases interacts with the unique active invoice constraint.
8. Reversal and correction idempotency keys, retry behaviour, and audit event names.
9. Role permissions: who may request reversal versus who may approve/record correction.
10. Migration and rollback design for any new tables/columns.

**Exact record structures are deliberately not selected in this charter.** They require the D-07 design note and approval.

---

## 3. Approved operational invariants

### 3.1 Ticket and item state machine

1. Ticket and item status changes occur only through canonical state-transition paths.
2. Metadata PATCH cannot modify item status, cancellation flags, quantities, prices, tax, or financial totals.
3. `CANCELLED` is terminal. Cancelled lines cannot be prepared or served.
4. A ticket cannot become `SERVED` while any active line is `QUEUED`, `PREPARING`, or `READY`.
5. If no active lines remain and at least one line was cancelled, ticket resolves to `CANCELLED`, not `SERVED`.
6. Cancellation permissions are consistent across every route:
   - no alternate PATCH path may bypass the manager/waiter cancellation boundary;
   - cancellation beyond the early allowed boundary requires manager authorisation.
7. Inventory consumption is exactly-once per order line/ticket revision.
8. Cancellation reversal is exactly-once and idempotent.
9. Order and embedded ticket payloads reconcile within the same transaction as the authoritative state change.
10. Every transition writes an audit event.
11. Ticket history is preserved; hard deletion of ticket rows is prohibited. Use soft cancellation or tombstone.
12. Retries produce no duplicate audit or inventory effects.

### 3.2 Order cancellation and ticket preservation

- `PATCH /api/orders/:id` may not hard-delete ticket rows.
- Ticket preservation must retain enough historical payload and linkage to support audit, print history, and inventory reversal.
- Existing inventory reversal and idempotency behaviour must be preserved.

### 3.3 Inventory invariants

1. Ledger operations are idempotent by tenant + operation identity.
2. Reversal never duplicates a prior reversal.
3. Missing recipes/mappings create explicit exceptions rather than silent consumption.
4. Negative stock follows configured `BLOCK` or `ALLOW_WITH_ALERT` policy with audit.
5. Recipe version at consumption is retained.
6. Order/ticket mutations cannot cause ledger divergence through bypass routes.

---

## 4. Approved reliability and security invariants

### 4.1 Realtime

1. Business state and realtime event delivery cannot silently diverge after a crash.
2. Events are tenant-isolated, replayable, and bounded.
3. Sequence gaps and retention loss trigger deterministic resync.
4. Slow clients cannot cause unbounded server memory growth.
5. Auth tokens are not accepted via query strings.

### 4.2 Outbound replication

1. Replication is tenant-scoped.
2. Outbox processing is fair across tables; a poison row cannot block all tables indefinitely.
3. Retry has bounded backoff, attempt cap, and dead-letter handling.
4. Acknowledged rows have a retention/cleanup policy.
5. Cross-table FK ordering within a batch is deterministic.
6. A 10,000-change backlog drains without loss or starvation.
7. Local PostgreSQL remains authoritative; no inbound cloud overwrite path exists.

### 4.3 Security and tenant isolation

1. Every tenant-owned query has an explicit tenant predicate.
2. PIN uniqueness and login resolution are tenant-safe.
3. Login throttling/lockout is persistent across server restart and not bypassable by IP rotation.
4. Role identifiers are normalized consistently across route guards and RBAC collection permissions.
5. Restricted routes use the same RBAC registry rather than ad hoc checks.
6. Sensitive URLs/logs do not expose bearer tokens or secrets.

---

## 5. Node.js runtime verification

### 5.1 Evidence gathered

| Item | Evidence | Finding |
|---|---|---|
| LAN server runtime | `server/package.json` `engines.node >=20`; only dependency `pg ^8.16.3` | Standalone Node process; not Electron runtime |
| Server start scripts | `npm start` uses `--env-file-if-exists=.env`; scheduled task uses `--env-file=...` | Version-specific CLI flag support must be guaranteed |
| CI | `.github/workflows/ci.yml` uses Node 20 | Current CI baseline does not match installer recommendation |
| Windows installer | `server/ops/INSTALL-SERVER.bat` message requires Node.js 22 LTS; only checks `where node`, no version enforcement | Installer text already recommends 22 but doesn't enforce a pinned version |
| Service script | `server/ops/start-anchor-lan.ps1` error says Node.js 20+ | Docs and scripts inconsistent |
| Install guide | `docs/ANCHOR_LAN_RELEASE_INSTALL_GUIDE.md` requires Node.js 22 LTS, minimum 20 | Recommends 22; guide still references old rc.3 tag in flow diagram |
| Operations/deployment docs | `docs/ANCHOR_LAN_OPERATIONS_GUIDE.md` says v20+; `ANCHOR_LAN_DEPLOYMENT.md` says Node.js 20+; `server/README.md` says 20+ | Documentation not consistent |
| Local audit machine | Node `v24.19.0` | Tests passed locally on Node 24, but this is not proof of Node 20/22 compatibility |
| Electron desktop stack | Electron is not part of `integration/releases-1-6`; present on `feat/electron-desktop-printing` with Electron `^37.2.6`, `electron-builder ^26.0.12`, `electron-updater ^6.6.2`; release config uses `electronVersion 37.10.3`; desktop release workflow pins Node 22; official Electron 37.10.3 bundles Node 22.21.1 | Node 22 aligns with Electron 37 and desktop release workflow; Electron 37.x is end-of-support upstream and remains a separate desktop-branch concern |

### 5.2 Runtime decision

**Decision:** Node **22.21.1 LTS** (Node 22.x) is pinned as the Release 7 automated baseline because:

- Windows installer guidance already names Node 22 LTS.
- Electron 37.10.3 bundles Node 22.21.1.
- Desktop release workflow already pins Node 22.
- Node 20 is inconsistent across docs/CI and is past its active lifecycle; pinning it is not preferred.
- Automated CI and portable Windows verification passed on Node 22.21.1 as recorded in section 5.3.

**Verification disposition:**

1. Complete LAN server test suite on Windows with Node 22 LTS — passed in portable Windows verification and PostgreSQL 16-backed CI.
2. Verify `npm ci --omit=dev --prefix server`, `src/server.mjs --env-file-if-exists`, migrations, and scheduled-task `--env-file` startup on Node 22 — `npm ci`, `--env-file-if-exists`, and migrations passed; installed Windows Scheduled Task startup is recorded as pending field validation under R7.9.
3. Verify `pg` dependency and all server ops scripts on Node 22 — passed.
4. Verify the CI PostgreSQL service runs on Node 22 — passed.
5. Confirm desktop Electron release workflow compatibility remains Node 22 — unchanged and consistent.
6. Update `server/package.json` `engines`, CI workflows, installer messages, ops scripts, README and docs to the same pinned version — completed in R7.0.
7. Record the exact chosen Node 22 minor/version and Windows compatibility evidence in the finding register — recorded in section 5.3.

Node 22.21.1 is pinned based on the automated and portable evidence recorded in section 5.3. Installed Windows Scheduled Task startup verification is pending field validation under R7.9 and is not a prerequisite for pinning the R7.0 automated baseline or merging R7.0, but it remains mandatory before Release 7 production certification.

### 5.3 R7.0 verification outcome

Node `22.21.1` is pinned for the R7.0 automated baseline:

- PostgreSQL 16-backed CI passed on Node 22.21.1 with 105 passed / 0 failed / 0 skipped server tests.
- Windows portable Node 22.21.1 verification passed for the server suite, root regression suites, `npm ci`, `--env-file-if-exists`, and ops script syntax.
- Installed Windows Scheduled Task startup verification is recorded as **pending field validation** under R7.9; it does not block R7.0 merge but remains mandatory before Release 7 production certification.

---

## 6. Finding register — D-01 through D-28

Status vocabulary: `OPEN`, `IN PROGRESS`, `BLOCKED`, `FIXED`, `REGRESSION-TESTED`, `ACCEPTED RISK`, `DEFERRED`.
Classification vocabulary: `CONFIRMED`, `HIGH RISK`, `PARTIALLY FIXED`, `FIXED`, `REGRESSION-TESTED`, `FALSE POSITIVE`, `UNVERIFIED`.

| ID | Finding summary | Classification | Severity / priority | Planned stage | Status |
|---|---|---|---|---|---|
| D-01 | Metadata-only `PATCH /api/tickets/:id` lets waiter overwrite item states | CONFIRMED | High / P1 | R7.2 | OPEN |
| D-02 | Cancelled line can be served via line-serve path | CONFIRMED | Medium-High / P1 | R7.2 | OPEN |
| D-03 | `PATCH /api/orders/:id` permits non-manager cancellation and hard-deletes tickets | CONFIRMED | High / P1 | R7.2 | OPEN |
| D-04 | Empty/forged bill revision reused to issue zero-value invoice | CONFIRMED | High / P0 | R7.1 | OPEN |
| D-05 | Waiter can alter bill-revision monetary fields and statuses | CONFIRMED | High / P1 | R7.1 | OPEN |
| D-06 | Direct invoice/payment mutation bypasses settlement; cashier report integrity | CONFIRMED | High / P1 | R7.1 | OPEN |
| D-07 | Reversal leaves payments/allocations/session unsettled; accounting model clarification approved | CONFIRMED service-level | High / P1 | R7.1 | OPEN — design gate |
| D-08 | Sync outbox cross-tenant select, head-of-line blocking, no backoff/DLQ/cleanup | CONFIRMED | High / P1 | R7.4 | OPEN |
| D-09 | Realtime events lost between commit and persistence | CONFIRMED | High / P1 | R7.3 | OPEN |
| D-10 | Realtime global sequence/retention, unbounded buffer, no backpressure | CONFIRMED | Medium / P2 | R7.3 | OPEN |
| D-11 | PIN login scans all tenants; in-memory lockout; token in query string | CONFIRMED | High / P1 | R7.6 | OPEN |
| D-12 | Missing role gates on inventory/tenant/staff reads; unnormalised queue role | CONFIRMED | Medium / P2 | R7.6 | OPEN |
| D-13 | Hard pagination caps make history/reports inaccessible/incomplete | CONFIRMED | High / P1 | R7.5 | OPEN |
| D-14 | Concurrent migration startup race | CONFIRMED race | High / P1 | R7.8 | OPEN |
| D-15 | Reserved / unassigned — no evidence-backed finding | — | — | — | RESERVED |
| D-16 | CI red: stale mock in `release1-rbac.test.mjs` cancellation test | CONFIRMED test defect | Medium / P1 | R7.0 | OPEN |
| D-17 | 17 DB-dependent tests always skipped in CI; mocks give false confidence | CONFIRMED | Medium / P1 | R7.0 | OPEN |
| D-18 | Print retry semantics and re-dispatch idempotency | PARTIALLY FIXED | Medium / P2 | R7.7 | OPEN |
| D-19 | Reserved / unassigned — no evidence-backed finding | — | — | — | RESERVED |
| D-20 | Reserved / unassigned — no evidence-backed finding | — | — | — | RESERVED |
| D-21 | Restore verification degrades silently; no automated restore drill | PARTIALLY FIXED | Medium / P2 | R7.8 | OPEN |
| D-22 | CI failure: captain VM test incompatible with ESM `app.js` | CONFIRMED test defect | Medium / P1 | R7.0 | OPEN |
| D-23 | Reserved / unassigned — no evidence-backed finding | — | — | — | RESERVED |
| D-24 | Reserved / unassigned — no evidence-backed finding | — | — | — | RESERVED |
| D-25 | Reserved / unassigned — no evidence-backed finding | — | — | — | RESERVED |
| D-26 | Reserved / unassigned — no evidence-backed finding | — | — | — | RESERVED |
| D-27 | Reserved / unassigned — no evidence-backed finding | — | — | — | RESERVED |
| D-28 | Coalesced outbox batch lacks cross-table FK ordering guarantee | HIGH RISK | High / P2 | R7.4 | OPEN |

**False positives and fixed baseline findings (`FP-01`–`FP-13`)** remain tracked as the audit baseline, including CORS, cloud overwrite, collection RBAC, allocation, inventory exceptions, session financial bypass, financial-year drift, print lease/key, timestamp replication, and stale forensic documentation.

---

## 7. Dependency-ordered workstreams

**Ordering principle:** establish trustworthy tests first, then close financial integrity, then operational integrity, then reliability/security/hardening, then certification.

| Stage | Workstream | Findings | Depends on | Entry condition | Exit / acceptance gate |
|---|---|---|---|---|---|
| **R7.0** | Trustworthy test baseline | D-16, D-22, D-17; Node runtime verification | R7.0 scope independently approved after charter approval | R7.0 scope approved; no functional code changes | Two broken tests fixed; PostgreSQL 16 service in CI; migrations run; 0 fails / 0 unexpected skips; Node version chosen from evidence and pinned consistently |
| **R7.1** | Financial integrity | D-04, D-05, D-06, D-07 | R7.0; D-07 design note approved before D-07 implementation | Financial tests planned; callers of legacy routes identified | Forged/zero invoice impossible; invoice/payment immutability enforced; settlement is canonical payment path; D-07 reversal/correction separation tested; reports reconcile |
| **R7.2** | Operational integrity | D-01, D-02, D-03 | R7.0; R7.1 financial boundary stable | State-transition matrix approved | Metadata PATCH cannot mutate items; cancelled lines cannot serve; SERVED impossible with active lines; manager-only cancellation; no ticket DELETE; inventory/audit invariants tested |
| **R7.3** | Realtime reliability | D-09, D-10 | R7.0; R7.2 stable event producers | Event key metrics defined | Transactional/retried event persistence; tenant replay isolation; bounded buffers; slow-client policy; crash/convergence test passes |
| **R7.4** | Outbox & replication reliability | D-08, D-28 | R7.0; R7.3 | Outbox schema/fairness plan approved | Tenant-scoped, fair, backoff/DLQ/cleanup, deterministic FK ordering; 10k backlog + poison-row recovery test passes |
| **R7.5** | Reporting & pagination | D-13 | R7.1 financial reporting shape stable | Pagination contract defined | Keyset pagination all list endpoints; reports equal full ledger; 5,000-record certification passes; GET has no writes |
| **R7.6** | Security & tenant isolation | D-11, D-12 | R7.0; R7.5 read paths stable | Security test matrix approved | Cross-tenant PIN impossible; persistent lockout; token query removed; all bespoke routes use normalized RBAC; tenant isolation tests pass |
| **R7.7** | Printing certainty | D-18 | R7.0; R7.3/R7.4 stable event/outbox | Print failure scenarios defined | Uncertain retry requires manager + physical-verification flag; delta printing for added lines; duplicate/lost KOT tests pass |
| **R7.8** | Database & DR | D-14, D-21 | R7.0; migrations stable | Backup/restore drill plan approved | Advisory migration lock; default staging restore works; scheduled restore drill with row/health assertions; RPO/RTO documented |
| **R7.9** | Certification & documentation | R7-10, R7-16, R7-17; audit documentation gaps | All prior stages | All P0/P1 either fixed or explicitly accepted | Clean Windows install/restore; multi-device acceptance; 5,000-record/load test; observability metrics; docs reconciled; finding register closure reviewed |

---

## 8. Migration and rollback policy

1. All migrations are **additive** and forward-compatible.
2. Use `CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, new indexes/constraints with guarded names, and nullable/defaulted columns for compatibility.
3. No destructive operations (`DROP`, destructive type changes, data deletion) without an explicit approved migration plan and verified backup.
4. Migration numbering continues sequentially from existing schema version (`019` is current baseline; next migration begins at `020`).
5. Migrations remain single-transaction with rollback on failure.
6. R7.8 adds a cross-process advisory lock around migration execution.
7. Data backfills, if needed, are idempotent, batched, audited, and must not block normal service.
8. Before production upgrade: mandatory pre-upgrade backup and compatibility check.
9. Rollback strategy:
   - Application rollback to previous release is the primary rollback path.
   - Schema changes are designed to remain backward-compatible with previous application code where possible.
   - Destructive rollback requires an approved forward corrective migration; never launch ad-hoc manual deletes against live data.
10. Tests must run migrations `001` through latest against a clean PostgreSQL database.

---

## 9. Stage-specific acceptance gates

### R7.0 acceptance gate

- `phaseA-critical-fixes.test.mjs` passes with ESM-compatible captain test.
- `release1-rbac.test.mjs` passes with updated mock or PostgreSQL-backed test.
- CI has PostgreSQL 16 service, executes migrations, sets `DATABASE_URL`.
- `node --test server/test/*.test.mjs` reports 0 failures and 0 unexplained skips; the CI test step explicitly propagates test-process failures and enforces `# fail 0` and `# skipped 0` TAP summary lines.
- Existing root test suite and `node scratch/ci_check.js` pass.
- Node runtime verification recorded; chosen Node version pinned consistently across CI, server package, installer messages, ops scripts, and docs.
- Installed Windows Scheduled Task startup verification is recorded as pending field validation under R7.9 and does not block R7.0 merge.

### R7.1 acceptance gate

- D-04 zeroed/forged revision cannot issue an invoice; server recomputation equality test passes.
- D-05 waiter cannot modify financial fields/statuses; manager/server-only path tested.
- D-06 direct financial mutation routes restricted/retired after caller analysis; settlement is only payment path; cashier report date/settlement joins reconcile.
- D-07 design note approved **before implementation**.
- D-07 tests prove original records preserved, linked reversal records created, compensating register entry idempotent, allocations/payments reports netted correctly, session reopening explicit/audited, original invoice untouched, correction path separate.
- Existing Release 1–6 settlement, waiver, round-off, split-invoice, correction tests pass alongside new tests.

### R7.2 acceptance gate

- Executable role × ticket-state × item-state transition matrix passes.
- Waiter metadata PATCH cannot change item status/quantities/prices/tax.
- Cancelled line cannot be served.
- Ticket cannot become SERVED with queued/preparing/ready active lines.
- All-cancelled ticket resolves CANCELLED, not SERVED.
- Manager-only cancellation enforced across all routes.
- Ticket rows preserved on order PATCH; no hard DELETE path.
- Inventory consumption/reversal idempotency tests pass; audit trail complete.

### R7.3 acceptance gate

- Simulated crash/failure between commit and event persistence converges via replay/resync.
- Per-tenant isolation and replay bounds proven.
- Slow-client/backpressure test proves bounded memory.
- SSE token query-string auth removed; header/short-lived ticket flow tested.
- Existing realtime/pwa tests pass.

### R7.4 acceptance gate

- Tenant-scoped outbox selection verified; no cross-tenant replication.
- Poison row moved to DLQ after capped retries while healthy tables continue.
- 10,000-change multi-day backlog drains fully with no loss or starvation.
- Cross-table FK ordering deterministic.
- Acked-row cleanup policy verified.
- Existing sync/outbox tests pass.

### R7.5 acceptance gate

- 5,000-record dataset pages completely via keyset pagination without duplicates/gaps.
- Invoice/order/register/report queries include deterministic ordering.
- Report totals equal complete ledger; gross/reversed/net semantics explicit.
- GET `/api/orders` issues no writes (self-heal moved).
- Archived/deleted handling defined and tested.

### R7.6 acceptance gate

- Cross-tenant duplicate PIN rejected/created safely; login resolves within tenant only.
- Lockout survives server restart; IP rotation does not bypass it.
- `?token=` SSE rejected; token not logged.
- Waiter restricted from inventory/tenant/staff sensitive data.
- Bar role alias normalized consistently.
- Existing RBAC/auth/device tests pass.

### R7.7 acceptance gate

- `OUTCOME_UNCERTAIN` retry requires manager permission and explicit physical-verification confirmation.
- Added-line print job created for already-printed order with revision/delta logic.
- Duplicate/lost KOT and lost-ack recovery tests pass.
- Existing print reliability tests pass.

### R7.8 acceptance gate

- Concurrent `migrate()` processes both complete safely; unique ordered schema versions.
- Default restore staging verification runs without `CREATEDB` warning or is explicitly redesigned with verifiable restore role.
- Scheduled restore drill verifies restored database health and row-count assertions.
- RPO/RTO documented and tested.
- Existing backup/restore scripts and tests pass.

### R7.9 certification gate

- All P0/P1 findings closed with `FIXED`/`REGRESSION-TESTED` evidence, or explicitly accepted risk with written rationale.
- Mandatory CI includes PostgreSQL-backed tests with zero unexplained skips.
- Full Release 1–6 regression suite and all R7 acceptance tests pass.
- Clean Windows install from release zip completes on pinned Node version.
- Backup restore on a clean machine demonstrates financial/operational reconciliation.
- Multi-device acceptance test passes (waiter, captain, KDS/BDS, cashier, printer agents).
- Load/scale tests complete for 5,000-record history and concurrent devices.
- Observability includes correlation IDs, health checks, disk/queue/outbox monitoring.
- Documentation reflects actual implementation, versions, installation, upgrade, rollback, backup/restore, and HTTPS/tablet/printer onboarding.
- Pending field validation passes on actual restaurant deployment hardware and network, including installed Windows Scheduled Task startup/restart, PostgreSQL 16 connection, printer agents, and multi-device workflows.

---

## 10. Certification criteria

Anchor LAN earns Release 7 production certification only when:

- No known P0/P1 defect remains without explicit accepted-risk sign-off.
- Mandatory CI passes with PostgreSQL and no unexplained skips.
- Financial reconciliation is exact across invoice, payment, allocation, settlement, reversal, correction, cash register, and reports.
- No duplicate settlement, inventory consumption, or print job occurs under failure/retry tests.
- Ticket/order state transitions cannot bypass business rules.
- Local-first authority is preserved; Supabase remains optional outbound replica.
- Realtime clients converge after disconnect/crash.
- Outbound replication recovers from extended backlog without data loss or starvation.
- Printers recover safely without automatic duplicate retries.
- Backup restoration is demonstrated on a clean environment.
- Security and tenant isolation tests pass for every exposed API class.
- Windows installation and upgrade are repeatable on the pinned runtime.
- Multi-device restaurant acceptance testing passes.
- Hardware- and site-dependent checks, including installed Windows Scheduled Task startup/restart, printers, and restaurant network/devices, have passed field validation on actual deployment hardware.
- The Windows production installer is built only from a certified Release 7 candidate; no installer is built from an uncertified candidate.
- The Electron desktop release workflow remains independently controlled unless explicitly brought into Release 7 scope.

---

## 11. Governance status and remaining approvals

Completed as Release 7 governance prerequisites:

1. **Release 1–6 baseline verification:** `integration/releases-1-6` and `origin/integration/releases-1-6` confirmed at `c1399a6aa0b4c3c0df1344664d5255237a9f8f74` (`lan-v1.0.0-rc.6`).
2. **Protected backup:** `integration/releases-1-6-backup` established at the exact baseline commit.
3. **Release 7 integration line:** `integration/release-7-production` established from the same baseline commit.
4. **Charter documentation:** this charter added to `integration/release-7-production` as documentation only.

Approvals still required before runtime implementation:

1. **Node runtime gate:** Node 22.21.1 is pinned for the R7.0 automated baseline; installed Windows Scheduled Task startup is recorded as pending field validation under R7.9.
2. **D-07 design note:** approve producing a dedicated accounting/schema design note before any D-07 code.
3. **R7.0 scope:** approved; implementation on `feat/r7-0-ci-baseline` remains subject to technical review and merge approval.

No runtime implementation, migration, or production data change may begin until the applicable approvals are recorded. Every stage requires independent scope approval before its feature branch is created or implementation begins. Branch creation and charter documentation do not authorise defect fixes.
