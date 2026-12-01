#!/usr/bin/env node
'use strict';

// Sends clearly labelled ESC/POS smoke-test tickets to virtual network printers.
// This utility does not connect to or mutate Anchor production data.
const net = require('node:net');

const host = process.env.ANCHOR_PRINTER_HOST || process.argv[2] || '127.0.0.1';
const targets = [
  { name: 'Counter', port: Number(process.env.ANCHOR_COUNTER_PORT || 9100), ticket: [
    'ANCHOR RESTAURANTOS', 'COUNTER RECEIPT', 'TEST ONLY - NOT A SALE',
    '--------------------------------', 'Table: T-04', 'Order: TEST-C-001',
    '2 x Masala Soda             360', '1 x Water                    60',
    '--------------------------------', 'TOTAL                       420', 'Payment: TEST',
    'Printer path: Network ESC/POS'
  ] },
  { name: 'Kitchen', port: Number(process.env.ANCHOR_KITCHEN_PORT || 9101), ticket: [
    'ANCHOR - KITCHEN', '*** KOT TEST ONLY ***', 'Order: TEST-K-001', 'Table: T-04',
    '--------------------------------', '2 x Paneer Tikka', '   - Medium spice',
    '   - No onion', '1 x Garlic Naan', '--------------------------------',
    'Send time: ' + new Date().toISOString()
  ] },
  { name: 'Bar', port: Number(process.env.ANCHOR_BAR_PORT || 9102), ticket: [
    'ANCHOR - BAR', '*** BOT TEST ONLY ***', 'Order: TEST-B-001', 'Table: T-04',
    '--------------------------------', '2 x Old Fashioned', '1 x Virgin Mojito',
    '--------------------------------', 'Send time: ' + new Date().toISOString()
  ] }
];

function escpos(lines) {
  return Buffer.concat([
    Buffer.from([0x1b, 0x40, 0x1b, 0x61, 0x01]),
    Buffer.from(lines[0] + '\\n', 'utf8'),
    Buffer.from([0x1b, 0x61, 0x00]),
    ...lines.slice(1).map(line => Buffer.from(line + '\\n', 'utf8')),
    Buffer.from('\\n\\n', 'ascii'),
    Buffer.from([0x1d, 0x56, 0x00])
  ]);
}

function send(target) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port: target.port });
    let settled = false;
    const timeout = setTimeout(() => socket.destroy(new Error('Connection timed out')), 5000);
    socket.once('connect', () => socket.end(escpos(target.ticket)));
    socket.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(new Error(target.name + ' ' + host + ':' + target.port + ' - ' + error.message));
    });
    socket.once('close', hadError => {
      clearTimeout(timeout);
      if (settled) return;
      settled = true;
      if (hadError) reject(new Error(target.name + ' connection closed with an error'));
      else {
        console.log('PASS  ' + target.name + '  ' + host + ':' + target.port);
        resolve();
      }
    });
  });
}

(async () => {
  let failed = false;
  for (const target of targets) {
    try { await send(target); }
    catch (error) { failed = true; console.error('FAIL  ' + error.message); }
  }
  if (failed) process.exitCode = 1;
  else console.log('All virtual printer tickets submitted. Inspect the simulator preview for layout.');
})();
