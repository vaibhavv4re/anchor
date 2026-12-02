import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProductionTicketHtml, escapePrintText } from '../restaurantos/frontend/shared/printing/standardPrint.js';

test('escapePrintText encodes HTML-sensitive characters', () => {
  assert.equal(escapePrintText(`A&B <C> "D" 'E'`), 'A&amp;B &lt;C&gt; &quot;D&quot; &#39;E&#39;');
});

test('buildProductionTicketHtml renders a KOT without changing source ticket data', () => {
  const ticket = {
    id: 'KOT-1',
    orderNumber: '104',
    tableCode: 'T5',
    createdAt: '2026-12-02T10:00:00Z',
    status: 'QUEUED',
    items: [{ name: 'Pasta', quantity: 2, notes: 'No chilli' }]
  };
  const before = JSON.stringify(ticket);
  const html = buildProductionTicketHtml(ticket, 'KOT');
  assert.match(html, /Kitchen Order Ticket/);
  assert.match(html, /KOT-1/);
  assert.match(html, /2 ×/);
  assert.match(html, /No chilli/);
  assert.equal(JSON.stringify(ticket), before);
});

test('buildProductionTicketHtml renders BOT and escapes untrusted item text', () => {
  const html = buildProductionTicketHtml({
    ticketId: 'BOT-2',
    items: [{ itemName: '<script>alert(1)</script>', qty: 1 }]
  }, 'BOT');
  assert.match(html, /Bar Order Ticket/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
});

test('buildProductionTicketHtml rejects unsupported ticket types', () => {
  assert.throws(() => buildProductionTicketHtml({ items: [] }, 'INVOICE'), /KOT or BOT/);
});
