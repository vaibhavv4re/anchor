ANCHOR LAN - INVENTORY MASTER ITEM + UOM FIX
============================================

Target branch: integration/releases-1-6
Code commit: de82cd08d947488b2b0dce3440fb16808fb4347f
CI: GitHub Actions run 52520883714 - SUCCESS

PACKAGE SCOPE
- Fixes the Inventory Master "Add Master Item" null opening-stock input crash.
- Adds the Create Variant flow and standardizes Kingfisher CAN UOM handling.
- Includes local migration 022 and its startup migration registration.
- This package targets the local Anchor LAN installation and local database only.
- It does NOT change production Supabase.

INSTALL
1. Extract the complete ZIP to a folder on the Anchor LAN server PC, for example:
   C:\AnchorLAN\updates\Inventory-Master-Fix
2. Open Windows PowerShell as Administrator.
3. Stop the Anchor LAN server using the same service/process method used for your previous PR56/PR58 updates.
4. Run:

   Set-ExecutionPolicy -Scope Process Bypass -Force
   Set-Location "C:\AnchorLAN\updates\Inventory-Master-Fix"
   .\tools\Install-InventoryMasterFix.ps1

   If you extracted elsewhere, change the Set-Location path accordingly.
5. Start the Anchor LAN server again using your normal service/process procedure.
6. Wait for startup migration 022 to complete. Do not manually apply the SQL file.
7. On client PCs, close/reopen the app and hard-refresh with Ctrl+Shift+R.

INSTALLER SAFETY
- Validates all package files and SHA256 checksums before changing the installation.
- Requires the existing runtime files to be present at the target root.
- Creates a timestamped backup under:
  C:\ProgramData\AnchorLAN\backups
- Verifies copied file hashes.
- Rolls back replaced files and removes the newly added migration if copying fails.

POST-UPDATE CHECKS
- Open Inventory > Master Items.
- Add a new master item manually and confirm there is no browser console null-value error.
- Open an item and create a variant; verify the variant is saved and displayed correctly.
- Check the Kingfisher CAN items and their UOM/stock display.
- Review server startup logs for migration 022 and verify it is recorded in the local migration history table.

ROLLBACK
Restore the backed-up files from the timestamped inventory-master-fix-* folder to their matching paths under:
C:\AnchorLAN\app\current
If migration 022 has already run, do not delete or reverse it blindly. Stop and review the local data state before any database rollback.

Keep the backup until acceptance testing is complete.

Packaging workflow output path corrected; generated ZIP is placed at repository workspace root.
