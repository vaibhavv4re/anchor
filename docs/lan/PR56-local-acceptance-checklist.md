# PR #56 — LAN local acceptance checklist

Target branch: `feat/lan-billing-pagination-menu-lifecycle`
Base: `integration/releases-1-6`

## Before testing

1. Take a PostgreSQL backup or test against a restored copy of the restaurant database.
2. Fetch and check out the PR branch:
   ```powershell
   git fetch origin
   git checkout feat/lan-billing-pagination-menu-lifecycle
   git pull origin feat/lan-billing-pagination-menu-lifecycle
   ```
3. Restart the Anchor LAN server after updating the code.
4. The server migration runner applies registered migrations during its normal database migration step. Migration `020_lan_pagination_indexes` is additive and only creates indexes. Do not manually run it if the server has already applied it.

Verify migration registration:
```sql
SELECT version, applied_at
FROM anchor_schema_migrations
WHERE version = '020_lan_pagination_indexes';
```

Verify indexes:
```sql
SELECT indexname
FROM pg_indexes
WHERE schemaname = current_schema()
  AND indexname LIKE 'idx_anchor_local_%created_id'
ORDER BY indexname;
```

## A. Pagination and history completeness

Use a restored/test database with enough records to exceed the former caps.

- More than 500 records in a paginated collection such as attendance or expenses.
- More than 300 orders, tickets, bill revisions, payments and historical table sessions.
- More than 200 invoices.
- More than 300 cash-register transactions and session audit logs.

Check that the client receives all records across pages, without duplicates or missing tail records. Confirm the LAN adapter uses `/api/menu/catalog` for full menu hydration so archived and unavailable items reach workspace management views; waiter-facing menu projections must still exclude archived/unavailable items. Compare client totals to SQL counts scoped to the same tenant. Confirm active floor/table data remains unchanged.

## B. Bill integrity

- Generate a normal bill from multiple valid order lines and reconcile subtotal, taxes, service charge and round-off.
- Test a billable line with a missing price snapshot. Bill preview/generation must fail with `BILL_LINE_PRICE_INVALID`; it must not silently calculate the line as ₹0.
- Test an explicit zero price without a complimentary marker. It must fail with `BILL_LINE_ZERO_PRICE_UNCONFIRMED`.
- If the business intentionally permits complimentary lines, test one with `isComplimentary: true`, `isZeroPriced: true`, or a recorded `zeroPriceReason`.
- Confirm previously settled bills and invoices are unchanged.

## C. Bartender menu creation

- Add an item under an existing bar category.
- Add at least two serving variants.
- Set different base, AC and Non-AC prices for a variant.
- Save and verify the item is visible in bartender menu and waiter ordering.
- Confirm AC and Non-AC areas resolve the corresponding variant prices.
- Verify BAR routing and category fiscal classification. Confirm the new item did not inherit another drink's recipe or inventory link.

## D. Archived menu reactivation

- Archive one food item and one bar item.
- Verify each appears only in its own workspace's Archived section.
- Reactivate each item.
- Verify original item code, variants, prices, tax/fiscal metadata, recipe/inventory links and availability status are preserved.
- Verify reactivated items appear in the correct active menu and historical order/invoice snapshots remain unchanged.

## Acceptance boundary

This PR is intentionally unmerged pending real LAN acceptance. Do not test against the live production database until the restored-copy checks pass. Report any failure with the affected workspace, item/order/session identifier, server log excerpt and whether migration 020 is recorded as applied.
