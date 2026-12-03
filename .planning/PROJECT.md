# whatsapp-sync (Simplified watcher.js)

## Current Milestone: v3.1 Text to DOCX

**Goal:** Text typed into the "send me" group arrives on the PC as a Word document instead of being ignored.

**Target features:**
- Each typed message (including links and replies) becomes its own `.docx` in `Documents/syncstaging/in`
- The file is named from the first words of the text and never overwrites an existing file
- The document holds the text exactly as typed, line breaks included, with nothing added
- Strong Arabic support: Calibri as the default font, with right-to-left/right-aligned Arabic lines and left-to-right/left-aligned English lines
- The original message is deleted from the group only after the file is saved
- Photo/file captions, reactions and edits are handled as they are today

## What This Is

A simplified file synchronization integration that monitors specific WhatsApp groups and local folders. It downloads incoming files from the "send me" group to a local `in` folder and uploads outgoing files from a local `out` folder to the "receive me" group, cleaning up the source after each transfer. Uses `@whiskeysockets/baileys` instead of `whatsapp-web.js` for enhanced stability and rate-limit handling.

## Core Value

Reliable, unidirectional file transfers between WhatsApp and the local filesystem without complex bidirectional sync logic or race conditions.

## Requirements

### Validated

- [x] watcher.js listens for messages in the "send me" WhatsApp group.
- [x] Incoming files in "send me" are downloaded to `Documents/syncstaging/in`.
- [x] Downloaded files are subsequently deleted from the WhatsApp group.
- [x] watcher.js monitors the `Documents/syncstaging/out` local folder.
- [x] Files placed in the `out` folder are uploaded to the "receive me" WhatsApp group.
- [x] Uploaded files are subsequently deleted from the local `out` folder.
- [x] Existing `watcher.js` test coverage is updated to reflect this simplified logic.
- [x] REQ-PKG-01: The project directory only contains `whatsapp-sync` specific code.
- [x] REQ-PKG-02: `package.json` includes dependencies properly.
- [x] REQ-PKG-03: `watcher.js` imports libraries normally instead of local file paths.
- [x] MIGR-01: Removed whatsapp-web.js and installed Baileys — v3.0
- [x] MIGR-02: Rewrote watcher.js connection and authentication for Baileys — v3.0
- [x] MIGR-03: Implemented Baileys inbound sync — v3.0
- [x] MIGR-04: Implemented Baileys outbound sync — v3.0
- [x] MIGR-05: Updated E2E Playwright tests for Baileys — v3.0

### Active

- [ ] Typed messages in "send me" are saved as `.docx` files in the `in` folder (v3.1)

### Known Issues

(None open. See the v3.0 audit for the 2026-12-01 review and fixes.)

### Out of Scope

- Bidirectional file synchronization — Complexity not needed, replaced with distinct in/out flows.
- Race condition handling — Sync folder concepts removed.

## Context

The project moved away from a complex bidirectional sync folder approach and replaced whatsapp-web.js with Baileys in v3.0 to provide a much more stable core. Features like rate-limiting, E2E tests, and graceful shutdown are now present.

Since v3.0 the watcher has been hardened. chokidar was replaced by `fs.readdir` polling (Windows EBUSY). Network drops now trigger an exponential-backoff reconnect. The live WhatsApp Web version is fetched at startup, because WhatsApp rejected Baileys rc14's built-in version with a 405 on 2026-11-30. `creds.json` is now written atomically, and the app refuses to start on damaged login data. A kill mid-save had once truncated it, which silently unpaired the device.

Uploads and message deletes wait while disconnected and resume on reconnect. Uploads that keep failing back off and are parked in `syncstaging/failed/` after 5 attempts.

Tests: `npm test` runs the offline mocha suites (`reconnect`, `auth-state`, `inbound`, `queues`). `npm run test:e2e` runs the live Playwright suite against the real groups.

## Constraints

- **Scope**: Code modifications — Restricted to `watcher.js` and associated test files, plus `package.json`/`package-lock.json` for the v3.1 Word-writing dependency and the matching README notes.

## Key Decisions

| Decision | Rationale | Outcome |
|----------|-----------|---------|
| Unidirectional pipelines | Avoids race conditions and complex state management inherent in bidirectional sync. | ✓ Good |
| Distinct in/out WhatsApp groups | Simplifies routing and prevents looping. | ✓ Good |
| Migrate to Baileys | whatsapp-web.js was unstable and no longer maintained. Baileys provides a lighter WebSocket implementation. | ✓ Good |
| Poll OUT_DIR instead of chokidar | chokidar crashed with EBUSY on Windows even in polling mode | ✓ Good |
| Strict file-type whitelist | Keep junk out of both groups and folders | ✓ Good (inbound mimetype aliasing fixed 2026-12-01) |
| Fetch live WA Web version at startup | Baileys' built-in version goes stale and WhatsApp rejects it (405) | ✓ Good |
| Atomic creds writes + refuse damaged login | `creds.json` cannot be regenerated; Baileys silently replaces a corrupt one | ✓ Good |
| Typed text becomes one `.docx` per message in `IN_DIR` | Keeps the inbound pipeline unidirectional | — Pending |
| Calibri for Arabic and English; direction set per line by its first letter | User needs strong Arabic support with correct alignment when languages switch | — Pending |

## Evolution

This document evolves at phase transitions and milestone boundaries.

---
*Last updated: 2026-12-03 after starting milestone v3.1 Text to DOCX*
