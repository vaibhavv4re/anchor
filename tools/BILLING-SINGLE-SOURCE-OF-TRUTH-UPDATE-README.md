# Anchor LAN Billing Single-Source-of-Truth Update (PR #59)

This is a surgical source update for the billing reconciliation fix. It contains only:
- `server/src/services/billingService.mjs`
- `restaurantos/frontend/capabilities/billing/ui/TaxInvoicePrintModal.js`
- `restaurantos/frontend/capabilities/billing/ui/CashierWorkspaceView.js`
- `restaurantos/frontend/capabilities/billing/ui/CashierBillEditModal.js`

## Before installing
1. Use this package only against the Anchor Release 1–6 LAN installation.
2. Stop cashier activity briefly and ensure no bill is currently being issued or settled.
3. Confirm the installed source root is `C:\\AnchorLAN\\app\\current` (or pass your actual root).
4. Keep the previous installed ZIP/backup available.

## Install
Extract the ZIP, open PowerShell as an account permitted to update the Anchor installation, then run:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\\tools\\install-billing-single-source-of-truth.ps1
```

For a different source root:

```powershell
.\\tools\\install-billing-single-source-of-truth.ps1 -InstallRoot "D:\\Your\\Anchor\\app\\current"
```

The installer checks both source and destination files before copying, backs up originals under `C:\\ProgramData\\AnchorLAN\\backups`, copies the two files, verifies SHA256, and rolls back copied files if verification/copying fails.

## After install
1. Restart the Anchor LAN Server service/process.
2. Hard-refresh cashier clients (Ctrl+Shift+R) or reopen the desktop app.
3. No database migration is included or required by this package.
4. No production Supabase write is performed by the installer.

## Test cases
- Issue an invoice without editing the bill: invoice and customer copy must match.
- Edit bill items/discount/service-charge before issue: all outputs must reflect the saved revision.
- Mixed Food + Bar bill: section totals and combined payable must reconcile.
- Reprint customer copy and invoice: amounts must remain unchanged.
- Retry issuance for the same revision: no duplicate or rewrite.
- Attempt issuance after a different revision has already been invoiced: must fail safely rather than silently overwrite the issued invoice.

If any check fails, stop cashier use, restore the backed-up files or reinstall the previous tested package, and preserve the server logs for review.
