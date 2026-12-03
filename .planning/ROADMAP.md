# Roadmap: whatsapp-sync

## Milestones

- ✅ **v2.0 Standalone Package Migration** (shipped 2026-08-17)
- ✅ **v3.0 Baileys Migration** — Phases 1-5 (shipped 2026-08-17, [audit](./milestones/v3.0-MILESTONE-AUDIT.md))
- 🚧 **v3.1 Text to DOCX** — Phase 6 (in progress)

## Phases

- [x] **Phase 6: Typed text to DOCX with Arabic support** - Typed messages in "send me" arrive in the `in` folder as Calibri Word documents (completed 2026-12-03)

## Phase Details

### Phase 6: Typed text to DOCX with Arabic support
**Goal**: Text typed into "send me" arrives in the `in` folder as a Word document that reads correctly in Arabic, English and a mix of both
**Depends on**: Phase 5
**Requirements**: TEXT-01, TEXT-02, DOCX-01, DOCX-02, DOCX-03, FONT-01, BIDI-01, BIDI-02, CLEAN-01, QUAL-01, QUAL-02
**Success Criteria** (what must be TRUE):
  1. A typed message (including a link, reply or disappearing message) produces one `.docx` in `in`, named from its first words, without overwriting any file; other chats, captions, reactions, edits and deletions produce none
  2. Opened in Word, the document shows exactly the typed text in Calibri, including Arabic, emoji and line breaks
  3. Arabic lines are right-to-left and right-aligned, English lines left-to-right and left-aligned, and mixed lines follow their first letter with words, numbers and punctuation in the correct order
  4. The message is deleted from the group only after the file is saved; a failed save leaves it there and logs the error
  5. `npm test` passes with new offline tests for Arabic, English and mixed text, and the README describes the feature
**Plans**: TBD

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
| 6. Typed text to DOCX with Arabic support | v3.1 | 1/1 | Complete    | 2026-12-03 |

## Candidate Work for v4.0

From the 2026-12-01 code review ([audit §4](./milestones/v3.0-MILESTONE-AUDIT.md#4-code-review-2026-12-01)):

- ~~Inbound type detection, batch `continue`, `fileName` sanitising~~ (fixed 2026-12-01)
- ~~Retry cap / backoff for outbound files that permanently fail~~ (fixed 2026-12-01)
- ~~Keep deletions queued while disconnected~~ (fixed 2026-12-01)
- ~~Remove unused `Boom` import / `qrcode-terminal` / `printQRInTerminal`~~ (fixed 2026-12-01)
- Re-run and extend the live E2E suite
