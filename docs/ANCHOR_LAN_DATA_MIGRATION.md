# Anchor LAN production data migration plan

## Status

**Not executed. No production rows have been copied.** The LAN server currently provisions only a local tenant, staff, dining areas, tables and menu rows from a private JSON seed. It does not connect to Supabase.

This document defines the controlled one-time migration that must be completed before a production restaurant cutover. It is not a synchronisation design; ongoing Supabase replication remains deferred to the final phase.

## Migration boundary

- Source: a verified, tenant-scoped export from the existing Supabase project.
- Destination: the restaurant's local PostgreSQL database.
- Transfer method: an operator-generated export/import package, with checksums and a dry-run report. Do not put production credentials or exports in Git.
- Writes: additive and transactional. Never truncate or overwrite an existing local installation as an import shortcut.
- Authority after cutover: local PostgreSQL. Supabase is not queried by the LAN application.
- Production Supabase and Vercel remain unchanged.

## Data inventory and current target coverage

The existing Supabase schema contains substantially more than the first LAN schema. The first local schema currently covers only:

| Domain | Supabase source examples | LAN target status |
|---|---|---|
| Tenant | `tenants` | Basic tenant row exists; full profile/settings not mapped |
| Staff and access | `identities`, `employees` | Staff and PIN hashes supported; role/identity mapping and PIN reset process need review |
| Floor | `dining_areas`, `tables_master` | Basic active areas/tables supported |
| Menu | `kitchen_menu_items` | Basic item code/name/category/price/tax/routing supported; full variants, AC/NON-AC pricing and metadata not yet mapped |
| Tax and billing configuration | `tax_configurations` | Not yet supported in local schema |
| Inventory master | `inventory_categories`, `inventory_uoms`, `storage_locations`, `suppliers`, `inventory` | Not yet supported |
| Recipes and BOM | `recipes`, `recipe_ingredients` | Not yet supported |
| Stock history | `stock_operations`, `stock_transactions`, `stock_balances`, `stock_counts`, `stock_adjustments`, `stock_transfers`, `stock_issues` | Not yet supported |
| Purchasing | `purchase_orders`, `goods_receipt_notes` | Not yet supported |
| Restaurant operations | `table_sessions`, `orders`, `bill_revisions`, `invoices`, `payments` | Only a simplified local table-session/order/ticket slice exists; financial parity not implemented |
| Governance / audit | `audit_logs`, `session_audit_logs`, `cancellation_requests`, `prepared_item_holds`, `disposition_policies` | Not yet supported |
| Cash register / retail | `cash_registers`, `register_transactions`, `retail_products`, `retail_sales` | Not yet supported; include only if the restaurant uses these domains |

The source schema is an inventory of available tables, not proof that every table is populated for the production tenant. The export must inspect actual tenant rows and dependencies.

## Required migration phases

### 1. Freeze and export

1. Confirm the exact production tenant ID and tenant scope.
2. Record export timestamp, source project reference, schema/migration version and tenant ID in a manifest.
3. Export all in-scope tables with stable primary keys and relationships. Include JSONB `data` payloads without flattening or discarding fields.
4. Include financial-year invoice sequence state and all records required to prevent invoice/payment identifier collisions.
5. Calculate a SHA-256 checksum per export file.
6. Keep exports encrypted and outside the repository.

### 2. Preflight and dry run

The importer must validate before writing:

- tenant ownership and cross-tenant leakage;
- duplicate IDs and business keys;
- foreign-key/dependency completeness;
- missing required fields and unsupported enum values;
- menu price variants and fiscal classification;
- tax configuration, service-charge settings and bar billing configuration;
- stock balance units and ledger consistency;
- invoice number uniqueness and financial-year sequences;
- invoice, payment and settlement totals;
- open sessions, active orders, queued/preparing tickets and unsettled bills.

The dry-run report must show source count, eligible count, rejected count, duplicate count and reconciliation totals for every collection. A non-zero unexplained rejection blocks cutover.

### 3. Import in dependency order

Import master/configuration data first, then inventory/recipes, then historical operational and financial records. Preserve source IDs where possible and store source table/ID provenance on every migrated record. Do not regenerate historical invoice numbers, payment IDs, stock operation IDs or correlations.

### 4. Reconcile

At minimum compare:

- row counts by source table and tenant;
- active dining areas, tables, staff and menu items;
- menu price/variant counts and fiscal mappings;
- stock quantity and valuation by item/location/UOM;
- invoice counts and totals by financial year and bill class;
- payment totals by method and settlement;
- open table sessions and billable order totals;
- orphan references, duplicate IDs and failed rows.

The local import is accepted only when reconciliation differences are zero or explicitly signed off with a documented explanation.

### 5. Cutover

1. Schedule a short operational freeze.
2. Take a final delta export after the freeze.
3. Import and reconcile the delta.
4. Test login, floor, menu, waiter ordering, KOT/BOT, cashier billing and payment, reports, inventory and printing locally.
5. Keep the source Supabase data intact as a read-only rollback reference.
6. Switch staff devices to the local LAN endpoint only after acceptance.

## Explicit exclusions

- No live Supabase connection from the LAN server during the local-only phase.
- No automatic background sync or bidirectional conflict resolution.
- No direct production data import into the current prototype tables.
- No production migration until local schema coverage, billing, inventory and reconciliation tests are complete.
