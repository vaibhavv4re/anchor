# Anchor Development and Release Strategy

## Source of truth

`architecture/realtime-modularization` is the shared application branch and the source of truth for Anchor's web application.

- New web features and shared business logic are developed on feature branches and merged into `architecture/realtime-modularization`.
- Vercel deploys the shared application from its configured production branch/process.
- The Electron desktop branch must inherit shared application changes; it must not become a separately maintained copy of Anchor.

## Desktop branch

`feat/electron-desktop-printing` contains the Electron shell and desktop-only capabilities, including Windows packaging, station configuration, printer integration, background printing and desktop auto-updates.

When the shared application branch changes and a desktop build is needed, merge the shared branch into the desktop branch:

```bash
git fetch origin
git switch feat/electron-desktop-printing
git merge origin/architecture/realtime-modularization
```

Resolve conflicts deliberately, then run the shared checks and the Windows desktop build. Do not cherry-pick or reimplement ordinary web features on the desktop branch.

## Independent release channels

- Web deployment and desktop release are independent.
- A web deployment does not automatically publish a Windows update.
- Desktop releases are created from reviewed commits on the desktop branch using tags named `desktop-vX.Y.Z`.
- The release workflow builds a Windows installer and creates a draft GitHub Release. A maintainer reviews and publishes the draft to make it available to installed apps.
- Record the source commit and version for each desktop release.

## Safety and production controls

- Keep desktop pull requests open and unmerged until their acceptance criteria pass.
- Do not deploy desktop builds to restaurant PCs before real printer, offline/recovery and update tests pass.
- Do not apply production database migrations without explicit review and approval.
- Keep station identity and user role/workspace permissions as separate concepts.
- Desktop update failures must not prevent the POS from starting.
- Updates must be downloaded in the background and installed only after operator confirmation.
- Do not publish production desktop releases until Windows code signing and release rollback/recovery have been assessed.

## Current status

The Electron shell and initial Windows installer have been tested for startup, PIN login, role access and data loading. Physical printer output is not yet tested. The auto-update implementation is being added and still requires a real two-version release validation. Station pairing, automatic KOT/BOT routing and durable print queue work remain outstanding.
