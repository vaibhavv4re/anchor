# Anchor LAN — Cashier Silent Document Printing Update

Target: Release 1–6 (integration/releases-1-6)

This update prints cashier customer copies and invoices directly without opening the preview modal, using the existing CASHIER printer and LAN print-agent queue.

## Included files
- server/src/localApi.mjs
- server/src/services/printService.mjs
- restaurantos/frontend/capabilities/billing/ui/TaxInvoicePrintModal.js
- restaurantos/frontend/capabilities/billing/ui/CashierWorkspaceView.js
- tools/Install-CashierSilentPrinting.ps1

No database migration, Supabase change, printer reconfiguration, or print-agent reinstall is included.

## Install on the Anchor LAN server
1. Download and extract this ZIP to a temporary folder on the Anchor LAN server.
2. Open PowerShell as Administrator.
3. Run the installer, replacing the path with the actual Anchor source/runtime root:

    Set-ExecutionPolicy -Scope Process Bypass -Force
    .\tools\Install-CashierSilentPrinting.ps1 -InstallRoot "C:\Path\To\Anchor"

4. Confirm all three files were updated. A backup is created under backups\cashier-silent-printing-<timestamp>.
5. Restart the Anchor LAN server using the site's normal method. Do not reconfigure or reinstall the printer agent.

## LAN test checklist
- CASHIER printer configured and assigned agent online: Bill Inbox > Print Customer Copy silently queues to CASHIER.
- Invoice Register > Reprint silently queues to CASHIER and does not issue a new invoice number.
- Mixed FOOD/BAR documents remain separate with their existing invoice numbers.
- No enabled CASHIER printer or assigned Windows agent offline: existing browser print dialog opens.
- If queue outcome cannot be confirmed, check print-job status before retrying; do not print a second copy until the first job is resolved.
- Existing settlement receipt, KITCHEN KOT, and BAR BOT printing continue to work.

This package is not a production release. Use it only after draft PR CI is green, and keep the backup until all checks pass on the LAN.
