#!/usr/bin/env node
'use strict';

// Sends realistic ESC/POS smoke-test tickets to the local Thermal Simulator
// (or any trusted network ESC/POS printer). This is a test utility only;
// it does not connect to or mutate Anchor production data.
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
  const chunks = [Buffer.from([0x1b, 0x40])]; // Initialize
  chunks.push(Buffer.from([0x1b, 0x61, 0x01])); // Center
  chunks.push(Buffer.from(lines[0] + '\n', 'utf8'));
  chunks.push(Buffer.from([0x1b, 0x61, 0x00])); // Left
  for (const line of lines.slice(1)) chunks.push(Buffer.from(line + '\n', 'utf8'));
  chunks.push(Buffer.from('\n\n', 'ascii'));
  chunks.push(Buffer.from([0x1d, 0x56, 0x00])); // Full cut
  return Buffer.concat(chunks);
}

function send(target) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port: target.port });
    const timeout = setTimeout(() => socket.destroy(new Error('Connection timed out')), 5000);
    socket.once('connect', () => {
      socket.end(escpos(target.ticket));
    });
    socket.once('close', () => {
      clearTimeout(timeout);
      console.log('PASS  ' + target.name + '  ' + host + ':' + target.port);
      resolve();
    });
    socket.once('error', (error) => {
      clearTimeout(timeout);
      reject(new Error(target.name + ' ' + host + ':' + target.port + ' - ' + error.message));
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
  else console.log('All virtual printer smoke tests submitted. Inspect the simulator preview for ticket layout.');
})();
