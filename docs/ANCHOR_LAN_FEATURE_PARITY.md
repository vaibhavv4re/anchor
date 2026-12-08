# Anchor LAN Feature Parity Register

**Baseline:** `architecture/realtime-modularization`  
**Target:** `anchor-lan`  
**Status:** Initial inventory framework; feature-level verification still in progress.

## Classification

- **Reuse:** Existing domain logic/component can be used without changing its business meaning.
- **Adapt:** Existing feature remains, but transport, persistence, authentication, UI or lifecycle must change for LAN.
- **Build:** A LAN-specific capability is required.
- **Verify:** Must inspect current code and test behaviour before assigning final implementation.

No row is considered complete merely because a similarly named file exists. Each feature needs an acceptance test in LAN mode.

## Core platform

| Capability | Initial classification | LAN acceptance requirement |
|---|---|---|
| Domain models and business rules | Reuse / Adapt | Same calculations and state transitions as web |
| DataGateway | Adapt | LAN clients use local server API; no cloud dependency for operational writes |
| Browser OfflineStore | Adapt | Remains client cache only; not shared system of record |
| Local PostgreSQL | Build | Durable shared operational store |
| LAN API | Build | Authenticated, versioned API with validation |
| LAN realtime | Build | Cross-device events, reconnect, replay/resnapshot |
| Connectivity management | Adapt | LAN server health is authoritative; internet/cloud state is not required for MVP operation |
| Authentication / RBAC | Adapt / Build | Secure offline PIN/session validation and permissions |
| Device registration | Verify / Adapt | Registered devices and revocation policy |
| Audit and observability | Adapt | Server-side authoritative audit records and diagnostics |
| Backup and restore | Build | Automated backup, tested restore and recovery procedure |

## Restaurant operations

| Capability | Initial classification | LAN acceptance requirement |
|---|---|---|
| Tenant / restaurant configuration | Adapt | Local tenant context available offline |
| Dining areas and floor layout | Reuse / Adapt | Same configuration across devices |
| Table master and table status | Reuse / Adapt | Atomic table/session updates across devices |
| Captain ordering | Adapt / Build UI | Tablet-first, table-aware PWA; offline internet |
| Menu and categories | Reuse / Adapt | Locally available catalogue and controlled updates |
| Variants and modifiers | Reuse / Verify | Same selection and price rules |
| AC / NON-AC pricing | Reuse / Verify | Same area-based price resolution and fallback |
| Order creation and editing | Adapt | Server-authoritative transaction, stable idempotency |
| Order cancellation / void | Adapt | Permission checks, reason/audit, cross-device updates |
| KOT generation | Reuse / Adapt | Deterministic ticket creation and durable print request |
| BOT generation | Reuse / Adapt | Correct bar classification and separate ticket |
| Kitchen workspace / KDS | Adapt | Live LAN updates, no cloud dependency |
| Bar workspace | Adapt | Live LAN updates, no cloud dependency |
| Item preparation / ready / served | Adapt | Server-authoritative state and consistent projections |
| Table transfer / merge / split | Verify / Adapt | Atomic updates across all clients |
| Cashier workspace | Adapt | Same billing/reconciliation workflows |
| Bill recall and editing | Verify / Adapt | Correct revision history and permissions |
| Split invoices / fiscal separation | Reuse / Verify | Same food/bar fiscal rules |
| Discounts | Reuse / Verify | Same percentage/fixed discount calculations |
| Service charge | Reuse / Verify | Same voluntary/default/revocation behaviour as approved product rules |
| Payment methods and settlement | Adapt | Durable local payment records; external payment terminal dependencies clearly identified |
| Customer bill / invoice | Adapt | Same fiscal content and controlled printer destination |
| Cashier reports | Adapt | Accurate local reporting and payment-type filtering |
| Inventory / recipes / consumption | Reuse / Adapt | Local authoritative transactions and offline data availability |
| Attendance / shift register | Verify / Adapt | Local writes and cross-device state |
| Admin settings | Adapt | Local configuration, permissions and audit |

## Printing

| Capability | Initial classification | LAN acceptance requirement |
|---|---|---|
| Document classification | Build / Adapt | KOT, BOT, customer copy, reports mapped to logical destinations |
| Central print orchestrator | Build | Single server-owned routing authority |
| Durable print queue | Build | Jobs survive process/server restart |
| Windows print endpoint | Build / Reuse | Independent from Electron; sends to installed Windows queues |
| Printer mapping/configuration | Build | Logical role maps to Windows queue/device |
| Silent KOT/BOT | Adapt | No browser dialog; duplicate-safe |
| Customer copy / reports | Adapt | Cashier printer; explicit print request/permissions |
| Retry and reprint | Build | No blind duplicate reprints; clear operator controls |
| Print status | Build | Distinguish queued, spooler accepted, failed, unknown; don't claim physical confirmation without sensor feedback |

## PWA and deployment

| Capability | Initial classification | LAN acceptance requirement |
|---|---|---|
| Dedicated Captain PWA | Build | Tablet-first layout and table-aware workflow |
| LAN PWA manifest / SW | Build | Separate identity, scope and cache; full local asset availability |
| LAN HTTPS / local DNS | Build / Ops | Trusted secure origin on tablets and PCs |
| Local server installer | Build | Repeatable Windows deployment and upgrade |
| Automatic service startup | Build | Recover after Windows restart |
| Health monitoring | Build | Server, database, realtime, printer endpoint and sync health |
| Configuration / secrets | Build | No service-role secrets in browser |
| Cloud replication | Deferred | Not present in MVP; added only in final deployment phase after local parity is proven |
| Conflict resolution | Deferred | Designed and tested with Supabase integration in final deployment phase |
| Remote access | Verify / Build | Separate secure cloud path; not required for LAN operations |

## Definition of feature parity

A capability is considered LAN-parity complete only when:
1. The same business outcome as web is demonstrated.
2. Permissions and audit behaviour are preserved.
3. Data is visible consistently on all authorised LAN devices.
4. It works with internet/Supabase disconnected where the workflow is classified as core local operation.
5. It recovers correctly after client/server restart.
6. Automated tests cover key success and failure paths.
7. Its printer side effects are verified. Cloud sync is explicitly out of scope until the final deployment phase.

## Current audit confidence

The initial source review confirms useful foundations in DataGateway, PlatformContainer, OfflineStore, order modelling and production routing. It does not yet establish full feature parity. The remaining feature-level audit must inspect workspace entry points, repositories, billing/fiscal modules, database migrations, RLS and the existing print-agent implementation.
