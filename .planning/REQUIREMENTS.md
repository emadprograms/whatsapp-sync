# Requirements: whatsapp-sync — v3.1 Text to DOCX

**Defined:** 2026-12-03
**Core Value:** Reliable, unidirectional file transfers between WhatsApp and the local filesystem without complex bidirectional sync logic or race conditions.

## v3.1 Requirements

### Text Capture

- [x] **TEXT-01**: Text the user types in "send me" (including links, replies and disappearing messages) is saved to the `in` folder as a `.docx`
- [x] **TEXT-02**: Messages in other chats, media captions, reactions, edits and deletions create no document

### Document

- [x] **DOCX-01**: User gets one separate `.docx` per typed message, and it opens in Word
- [x] **DOCX-02**: The document holds the exact text (line breaks, emoji, all languages) with nothing added
- [x] **DOCX-03**: The file is named from the first words of the text (Arabic or English), with a Windows-safe name, a fallback name when there are no usable words, and no overwriting of existing files

### Arabic and Layout

- [x] **FONT-01**: Calibri is the default font for both Arabic and English text
- [x] **BIDI-01**: Arabic lines are right-to-left and right-aligned; English lines are left-to-right and left-aligned; direction switches line by line
- [x] **BIDI-02**: On a mixed line, the language of the first letter sets direction and alignment; the other language, numbers and punctuation still read in the correct order

### Cleanup

- [x] **CLEAN-01**: The typed message is deleted from the group only after the file is saved; if saving fails, the message stays and the error is logged

### Quality

- [x] **QUAL-01**: Offline tests cover text-to-document behaviour, including Arabic and mixed text, and the existing tests still pass
- [x] **QUAL-02**: The README describes the new behaviour

## Future Requirements

Not scheduled.

- **DEST-01**: Send the generated `.docx` to the "receive me" group or back to "send me"
- **GROUP-01**: Combine messages sent close together, or append to one document per day

## Out of Scope

| Feature | Reason |
|---------|--------|
| Posting the `.docx` back to WhatsApp | User chose the PC `in` folder |
| Merging several messages into one document | User chose one file per message |
| Added headers, timestamps or sender names in the document | The document holds only the typed text |
| Converting media captions to documents | Captions are not typed standalone messages; media handling stays as it is |
| Embedding the Calibri font in the file | Calibri ships with Windows and Office |

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| TEXT-01 | Phase 6 | Complete |
| TEXT-02 | Phase 6 | Complete |
| DOCX-01 | Phase 6 | Complete |
| DOCX-02 | Phase 6 | Complete |
| DOCX-03 | Phase 6 | Complete |
| FONT-01 | Phase 6 | Complete |
| BIDI-01 | Phase 6 | Complete |
| BIDI-02 | Phase 6 | Complete |
| CLEAN-01 | Phase 6 | Complete |
| QUAL-01 | Phase 6 | Complete |
| QUAL-02 | Phase 6 | Complete |

**Coverage:**
- v3.1 requirements: 11 total
- Mapped to phases: 11
- Unmapped: 0

---
*Requirements defined: 2026-12-03*
