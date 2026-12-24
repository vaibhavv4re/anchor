import test from 'node:test';
import assert from 'node:assert/strict';

import { transitionTicketState } from '../server/src/services/ticketStateService.mjs';

/**
 * Minimal in-memory stand-in for the pg client: handles only the SQL used by
 * SERVED transitions in transitionTicketState (no inventory RPC paths).
 */
function makeFakeDb({ ticket, order }) {
  const state = { ticket, order, audits: [] };
  const client = {
    async query(sql, params = []) {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (s.startsWith('SELECT id,order_id,station,status,payload FROM anchor_local_tickets')) {
        const hit = state.ticket.id === params[0] && state.ticket.tenant_id === params[1];
        return { rowCount: hit ? 1 : 0, rows: hit ? [state.ticket] : [] };
      }
      if (s.startsWith('UPDATE anchor_local_tickets SET status=$1,payload=$2')) {
        state.ticket.status = params[0];
        state.ticket.payload = JSON.parse(params[1]);
        return { rowCount: 1, rows: [] };
      }
      if (s.startsWith('SELECT id,payload FROM anchor_local_orders')) {
        const hit = state.order.id === params[0] && state.order.tenant_id === params[1];
        return { rowCount: hit ? 1 : 0, rows: hit ? [state.order] : [] };
      }
      if (s.startsWith('UPDATE anchor_local_orders SET payload=$1')) {
        state.order.payload = JSON.parse(params[0]);
        return { rowCount: 1, rows: [] };
      }
      if (s.startsWith('INSERT INTO anchor_audit_events')) {
        state.audits.push(params);
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`UNEXPECTED_SQL: ${s}`);
    }
  };
  return { client, state };
}

const waiter = { role_id: 'role-waiter', staff_id: 'staff-waiter-1' };
const TENANT = 'tenant-test';

function buildFixture() {
  const kitchenItems = [
    { id: 'line-k1', itemCode: 'DISH-1', itemName: 'Paneer Tikka', quantity: 1, unitPrice: 300, status: 'READY', itemStatus: 'READY' },
    { id: 'line-k2', itemCode: 'DISH-2', itemName: 'Garlic Naan', quantity: 2, unitPrice: 50, status: 'READY', itemStatus: 'READY' }
  ];
  const barItems = [
    { id: 'line-b1', itemCode: 'BAR-1', itemName: 'Craft Beer', quantity: 2, unitPrice: 360, status: 'READY', itemStatus: 'READY' }
  ];

  const ticket = {
    id: 'tkt-kitchen',
    tenant_id: TENANT,
    order_id: 'ord-1',
    station: 'KITCHEN',
    status: 'READY',
    payload: {
      id: 'tkt-kitchen', ticketId: 'tkt-kitchen', orderId: 'ord-1', orderNumber: 'ORD-1',
      sessionId: 'sess-1', tableCode: 'T1', station: 'KITCHEN', destination: 'KITCHEN',
      items: kitchenItems, status: 'READY'
    }
  };

  const order = {
    id: 'ord-1',
    tenant_id: TENANT,
    payload: {
      id: 'ord-1', orderNumber: 'ORD-1', sessionId: 'sess-1', tableCode: 'T1',
      items: [...kitchenItems, ...barItems],
      subtotal: 470,
      status: 'CONFIRMED',
      tickets: [
        { ...ticket.payload, items: kitchenItems.map((i) => ({ ...i })) },
        {
          id: 'tkt-bar', ticketId: 'tkt-bar', orderId: 'ord-1', orderNumber: 'ORD-1',
          sessionId: 'sess-1', tableCode: 'T1', station: 'BAR', destination: 'BAR',
          items: barItems.map((i) => ({ ...i })), status: 'READY'
        }
      ]
    }
  };

  return { ticket, order };
}

test('serving a single line mirrors SERVED onto the embedded order ticket; ticket stays READY until all lines are served', async () => {
  const { ticket, order } = buildFixture();
  const { client, state } = makeFakeDb({ ticket, order });

  const first = await transitionTicketState(client, {
    tenantId: TENANT, ticketId: 'tkt-kitchen', actor: waiter, nextStatus: 'SERVED', lineId: 'line-k1'
  });
  assert.equal(first.status, 'READY');
  assert.equal(state.ticket.status, 'READY');
  assert.equal(state.ticket.payload.items.find((i) => i.id === 'line-k1').itemStatus, 'SERVED');

  const embedded = state.order.payload.tickets.find((t) => t.id === 'tkt-kitchen');
  assert.equal(embedded.status, 'READY');
  assert.equal(embedded.items.find((i) => i.id === 'line-k1').itemStatus, 'SERVED');
  assert.equal(embedded.items.find((i) => i.id === 'line-k2').itemStatus, 'READY');
  assert.equal(state.order.payload.items.find((i) => i.id === 'line-k1').status, 'SERVED');
  // Unrelated station ticket must stay untouched
  assert.equal(state.order.payload.tickets.find((t) => t.id === 'tkt-bar').status, 'READY');

  const second = await transitionTicketState(client, {
    tenantId: TENANT, ticketId: 'tkt-kitchen', actor: waiter, nextStatus: 'SERVED', lineId: 'line-k2'
  });
  assert.equal(second.status, 'SERVED');
  assert.equal(state.ticket.status, 'SERVED');
  const embeddedAfter = state.order.payload.tickets.find((t) => t.id === 'tkt-kitchen');
  assert.equal(embeddedAfter.status, 'SERVED');
  assert.ok(embeddedAfter.items.every((i) => i.itemStatus === 'SERVED' && i.status === 'SERVED'));
  assert.equal(state.order.payload.tickets.find((t) => t.id === 'tkt-bar').status, 'READY');
});

test('serving the whole ticket (Serve All) syncs SERVED into the embedded order ticket so KDS/BDS drop it', async () => {
  const { ticket, order } = buildFixture();
  const { client, state } = makeFakeDb({ ticket, order });

  const result = await transitionTicketState(client, {
    tenantId: TENANT, ticketId: 'tkt-kitchen', actor: waiter, nextStatus: 'SERVED'
  });

  assert.equal(result.status, 'SERVED');
  const embedded = state.order.payload.tickets.find((t) => t.id === 'tkt-kitchen');
  assert.equal(embedded.status, 'SERVED');
  assert.ok(embedded.items.every((i) => i.itemStatus === 'SERVED'));
  assert.ok(state.order.payload.items.filter((i) => ['line-k1', 'line-k2'].includes(i.id)).every((i) => i.status === 'SERVED'));
  assert.equal(state.order.payload.tickets.find((t) => t.id === 'tkt-bar').status, 'READY');
});
