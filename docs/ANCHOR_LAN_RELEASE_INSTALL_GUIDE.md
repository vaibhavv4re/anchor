# Anchor RestaurantOS LAN — Release & Installation Walkthrough

**Release branch:** `integration/releases-1-6` (keep `anchor-lan` untouched as rollback baseline until deployment-day acceptance passes).

---

## 1. Release Artifacts

Built by [build-lan-release.ps1](file:///d:/Projects/Anchor/scripts/build-lan-release.ps1) into `release/lan/`:

| Artifact | Install On | Purpose |
| :--- | :--- | :--- |
| `AnchorLAN-Server-<ver>.zip` | **Main Host PC** (1 dedicated Windows PC) | Node LAN API, PostgreSQL migrations (`001–018`), PWA UI (`restaurantos/`, `businessos/`), ops scripts |
| `AnchorPrintAgent-<ver>.zip` | **Printer-host PCs** (Kitchen, Bar, Cashier — each PC with a USB/local TVS printer) | Lightweight `print-agent.ps1` + DPAPI scheduled-task installer |
| `SHA256SUMS.txt` | All PCs (verify before extracting) | Tamper/corruption verification |
| `latest-lan.json` | Admin / CI reference | Version, schema version, git SHA, artifact sizes & checksums |

> **What is NEVER inside the zip:** `server/.env`, `server/sync.env`, runtime logs, test files, dev tools, or database data. Persistent state stays under `C:\ProgramData\AnchorLAN\` so upgrades never overwrite operational data.

---

## 2. Which Machine Gets What

| Machine | Role | Installable | Notes |
| :--- | :--- | :--- | :--- |
| **PC 1 — Main Server (Cashier or Back-Office PC)** | Hosts PostgreSQL 16 + Anchor LAN Server (`:4100`) + Backups | `AnchorLAN-Server-<ver>.zip` *(+ `AnchorPrintAgent-<ver>.zip` if Cashier printer is attached here)* | Assign a static/DHCP-reserved IP in the router (e.g. `192.168.1.50`). Install **Node.js 20+ system-wide** (`C:\Program Files\nodejs\node.exe`). |
| **PC 2 — Kitchen PC** | Runs Kitchen printer agent + opens `/app` (KDS) in Chrome/Edge | `AnchorPrintAgent-<ver>.zip` only | No Node.js or PostgreSQL needed. Browser accesses `https://<host>:4100/app` (or HTTP on trusted LAN if HTTPS not yet configured). |
| **PC 3 — Bar PC** | Runs Bar printer agent + opens `/app` (Bar workspace) | `AnchorPrintAgent-<ver>.zip` only | No Node.js or PostgreSQL needed. |
| **Tablets / Waiter Phones** | Captain / Waiter ordering | **Nothing to install** | Open `http://<host>:4100/captain` (or `/app`) and add to Home Screen. |

---

## 3. Quick One-Click Installation (Recommended)

- **Main Server PC (`PC 1`):**
  1. Install **Node.js 20+ LTS** from `https://nodejs.org` (standard Windows installer).
  2. Unzip `AnchorLAN-Server-<ver>.zip` to `C:\AnchorLAN\app\current`.
  3. Double-click **`INSTALL-SERVER.bat`** (accept the Administrator prompt and follow the 6 guided steps).
- **Printer-Host PCs (`Kitchen`, `Bar`, and `Cashier` if USB printer attached):**
  1. Open `http://<server-ip>:4100/printers` on the Main Server and create a device secret for each PC (`KITCHEN-PC`, `BAR-PC`, `CASHIER-PC`).
  2. Unzip `AnchorPrintAgent-<ver>.zip` to `C:\AnchorLAN\print-agent` on each printer PC.
  3. Double-click **`INSTALL-PRINT-AGENT.bat`** and enter the Main Server URL, PC name, and Device Secret.

---

## 4. Detailed Manual Installation Sequence (Fallback / Troubleshooting)

### Phase A — Verify Artifacts (on Main Server PC)
```powershell
cd C:\Downloads\anchor-release
Get-Content SHA256SUMS.txt
Get-FileHash .\AnchorLAN-Server-<ver>.zip -Algorithm SHA256
Get-FileHash .\AnchorPrintAgent-<ver>.zip -Algorithm SHA256
```
Confirm the SHA-256 hashes match `SHA256SUMS.txt` **exactly** before extracting.

### Phase B — Main Server PC (`PC 1`, Run PowerShell as Administrator)
1. **Install Node.js 20+ LTS system-wide** (confirm `C:\Program Files\nodejs\node.exe` exists; do NOT use per-user nvm/fnm paths).
2. **Extract the server bundle:**
   ```powershell
   New-Item -ItemType Directory -Path C:\AnchorLAN\app\current -Force
   Expand-Archive .\AnchorLAN-Server-<ver>.zip -DestinationPath C:\AnchorLAN\app\current -Force
   ```
3. **Bootstrap PostgreSQL 16 (first install only):**
   ```powershell
   cd C:\AnchorLAN\app\current
   powershell -ExecutionPolicy Bypass -File .\server\ops\bootstrap-postgres.ps1
   ```
   - Installs PostgreSQL 16 into `C:\ProgramData\AnchorLAN\pgsql`.
   - Prompts you to set the PostgreSQL admin password and stores it encrypted with **machine-scoped DPAPI**.
   - Creates the restricted `anchor_app` account and writes `C:\ProgramData\AnchorLAN\config\server.env`.
4. **Configure firewall & LAN access:**
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\server\ops\setup-firewall.ps1
   powershell -ExecutionPolicy Bypass -File .\server\ops\enable-lan-access.ps1
   ```
   *(Optional: run `setup-local-https.ps1` if enabling local TLS.)*
5. **Run database migrations (or restore master-data backup):**
   - **Fresh DB:** migrations run automatically when `start-anchor-lan.ps1` starts.
   - **Exact copy from configured PC (recommended for menu/recipes/staff):**
     ```powershell
     powershell -ExecutionPolicy Bypass -File .\server\ops\restore-postgres.ps1 -DumpFile "C:\path\to\anchor_lan-backup.dump"
     ```
6. **Register auto-starting Scheduled Tasks (`NT AUTHORITY\SYSTEM`):**
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\server\ops\install-server-task.ps1
   powershell -ExecutionPolicy Bypass -File .\server\ops\install-backup-task.ps1
   Start-ScheduledTask -TaskName AnchorLANServer
   ```
7. **Verify health & diagnostics:**
   ```powershell
   Invoke-RestMethod http://127.0.0.1:4100/health/compatibility
   powershell -ExecutionPolicy Bypass -File .\server\ops\diagnose-anchor-lan.ps1
   ```
   Confirm `postgresOk: true` and `serverVersion` matches `version.json`.

### Phase C — Provision Print Agent Devices (from Main Server browser)
1. Open `http://<server-ip>:4100/printers` as Admin.
2. Create one device credential per printer PC (e.g., `KITCHEN-PC`, `BAR-PC`, `CASHIER-PC`).
3. Copy each **Device Secret** securely (shown once).

### Phase D — Printer-Host PCs (`Kitchen`, `Bar`, and `Cashier` if USB printer attached)
Run PowerShell **as Administrator** on each printer PC:
1. Extract `AnchorPrintAgent-<ver>.zip` to `C:\AnchorLAN\print-agent`.
2. Register the agent task (prompts securely for the Device Secret and stores it with DPAPI):
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\AnchorLAN\print-agent\server\ops\install-print-agent-task.ps1 `
     -ServerUrl "http://<server-ip>:4100" `
     -DeviceId "KITCHEN-PC"
   ```
   *(Replace `KITCHEN-PC` with `BAR-PC` or `CASHIER-PC` on the other machines.)*
3. Open `http://<server-ip>:4100/printers` and confirm all agents show **ONLINE**, then map each station queue (`KOT` → Kitchen printer, `BOT` → Bar printer, `CASHIER_RECEIPT` → Cashier printer).

### Phase E — Captain Tablets / Phones
- Connect to the restaurant Wi-Fi (same subnet as `PC 1`, client isolation disabled).
- Open `http://<server-ip>:4100/captain` (waiters) or `http://<server-ip>:4100/app` (desktops/cashier/kitchen/bar).

---

## 4. How to Build & Push Future Updates

### Producing a Release
- **Locally:**
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\build-lan-release.ps1 -Version "1.0.0-rc.1"
  ```
- **Via GitHub Actions:**
  Push a tag starting with `lan-v*` on `integration/releases-1-6`:
  ```powershell
  git tag lan-v1.0.0-rc.1
  git push origin lan-v1.0.0-rc.1
  ```
  [lan-release.yml](file:///d:/Projects/Anchor/.github/workflows/lan-release.yml) builds both zips, generates `SHA256SUMS.txt` + `latest-lan.json`, and attaches them to a GitHub Release.

### Updating an Installed Server (`PC 1`)
1. Copy the new `AnchorLAN-Server-<new>.zip` + `SHA256SUMS.txt` to `C:\ProgramData\AnchorLAN\updates\`.
2. Verify SHA-256 matches `SHA256SUMS.txt`.
3. Stop `AnchorLANServer`, keep a rollback copy (`C:\AnchorLAN\app\previous`), extract the new zip into `C:\AnchorLAN\app\current`, and run [upgrade-anchor-lan.ps1](file:///d:/Projects/Anchor/server/ops/upgrade-anchor-lan.ps1):
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\AnchorLAN\app\current\server\ops\upgrade-anchor-lan.ps1 -SkipNpm
   ```
   *(Stops server, waits for port `4100` to close, takes a mandatory pre-upgrade `pg_dump`, applies forward migrations, restarts server, and checks `/health/compatibility`. Use `-AutoRollback` if you want automatic DB restore on failure.)*
4. **Browser clients:** Just refresh the tab — assets are served with `Cache-Control: no-cache`.
5. **Print agents (only when `print-agent.ps1` changes):** Stop `AnchorPrintAgent` task, replace `C:\AnchorLAN\print-agent\server\agent\print-agent.ps1`, restart task, confirm **ONLINE** in `/printers`.

---

## 5. Deployment-Day Acceptance Checklist (Before Merging to `anchor-lan`)
- [ ] Reboot **Main Server PC** → `AnchorLANServer` and PostgreSQL come back automatically.
- [ ] Verify `diagnose-anchor-lan.ps1` is green and scheduled backup runs.
- [ ] Verify **Kitchen**, **Bar**, and **Cashier** print agents reconnect automatically after reboot (DPAPI credentials survive).
- [ ] Test physical **KOT**, **BOT**, and **Cashier / Retail Customer Copy** prints (zero duplicates).
- [ ] Test USB disconnect / paper-out recovery on printers.
- [ ] Disconnect internet completely → verify ordering, KDS, bar, billing, settlement, and printing continue normally.
- [ ] Reconnect LAN/internet → verify SSE reconnects and outbound cloud outbox drains cleanly (if sync enabled).
- [ ] Perform one verified `restore-postgres.ps1` test on a clean database.
- [ ] **Only after all checks pass:** merge `integration/releases-1-6` into `anchor-lan`.
