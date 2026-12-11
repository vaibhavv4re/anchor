# Anchor LAN — Operations, Deployment & Intranet Guide

> **Living Document**: Update this guide whenever startup scripts, `.env` flags, backup procedures, intranet binding, or silent printer routing change.

---

## 1. Deploying to the Restaurant Windows PC

### Prerequisites
- Windows 10 / 11 (64-bit)
- **Node.js 20+** (`node -v` to verify)
- Wired Ethernet connection recommended for the server PC

### Step-by-Step First-Time Setup
1. **Copy / Clone the repository** on `anchor-lan` to the target PC (for example, `D:\Anchor`).
2. **Install LAN server dependencies:**
   ```powershell
   npm install --prefix server
   ```
3. **Bootstrap bundled PostgreSQL 16.8 + database:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File server\ops\bootstrap-postgres.ps1
   ```
   - For **completely offline** installation, place `postgresql-16.8-1-windows-x64-binaries.zip` in `C:\ProgramData\AnchorLAN\` before running the script; it will skip downloading.
   - This creates:
     - `C:\ProgramData\AnchorLAN\pgsql\` — PostgreSQL 16.8 binaries
     - `C:\ProgramData\AnchorLAN\pgdata\` — Database cluster (outside the app directory so app updates preserve all data)
     - `C:\ProgramData\AnchorLAN\backups\` — `pg_dump` backups + `.sha256` checksums
     - `C:\ProgramData\AnchorLAN\logs\postgres.log` — PostgreSQL server log
     - `C:\ProgramData\AnchorLAN\config\server.env` and `server\.env` — `PORT=4100`, `HOST=127.0.0.1`, `DATABASE_URL=...`
4. **Initial Production Data Import (one-time when connected to internet):**
   ```powershell
   $env:SUPABASE_ADMIN_PIN='333333'
   node --env-file=server/.env scratch/migrate_supabase_to_local_pg.mjs --apply
   ```
   *(After this import, disconnect internet if desired — Anchor LAN runs 100% locally against PostgreSQL.)*

---

## 2. Starting, Stopping, and Restarting

### PostgreSQL 16.8 (`127.0.0.1:5432`)
- **Check status:**
  ```powershell
  C:\ProgramData\AnchorLAN\pgsql\bin\pg_ctl.exe -D C:\ProgramData\AnchorLAN\pgdata status
  ```
- **Start PostgreSQL:**
  ```powershell
  C:\ProgramData\AnchorLAN\pgsql\bin\pg_ctl.exe -D C:\ProgramData\AnchorLAN\pgdata -l C:\ProgramData\AnchorLAN\logs\postgres.log -o "-p 5432" start
  ```
- **Stop PostgreSQL cleanly:**
  ```powershell
  C:\ProgramData\AnchorLAN\pgsql\bin\pg_ctl.exe -D C:\ProgramData\AnchorLAN\pgdata stop -m fast
  ```
- **Restart PostgreSQL:**
  ```powershell
  C:\ProgramData\AnchorLAN\pgsql\bin\pg_ctl.exe -D C:\ProgramData\AnchorLAN\pgdata restart
  ```

### Anchor LAN API & App Server (`4100`)
- **Start:** (ensure PostgreSQL is running first)
  ```powershell
  npm start --prefix server
  ```
  *(Runs `node --env-file-if-exists=.env src/server.mjs` and automatically applies any pending SQL migrations in `server/src/migrations/`.)*
- **Stop:** Press `Ctrl + C` in the terminal running `npm start --prefix server` (sends `SIGINT` for graceful shutdown).
- **Restart:** Stop with `Ctrl + C`, then run `npm start --prefix server` again.
- **Health Checks:**
  - `http://127.0.0.1:4100/health/live` — API process alive
  - `http://127.0.0.1:4100/health/ready` — API + PostgreSQL ready

### Daily Backups
Run anytime (safe while the server is running):
```powershell
powershell -ExecutionPolicy Bypass -File server\ops\backup-postgres.ps1
```
Creates a compressed `.dump` + `.sha256` file in `C:\ProgramData\AnchorLAN\backups\` and retains 14 days by default.

---

## 3. Accessing the Local PostgreSQL Database

- **Security rule:** PostgreSQL is bound strictly to `127.0.0.1:5432` on the server PC. Never expose port `5432` to the LAN; all tablets and other PCs talk only to the authenticated HTTP API (`:4100`).
- **Connection string:** Stored in `server/.env` (`DATABASE_URL=postgres://anchor_app:<password>@127.0.0.1:5432/anchor_lan`).
- **Open an interactive SQL shell (`psql`) on the server PC:**
  ```powershell
  C:\ProgramData\AnchorLAN\pgsql\bin\psql.exe -h 127.0.0.1 -p 5432 -U anchor_app -d anchor_lan
  ```
  *(Enter the `anchor_app` password from `server/.env` when prompted, or set `$env:PGPASSWORD` temporarily in PowerShell.)*
- **Useful quick queries:**
  - `\dt` — List all `anchor_local_*` tables
  - `SELECT id, table_code, status, bill_status FROM anchor_local_table_sessions ORDER BY opened_at DESC LIMIT 10;`
  - `SELECT id, order_number, order_status, subtotal FROM anchor_local_orders ORDER BY created_at DESC LIMIT 10;`

---

## 4. Exposing Anchor LAN to Other Networked PCs & Tablets (Intranet)

By default, `server/.env` binds to `HOST=127.0.0.1` (this PC only) and [config.mjs](file:///d:/Projects/Anchor/server/src/config.mjs) blocks non-loopback binding unless explicitly allowed.

1. **Assign a static LAN IP** (or router DHCP reservation) to the server Windows PC, e.g. `192.168.1.50`.
2. **Edit `server/.env`:**
   ```env
   PORT=4100
   HOST=0.0.0.0
   ALLOW_LAN_BIND=true
   DATABASE_URL=postgres://anchor_app:<existing-password>@127.0.0.1:5432/anchor_lan
   ```
3. **Allow TCP port `4100` in Windows Defender Firewall** (Private network profile only — run in Administrator PowerShell):
   ```powershell
   New-NetFirewallRule -DisplayName "Anchor LAN API (TCP 4100)" -Direction Inbound -Protocol TCP -LocalPort 4100 -Action Allow -Profile Private
   ```
4. **Restart the Anchor LAN server:**
   ```powershell
   npm start --prefix server
   ```
5. **Connect client devices on the same Wi-Fi/LAN:**
   - Open `http://<SERVER-LAN-IP>:4100/app` (e.g. `http://192.168.1.50:4100/app`) on Captain tablets, Kitchen KDS, Bar BDS, and Cashier PCs.
   - Each device gets its own local login session and live SSE stream (`/api/events/stream`) with **zero internet** and **zero Supabase traffic**.
   - **Testing multiple roles on the same PC:** Use separate browser profiles (e.g., Chrome + Incognito or Chrome + Edge) so tabs don't overwrite each other's `localStorage` login token.

---

## 5. Networked Printers & Silent KOT / BOT Printing

### How Silent USB Thermal Printing Works
Anchor LAN includes a **central durable print queue** (`anchor_local_print_jobs`) + **printer configuration** (`anchor_local_printers`) + a **Windows USB Print Agent** ([print-agent.ps1](file:///d:/Projects/Anchor/server/agent/print-agent.ps1)):

1. **When Waiter confirms an order (`POST /api/orders`):**
   - The server atomically formats **80mm (or 58mm) ESC/POS** KOT/BOT bytes and queues print jobs in PostgreSQL for each matching enabled printer (`KITCHEN` → KOT, `BAR` → BOT).
2. **On each Windows PC with a USB thermal printer (Kitchen PC, Bar PC):**
   - Run the lightweight PowerShell print agent:
     ```powershell
     powershell -ExecutionPolicy Bypass -File server\agent\print-agent.ps1 -ServerUrl "http://<SERVER-LAN-IP>:4100" -Pin "<STAFF-PIN>" -AgentId "KITCHEN-PC"
     ```
   - On startup, it prints the exact Windows printer names installed on that PC (e.g. `TVS_RP3200_KOT`), polls `/api/print-jobs/pending?agentId=KITCHEN-PC`, sends raw ESC/POS bytes silently to the Windows spooler (`winspool.drv`, zero browser dialog), and marks each job `PRINTED` or `FAILED`.
3. **Configuring Printers in the Browser:**
   - Sign in as Manager/Admin/Owner at `http://<SERVER-LAN-IP>:4100/lan` and open the **Printers** tab.
   - Add each printer (`Kitchen 80mm KOT`, Station `KITCHEN`, Transport `USB / Windows Printer`, Target `<Exact Windows Printer Name>`, Agent ID `KITCHEN-PC`, Width `80mm`).
   - Click **Test Print** to verify the slip prints immediately on that PC's thermal printer.

*(Note: Direct browser printing via [standardPrint.js](file:///d:/Projects/Anchor/restaurantos/frontend/shared/printing/standardPrint.js) and [TaxInvoicePrintModal.js](file:///d:/Projects/Anchor/restaurantos/frontend/capabilities/billing/ui/TaxInvoicePrintModal.js) remains available for Cashier invoices.)*

---

## 6. Preparing for Go-Live (Clearing Test Transactions)

While testing, all orders, KOT/BOT tickets, table sessions, bills, invoices, payments, cash registers, and print jobs are stored in PostgreSQL operational tables. When you are ready to go live with a clean slate (keeping all master/configuration data intact — staff, PINs, menu, tables, tax config, inventory, recipes, and printers):

1. **Take a safety backup first:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File server\ops\backup-postgres.ps1
   ```
2. **Preview what will be cleared vs preserved (dry-run, read-only):**
   ```powershell
   node --env-file=server/.env server/ops/reset-test-transactions.mjs
   ```
3. **Execute the reset when ready:**
   ```powershell
   node --env-file=server/.env server/ops/reset-test-transactions.mjs --confirm
   ```
   *(Also clear browser site data / `localStorage` once on client devices if any old test state is cached, then restart `npm start --prefix server`.)*

---

## 7. Document History
- **2026-12-11**: Added Section 6 Go-Live test transaction cleanup procedure (`server/ops/reset-test-transactions.mjs`).
- **2026-12-10**: Added Section 5 silent USB thermal printing setup (`008_printing_and_routing.sql`, `print-agent.ps1`, `/lan` Printers tab).
- **2026-12-10**: Initial operations guide created for `anchor-lan` (PostgreSQL 16.8 portable setup, start/stop/restart, `psql` access, LAN binding on port `4100`, and current vs planned silent printer status).
