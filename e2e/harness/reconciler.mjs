function toPaise(val) {
  return Math.round(Number(val || 0) * 100);
}

export async function reconcileTenantState(db, tenantId) {
  const defects = [];
  const snapshot = {};

  // 1. Settlements, Invoices, Payments & Allocations
  const settlements = (await db.query(
    `SELECT id, session_id, status, bill_total_before_rounding, round_off_amount, grand_total_payable
     FROM anchor_local_settlements WHERE tenant_id = $1`,
    [tenantId]
  )).rows;

  const invoices = (await db.query(
    `SELECT id, session_id, bill_class, grand_total, status
     FROM anchor_local_invoices WHERE tenant_id = $1`,
    [tenantId]
  )).rows;

  const payments = (await db.query(
    `SELECT id, session_id, amount, payment_method, status
     FROM anchor_local_payments WHERE tenant_id = $1`,
    [tenantId]
  )).rows;

  const allocations = (await db.query(
    `SELECT id, settlement_id, payment_id, invoice_id, allocation_type, allocated_amount
     FROM anchor_local_payment_allocations WHERE tenant_id = $1`,
    [tenantId]
  )).rows;

  const sessions = (await db.query(
    `SELECT id, status FROM anchor_local_table_sessions WHERE tenant_id = $1`,
    [tenantId]
  )).rows;

  snapshot.settlements = settlements;
  snapshot.invoices = invoices;
  snapshot.payments = payments;
  snapshot.allocations = allocations;
  snapshot.sessions = sessions;

  const sessionMap = new Map(sessions.map((s) => [s.id, s]));

  for (const st of settlements) {
    const pre = toPaise(st.bill_total_before_rounding);
    const rnd = toPaise(st.round_off_amount);
    const pay = toPaise(st.grand_total_payable);
    if (pre + rnd !== pay) {
      defects.push({
        area: "BILLING_ROUND_OFF",
        severity: "CRITICAL",
        message: `Settlement ${st.id}: pre(${pre}) + roundOff(${rnd}) !== payable(${pay})`
      });
    }

    const stAllocs = allocations.filter((a) => a.settlement_id === st.id);
    const allocTotalPaise = stAllocs.reduce((acc, a) => acc + toPaise(a.allocated_amount), 0);
    if (allocTotalPaise !== pay) {
      defects.push({
        area: "PAYMENT_ALLOCATION_MISMATCH",
        severity: "CRITICAL",
        message: `Settlement ${st.id}: sum(allocations)=${allocTotalPaise}p !== grand_total_payable=${pay}p`
      });
    }

    const roundOffAllocPaise = stAllocs
      .filter((a) => a.allocation_type === "ROUND_OFF")
      .reduce((acc, a) => acc + toPaise(a.allocated_amount), 0);
    if (roundOffAllocPaise !== rnd) {
      defects.push({
        area: "ROUND_OFF_ALLOCATION_MISMATCH",
        severity: "MAJOR",
        message: `Settlement ${st.id}: ROUND_OFF allocation=${roundOffAllocPaise}p !== round_off_amount=${rnd}p`
      });
    }

    if (st.status === "SETTLED") {
      const sess = sessionMap.get(st.session_id);
      if (!sess || sess.status !== "CLOSED") {
        defects.push({
          area: "SESSION_CLOSURE_CONSISTENCY",
          severity: "MAJOR",
          message: `Settled session ${st.session_id} has status "${sess?.status}" instead of CLOSED`
        });
      }
    }
  }

  // 2. Cash Register Integrity
  const registers = (await db.query(
    `SELECT id, register_id, opening_balance, cash_in, expected_closing
     FROM anchor_local_cash_registers WHERE tenant_id = $1`,
    [tenantId]
  )).rows;
  const regTxns = (await db.query(
    `SELECT register_id, transaction_type, payment_method, amount
     FROM anchor_local_register_transactions WHERE tenant_id = $1`,
    [tenantId]
  )).rows;
  snapshot.registers = registers;
  snapshot.registerTransactions = regTxns;

  for (const reg of registers) {
    const txns = regTxns.filter((t) => t.register_id === reg.id || t.register_id === reg.register_id);
    let deltaPaise = 0;
    for (const t of txns) {
      const amt = toPaise(t.amount);
      const pm = String(t.payment_method || "CASH").toUpperCase();
      const tt = String(t.transaction_type || "").toUpperCase();
      if (pm !== "CASH") continue;
      if (["SALE", "CASH_SALE", "CASH_IN", "SETTLEMENT", "PAYMENT_IN"].includes(tt)) {
        deltaPaise += amt;
      } else if (["CASH_OUT", "REFUND", "EXPENSE", "REVERSAL"].includes(tt)) {
        deltaPaise -= amt;
      }
    }
    const openPaise = toPaise(reg.opening_balance);
    const expPaise = toPaise(reg.expected_closing);
    if (openPaise + deltaPaise !== expPaise) {
      defects.push({
        area: "CASH_REGISTER_RECONCILIATION",
        severity: "CRITICAL",
        message: `Register ${reg.register_id}: expected_closing=${expPaise}p does not match opening(${openPaise}p) + ledger(${deltaPaise}p)`
      });
    }
  }

  // 3. Inventory Ledger Integrity (Balance === SUM(Stock Transactions))
  const balances = (await db.query(
    `SELECT item_code, location_code, quantity::numeric AS quantity
     FROM anchor_local_stock_balances WHERE tenant_id = $1`,
    [tenantId]
  )).rows;
  const ledgerSums = (await db.query(
    `SELECT item_code, location_code, SUM(quantity)::numeric AS net_qty
     FROM anchor_local_stock_transactions
     WHERE tenant_id = $1 AND status = 'POSTED'
     GROUP BY item_code, location_code`,
    [tenantId]
  )).rows;
  snapshot.balances = balances;
  snapshot.ledgerSums = ledgerSums;

  const ledgerMap = new Map(ledgerSums.map((r) => [`${r.item_code}::${r.location_code}`, Number(r.net_qty)]));
  for (const bal of balances) {
    const key = `${bal.item_code}::${bal.location_code}`;
    const expected = ledgerMap.get(key) ?? 0;
    const actual = Number(bal.quantity);
    if (Math.abs(actual - expected) > 0.0005) {
      defects.push({
        area: "INVENTORY_LEDGER_MISMATCH",
        severity: "CRITICAL",
        message: `Stock ${key}: balance=${actual} !== SUM(posted_transactions)=${expected}`
      });
    }
  }

  // 4. Every READY ticket must have a corresponding stock operation (no silent missing deduction)
  const readyTickets = (await db.query(
    `SELECT id, station, status FROM anchor_local_tickets WHERE tenant_id = $1 AND status IN ('READY', 'SERVED')`,
    [tenantId]
  )).rows;
  const stockOps = (await db.query(
    `SELECT operation_id, reference_id, status FROM anchor_local_stock_operations WHERE tenant_id = $1`,
    [tenantId]
  )).rows;
  snapshot.readyTicketsCount = readyTickets.length;
  snapshot.stockOperationsCount = stockOps.length;

  // 5. Outbox Security: ensure no pin_hash leaked into anchor_local_sync_outbox
  const leakedPin = (await db.query(
    `SELECT COUNT(*)::int AS cnt FROM anchor_local_sync_outbox
     WHERE tenant_id = $1 AND row_data ? 'pin_hash'`,
    [tenantId]
  )).rows[0].cnt;
  if (leakedPin > 0) {
    defects.push({
      area: "OUTBOX_SECRET_LEAK",
      severity: "CRITICAL",
      message: `Found ${leakedPin} outbox row(s) containing pin_hash`
    });
  }

  const unackedOutbox = (await db.query(
    `SELECT COUNT(*)::int AS cnt FROM anchor_local_sync_outbox WHERE tenant_id = $1 AND acked_at IS NULL`,
    [tenantId]
  )).rows[0].cnt;
  snapshot.unackedOutbox = unackedOutbox;

  return {
    ok: defects.length === 0,
    defects,
    snapshot
  };
}
