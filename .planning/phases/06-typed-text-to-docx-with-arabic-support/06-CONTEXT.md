# Phase 6: Typed text to DOCX with Arabic support - Context

**Gathered:** 2026-12-03
**Status:** Ready for planning

<domain>
## Phase Boundary

Typed text messages in the "send me" group become Calibri `.docx` files in `IN_DIR`, with correct Arabic, English and mixed-direction layout. Media handling and the outbound pipeline do not change. Requirements: TEXT-01, TEXT-02, DOCX-01..03, FONT-01, BIDI-01, BIDI-02, CLEAN-01, QUAL-01, QUAL-02.

</domain>

<decisions>
## Implementation Decisions

### Word library
- Use the `docx` npm package, version 9.16.2 (MIT) — **Reversibility:** costly — new runtime dependency that the document builder and its tests are written against

### Document appearance
- Calibri, 14 pt, for both Latin and complex-script (Arabic) text
- The document holds only the typed text; WhatsApp markers such as *bold* stay as literal characters

### Direction and alignment
- Each line is its own paragraph; Arabic lines are right-to-left and right-aligned, English lines left-to-right and left-aligned
- On a mixed line the first letter decides direction and alignment

### File name
- First 8 words of the text, cut at about 80 characters

### Decided autonomously
- [Direction] Q: 'Which direction for a line with no letters (only digits, emoji, punctuation, or empty)?' → Selected: 'Follow the previous line; leading ones follow the first letter in the message; left-to-right if the message has none' — local rule in one function
- [File name] Q: 'Fallback name when the text has no usable words?' → Selected: 'note_YYYY-MM-DD_HH-mm-ss.docx, the format already shown to the user' — naming helper only
- [File name] Q: 'How are slashes in the text handled in names?' → Selected: 'Replaced by spaces before sanitising, so text such as and/or or a link is not truncated' — naming helper only
- [Writing] Q: 'How to avoid partial or overwritten files?' → Selected: 'Write a temporary file, then publish under a name that is created exclusively; add a prefix on collision' — internal to the save helper
- [Input] Q: 'What about whitespace-only text or characters illegal in XML?' → Selected: 'Ignore whitespace-only text; strip only XML-illegal control characters' — one filter function
- [Runtime] Q: 'Does docx 9.16.2 raise the minimum Node version?' → Selected: 'No. Its nanoid dependency declares Node 22, but the CommonJS build used here is self-contained; document Node 20, which Baileys already requires' — documentation only (corrects an earlier assumption of Node 22)

### Claude's Discretion
- None

</decisions>

<code_context>
## Existing Code Insights

### Reusable Assets
- `watcher.js`: `sanitizeFilename`, `uniqueInboundPath`, `queueMessageDeletion`, `processInboundMessages` with injectable `inDir`, `download`, `deleteMessage`

### Established Patterns
- All app logic lives in `watcher.js`; helpers are exported for offline mocha tests under `tests/`
- A message is deleted only through `deleteMessage(msg.key)` after it has been handled

### Integration Points
- `processInboundMessages` currently skips any message where `getMessageMedia` returns null; typed text is handled at that point
- Text arrives as `message.conversation` or `message.extendedTextMessage.text`, possibly inside `ephemeralMessage`

</code_context>

<specifics>
## Specific Ideas

- "I want heavy arabic support": Calibri as the default font, not Arial; keep right and left alignment correct when switching between Arabic and English
- The development machine has Microsoft Word and Calibri, so layout can be checked in real Word

</specifics>

<deferred>
## Deferred Ideas

None — discussion stayed within phase scope

</deferred>
