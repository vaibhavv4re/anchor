# Anchor Windows Print Agent

A station-local Windows Service that polls Anchor's durable Supabase print queue and sends RAW ESC/POS bytes to the station's locally installed Windows printer.

## Stations

Install the same build on each machine with different station credentials:

| Machine | Station code | Job types |
|---|---|---|
| Kitchen PC | KITCHEN-01 | KOT |
| Bar PC | BAR-01 | BOT |
| Cashier PC | CASHIER-01 | RECEIPT, FOOD_INVOICE, BAR_VAT_BILL |

The service only prints to the configured local Windows printer name. It does not expose an inbound network port.

## Build

Requires .NET 8 SDK on the build machine. From this directory:

```powershell
dotnet publish .\Anchor.PrintAgent\Anchor.PrintAgent.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -o .\publish
```

The output is a self-contained Windows x64 executable. Microsoft documents this single-file Windows Service deployment approach: https://learn.microsoft.com/dotnet/core/extensions/windows-service

## Installation (initial engineering build)

The production installer should write station configuration using a short-lived pairing flow and protect the device token with Windows DPAPI. Do not place live station tokens in source control, GitHub Actions artifacts, or shared appsettings files.

For local engineering smoke tests, place non-production values in a protected appsettings file under the service install directory, then register the service from an elevated PowerShell prompt:

```powershell
sc.exe create "Anchor Print Agent" binPath= "C:\Anchor\PrintAgent\Anchor.PrintAgent.exe" start= auto
sc.exe start "Anchor Print Agent"
```

The service account must be able to access the installed printer. For USB printers, install the manufacturer's Windows driver first and confirm that a Windows test page prints.

## Provisioning

Create a station row in `public.print_stations` using a cryptographically random device token and store only the lowercase SHA-256 hex digest in `device_token_hash`. The plaintext token is delivered once to the pairing installer and stored locally protected with DPAPI. Never use the Supabase service-role key in the agent.

Example station codes: KITCHEN-01, BAR-01, CASHIER-01. Use unique IDs per tenant, e.g. `station-kitchen-01`.

## Print payload contract

The backend enqueues `print_jobs.payload = { "encoding":"base64", "content":"<ESC/POS bytes>" }`. The agent does not infer tax, route menu items, or format fiscal documents. Those responsibilities remain in Anchor.

## Delivery semantics

- Supabase is the durable queue; polling is authoritative. Realtime can be added as a wake-up optimization later.
- Claims use a lease to prevent concurrent station workers from taking the same job.
- The service reports `SPOOLER_ACCEPTED` with the Windows spooler job ID, not "paper physically printed".
- Any failure after spooler submission may be ambiguous and is reported as `UNKNOWN`; do not blindly retry it because duplicate KOT/BOT tickets are operationally dangerous.
- The Windows spooler acceptance is not proof of paper output. Staff need a reprint action for unresolved jobs.

## Current limitations

This first slice establishes the Windows service, authenticated queue protocol, and RAW spooler transport. The production pairing installer, UI for station provisioning, server-side enqueue integration for KOT/BOT/receipts, print templates, local durable offline buffer, and hardware-specific ESC/POS validation are follow-on work. Do not install this engineering build at the restaurant yet.
