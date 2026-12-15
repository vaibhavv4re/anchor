import { resolveBarConsumption } from "../../../businessos/platform/bar/barConsumptionMapping.js";

const SIZE_KEYS = ["30", "60", "90", "180", "200", "275", "330", "375", "500", "650", "750", "OTHER"];

function emptySizes() {
  const s = {};
  for (const k of SIZE_KEYS) s[k] = 0;
  return s;
}

export function todayIstDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function normalizeBarLoc(loc) {
  const u = String(loc || "").toUpperCase().trim();
  if (u === "LOC-314" || u === "BAR" || u === "LOC-BAR") return "LOC-BAR";
  if (u === "LOC-RETAIL" || u === "RETAIL") return "LOC-RETAIL";
  return u;
}

function resolveSizeBucket(mlValue, fallbackName = "") {
  const ml = Number(mlValue) || Number(String(fallbackName).match(/(\d+)\s*ml/i)?.[1] || 0);
  if ([30, 60, 90, 180, 200, 275, 330, 375, 500, 650, 750].includes(ml)) return String(ml);
  return "OTHER";
}

function roundQty(n) {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

/**
 * Pure aggregator for Maharashtra Excise Chopdi (Bar + Retail daily liquor register).
 * Uses immutable tickets, retail_sales, stock_transactions, and stock_balances.
 */
export function aggregateChopdiFromRows({
  date,
  inventoryRows = [],
  menuRows = [],
  barTickets = [],
  retailSales = [],
  stockBalances = [],
  txnsFromDate = []
}) {
  const invByCode = new Map();
  for (const r of inventoryRows) {
    const code = String(r.item_code || r.itemCode || "").toUpperCase();
    if (!code) continue;
    invByCode.set(code, r);
  }
  const menuByCode = new Map(menuRows.map(m => [String(m.item_code || "").toUpperCase(), m]));

  const buildSection = (targetLoc) => {
    const map = new Map();
    const ensureRow = (code) => {
      const upper = String(code || "").toUpperCase();
      if (!map.has(upper)) {
        const inv = invByCode.get(upper) || {};
        map.set(upper, {
          itemCode: upper,
          brandName: inv.item_name || inv.itemName || upper,
          category: inv.category_code || "BAR",
          baseUom: String(inv.base_uom || inv.baseUom || "LTR").toUpperCase(),
          currentBal: 0,
          netAfterDate: 0,
          netOnDate: 0,
          receivedOnDate: 0,
          soldQty: 0,
          sizes: emptySizes()
        });
      }
      return map.get(upper);
    };

    // 1. Current balance at targetLoc
    for (const b of stockBalances) {
      if (normalizeBarLoc(b.location_code) !== targetLoc) continue;
      const code = String(b.item_code || "").toUpperCase();
      if (!code.startsWith("BAR")) continue;
      const row = ensureRow(code);
      row.currentBal = roundQty(row.currentBal + (Number(b.quantity) || 0));
    }

    // 2. Transactions on date and after date (to derive historical Opening & Closing)
    for (const t of txnsFromDate) {
      if (normalizeBarLoc(t.location_code) !== targetLoc) continue;
      const code = String(t.item_code || "").toUpperCase();
      if (!code.startsWith("BAR")) continue;
      const qty = Number(t.quantity) || 0;
      const tType = String(t.transaction_type || "").toUpperCase();
      const istDay = String(t.ist_day || "");
      const row = ensureRow(code);
      if (istDay === date) {
        row.netOnDate = roundQty(row.netOnDate + qty);
        if (qty > 0 && (tType === "TRANSFER_IN" || tType === "OPENING_BALANCE" || tType === "GRN_RECEIPT" || tType === "ADJUSTMENT_IN")) {
          row.receivedOnDate = roundQty(row.receivedOnDate + qty);
        }
      } else if (istDay > date) {
        row.netAfterDate = roundQty(row.netAfterDate + qty);
      }
    }

    // 3. Sales breakdown by brand & peg/bottle size
    if (targetLoc === "LOC-BAR") {
      for (const tk of barTickets) {
        const items = Array.isArray(tk.payload?.items) ? tk.payload.items : [];
        const tkDone = ["READY", "SERVED"].includes(String(tk.status || "").toUpperCase());
        for (const line of items) {
          const lineStatus = String(line.itemStatus || line.status || "").toUpperCase();
          if (lineStatus === "CANCELLED" || lineStatus === "VOIDED") continue;
          if (!tkDone && lineStatus !== "READY" && lineStatus !== "SERVED") continue;
          const menu = menuByCode.get(String(line.itemCode || "").toUpperCase());
          if (!menu) continue;
          const vars = Array.isArray(menu.variants) ? menu.variants : [];
          const lineNameLower = String(line.name || line.itemName || "").toLowerCase();
          const variantObj = vars.find(v =>
            (line.variantId && v.id === line.variantId) ||
            (line.variantName && v.name === line.variantName)
          ) || vars.find(v => v.name && lineNameLower.includes(`(${String(v.name).toLowerCase()})`))
            || vars.find(v => v.name && lineNameLower.includes(String(v.name).toLowerCase()))
            || null;
          const orderQty = Number(line.quantity || line.qty || 1) || 1;
          const res = resolveBarConsumption(menu, variantObj, { orderQty, inventoryMaster: inventoryRows });
          if (!res?.success || !res.inventoryItemCode) continue;
          const row = ensureRow(res.inventoryItemCode);
          const bucket = resolveSizeBucket(variantObj?.servingSize, line.name || line.itemName);
          row.sizes[bucket] = roundQty(row.sizes[bucket] + orderQty);
          row.soldQty = roundQty(row.soldQty + (Number(res.totalDeduction) || 0));
        }
      }
    } else if (targetLoc === "LOC-RETAIL") {
      for (const sale of retailSales) {
        const d = sale.data || sale;
        if (String(d.status || "").toUpperCase() === "VOIDED" || String(d.status || "").toUpperCase() === "CANCELLED") continue;
        const items = Array.isArray(d.items) ? d.items : [];
        for (const it of items) {
          const code = String(it.itemCode || it.item_code || "").toUpperCase();
          if (!code) continue;
          const row = ensureRow(code);
          const countQty = Number(it.qty || it.quantity || 1) || 1;
          const inv = invByCode.get(code) || {};
          const packMl = Number(it.packMl || inv.data?.packSizeMl || inv.data?.bottleSizeMl || 0);
          const bucket = resolveSizeBucket(packMl, it.bottleSize || it.name || "");
          row.sizes[bucket] = roundQty(row.sizes[bucket] + countQty);
          const deducted = Number(it.deductedQty || 0) || (
            ["BOTTLE", "CAN", "PCS", "NOS", "UNIT"].includes(row.baseUom)
              ? countQty
              : (packMl > 0 ? roundQty((countQty * packMl) / 1000) : countQty)
          );
          row.soldQty = roundQty(row.soldQty + deducted);
        }
      }
    }

    const rows = [];
    const totals = emptySizes();
    for (const r of map.values()) {
      const closing = roundQty(r.currentBal - r.netAfterDate);
      const opening = roundQty(closing - r.netOnDate);
      const hasActivity = opening !== 0 || r.receivedOnDate !== 0 || r.soldQty !== 0 || closing !== 0;
      if (!hasActivity) continue;
      for (const k of SIZE_KEYS) totals[k] = roundQty(totals[k] + r.sizes[k]);
      rows.push({
        itemCode: r.itemCode,
        brandName: r.brandName,
        category: r.category,
        baseUom: r.baseUom,
        opening,
        received: r.receivedOnDate,
        soldQty: r.soldQty,
        closing,
        sizes: r.sizes
      });
    }
    rows.sort((a, b) => a.brandName.localeCompare(b.brandName));
    return { rows, totals, brandCount: rows.length };
  };

  return {
    date,
    timezone: "Asia/Kolkata",
    bar: buildSection("LOC-BAR"),
    retail: buildSection("LOC-RETAIL")
  };
}

export async function buildDailyChopdiReport(db, { tenantId, date } = {}) {
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) ? String(date) : todayIstDate();

  const [invRes, menuRes, balRes, txnRes, tixRes, retailRes] = await Promise.all([
    db.query("SELECT item_code, item_name, category_code, base_uom, data FROM anchor_local_inventory WHERE tenant_id=$1", [tenantId]),
    db.query("SELECT id, item_code, item_name, category, consumption_mode, linked_inventory_sku, variants FROM anchor_local_menu_items WHERE tenant_id=$1", [tenantId]),
    db.query("SELECT item_code, location_code, quantity FROM anchor_local_stock_balances WHERE tenant_id=$1", [tenantId]),
    db.query(
      `SELECT item_code, location_code, transaction_type, quantity,
              TO_CHAR((occurred_at AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS ist_day
       FROM anchor_local_stock_transactions
       WHERE tenant_id=$1 AND (occurred_at AT TIME ZONE 'Asia/Kolkata')::date >= $2::date`,
      [tenantId, targetDate]
    ),
    db.query(
      `SELECT id, status, payload
       FROM anchor_local_tickets
       WHERE tenant_id=$1 AND station='BAR'
         AND status IN ('READY', 'SERVED', 'PREPARING')
         AND (COALESCE((payload->>'readyAt')::timestamptz, created_at) AT TIME ZONE 'Asia/Kolkata')::date = $2::date`,
      [tenantId, targetDate]
    ),
    db.query(
      `SELECT id, data
       FROM anchor_local_operational_records
       WHERE tenant_id=$1 AND collection='retail_sales'
         AND (COALESCE((data->>'createdAt')::timestamptz, created_at) AT TIME ZONE 'Asia/Kolkata')::date = $2::date`,
      [tenantId, targetDate]
    )
  ]);

  return aggregateChopdiFromRows({
    date: targetDate,
    inventoryRows: invRes.rows,
    menuRows: menuRes.rows,
    barTickets: tixRes.rows,
    retailSales: retailRes.rows,
    stockBalances: balRes.rows,
    txnsFromDate: txnRes.rows
  });
}
