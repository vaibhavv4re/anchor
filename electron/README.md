# Anchor Desktop (Electron)

Additive Windows desktop wrapper around the shared Anchor RestaurantOS static ES-module/PWA application.

## Development
```bash
npm ci
npm run desktop:dev
```

## Hardware-free printer test lab

See [PRINTER_TEST_LAB.md](./PRINTER_TEST_LAB.md) for setup instructions. Start the local virtual thermal printers, then from the repository root run:

```bash
npm run desktop:printer-smoke
```

This submits clearly labelled Counter, Kitchen and Bar ESC/POS test tickets to ports 9100, 9101 and 9102. The Electron main process now also owns a validated, persisted station configuration and a network ESC/POS transport with test-print and ticket-print IPC methods. Live order routing and durable job handling are still separate follow-up work.

## Windows installer
Run on Windows or in the Windows GitHub Actions workflow:
```bash
npm run desktop:build:win
```
The NSIS installer is written to `release/`. The command explicitly disables automatic publishing; release creation is handled once by the tagged GitHub Actions workflow.

## Installer trust and verification

The CI workflows generate a SHA-256 checksum for each Windows installer and create a GitHub build-provenance attestation tied to the source revision and GitHub Actions workflow. The checksum detects file changes; the attestation helps verify where the artifact was built. Neither is an antivirus verdict, a code signature, or a guarantee that Chrome Safe Browsing will permit the download.

Verify a downloaded installer against its accompanying `.sha256` file in PowerShell:

```powershell
$line = Get-Content .\\Anchor-RestaurantOS-Setup-*.exe.sha256
$expected = ($line -split '\\s+')[0].ToLower()
$actual = (Get-FileHash .\\Anchor-RestaurantOS-Setup-*.exe -Algorithm SHA256).Hash.ToLower()
if ($actual -ne $expected) { throw "Installer checksum mismatch — do not run it" }
"Checksum matches: $actual"
```

GitHub Actions build provenance is published with the workflow run and can be inspected from the repository's attestations/security interface. Always confirm the repository, source branch/tag, workflow, and commit are the expected Anchor values before trusting an artifact.

### Optional Authenticode signing

The workflows accept two repository Actions secrets:
- `WINDOWS_CSC_LINK`: secure link or base64-encoded PFX signing certificate supported by electron-builder.
- `WINDOWS_CSC_KEY_PASSWORD`: PFX password.

These secrets are not present by default. A maintainer must obtain a legitimate code-signing certificate or configure a trusted cloud signing provider, validate its identity, and add credentials through GitHub repository Settings → Secrets and variables → Actions. Never commit a PFX, private key, or password to the repository. When configured, electron-builder uses the certificate to sign the Windows app and installer. Signing identifies the publisher and protects integrity, but does not guarantee an immediate clean Chrome Safe Browsing or Microsoft SmartScreen reputation.

Until a real signing identity is configured, builds remain unsigned. Do not tell users to bypass a Chrome "This file is dangerous" verdict.

## Desktop update channel

Packaged Windows builds use `electron-updater` and GitHub Releases for update metadata and installer distribution.

1. A maintainer creates and pushes a trigger tag in the form `desktop-vX.Y.Z`.
2. The workflow sets the package version from that tag and builds the installer with publishing disabled, preventing electron-builder from creating partial or duplicate releases.
3. The workflow validates that the installer, blockmap and `latest.yml` exist, generates a SHA-256 checksum, and creates exactly one draft GitHub Release named `vX.Y.Z` containing all four files.
4. A maintainer reviews the draft release, installer checksum and build provenance, then publishes it.
5. Installed Windows apps check for updates after startup, download available updates in the background, and prompt the operator to restart and install.
6. Choosing Later leaves the current app running. Updates are not installed automatically on ordinary app exit.

The release workflow requires the repository's default `GITHUB_TOKEN` to have Contents: write permission. Do not publish a desktop release until its build has passed and the release has been reviewed.

## Proof-of-concept scope
- Loads the existing local `index.html` and its ES-module graph.
- Uses context isolation, a sandboxed renderer, and no Node integration.
- Exposes a narrow preload API for app metadata, installed-printer discovery, and silent printing of the current page to a selected Windows printer.
- Checks for desktop updates only in packaged Windows builds; web/PWA behaviour is unchanged.
- Update downloads happen in the background. Installation requires an operator confirmation.

## Limitations
- The Windows spooler path and the virtual network ESC/POS path are separate. The smoke-test script validates the virtual printer endpoints, not Anchor's live order-printing flow.
- Silent printing currently prints the current rendered page; it is not yet a KOT/BOT/receipt template or routing implementation.
- Printer discovery and print submission require validation on real Windows hardware. Electron's print callback confirms spooler submission, not physical paper output.
- The Electron-only Printer Settings screen is available to Admin, Owner and Manager roles. It discovers installed Windows printers and configures Counter, Kitchen and Bar independently. Settings are saved locally in the desktop app's userData folder, not synced to other terminals.
- Network ESC/POS test printing is supported from the settings screen. Windows printer selection can be saved, but station ticket printing and test printing through the Windows spooler are not yet connected.
- Network writes are reported as accepted when Node completes the socket write; this is not proof that paper physically printed. Durable job persistence, retry/deduplication, paper-out status, and reconnect recovery are not implemented yet.
- The Windows spooler transport remains available through the existing page-print API; unified station-to-Windows-printer ticket printing is a later step.
