# Desktop printer test lab

This lab lets us validate network ESC/POS output without physical printers. It is deliberately separate from the shared web/PWA application.

## 1. Start the virtual printers

Use Node.js 22 LTS (Node 18.18+ is supported by the simulator).

```powershell
git clone https://github.com/tejapunna/Thermal-Simulator.git
cd Thermal-Simulator
npm install
npm run dev
```

Leave this terminal running. Open **http://localhost:7788** in a browser. The simulator exposes three virtual 80 mm printers:

| Anchor station | Host | TCP port |
|---|---|---:|
| Counter | 127.0.0.1 | 9100 |
| Kitchen | 127.0.0.1 | 9101 |
| Bar | 127.0.0.1 | 9102 |

Keep the simulator bound to localhost/trusted network only. It has no authentication and its receipt history is in-memory/browser-side; do not expose it to the public internet or send real customer data.

## 2. Smoke-test the virtual printer endpoints

From the Anchor repository root, run:

```powershell
node scripts/desktop-printer-smoke.cjs
```

Optional custom host:

```powershell
$env:ANCHOR_PRINTER_HOST = "127.0.0.1"
node scripts/desktop-printer-smoke.cjs
```

The script submits clearly labelled TEST ONLY counter, kitchen and bar tickets. It does not read or write Anchor orders, customer data, or production records. Each successful connection is reported as PASS; a missing listener or refused connection is reported as FAIL. Inspect each paper preview in the simulator.

Custom ports can be set with `ANCHOR_COUNTER_PORT`, `ANCHOR_KITCHEN_PORT`, and `ANCHOR_BAR_PORT`.

## 3. What this currently proves

- The three simulator TCP endpoints are reachable.
- ESC/POS initialization, text, alignment, feed and cut commands reach the simulator.
- Counter, Kitchen and Bar output can be visually inspected independently.

## 4. What this does not prove yet

The current Electron bridge discovers Windows spooler printers and prints the current rendered page. It does **not** yet send Anchor order tickets to network ESC/POS printers, route order items to stations, or persist/retry print jobs. The smoke-test script tests the virtual printers themselves, not the live Anchor order pipeline.

The next implementation slice is to add a main-process-only TCP ESC/POS transport behind the existing narrow preload boundary, then connect station configuration and order routing to that transport. Keep the Windows spooler path available for USB/shared Windows printers. Physical printer, paper-out and real LAN tests remain necessary before production use.

## 5. Useful checks

- If the simulator says a port is already in use, stop the other process or configure alternate ports and matching Anchor environment variables.
- If the script reports connection refused, confirm the simulator terminal shows Counter/Kitchen/Bar listeners.
- If no paper appears, keep the simulator browser tab open while sending.
- Save receipt PNG snapshots from the simulator for layout review.
