# Billing single-source-of-truth fix

Status: implementation plan; not production-ready.

## Required invariant

Every billing document for a table session must derive from one immutable, approved bill revision. Invoice issuance must never silently reconstruct a replacement bill from the original order rows after a revision has been approved.

## Scope

1. Resolve the exact approved revision for the tenant and session.
2. Pass its revision ID through invoice issuance and settlement; reject missing, stale, superseded, or mismatched revisions rather than silently regenerating.
3. Make issued invoice snapshots immutable. A retry for the same revision is idempotent; a request for a different revision must return a conflict and require the explicit correction/void workflow.
4. Render customer copy, FOOD/GST invoice, BAR/VAT invoice, settlement copy, and reprints from the same revision or immutable issued-invoice snapshots.
5. Consolidate identical printable item lines only in the document presentation layer. Identity must include item/variant, unit rate, discount/tax treatment and relevant modifiers; never merge financially distinct lines.
6. Reconcile raw line quantities and values, fiscal section totals, discounts, service charge, taxes, rounding and grand total before issuing invoices or completing settlement.
7. Keep issuance transactional and retry-safe; no partial pair of FOOD/BAR invoices.

## Acceptance tests

- No-edit bill: customer copy and invoice use the same revision, items, quantities and totals.
- Edited bill: all documents use the latest approved revision, not the original order payload.
- Mixed FOOD/BAR: section line items and totals reconcile to the combined settlement.
- Duplicate identical items: printable rows consolidate without changing quantities or totals.
- Same item with different variant, rate, modifiers, discounts or tax treatment: remains separate.
- Discounts and service charge on/off: allocation reconciles exactly.
- Repeated issuance with same revision: idempotent and returns the same invoice snapshots.
- Issuance against a different revision after an invoice exists: fails closed; does not rewrite an issued invoice.
- Reprint: uses the immutable issued snapshot.
- Injected mismatch: transaction rolls back without partial invoices or settlement.

## Deployment boundaries

- Parent branch: integration/releases-1-6.
- No production Supabase changes or migrations as part of implementation unless separately reviewed and explicitly approved.
- No Release 7, inventory, order workflow, or printer transport changes.
- Do not merge or deploy until automated tests and LAN build/smoke tests pass.
