# Roadmap: whatsapp-sync

## Milestones

- ✅ **v2.0 Standalone Package Migration** (shipped 2026-08-17)
- ✅ **v3.0 Baileys Migration** — Phases 1-5 (shipped 2026-08-17, [audit](./milestones/v3.0-MILESTONE-AUDIT.md))
- ✅ **v3.1 Text to DOCX** — Phase 6 (shipped 2026-12-03, [audit](./milestones/v3.1-MILESTONE-AUDIT.md))
- ⏳ **Next milestone** — not yet scoped (run /gsd-new-milestone)

## Phases

<details>
<summary>✅ v3.1 Text to DOCX (Phase 6) — SHIPPED 2026-12-03</summary>

- [x] Phase 6: Typed text to DOCX with Arabic support (1/1 plans) — completed 2026-12-03

Details: [milestones/v3.1-ROADMAP.md](./milestones/v3.1-ROADMAP.md)

</details>

<details>
<summary>✅ v3.0 Baileys Migration (Phases 1-5) — SHIPPED 2026-08-17</summary>

- [x] Phase 1: Rip out whatsapp-web.js and install Baileys — completed 2026-08-17
- [x] Phase 2: Rewrite watcher.js connection and authentication logic — completed 2026-08-17
- [x] Phase 3: Implement Baileys inbound sync (send me -> IN_DIR) — completed 2026-08-17
- [x] Phase 4: Implement Baileys outbound sync (OUT_DIR -> receive me) — completed 2026-08-17
- [x] Phase 5: Update E2E Playwright tests for Baileys — completed 2026-08-17

</details>

## Progress

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 1. Rip out whatsapp-web.js and install Baileys | v3.0 | 0/0 | Complete | 2026-08-17 |
| 2. Rewrite watcher.js connection and authentication logic | v3.0 | 0/0 | Complete | 2026-08-17 |
| 3. Implement Baileys inbound sync (send me -> IN_DIR) | v3.0 | 1/1 | Complete | 2026-08-17 |
| 4. Implement Baileys outbound sync (OUT_DIR -> receive me) | v3.0 | 0/0 | Complete | 2026-08-17 |
| 5. Update E2E Playwright tests for Baileys | v3.0 | 0/0 | Complete | 2026-08-17 |
| 6. Typed text to DOCX with Arabic support | v3.1 | 1/1 | Complete | 2026-12-03 |

## Candidate Work for v4.0

From the 2026-12-01 code review ([audit §4](./milestones/v3.0-MILESTONE-AUDIT.md#4-code-review-2026-12-01)):

- ~~Inbound type detection, batch `continue`, `fileName` sanitising~~ (fixed 2026-12-01)
- ~~Retry cap / backoff for outbound files that permanently fail~~ (fixed 2026-12-01)
- ~~Keep deletions queued while disconnected~~ (fixed 2026-12-01)
- ~~Remove unused `Boom` import / `qrcode-terminal` / `printQRInTerminal`~~ (fixed 2026-12-01)
- Re-run and extend the live E2E suite
