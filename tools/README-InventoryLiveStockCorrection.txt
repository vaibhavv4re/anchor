ANCHOR LAN — LIVE STOCK CORRECTION (CUMULATIVE) TEST PACKAGE

Target baseline: integration/releases-1-6
Source change: e194d8e176993c8209fa211ec18c4f52b41d67a5
This package preserves the previously installed Inventory Master/UOM fix: the UI update was applied as a patch on top of the current Release 1–6 runtime, not copied wholesale from the older PR snapshot.

CONTENTS
- InventoryWorkspaceView.js: live-stock correction UI + opening-stock transaction quantity/UOM fields.
- localApi.mjs: role-guarded correction and revaluation API.
- inventoryService.mjs: audited stock revaluation service.
- tools/Install-InventoryLiveStockCorrection.ps1: checksum validation, backup, verification and rollback.
- SHA256SUMS.txt: hashes of the three runtime files.

SAFETY
- Local Anchor LAN only. No production Supabase changes.
- No database migration required.
- Quantity adjustment and revaluation are submitted to one endpoint and executed in one database transaction. If either part fails, the transaction rolls back.
- Installer expects C:\AnchorLAN\app\current and backs up the three target files under C:\ProgramData\AnchorLAN\backups.

INSTALL
1. Extract into a NEW folder: C:\AnchorLAN\updates\Inventory-Live-Stock-Correction
2. Run PowerShell as Administrator:
   Set-ExecutionPolicy -Scope Process Bypass -Force
   Set-Location "C:\AnchorLAN\updates\Inventory-Live-Stock-Correction\AnchorLAN-Inventory-Live-Stock-Correction"
   .\tools\Install-InventoryLiveStockCorrection.ps1
3. If installation succeeds, restart the Anchor LAN server using the normal service/process procedure.
4. Hard-refresh clients with Ctrl+Shift+R.

TEST
1. Confirm Add Master Item and Create Variant still work.
2. Correct a test stock balance by changing quantity only; verify quantity, valuation and adjustment audit.
3. Change unit cost only; verify quantity unchanged and revaluation audit recorded.
4. Change both quantity and unit cost; verify both update together.
5. Test invalid values and missing reason; verify no partial quantity-only update remains.
6. Confirm unauthorized roles receive FORBIDDEN.
7. Verify Kingfisher CAN records and existing balances remain unchanged unless deliberately corrected.

Use test data first. Keep the backup until all checks pass.
