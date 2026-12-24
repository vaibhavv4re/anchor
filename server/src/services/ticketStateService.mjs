import { normalizeRoleId } from "../../../businessos/platform/authorization/roleCatalog.js";
import { consumeInventoryForReadyTicket, reverseInventoryForCancelledOrderOrTicket } from "./inventoryService.mjs";

function makeError(statusCode, code) {
  const err = new Error(code);
  err.status = statusCode;
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

const MANAGER_ROLES = new Set(["role-manager", "role-admin", "role-owner", "role-superadmin"]);
const ALLOWED_PATCH_ROLES = new Set([
  "role-waiter", "role-chef", "role-bartender", "role-cashier",
  "role-manager", "role-admin", "role-owner", "role-superadmin"
]);

/**
 * Keep the ticket copy embedded in its parent order's payload in sync with the
 * authoritative anchor_local_tickets row. KDS/BDS read embedded order tickets
 * first (orderModel.getAllTickets), so a stale embed keeps served tickets on
 * station screens even when the ticket row itself is already SERVED.
 */
function patchEmbeddedOrderTickets(orderPayload, ticketRowId, patchFn) {
  const tickets = Array.isArray(orderPayload?.tickets) ? orderPayload.tickets : null;
  if (!tickets) return null;
  let changed = false;
  const updated = tickets.map((tk) => {
    if (!tk || typeof tk !== "object") return tk;
    if (String(tk.ticketId || tk.id || "") !== String(ticketRowId)) return tk;
    changed = true;
    return patchFn(tk);
  });
  return changed ? updated : null;
}

const itemStatusOf = (item) => String(item?.status || item?.itemStatus || "").toUpperCase();
const isServedItem = (item) => itemStatusOf(item) === "SERVED";
const isCancelledItem = (item) => itemStatusOf(item) === "CANCELLED" || Boolean(item?.cancelled);
const itemIdOf = (item) => String(item?.id || item?.lineItemId || item?.line_id || "");
const ticketIdOf = (tk) => String(tk?.ticketId || tk?.id || "");

function deriveTicketStatus(items, fallback = "QUEUED") {
  const list = Array.isArray(items) ? items : [];
  const active = list.filter((it) => it && !isCancelledItem(it));
  if (active.length === 0 && list.length > 0) return "CANCELLED";
  if (active.length > 0 && active.every(isServedItem)) return "SERVED";
  return String(fallback || "QUEUED").toUpperCase();
}

/**
 * PATCH /api/orders sends a whole-order snapshot built from a client's local
 * cache. A stale snapshot (older than a captain Serve in another terminal) must
 * not resurrect SERVED lines or CANCELLED lines, nor drop ticket copies/order
 * lines it has not seen yet. Terminal line states are preserved unless the
 * incoming ticket carries the explicit `_reopen` marker (BDS restore-to-ready).
 */
export function mergeOrderPatchTickets({ prevPayload = {}, incomingTickets = null, existingTicketRows = [] } = {}) {
  const prevTickets = Array.isArray(prevPayload?.tickets) ? prevPayload.tickets : [];
  const incomingList = Array.isArray(incomingTickets) ? incomingTickets : prevTickets;
  if (!Array.isArray(incomingList) || incomingList.length === 0) return [];

  const existingMap = new Map();
  for (const row of existingTicketRows || []) {
    if (!row?.id) continue;
    const payload = (row.payload && typeof row.payload === "object") ? row.payload : {};
    existingMap.set(String(row.id), {
      ...payload,
      id: payload.id || row.id,
      ticketId: payload.ticketId || row.id,
      status: String(row.status || payload.status || "QUEUED").toUpperCase()
    });
  }

  const seen = new Set();
  const mergedTickets = [];

  for (const incomingTk of incomingList) {
    const tid = ticketIdOf(incomingTk);
    if (!tid || seen.has(tid)) continue;
    seen.add(tid);
    const existing = existingMap.get(tid) || null;
    const existingStatus = existing ? String(existing.status || "QUEUED").toUpperCase() : null;
    const incomingStatus = String(incomingTk?.status || "QUEUED").toUpperCase();
    const explicitReopen = Boolean(incomingTk?._reopen) && existingStatus === "SERVED";
    const incomingItems = Array.isArray(incomingTk?.items) ? incomingTk.items : [];
    const existingItems = existing && Array.isArray(existing.items) ? existing.items : [];
    const existingItemByKey = new Map(existingItems.map((it) => [itemIdOf(it), it]).filter(([k]) => k));

    const mergedItems = incomingItems.map((it) => {
      const key = itemIdOf(it);
      const ex = key ? existingItemByKey.get(key) : null;
      if (!ex || explicitReopen) return it;
      // Explicit cancellation wins over served so stale snapshots cannot undo a cancel.
      if (isCancelledItem(it)) return it;
      if (isCancelledItem(ex)) {
        return { ...it, ...ex, status: "CANCELLED", itemStatus: "CANCELLED", cancelled: true };
      }
      if (isServedItem(ex) && !isServedItem(it)) {
        return { ...it, ...ex, status: "SERVED", itemStatus: "SERVED" };
      }
      return it;
    });
    for (const ex of existingItems) {
      const key = itemIdOf(ex);
      if (key && !mergedItems.some((it) => itemIdOf(it) === key)) mergedItems.push(ex);
    }
    const hasNewActiveItem = mergedItems.some((it) => {
      const key = itemIdOf(it);
      return key && !existingItemByKey.has(key) && !isCancelledItem(it);
    });

    let nextStatus;
    if (explicitReopen) {
      nextStatus = deriveTicketStatus(mergedItems, incomingStatus);
      if (nextStatus === "CANCELLED") nextStatus = incomingStatus;
    } else if (existingStatus === "SERVED" && !hasNewActiveItem) {
      nextStatus = incomingStatus === "CANCELLED" ? "CANCELLED" : "SERVED";
    } else if (existingStatus === "CANCELLED" && !hasNewActiveItem) {
      nextStatus = "CANCELLED";
    } else {
      nextStatus = deriveTicketStatus(mergedItems, incomingStatus);
    }

    const { _reopen, ...cleanIncoming } = incomingTk || {};
    mergedTickets.push({
      ...cleanIncoming,
      id: incomingTk?.id || tid,
      ticketId: incomingTk?.ticketId || tid,
      status: nextStatus,
      items: mergedItems,
      updatedAt: incomingTk?.updatedAt || existing?.updatedAt || new Date().toISOString()
    });
  }

  // Keep authoritative tickets the stale snapshot omitted (prevents deleting rows).
  for (const [tid, ex] of existingMap) {
    if (seen.has(tid)) continue;
    seen.add(tid);
    mergedTickets.push(ex);
  }
  return mergedTickets;
}

/**
 * Merge incoming order lines with the persisted order payload using the same
 * terminal-state protection as tickets. Lines reopened explicitly are exempt.
 */
export function mergeOrderPatchItems({ prevItems = [], incomingItems = [], reopenedLineIds = new Set() } = {}) {
  const prevList = Array.isArray(prevItems) ? prevItems : [];
  if (!Array.isArray(incomingItems)) return prevList;
  const prevByKey = new Map(prevList.map((it) => [itemIdOf(it), it]).filter(([k]) => k));
  const merged = incomingItems.map((it) => {
    const key = itemIdOf(it);
    const ex = key ? prevByKey.get(key) : null;
    if (!ex || reopenedLineIds.has(key)) return it;
    if (isCancelledItem(it)) return it;
    if (isCancelledItem(ex)) {
      return { ...it, ...ex, status: "CANCELLED", itemStatus: "CANCELLED", cancelled: true };
    }
    if (isServedItem(ex) && !isServedItem(it)) {
      return { ...it, ...ex, status: "SERVED", itemStatus: "SERVED" };
    }
    return it;
  });
  for (const ex of prevList) {
    const key = itemIdOf(ex);
    if (key && !merged.some((it) => itemIdOf(it) === key)) merged.push(ex);
  }
  return merged;
}

export function reopenedLineIdsFromTickets(tickets = []) {
  const ids = new Set();
  for (const tk of tickets || []) {
    if (!tk || !tk._reopen) continue;
    for (const it of (tk.items || [])) {
      const key = itemIdOf(it);
      if (key) ids.add(key);
    }
  }
  return ids;
}

/**
 * Reconcile embedded order tickets and ticket rows against order line states.
 * Order lines are the durable record of what was served; a SERVED/CANCELLED
 * order line forces the matching ticket line (and a fully served ticket) to the
 * same terminal state. Used by GET /api/orders so stale remnants self-heal.
 */
export function reconcileOrderTicketState(orderPayload = {}, ticketRowById = new Map()) {
  const payload = (orderPayload && typeof orderPayload === "object") ? orderPayload : {};
  const items = Array.isArray(payload.items) ? payload.items.map((it) => ({ ...it })) : [];
  const itemByKey = new Map(items.map((it) => [itemIdOf(it), it]).filter(([k]) => k));
  const tickets = Array.isArray(payload.tickets) ? payload.tickets.map((tk) => ({ ...tk })) : [];
  const rowMap = ticketRowById instanceof Map ? ticketRowById : new Map();
  let orderChanged = false;
  const ticketRowUpdates = [];
  const nowIso = new Date().toISOString();

  const reconcileTicket = (tk, row) => {
    const rowPayload = (row?.payload && typeof row.payload === "object") ? row.payload : {};
    const baseItems = Array.isArray(tk.items) ? tk.items.map((it) => ({ ...it })) : [];
    let appended = false;
    for (const rit of (Array.isArray(rowPayload.items) ? rowPayload.items : [])) {
      const key = itemIdOf(rit);
      if (key && !baseItems.some((it) => itemIdOf(it) === key)) {
        baseItems.push({ ...rit });
        appended = true;
      }
    }
    const rowStatus = String(row?.status || "").toUpperCase();
    const tkStatus = String(tk.status || "").toUpperCase();
    const forcedServed = rowStatus === "SERVED" || tkStatus === "SERVED";
    const forcedCancelled = !forcedServed && (rowStatus === "CANCELLED" || tkStatus === "CANCELLED");
    let itemsChanged = appended;
    let orderItemChanged = false;

    for (const ti of baseItems) {
      const key = itemIdOf(ti);
      const oi = key ? itemByKey.get(key) : null;
      const oiStatus = oi ? itemStatusOf(oi) : "";
      const tiStatus = itemStatusOf(ti);
      const explicitCancel = isCancelledItem(oi) || isCancelledItem(ti);
      const wantCancelled = explicitCancel || (!forcedServed && forcedCancelled);
      const wantServed = !wantCancelled && (forcedServed || oiStatus === "SERVED" || tiStatus === "SERVED");
      if (!wantServed && !wantCancelled) continue;
      const target = wantServed ? "SERVED" : "CANCELLED";
      if (tiStatus !== target) {
        ti.status = target;
        ti.itemStatus = target;
        if (wantCancelled) ti.cancelled = true;
        if (wantServed && !ti.servedAt) ti.servedAt = oi?.servedAt || nowIso;
        if (wantServed && !ti.servedBy && oi?.servedBy) ti.servedBy = oi.servedBy;
        itemsChanged = true;
      }
      if (oi && itemStatusOf(oi) !== target) {
        oi.status = target;
        oi.itemStatus = target;
        if (wantCancelled) oi.cancelled = true;
        if (wantServed && !oi.servedAt) oi.servedAt = ti.servedAt || nowIso;
        if (wantServed && !oi.servedBy && ti.servedBy) oi.servedBy = ti.servedBy;
        orderItemChanged = true;
      }
    }

    const active = baseItems.filter((it) => !isCancelledItem(it));
    // The ticket row is authoritative for non-terminal status (embedded copies
    // often lag behind KDS/BDS), while line states can force terminal states.
    let nextStatus = rowStatus || tkStatus || "QUEUED";
    if (forcedServed || (active.length > 0 && active.every(isServedItem))) nextStatus = "SERVED";
    else if (active.length === 0 && baseItems.length > 0) nextStatus = "CANCELLED";
    const tkNeedsStatus = Boolean(tk.status) && tkStatus !== nextStatus;
    const changed = itemsChanged || tkNeedsStatus;

    const nextTicket = {
      ...tk,
      id: tk.id || ticketIdOf(tk) || row?.id,
      ticketId: tk.ticketId || ticketIdOf(tk) || row?.id,
      status: nextStatus,
      items: baseItems,
      updatedAt: changed ? nowIso : (tk.updatedAt || rowPayload.updatedAt || nowIso)
    };
    const rowNeedsUpdate = Boolean(row) && (itemsChanged || rowStatus !== nextStatus);
    return { ticket: nextTicket, changed, rowChanged: rowNeedsUpdate, row, orderItemChanged };
  };

  const seen = new Set();
  const nextTickets = tickets.map((tk) => {
    const tid = ticketIdOf(tk);
    if (tid) seen.add(tid);
    const row = tid ? rowMap.get(tid) : null;
    const res = reconcileTicket(tk, row);
    if (res.changed) orderChanged = true;
    if (res.orderItemChanged) orderChanged = true;
    if (row && res.rowChanged) {
      ticketRowUpdates.push({
        id: row.id,
        status: res.ticket.status,
        payload: { ...(row.payload || {}), ...res.ticket, id: row.id, ticketId: row.id, status: res.ticket.status }
      });
    }
    return res.ticket;
  });

  // Ticket rows not embedded on the order still feed captain screens.
  for (const [tid, row] of rowMap) {
    if (seen.has(tid)) continue;
    const rowPayload = (row.payload && typeof row.payload === "object") ? row.payload : {};
    if (!Array.isArray(rowPayload.items) || rowPayload.items.length === 0) continue;
    const res = reconcileTicket({ ...rowPayload, id: rowPayload.id || tid, ticketId: rowPayload.ticketId || tid, status: row.status || rowPayload.status }, row);
    if (res.changed || row.status !== res.ticket.status) {
      if (res.orderItemChanged) orderChanged = true;
      if (res.rowChanged || row.status !== res.ticket.status) {
        ticketRowUpdates.push({
          id: row.id,
          status: res.ticket.status,
          payload: { ...rowPayload, ...res.ticket, id: row.id, ticketId: row.id, status: res.ticket.status }
        });
      }
    }
  }

  return {
    orderChanged,
    payload: { ...payload, items, tickets: nextTickets },
    ticketRowUpdates
  };
}

/**
 * Authoritative ticket state-machine transition service.
 * Used by both POST /api/production/tickets/:id/state and PATCH /api/tickets/:id
 * so role enforcement, transition rules, inventory consumption, and audit events
 * always execute atomically inside the caller's DB transaction.
 */
export async function transitionTicketState(client, {
  tenantId,
  ticketId,
  actor,
  nextStatus,
  lineId = null,
  patchBody = null,
  allowMetadataOnly = false
}) {
  const role = normalizeRoleId(actor.role_id);
  if (allowMetadataOnly && !ALLOWED_PATCH_ROLES.has(role)) {
    throw makeError(403, "FORBIDDEN");
  }

  const found = await client.query(
    "SELECT id,order_id,station,status,payload FROM anchor_local_tickets WHERE id=$1 AND tenant_id=$2 FOR UPDATE",
    [ticketId, tenantId]
  );
  if (!found.rowCount) throw makeError(404, "TICKET_NOT_FOUND");
  const ticket = found.rows[0];
  const prevStatus = String(ticket.status || "QUEUED").toUpperCase();
  const targetStatus = nextStatus ? String(nextStatus).toUpperCase() : prevStatus;

  if (!["QUEUED", "PREPARING", "READY", "SERVED", "CANCELLED"].includes(targetStatus)) {
    throw makeError(400, "INVALID_TICKET_STATE");
  }
  if (!allowMetadataOnly && !["PREPARING", "READY", "SERVED"].includes(targetStatus)) {
    throw makeError(400, "INVALID_TICKET_STATE");
  }

  const isManager = MANAGER_ROLES.has(role);
  const statusChanged = targetStatus !== prevStatus;

  if (statusChanged || !allowMetadataOnly) {
    const permitted = isManager ||
      (ticket.station === "KITCHEN" && role === "role-chef" && ["PREPARING", "READY"].includes(targetStatus)) ||
      (ticket.station === "BAR" && role === "role-bartender" && ["PREPARING", "READY"].includes(targetStatus)) ||
      (targetStatus === "SERVED" && ["role-waiter", "role-chef", "role-bartender"].includes(role));
    if (!permitted) throw makeError(403, "FORBIDDEN");

    const validTransition =
      (prevStatus === "QUEUED" && targetStatus === "PREPARING") ||
      (prevStatus === "PREPARING" && targetStatus === "READY") ||
      (prevStatus === "READY" && targetStatus === "SERVED") ||
      (isManager && targetStatus === "CANCELLED");

    if (prevStatus !== targetStatus && !validTransition) {
      throw makeError(409, "INVALID_STATE_TRANSITION");
    }
  } else if (role === "role-cashier") {
    throw makeError(403, "FORBIDDEN");
  }

  const nowIso = new Date().toISOString();

  if (targetStatus === "SERVED" && lineId) {
    const tPayload = ticket.payload || {};
    const tItems = Array.isArray(tPayload.items) ? tPayload.items : [];
    let matched = false;
    const updatedTItems = tItems.map((ti) => {
      if (String(ti.id || ti.lineItemId) === String(lineId)) {
        matched = true;
        return { ...ti, status: "SERVED", itemStatus: "SERVED", servedAt: nowIso, servedBy: actor.staff_id };
      }
      return ti;
    });
    if (!matched) throw makeError(404, "TICKET_LINE_NOT_FOUND");

    const allServed = updatedTItems
      .filter((ti) => ti.status !== "CANCELLED" && !ti.cancelled)
      .every((ti) => String(ti.status || ti.itemStatus || "").toUpperCase() === "SERVED");
    const nextTicketStatus = allServed ? "SERVED" : ticket.status;
    const nextTPayload = { ...tPayload, items: updatedTItems, status: nextTicketStatus, updatedAt: nowIso, updatedBy: actor.staff_id };

    await client.query(
      "UPDATE anchor_local_tickets SET status=$1,payload=$2::jsonb,updated_at=NOW() WHERE id=$3 AND tenant_id=$4",
      [nextTicketStatus, JSON.stringify(nextTPayload), ticket.id, tenantId]
    );

    const ordRes = await client.query(
      "SELECT id,payload FROM anchor_local_orders WHERE id=$1 AND tenant_id=$2 FOR UPDATE",
      [ticket.order_id, tenantId]
    );
    if (ordRes.rowCount) {
      const oPayload = ordRes.rows[0].payload || {};
      const oItems = (Array.isArray(oPayload.items) ? oPayload.items : []).map((oi) =>
        String(oi.id || oi.lineItemId) === String(lineId)
          ? { ...oi, status: "SERVED", itemStatus: "SERVED", servedAt: nowIso, servedBy: actor.staff_id }
          : oi
      );
      // Mirror the line serve into the embedded ticket so station displays drop it.
      const oTickets = patchEmbeddedOrderTickets(oPayload, ticket.id, (tk) => {
        const tkItems = Array.isArray(tk.items)
          ? tk.items.map((ti) =>
              String(ti?.id || ti?.lineItemId || "") === String(lineId)
                ? { ...ti, status: "SERVED", itemStatus: "SERVED", servedAt: nowIso, servedBy: actor.staff_id }
                : ti
            )
          : tk.items;
        return { ...tk, status: nextTicketStatus, items: tkItems, updatedAt: nowIso, updatedBy: actor.staff_id };
      });
      await client.query(
        "UPDATE anchor_local_orders SET payload=$1::jsonb,updated_at=NOW() WHERE id=$2 AND tenant_id=$3",
        [JSON.stringify({
          ...oPayload,
          items: oItems,
          ...(oTickets ? { tickets: oTickets } : {}),
          updatedAt: nowIso
        }), ordRes.rows[0].id, tenantId]
      );
    }

    await client.query(
      "INSERT INTO anchor_audit_events(tenant_id,actor_id,action,entity_type,entity_id,details) VALUES($1,$2,'LINE_SERVED','order_line',$3,$4::jsonb)",
      [tenantId, actor.staff_id, String(lineId), JSON.stringify({ ticketId: ticket.id, station: ticket.station, allServed })]
    );
    return { id: ticket.id, orderId: ticket.order_id, station: ticket.station, status: nextTicketStatus, payload: nextTPayload };
  }

  if (statusChanged || (allowMetadataOnly && patchBody)) {
    const basePayload = ticket.payload && typeof ticket.payload === "object" ? ticket.payload : {};
    let nextTPayload = allowMetadataOnly && patchBody
      ? { ...basePayload, ...patchBody, id: ticket.id, ticketId: ticket.id, status: targetStatus, updatedAt: nowIso, updatedBy: actor.staff_id }
      : { ...basePayload, status: targetStatus, updatedAt: nowIso, updatedBy: actor.staff_id };

    if (statusChanged && targetStatus === "SERVED") {
      const tItems = (Array.isArray(nextTPayload.items) ? nextTPayload.items : []).map((ti) =>
        (ti.status === "CANCELLED" || ti.cancelled)
          ? ti
          : { ...ti, status: "SERVED", itemStatus: "SERVED", servedAt: nowIso, servedBy: actor.staff_id }
      );
      nextTPayload = { ...nextTPayload, items: tItems };
    }

    // Keep the parent order's items and embedded ticket copies in sync with the
    // ticket row (station displays read embedded order tickets).
    const ordRes = await client.query(
      "SELECT id,payload FROM anchor_local_orders WHERE id=$1 AND tenant_id=$2 FOR UPDATE",
      [ticket.order_id, tenantId]
    );
    if (ordRes.rowCount) {
      const oPayload = ordRes.rows[0].payload || {};
      const oItems = Array.isArray(oPayload.items) ? oPayload.items : [];
      const embedItems = (statusChanged && targetStatus === "SERVED") || Array.isArray(patchBody?.items)
        ? (Array.isArray(nextTPayload.items) ? nextTPayload.items : null)
        : null;
      const servedIds = new Set(
        embedItems
          ? embedItems.filter((ti) => ti.status !== "CANCELLED" && !ti.cancelled).map((ti) => String(ti.id || ti.lineItemId || ""))
          : []
      );
      const nextOItems = (statusChanged && targetStatus === "SERVED")
        ? oItems.map((oi) =>
            servedIds.has(String(oi.id || oi.lineItemId || ""))
              ? { ...oi, status: "SERVED", itemStatus: "SERVED", servedAt: nowIso, servedBy: actor.staff_id }
              : oi
          )
        : oItems;
      const oTickets = patchEmbeddedOrderTickets(oPayload, ticket.id, (tk) => ({
        ...tk,
        status: targetStatus,
        ...(embedItems ? { items: embedItems } : {}),
        updatedAt: nowIso,
        updatedBy: actor.staff_id
      }));
      await client.query(
        "UPDATE anchor_local_orders SET payload=$1::jsonb,updated_at=NOW() WHERE id=$2 AND tenant_id=$3",
        [JSON.stringify({
          ...oPayload,
          items: nextOItems,
          ...(oTickets ? { tickets: oTickets } : {}),
          updatedAt: nowIso
        }), ordRes.rows[0].id, tenantId]
      );
    }

    await client.query(
      "UPDATE anchor_local_tickets SET status=$1,payload=$2::jsonb,updated_at=NOW() WHERE id=$3 AND tenant_id=$4",
      [targetStatus, JSON.stringify(nextTPayload), ticket.id, tenantId]
    );

    if (statusChanged) {
      await client.query(
        "INSERT INTO anchor_audit_events(tenant_id,actor_id,action,entity_type,entity_id,details) VALUES($1,$2,$3,'production_ticket',$4,$5::jsonb)",
        [tenantId, actor.staff_id, `TICKET_${targetStatus}`, ticket.id, JSON.stringify({ station: ticket.station, fromStatus: prevStatus, toStatus: targetStatus })]
      );
    }

    let consumption = null;
    if (statusChanged && targetStatus === "READY") {
      consumption = await consumeInventoryForReadyTicket(client, {
        tenantId,
        ticket: { ...ticket, status: targetStatus, payload: nextTPayload },
        actorId: actor.staff_id
      });
    } else if (statusChanged && targetStatus === "CANCELLED") {
      const ticketLineIds = Array.isArray(nextTPayload.items)
        ? nextTPayload.items.map((ti) => String(ti.id || ti.lineItemId || "")).filter(Boolean)
        : null;
      const reversals = await reverseInventoryForCancelledOrderOrTicket(client, {
        tenantId,
        orderId: ticket.order_id,
        lineIds: ticketLineIds,
        actorId: actor.staff_id,
        reason: patchBody?.reason || "TICKET_CANCELLED"
      });
      consumption = { reversals };
    }

    return { id: ticket.id, orderId: ticket.order_id, station: ticket.station, status: targetStatus, payload: nextTPayload, consumption };
  }

  return { id: ticket.id, orderId: ticket.order_id, station: ticket.station, status: ticket.status, payload: ticket.payload };
}
