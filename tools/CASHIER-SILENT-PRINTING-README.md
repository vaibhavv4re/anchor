# Anchor LAN — Cashier Silent Document Printing Update

Target: Release 1–6 (`integration/releases-1-6`)

This update prints cashier customer copies and invoices directly without opening the preview modal, using a browser-rendered raster of the original invoice HTML so the restaurant header, aligned columns, tax/total sections and footer retain their designed layout on the existing CASHIER printer.

## Installation — same pattern as PR #56

1. Stop the Anchor LAN server process.
2. Extract this package under `C:\AnchorLAN\updates\`.
3. Open PowerShell as Administrator.
4. Run:

```powershell
Set-ExecutionPolicy -Scope Process Bypass

cd "C:\AnchorLAN\updates\AnchorLAN-Cashier-Silent-Printing"
.\tools\Install-CashierSilentPrinting.ps1
```

The installer defaults to `C:\AnchorLAN\app\current` and backs up the seven replaced/added files under `C:\ProgramData\AnchorLAN\backups\cashier-silent-printing-<timestamp>`. It validates all package and target files before copying, verifies SHA256 after each copy, and restores the original files if an update step fails.

If your extracted folder has a commit suffix, use that exact folder name in the `cd` command. If your Anchor runtime is installed somewhere other than the default, pass `-InstallRoot` explicitly.

5. Restart the Anchor LAN server.
6. Hard-refresh the cashier client with Ctrl+Shift+R.

## Included runtime files

- `server/src/localApi.mjs`
- `server/src/security/collectionPermissions.mjs`
- `server/src/database.mjs`
- `server/src/migrations/021_retail_invoice_bill_class.sql`
- `server/src/services/printService.mjs`
- `restaurantos/frontend/capabilities/billing/ui/TaxInvoicePrintModal.js`
- `restaurantos/frontend/capabilities/billing/ui/CashierWorkspaceView.js`
- `restaurantos/frontend/shared/printing/standardPrint.js`

The additive local database migration `021_retail_invoice_bill_class.sql` is included. On server restart, the migration runner expands the allowed `bill_class` values to include `RETAIL`. Existing invoice rows are unchanged. No Supabase change, printer reconfiguration, or print-agent reinstall is included.

## LAN test checklist

- CASHIER printer configured and assigned agent online: Bill Inbox > Print Customer Copy silently queues to CASHIER without opening the preview modal.
- Invoice Register > Reprint silently queues to CASHIER and does not issue a new invoice number.
- Mixed FOOD/BAR documents remain separate with their existing invoice numbers.
- No enabled CASHIER printer or assigned Windows agent offline: existing browser print dialog opens.
- If queue outcome cannot be confirmed, check print-job status before retrying; do not print a second copy until the first job is resolved.
- Existing settlement receipt, KITCHEN KOT, and BAR BOT printing continue to work.

Retail stock access is narrowly scoped: Retail Manager can read stock movements, post only validated negative `SALE_CONSUMPTION` movements referencing `RETAIL_SALE` at `LOC-RETAIL`, and update an existing `LOC-RETAIL` balance. Retail Manager cannot create balances, make manual adjustments, or transfer stock. Inventory and other roles retain their existing permissions.

The installer now copies the Retail stock authorization policy alongside the LAN API, and verifies its SHA256 with the other runtime files.

This package is a test update, not a production release. Keep the backup until all real-LAN checks pass.
