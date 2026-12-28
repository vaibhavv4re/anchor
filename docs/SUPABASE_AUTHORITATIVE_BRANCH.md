# Supabase-authoritative architecture branch

Branch: `feat/supabase-authoritative-architecture`

Parent baseline: `architecture/realtime-modularization`.

This branch is an online application architecture change. It is independent of Anchor LAN, local PostgreSQL, Windows print-agent and offline-LAN work.

## Runtime contract

- Supabase is the source of truth for business records.
- Business reads fail closed when Supabase cannot be reached or returns an error. A stale local cache is not returned as a successful authoritative read.
- Creates, updates and deletes reach Supabase first. The local cache is updated only after the cloud adapter acknowledges the operation.
- Failed writes are rejected to the caller; they are not placed in a durable offline replay queue.
- The offline journal is not used as a business write queue in authoritative mode.
- Bulk collection replacement through DataGateway is disabled. Use acknowledged row-level mutations.
- UI actions must await persistence before publishing success or production-state events.

## Order and production flow

1. Waiter submits an order and waits for the Supabase create acknowledgement.
2. Production routing reads the confirmed order by primary ID.
3. KOT/BOT tickets are embedded in the parent order aggregate and persisted before station notifications.
4. Ticket and item transitions locate the parent exclusively by ticket/order IDs, never by display order number.
5. KDS/BDS actions await the parent order update; failures are shown as failed actions and do not publish a local success event.
6. Inventory consumption/reversal is invoked after the order/ticket state write is acknowledged. Its existing idempotency controls remain important.

## Database work intentionally deferred

No production schema or data changes are part of this branch's code-only stage. Preview validation will identify the minimum additive migration set. Existing production tables, functions, policies and historical data must remain unchanged until that review.

Likely later additions include database-backed unique display-number allocation, durable idempotency constraints, normalized ticket storage or a compatible ticket projection, and narrowly scoped atomic RPCs. The exact need and migration shape must be verified against the preview database before any production rollout.

## Preview acceptance gates

- A failed/offline order create leaves no locally confirmed order.
- A successful create is visible to KDS/BDS only after server acknowledgement and ticket persistence.
- Concurrent order submissions cannot route tickets to another order.
- KDS/BDS item and ticket transitions are server-confirmed before success feedback.
- Refresh/reconnect reconstructs workspace state from Supabase.
- Repeated requests are safe and do not duplicate tickets or inventory consumption.
- Existing invoice, payment, cancellation and session flows remain compatible.
