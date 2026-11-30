# Anchor Desktop (Electron)

Additive Windows desktop wrapper around the existing Anchor RestaurantOS static ES-module/PWA application. The web/PWA deployment remains unchanged.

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

## Proof-of-concept scope
- Loads the existing local `index.html` and its ES-module graph.
- Uses context isolation, a sandboxed renderer, and no Node integration.
- Exposes a narrow preload API for app metadata, installed-printer discovery, and silent printing of the current page to a selected Windows printer.
- Does not change order, KOT/BOT, billing, payment, Supabase, or PWA behaviour.

## Limitations
- Silent printing currently prints the current rendered page; it is not yet a KOT/BOT/receipt template or routing implementation.
- Printer discovery and print submission require validation on real Windows hardware. Electron's print callback confirms spooler submission, not physical paper output.
- Station identity, secure per-station settings, print templates, durable job handling, and production installer/update signing are not implemented yet.
