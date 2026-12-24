# Anchor RestaurantOS LAN — Complete Setup & Installation Guide

**Release branch:** `integration/releases-1-6` (keep `anchor-lan` untouched as rollback baseline until deployment-day acceptance passes).

---

## 1. Installation Flow Overview

```mermaid
flowchart TD
    A["Download Release from GitHub<br/>(lan-v1.0.0-rc.3)"] --> B["PC 1: Main Server PC<br/>1. Install Node.js 22.21.1 LTS<br/>2. Unzip AnchorLAN-Server zip<br/>3. Double-click INSTALL-SERVER.bat"]
    B --> B1["Auto-installs PostgreSQL 16.8<br/>(Prompt password or press Enter to auto-generate)"]
    B1 --> B2["Opens Firewall (4100) + LAN Access<br/>+ Optional Backup Restore (.dump)"]
    B2 --> B3["Registers Auto-Start Services<br/>(AnchorLANServer + Daily Backup)"]
    B3 --> C["Main Server Browser<br/>Open http://127.0.0.1:4100/printers<br/>Create Device Secrets (KITCHEN-PC, BAR-PC, CASHIER-PC)"]
    C --> D["Printer-Host PCs (Kitchen / Bar / Cashier)<br/>1. Unzip AnchorPrintAgent zip<br/>2. Double-click INSTALL-PRINT-AGENT.bat<br/>3. Enter Server URL, Name & Secret"]
    D --> E["Confirm All Printers ONLINE<br/>in http://Main-IP:4100/printers"]
    E --> F["All Staff Workspaces & Tablets<br/>Desktops: http://Main-IP:4100/app<br/>Tablets: http://Main-IP:4100/captain"]
```

---

## 2. Release Artifacts & Which PC Gets What

Download from **GitHub → Releases → `lan-v1.0.0-rc.3`** (or copy onto a USB drive):

| Machine | What to Install | Browser Link After Setup |
| :--- | :--- | :--- |
| **PC 1 — Main Server PC** (Cashier or Back-Office, 1 PC only) | 1. **Node.js 22.21.1 LTS** (prerequisite)<br/>2. **`AnchorLAN-Server-<ver>.zip`** *(+ `AnchorPrintAgent-<ver>.zip` if a USB printer is attached here)* | `http://127.0.0.1:4100/app`<br/>`http://127.0.0.1:4100/printers` |
| **PC 2 — Kitchen PC** (with Kitchen TVS printer) | **`AnchorPrintAgent-<ver>.zip`** only *(no Node.js, no PostgreSQL)* | `http://<Main-PC-IP>:4100/app` |
| **PC 3 — Bar PC** (with Bar TVS printer) | **`AnchorPrintAgent-<ver>.zip`** only *(no Node.js, no PostgreSQL)* | `http://<Main-PC-IP>:4100/app` |
| **Waiter Phones / Tablets** | **Nothing to install** | `http://<Main-PC-IP>:4100/captain` |

> **Do I need to install PostgreSQL manually?** **No.** `INSTALL-SERVER.bat` downloads and sets up **PostgreSQL 16.8** automatically (internet needed once during first install; for offline installs, pre-copy `postgresql-16.8-1-windows-x64-binaries.zip` into `C:\ProgramData\AnchorLAN\`).

---

## 3. Prerequisite — Install Node.js (Main Server PC ONLY)

**Required version:** **Node.js 22.21.1 LTS** (supported line: **Node 22.x**, minimum **22.21.1**, 64-bit Windows `.msi`).

1. Open Chrome/Edge on the **Main Server PC** and go to **`https://nodejs.org`**.
2. Download the **Node.js 22.21.1 LTS** (or later 22.x patch) 64-bit `.msi` installer.
3. Double-click the downloaded `.msi` file:
   - Click **Next** → accept the license → **Next**.
   - **Important:** Keep the default install folder: **`C:\Program Files\nodejs\`** *(do NOT install inside a user folder, nvm, or fnm — the Windows auto-start service runs as `SYSTEM` and needs the system-wide path)*.
   - Keep **Add to PATH** checked → **Next** → **Install** → **Finish**.
4. **Verify installation:** Open Command Prompt or PowerShell and run:
   ```powershell
   node -v
   where.exe node
   ```
   - `node -v` should show `v22.21.1` (or a later 22.x patch).
   - `where.exe node` should show `C:\Program Files\nodejs\node.exe`.

---

## 4. Step-by-Step Installation

### Step 1 — Main Server PC (`PC 1`)
1. Unzip **`AnchorLAN-Server-<ver>.zip`** into **`C:\AnchorLAN\app\current`**.
   *(Tip: Always use a machine-level folder like `C:\AnchorLAN\app\current`, NOT `Downloads` or `Desktop`, so Windows `SYSTEM` auto-start can always access it.)*
2. Double-click **`INSTALL-SERVER.bat`** and click **Yes** on the Administrator prompt.
3. Follow the 6 guided steps in the window:
   - **Step [1/6] PostgreSQL 16.8 setup:**
     - Automatically downloads and extracts PostgreSQL 16.8 into `C:\ProgramData\AnchorLAN\pgsql`.
     - When prompted for the **PostgreSQL superuser (`postgres`) password**:
       - **Type your own password** (and write it down safely), **OR**
       - **Just press Enter** to let Anchor auto-generate a strong random password automatically.
     - Either way, it is encrypted and stored using **machine-scoped Windows DPAPI** inside `C:\ProgramData\AnchorLAN\config\`.
     - Creates the restricted `anchor_app` database account and `C:\ProgramData\AnchorLAN\config\server.env`.
   - **Step [2/6] Firewall:** Opens port `4100` for your local restaurant network.
   - **Step [3/6] LAN Access:** Enables connections from Kitchen, Bar, Cashier, and waiter tablets.
   - **Step [4/6] Optional Backup Restore:**
     - Answer **`Y`** if you have a `.dump` backup file of your configured menu, recipes, inventory, and staff — drag and drop the file into the window and press Enter.
     - Answer **`N`** to start with a fresh empty database (you can restore later anytime).
   - **Step [5/6] Auto-Start Services:** Registers `AnchorLANServer` (auto-starts whenever the PC turns on) and the daily database backup task.
   - **Step [6/6] Health Check:** Confirms the server started cleanly, prints your **exact Wi-Fi/LAN URLs**, and opens **`http://127.0.0.1:4100/app`** in your browser.
4. **Write down the Main PC's IP address** shown at the end (e.g. `192.168.1.50`).

> **Router tip:** Ask your IT/router admin to give the Main PC a **static / DHCP-reserved IP** so the address never changes after a power cut.

---

### Step 2 — Create Printer Device Secrets (Main Server Browser)
1. Open **`http://127.0.0.1:4100/printers`** and sign in as Admin.
2. Add one device entry for **each PC that has a printer plugged into it**:
   - `KITCHEN-PC`
   - `BAR-PC`
   - `CASHIER-PC` *(if a receipt printer is plugged into the Cashier PC)*
3. Copy each **Device Secret** shown (each secret is shown once).

---

### Step 3 — Printer-Host PCs (`Kitchen`, `Bar`, and `Cashier`)
Repeat on each Windows PC that has a USB/local TVS printer plugged in:
1. Unzip **`AnchorPrintAgent-<ver>.zip`** into **`C:\AnchorLAN\print-agent`**.
2. Double-click **`INSTALL-PRINT-AGENT.bat`** and click **Yes** on the Administrator prompt.
3. Answer the 3 prompts:
   - **Main Server URL:** e.g. `http://192.168.1.50:4100`
   - **Printer PC Name:** `KITCHEN-PC`, `BAR-PC`, or `CASHIER-PC`
   - **Device Secret:** right-click to paste the secret from Step 2 *(typing is hidden for security)* and press Enter.
4. Open **`http://<Main-PC-IP>:4100/printers`** on any browser and confirm each PC shows **ONLINE**, then map each station queue:
   - `KOT` → Kitchen TVS printer
   - `BOT` → Bar TVS printer
   - `CASHIER_RECEIPT` → Cashier TVS printer

---

### Step 4 — Connect Staff Screens & Waiter Tablets
- **Kitchen PC browser:** `http://<Main-PC-IP>:4100/app` → log in as Kitchen.
- **Bar PC browser:** `http://<Main-PC-IP>:4100/app` → log in as Bar.
- **Cashier PC browser:** `http://<Main-PC-IP>:4100/app` → log in as Cashier.
- **Waiter phones / tablets:** Connect to the restaurant Wi-Fi (same network as PC 1) → open **`http://<Main-PC-IP>:4100/captain`** (bookmark or **Add to Home Screen**).

---

## 5. Power & Always-On Settings (Important for Reliability)

- **Screen lock (`Win + L`), monitor off, or signing out:** **Safe** — `AnchorLANServer` and `AnchorPrintAgent` run as background Windows tasks, so other devices stay connected.
- **Sleep or Hibernate:** **Stops the server / printer agent** until the PC wakes up.
- Both `INSTALL-SERVER.bat` and `INSTALL-PRINT-AGENT.bat` automatically set **Sleep** and **Hibernate** to **Never** on AC power (`powercfg /change standby-timeout-ac 0` and `hibernate-timeout-ac 0`).
- **Also verify manually on the Main Server PC (and Printer PCs):**
  1. **Laptops:** Control Panel → Power Options → *Choose what closing the lid does* → **Do nothing** (when plugged in).
  2. **Network adapter:** Device Manager → Network Adapters → your Ethernet/Wi-Fi adapter → **Properties → Power Management** → uncheck *"Allow the computer to turn off this device to save power"*.
  3. **Windows Update active hours:** Settings → Windows Update → Advanced options → Active hours → cover full restaurant service hours so Windows doesn't auto-reboot during rush.

---

## 6. How to Check Everything Is Healthy (or Troubleshoot)
Run PowerShell as Administrator on the Main Server PC:
```powershell
Invoke-RestMethod http://127.0.0.1:4100/health/compatibility
powershell -ExecutionPolicy Bypass -File C:\AnchorLAN\app\current\server\ops\diagnose-anchor-lan.ps1
```
Logs are stored at: `C:\ProgramData\AnchorLAN\logs\`.

**Verifying download integrity (optional, recommended for USB transfers):**
```powershell
Get-Content SHA256SUMS.txt
Get-FileHash .\AnchorLAN-Server-<ver>.zip -Algorithm SHA256
Get-FileHash .\AnchorPrintAgent-<ver>.zip -Algorithm SHA256
```

---

## 7. How Future Updates Work (Safe Zero-Data-Loss Upgrades)
1. **Build/publish a new release:** Push a tag `lan-vX.Y.Z` on `integration/releases-1-6` (or run `scripts/build-lan-release.ps1`).
2. **On Main Server PC (`PC 1`):**
   - Download the new `AnchorLAN-Server-<new>.zip` + `SHA256SUMS.txt` into `C:\ProgramData\AnchorLAN\updates\`.
   - Keep a rollback copy of `C:\AnchorLAN\app\current` at `C:\AnchorLAN\app\previous`.
   - Extract the new zip into `C:\AnchorLAN\app\current`.
   - Run:
     ```powershell
     powershell -ExecutionPolicy Bypass -File C:\AnchorLAN\app\current\server\ops\upgrade-anchor-lan.ps1 -SkipNpm
     ```
   - `upgrade-anchor-lan.ps1` automatically stops the server, takes a **mandatory pre-upgrade database backup**, runs forward-compatible migrations, restarts the server, and checks `/health/compatibility`.
   - Your database (`pgdata`), backups, `server.env`, and DPAPI secrets under `C:\ProgramData\AnchorLAN\` are **never overwritten**.
3. **Browser clients:** Refresh the tab (`Cache-Control: no-cache`).
4. **Print Agents:** Only update when `print-agent.ps1` changes (stop task → replace `server\agent\print-agent.ps1` → restart task → verify **ONLINE** in `/printers`).

---

## 8. Deployment-Day Acceptance Checklist (Before Merging to `anchor-lan`)
- [ ] Reboot **Main Server PC** → `AnchorLANServer` and PostgreSQL come back automatically.
- [ ] `diagnose-anchor-lan.ps1` is green and scheduled backup runs.
- [ ] **Kitchen**, **Bar**, and **Cashier** print agents reconnect automatically after reboot (DPAPI credentials survive).
- [ ] Physical **KOT**, **BOT**, and **Cashier / Retail Customer Copy** prints succeed with zero duplicates.
- [ ] USB disconnect and paper-out recovery tested on printers.
- [ ] Disconnect internet completely → ordering, KDS, bar, billing, settlement, and printing continue normally.
- [ ] Reconnect internet/LAN → SSE reconnects and outbound cloud outbox drains cleanly (if sync enabled).
- [ ] Clean-database `restore-postgres.ps1` test verified.
- [ ] **Only after all checks pass:** merge `integration/releases-1-6` into `anchor-lan`.
