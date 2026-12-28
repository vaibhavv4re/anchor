# Anchor PR #55 + waiter table identity update

This package contains the PR #55 LAN-authority frontend modules plus a surgical waiter-session authorization fix and canonical table-label fixes for waiter, KDS, BDS and manual ticket printing.

## Install

1. Stop new order entry briefly and make sure all devices are idle.
2. Extract the ZIP so that the package root contains `businessos\`, `server\`, `restaurantos\` and `tools\`.
3. Open PowerShell as the same Windows user that can write to the Anchor installation.
4. Run:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
cd C:\AnchorLAN\updates\PR55-LAN-Authority
.\tools\install-pr55-lan-authority-update.ps1
```

If the package was extracted to a different folder, change only the `cd` path. The script defaults to `C:\AnchorLAN\app\current`; if your live app source root is different, pass it explicitly:

```powershell
.\tools\install-pr55-lan-authority-update.ps1 -InstallRoot "D:\Your\Anchor\app\current"
```

The installer validates all source and target files before copying, backs up the originals under `C:\ProgramData\AnchorLAN\backups\pr55-waiter-table-identity-<timestamp>`, copies the files, verifies SHA256, and rolls back on a copy/verification failure.

## Restart and refresh

Because this package updates `server\src\localApi.mjs`, restart the Anchor LAN server process after installation. Then close/reopen or hard-refresh (Ctrl+Shift+R) the waiter, captain, KDS and BDS clients.

No database migration is required. No print-agent code, printer configuration, or silent-print dispatch logic is changed.

## Acceptance checks

1. From Waiter `/app`, place an order and confirm there is no `TABLE_SESSION_FORBIDDEN` / Local DB Update Failed toast.
2. Confirm the order remains attached to the correct table session and the KOT/BOT are each created once.
3. Check KDS, BDS, waiter active tickets and manual ticket print: all should show the configured table code (for example `A-01`), not an internal numeric table number.
4. Generate a bill / invoice and confirm its table identifier is the same configured code.
5. Confirm a second order on the same active table still works.
6. Confirm `/captain` single-order flow and silent printing remain unchanged.
7. Confirm LAN Live / LAN Server Unreachable indicators still behave correctly.

Keep PR #55 unmerged until the real-LAN acceptance checks pass.
