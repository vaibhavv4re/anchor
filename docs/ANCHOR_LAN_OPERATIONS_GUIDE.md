# Anchor LAN — Setup, Operations & Intranet Guide

> **Living Document**: Update this guide whenever startup scripts, `.env` flags, TLS setup, backup procedures, intranet binding, or silent printer routing change.

---

## 0. Client URLs at a Glance
| Purpose | URL | Who Uses It |
|---|---|---|
| Full Desktop Workspace (KDS, BDS, Cashier, Manager, Admin, Owner) | `http(s)://<SERVER-IP>:4100/app` | All desktop roles |
| Captain Tablet PWA (10" Android touch-first) | `http(s)://<SERVER-IP>:4100/captain` | **Waiter (`role-waiter`) only** |
| Printer & Print Queue Admin UI (auto-discovery + Test Print) | `http(s)://<SERVER-IP>:4100/printers` | Manager / Admin / Owner |
| LAN Dev Console | `http(s)://<SERVER-IP>:4100/lan` | Diagnostics / fallback |
| Health Checks | `/health/live` · `/health/ready` | Monitoring |

---

## 1. Chronological First-Time Setup Guide

Follow Steps **1 → 9** in exact order. Do not skip the **✅ Verify** checkpoints.

### Step 1 — Server PC Prerequisites & Dependencies
- Windows 10 / 11 (64-bit), wired Ethernet recommended.
- Copy / clone the repository on branch `anchor-lan` (e.g., `D:\Anchor`).
- Install dependencies:
  ```powershell
  npm install --prefix server
  ```
- **✅ Verify:**
  - `node -v` prints **v22.21.1 or a later 22.x patch**.
  - `npm install --prefix server` completes with exit code `0`.

### Step 2 — Bootstrap Local PostgreSQL 16.8 & Database
```powershell
# Recommended on deployment day (prompts securely for postgres admin password):
powershell -ExecutionPolicy Bypass -File server\ops\bootstrap-postgres.ps1 -PromptSuperuserPassword

# Or unattended (generates a strong postgres password and stores DPAPI-protected copy):
powershell -ExecutionPolicy Bypass -File server\ops\bootstrap-postgres.ps1
```
- **Deployment-day DB password:** Passing `-PromptSuperuserPassword` (or `-SuperuserPassword` / `ANCHOR_PG_SUPERUSER_PASSWORD`) sets a known break-glass `postgres` admin password for `pg_restore` and staging verification. It is stored encrypted with machine-scoped DPAPI (`LocalMachine`) in `C:\ProgramData\AnchorLAN\config\pg_superuser.dpapi` with strict `SYSTEM` + `Administrators` ACLs (so any authorized local Administrator or `SYSTEM` on that host can recover it, while standard users cannot). Runtime `server/.env` still uses the restricted `anchor_app` role (`NOSUPERUSER NOCREATEDB NOCREATEROLE`).
  - **Break-glass recovery (Administrator PowerShell on the Anchor host):**
    ```powershell
    Add-Type -AssemblyName System.Security
    $enc = [Convert]::FromBase64String((Get-Content C:\ProgramData\AnchorLAN\config\pg_superuser.dpapi -Raw))
    $env:PGPASSWORD = [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($enc, $null, 'LocalMachine'))
    ```
- **Offline install tip:** Place `postgresql-16.8-1-windows-x64-binaries.zip` in `C:\ProgramData\AnchorLAN\` before running the script to skip downloading.
- Creates:
  - `C:\ProgramData\AnchorLAN\pgsql\` — PostgreSQL 16.8 binaries
  - `C:\ProgramData\AnchorLAN\pgdata\` — Database cluster (outside app folder; preserved across updates)
  - `C:\ProgramData\AnchorLAN\backups\` — `pg_dump` backups + `.sha256` checksums
  - `C:\ProgramData\AnchorLAN\logs\postgres.log` — PostgreSQL server log
  - `C:\ProgramData\AnchorLAN\config\server.env` and `server\.env` — `PORT=4100`, `HOST=127.0.0.1`, `DATABASE_URL=...`
- **✅ Verify:**
  ```powershell
  C:\ProgramData\AnchorLAN\pgsql\bin\pg_ctl.exe -D C:\ProgramData\AnchorLAN\pgdata status
  ```
  Prints `pg_ctl: server is running`.

### Step 3 — Initial Data Import & Admin Accounts
1. One-time import from Supabase (requires internet during this step only):
   ```powershell
   $env:SUPABASE_ADMIN_PIN='<YOUR_SUPABASE_ADMIN_PIN>'
   node --env-file=server/.env scratch/migrate_supabase_to_local_pg.mjs --apply
   ```
   *(After import, internet can be disconnected — Anchor LAN runs 100% locally against PostgreSQL.)*
2. Verify active staff accounts exist (note: imported Supabase data may not include an active `role-admin` or `role-superadmin`). Create/activate local Admin and Superadmin accounts in `anchor_local_staff` with salted `scrypt$` hashes if needed (never hardcode PINs in source files).
- **✅ Verify:**
  ```powershell
  C:\ProgramData\AnchorLAN\pgsql\bin\psql.exe -h 127.0.0.1 -p 5432 -U anchor_app -d anchor_lan -c "SELECT role_id, status, COUNT(*) FROM anchor_local_staff GROUP BY role_id, status ORDER BY role_id;"
  ```
  Confirm active staff (`role-waiter`, `role-cashier`, `role-chef`, `role-bartender`, `role-manager`, `role-owner`, `role-admin` / `role-superadmin`) are listed.

### Step 4 — Configure LAN Binding & Windows Firewall
1. Assign a **static LAN IP** (or router DHCP reservation) to the server PC, e.g. `192.168.1.50`.
2. Edit `server\.env`:
   ```env
   PORT=4100
   HOST=0.0.0.0
   ALLOW_LAN_BIND=true
   DATABASE_URL=postgres://anchor_app:<existing-password>@127.0.0.1:5432/anchor_lan
   ```
3. Run the firewall script from an **Administrator** PowerShell prompt (opens TCP `4100` for **Private** network only — never exposes PostgreSQL `5432`):
   ```powershell
   powershell -ExecutionPolicy Bypass -File server\ops\setup-firewall.ps1
   ```
- **✅ Verify:**
  ```powershell
  Get-NetFirewallRule -DisplayName "Anchor LAN API (TCP 4100)" | Select-Object DisplayName, Enabled, Action, Profile
  ```
  Shows `Enabled: True`, `Action: Allow`, `Profile: Private`.

### Step 5 — Configure Local HTTPS *(Optional, Recommended for Android Tablets)*
Android Chrome restricts **Install App (PWA)** and **Screen Wake Lock** over plain `http://192.168.x.x:4100`. Enable optional TLS so tablets run over `https://`:
1. Install `mkcert` once (requires internet only during setup):
   ```powershell
   winget install FiloSottile.mkcert
   ```
2. Generate the LAN certificate covering `localhost`, `127.0.0.1`, hostname, and all detected LAN IPv4 addresses:
   ```powershell
   powershell -ExecutionPolicy Bypass -File server\ops\setup-local-https.ps1
   ```
3. Add the two printed lines to `server\.env`:
   ```env
   TLS_CERT_PATH=C:\ProgramData\AnchorLAN\tls\anchor-lan.pem
   TLS_KEY_PATH=C:\ProgramData\AnchorLAN\tls\anchor-lan-key.pem
   ```
   *(Both `TLS_CERT_PATH` and `TLS_KEY_PATH` must be set together, or leave both unset for HTTP.)*
4. Copy the printed `rootCA.pem` file to each Android tablet and install it under **Settings → Security → Encryption & credentials → Install a certificate → CA certificate**.
- **✅ Verify:** Both `.pem` files exist under `C:\ProgramData\AnchorLAN\tls\` and Step 6 logs `listening on https://0.0.0.0:4100`.

### Step 6 — Start Anchor LAN Server & Verify Health
Use the helper script (auto-starts PostgreSQL if stopped, then launches the API and applies any pending migrations):
```powershell
powershell -ExecutionPolicy Bypass -File server\ops\start-anchor-lan.ps1
```
- **✅ Verify:**
  - Server console prints:
    `[anchor-lan] listening on http(s)://0.0.0.0:4100`
    `[anchor-lan] mode=local-only; Supabase integration is not loaded`
  - Open `http(s)://127.0.0.1:4100/health/live` → returns `{"status":"ok",...}`.
  - Open `http(s)://127.0.0.1:4100/health/ready` → returns `{"status":"ready","checks":{"postgres":true},"mode":"local-only"}`.

### Step 7 — Install Print Agent & Configure Printers (`/printers`)
> **Order matters for USB printers:** Provision and start the Print Agent on the Windows PC connected to each USB thermal printer **first**, so its printers auto-appear in the `/printers` dropdown. *(LAN printers using `RAW_TCP_9100` need no agent.)* Print agents authenticate with dedicated **DPAPI-protected device credentials**, never a staff PIN.

1. **Provision a device credential in `/printers`:**
   - Open `http(s)://<SERVER-IP>:4100/printers` and sign in with a **Manager, Admin, or Owner PIN**.
   - Register the PC (e.g., `KITCHEN-PC`, `BAR-PC`, `CASHIER-PC`) to generate its one-time `DeviceSecret`.
2. **Store DPAPI credential & register auto-start Scheduled Task on each USB printer PC:**
   ```powershell
   # Prompts securely for the provisioned DeviceSecret and writes DPAPI-encrypted
   # %ProgramData%\AnchorLAN\print-agent\device-cred.json (no secrets on command line)
   powershell -ExecutionPolicy Bypass -File server\ops\install-print-agent-task.ps1 -ServerUrl "http(s)://<SERVER-IP>:4100" -DeviceId "KITCHEN-PC"
   Start-ScheduledTask -TaskName "AnchorPrintAgent"
   ```
   *(Optional manual foreground test after `device-cred.json` is provisioned:)*
   ```powershell
   powershell -ExecutionPolicy Bypass -File server\agent\print-agent.ps1 -ServerUrl "http(s)://<SERVER-IP>:4100" -DeviceId "KITCHEN-PC"
   ```
3. **Map printers in the browser:**
   - Check the **Connected Print Agents** panel at the top of `/printers`: each running PC shows **ONLINE** with its printer count.
   - In **Add Printer**, choose Station (`KITCHEN` / `BAR` / `CASHIER`) and Transport (`Windows USB Spooler` or `LAN Thermal RAW TCP 9100`).
   - Select the PC from **Select Windows PC (Print Agent)** and pick the printer from **Select Available Printer** (auto-fills `Target` and suggests `Printer Name`).
   - Keep **Auto-print KOT/BOT** and **Enabled** checked, then click **Save Printer**.
- **✅ Verify:**
  - Click **Test Print** on each saved printer.
  - A test slip prints silently on the physical 80mm/58mm thermal printer (no browser dialog), and the **Print Job Queue** table updates to **`PRINTED`**.
  - If a job fails, fix the printer cable/spooler and click **Retry** right in the queue.

### Step 8 — Connect Client Devices & End-to-End Test
1. **Desktop PCs (KDS / BDS / Cashier / Manager / Admin / Owner):** open `http(s)://<SERVER-IP>:4100/app`.
2. **Captain Tablets (10" Android):** open `http(s)://<SERVER-IP>:4100/captain` and sign in with a **Waiter (`role-waiter`) PIN**.
   - *(Tip: with Local HTTPS enabled, tap Chrome menu → **Install app** to launch full-screen with Wake Lock.)*
   - *(Testing multiple roles on one PC: use separate browser profiles or Incognito so sessions don't overwrite each other.)*
- **✅ Verify (full restaurant cycle):**
  1. Seat a table on `/captain` → appears live on `/app` Floor without refreshing.
  2. Fire 1 Food + 1 Bar item → KOT prints on Kitchen printer, BOT prints on Bar printer, tickets appear live on KDS & BDS.
  3. Mark items `READY` in KDS/BDS → **Ready Pickup** badge updates live on `/captain`.
  4. Mark a single item **Serve** on `/captain` → only that item becomes `SERVED` (use **Serve All** to mark all ready items).
  5. Test **Swap Table**, **Move Item** (queued), **Cancel Item**, and **Free Empty Table** (when all items cancelled).
  6. Tap **Send Bill to Cashier** → table locks as **`With Cashier`**, bill appears in `/app` Cashier inbox.
  7. Settle bill in Cashier → table turns **`Paid · Clear`** on `/captain` until Captain taps **Clear Table & Mark Available**.

### Step 9 — Go-Live Cleanup (Clear Test Transactions)
Right before opening day, clear test sessions/orders/KOTs/BOTs/invoices/payments/print jobs while preserving **all** master configuration (staff, PINs, menu, tables, tax config, inventory, recipes, and printers):
1. **Take a backup first:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File server\ops\backup-postgres.ps1
   ```
2. **Dry-run preview (read-only):**
   ```powershell
   node --env-file=server/.env server/ops/reset-test-transactions.mjs
   ```
3. **Execute reset:**
   ```powershell
   node --env-file=server/.env server/ops/reset-test-transactions.mjs --confirm
   ```
4. Clear browser site data / `localStorage` once on client devices, then restart `start-anchor-lan.ps1`.
- **✅ Verify:** Floor shows all tables **Available**, Cashier shows `0` bills, and Menu / Staff / Printers remain intact.

---

## 2. Day-to-Day Operations Reference

### PostgreSQL 16.8 (`127.0.0.1:5432`)
- **Status:** `C:\ProgramData\AnchorLAN\pgsql\bin\pg_ctl.exe -D C:\ProgramData\AnchorLAN\pgdata status`
- **Start:** `C:\ProgramData\AnchorLAN\pgsql\bin\pg_ctl.exe -D C:\ProgramData\AnchorLAN\pgdata -l C:\ProgramData\AnchorLAN\logs\postgres.log -o "-p 5432" start`
- **Stop cleanly:** `C:\ProgramData\AnchorLAN\pgsql\bin\pg_ctl.exe -D C:\ProgramData\AnchorLAN\pgdata stop -m fast`
- **Restart:** `C:\ProgramData\AnchorLAN\pgsql\bin\pg_ctl.exe -D C:\ProgramData\AnchorLAN\pgdata restart`

### Anchor LAN API Server (`4100`)
- **Start:** `powershell -ExecutionPolicy Bypass -File server\ops\start-anchor-lan.ps1` (or `npm start --prefix server` if PostgreSQL is already running).
- **Stop:** Press `Ctrl + C` in the server terminal (graceful `SIGINT` shutdown).

### Daily Backups
Safe to run while the server is live (compressed `.dump` + `.sha256` checksum, 14-day retention):
```powershell
# Run from the repository root (D:\Projects\Anchor)
powershell -ExecutionPolicy Bypass -File server\ops\backup-postgres.ps1
```
All backups and checksums are written to:
- `C:\ProgramData\AnchorLAN\backups\anchor_lan-YYYYMMDD-HHMMSS.dump`
- `C:\ProgramData\AnchorLAN\backups\anchor_lan-YYYYMMDD-HHMMSS.dump.sha256`

### Fresh PC Golden Copy (Exact Database Transfer)
A fresh Anchor LAN installation starts with an empty schema (`001`–`017`) and does not pull menu or master data down from Supabase. To transfer all configured menu items, variants, inventory SKUs, recipes, retail products, suppliers, dining areas, tables, tax configurations, printers, and staff accounts onto a new Windows PC:

1. **Current Verified Golden Backup (Source PC):**
   - **Dump file:** `C:\ProgramData\AnchorLAN\backups\anchor_lan-20261216-154117.dump`
   - **Checksum file:** `C:\ProgramData\AnchorLAN\backups\anchor_lan-20261216-154117.dump.sha256`
   - **SHA-256:** `2799B217238DE40DB0C26841DC8CC5C1D5AC1ECF1421D1B5806A4842AA0B2C36`
   - *(To take a fresh snapshot right before deployment, run `powershell -ExecutionPolicy Bypass -File server\ops\backup-postgres.ps1` from `D:\Projects\Anchor`.)*

2. **Copy both files (`.dump` and `.dump.sha256`)** to `C:\ProgramData\AnchorLAN\backups\` on the target Windows PC.

3. **Bootstrap & Restore on the Target PC (run from the repo root, e.g. `D:\Projects\Anchor`, as Administrator):**
   ```powershell
   # 1. Bootstrap PostgreSQL 16 + anchor_app + anchor_lan DB (first-time PC setup)
   powershell -ExecutionPolicy Bypass -File server\ops\bootstrap-postgres.ps1 -PromptSuperuserPassword

   # 2. Restore the Golden Copy (verifies SHA-256 + pg_restore --list, restores DB, checks migrations)
   powershell -ExecutionPolicy Bypass -File server\ops\restore-postgres.ps1 -DumpFile "C:\ProgramData\AnchorLAN\backups\anchor_lan-20261216-154117.dump"
   ```

4. **(Optional) Clear test orders/bills while keeping all master data:**
   ```powershell
   # Dry-run first, then confirm:
   node --env-file=server/.env server/ops/reset-test-transactions.mjs
   node --env-file=server/.env server/ops/reset-test-transactions.mjs --confirm
   ```

5. **Verify health & readiness:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File server\ops\diagnose-anchor-lan.ps1
   ```

### Local Database Shell (`psql`)
PostgreSQL binds strictly to `127.0.0.1:5432` (never exposed to LAN):
```powershell
C:\ProgramData\AnchorLAN\pgsql\bin\psql.exe -h 127.0.0.1 -p 5432 -U anchor_app -d anchor_lan
```
Useful checks:
- `\dt` — list all `anchor_local_*` tables
- `SELECT id, table_code, status, bill_status FROM anchor_local_table_sessions ORDER BY opened_at DESC LIMIT 10;`
- `SELECT id, order_number, order_status, subtotal FROM anchor_local_orders ORDER BY created_at DESC LIMIT 10;`

### Automated Test Suite
```powershell
node --test server/test/*.test.mjs
```

---

## 3. Document History
- **2026-12-18**: Aligned Step 7 Print Agent installation and manual test commands with DPAPI device-credential authentication (`-DeviceId` / `device-cred.json`, removing legacy `-Pin` references).
- **2026-12-16**: Documented **Fresh PC Golden Copy** backup/restore runbook and recorded verified local backup (`C:\ProgramData\AnchorLAN\backups\anchor_lan-20261216-154117.dump`).
- **2026-12-12**: Reorganized into chronological Steps 1–9 with `✅ Verify` checkpoints; added Local HTTPS (`setup-local-https.ps1`, `TLS_CERT_PATH` / `TLS_KEY_PATH`), Firewall (`setup-firewall.ps1`), Startup (`start-anchor-lan.ps1`), Print Agent auto-start task (`install-print-agent-task.ps1` aligned to `-Pin`), `/printers` live agent discovery dropdowns, and `/captain` waiter-only tablet PWA.
- **2026-12-11**: Added Go-Live test transaction cleanup (`server/ops/reset-test-transactions.mjs`).
- **2026-12-10**: Added silent USB thermal printing setup (`008_printing_and_routing.sql`, `print-agent.ps1`).
- **2026-12-10**: Initial operations guide created for `anchor-lan`.
