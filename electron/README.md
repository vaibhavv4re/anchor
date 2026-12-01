# Anchor Desktop (Electron)

Additive Windows desktop wrapper around the shared Anchor RestaurantOS static ES-module/PWA application.

## Development
```bash
npm install
npm run desktop:dev
```

## Windows installer
Run on Windows or in the Windows GitHub Actions workflow:
```bash
npm run desktop:build:win
```
The NSIS installer is written to `release/`.

## Desktop update channel
Packaged Windows builds use `electron-updater` and GitHub Releases for update metadata and installer distribution.

1. A maintainer creates and pushes a version tag in the form `desktop-vX.Y.Z`.
2. The desktop release workflow builds the Windows installer and publishes a **draft** GitHub Release.
3. A maintainer reviews the draft release and its installer/update metadata, then publishes it.
4. Installed Windows apps check for updates after startup, download available updates in the background, and prompt the operator to restart and install.
5. Choosing Later leaves the current app running. Updates are not installed automatically on ordinary app exit.

The workflow requires the repository's default `GITHUB_TOKEN` to have Contents: write permission. Do not publish a desktop release until its build has passed and the release has been reviewed. Windows code signing is not configured yet; add signing before broad production rollout to reduce SmartScreen warnings and strengthen update trust.

## Proof-of-concept scope
- Loads the existing local `index.html` and its ES-module graph.
- Uses context isolation, a sandboxed renderer, and no Node integration.
- Exposes a narrow preload API for app metadata, installed-printer discovery, and silent printing of the current page to a selected Windows printer.
- Checks for desktop updates only in packaged Windows builds; web/PWA behaviour is unchanged.
- Update downloads happen in the background. Installation requires an operator confirmation.

## Limitations
- Auto-update has not yet been validated with a published release and a second installed Windows version.
- Silent printing currently prints the current rendered page; it is not yet a KOT/BOT/receipt template or routing implementation.
- Printer discovery and print submission require validation on real Windows hardware. Electron's print callback confirms spooler submission, not physical paper output.
- Station identity, secure per-station settings, print templates, durable job handling, and production installer/update signing are not implemented yet.
