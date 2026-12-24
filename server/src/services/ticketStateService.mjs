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
