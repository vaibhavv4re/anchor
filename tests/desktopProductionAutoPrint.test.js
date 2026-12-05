import test from 'node:test';
import assert from 'node:assert/strict';
import { isEligibleDesktopProductionTicket } from '../restaurantos/frontend/shared/printing/desktopProductionAutoPrint.js';

test('KDS auto-print accepts a newly created KOT only', () => {
  const openedAt = Date.now();
  assert.equal(isEligibleDesktopProductionTicket({
    id: 'KOT-1', ticketType: 'KOT', orderNumber: '101',
    createdAt: new Date(openedAt).toISOString(), status: 'QUEUED'
  }, 'kitchen', openedAt), true);
});

test('Bar auto-print accepts a newly created BOT and rejects a KOT', () => {
  const openedAt = Date.now();
  const base = { id: 'BOT-1', orderNumber: '102', createdAt: new Date(openedAt).toISOString(), status: 'QUEUED' };
  assert.equal(isEligibleDesktopProductionTicket({ ...base, ticketType: 'BOT' }, 'bar', openedAt), true);
  assert.equal(isEligibleDesktopProductionTicket({ ...base, ticketType: 'KOT' }, 'bar', openedAt), false);
});

test('auto-print ignores tickets already on the board before the station workspace opened', () => {
  const openedAt = Date.now();
  assert.equal(isEligibleDesktopProductionTicket({
    id: 'KOT-OLD', ticketType: 'KOT', orderNumber: '100',
    createdAt: new Date(openedAt - 30000).toISOString(), status: 'QUEUED'
  }, 'kitchen', openedAt), false);
});

test('auto-print ignores cancelled, unidentified and timestamp-less tickets', () => {
  const openedAt = Date.now();
  const base = { id: 'KOT-2', ticketType: 'KOT', orderNumber: '103', createdAt: new Date(openedAt).toISOString() };
  assert.equal(isEligibleDesktopProductionTicket({ ...base, status: 'CANCELLED' }, 'kitchen', openedAt), false);
  assert.equal(isEligibleDesktopProductionTicket({ ...base, id: undefined }, 'kitchen', openedAt), false);
  assert.equal(isEligibleDesktopProductionTicket({ ...base, createdAt: undefined }, 'kitchen', openedAt), false);
});
