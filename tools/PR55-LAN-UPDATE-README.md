# Anchor PR #55 LAN update

This package contains only the four shared frontend modules changed by PR #55 and a guarded installer.

## Install
1. Stop new order entry briefly and make sure all devices are idle.
2. Extract the ZIP so that the package root contains `businessos\` and `tools\`.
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

The installer validates all four source and target files before copying, backs up the originals under `C:\ProgramData\AnchorLAN\backups\pr55-lan-authority-<timestamp>`, copies the four files, verifies SHA256, and rolls back on a copy/verification failure.

## After installation
Hard-refresh/reopen the app on waiter, captain, KDS and BDS devices. This is a frontend source update; it does not run a database migration or replace the LAN server executable. Do not use the old captain-only installer for this package.

## Acceptance checks
- Create one mixed food + bar order from Waiter `/app`.
- Confirm one order record and exactly one KOT/BOT set.
- Confirm KDS and BDS each show only their expected ticket, and status actions still work.
- Retry a single order after a brief client connection interruption; verify no duplicate order/tickets.
- With LAN server reachable but internet unavailable, the UI must remain **LAN Live**.
- With the LAN server unreachable, the UI must show **LAN Server Unreachable** and block new writes.
- Verify `/captain` single-order flow remains unchanged.

Do not merge PR #55 until these checks pass against the LAN PostgreSQL instance.
