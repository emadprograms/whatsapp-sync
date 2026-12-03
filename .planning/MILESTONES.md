# Milestones

## v3.1 Text to DOCX (Shipped: 2026-12-03)

**Phases completed:** 1 phase (Phase 6), 1 plan
**Audit:** [milestones/v3.1-MILESTONE-AUDIT.md](./milestones/v3.1-MILESTONE-AUDIT.md)

**Key accomplishments:**
- Typed messages in "send me" now arrive in the `in` folder as Calibri Word documents with correct Arabic, English and mixed layout.

---

## v3.0 Baileys Migration (Shipped: 2026-08-17)

**Phases completed:** 5 phases (1 formal plan; the rest were executed directly), shipped in 9e24fca
**Audit:** [milestones/v3.0-MILESTONE-AUDIT.md](./milestones/v3.0-MILESTONE-AUDIT.md) (retroactive, 2026-12-01)

**Key accomplishments:**

- Replaced `whatsapp-web.js` (Puppeteer/headless Chrome) with `@whiskeysockets/baileys` (WebSocket)
- Multi-file auth in `.baileys_auth/` with QR pairing via `qr.png`
- Inbound media download with `downloadMediaMessage` and a rate-limited deletion queue
- Outbound upload queue with a 2 s gap between sends to avoid WhatsApp rate limits
- Playwright E2E suite rewritten to drive the real Baileys socket

**Hardening after ship:**

- File-type whitelist on both pipelines (d04effe)
- chokidar replaced with `fs.readdir` polling to stop Windows EBUSY crashes (76b0ed2)
- Exponential-backoff reconnect on network drops (52b89f8)
- Live WA Web version fetch, fixing the 2026-11-30 405 outage (1d4619c)
- Crash-safe `creds.json` writes and damaged-login detection (31a21b7)

---

## v2.0 Standalone Package Migration (Shipped: 2026-08-17)

**Audit:** [v2.0-MILESTONE-AUDIT.md](./v2.0-MILESTONE-AUDIT.md)

**Key accomplishments:**

- Removed the embedded `whatsapp-web.js` source tree; consumed it as an npm dependency
- Rewrote `watcher.js` as two strict unidirectional pipelines (send me -> `in`, `out` -> receive me)
- Added live Playwright E2E tests

---
