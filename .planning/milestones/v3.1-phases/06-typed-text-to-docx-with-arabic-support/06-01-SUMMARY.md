---
phase: 06-typed-text-to-docx-with-arabic-support
plan: 01
subsystem: inbound-sync
tags: [docx, arabic, bidi, baileys]
provides:
  - Typed "send me" messages saved as Calibri .docx files in IN_DIR
  - Per-line Arabic/English direction with mixed-language runs
affects: []
actuals:
  tasks: 3
  commits: 2
tech-stack:
  added: [docx 9.16.2, fflate (tests)]
  patterns: [reserve-then-rename file publishing]
key-files:
  created: [tests/text-docx.test.js]
  modified: [watcher.js, tests/inbound.test.js, package.json, package-lock.json, README.md]
key-decisions:
  - Calibri 14 pt; direction per line from the first letter
  - File name from the first 8 words
requirements-completed: [TEXT-01, TEXT-02, DOCX-01, DOCX-02, DOCX-03, FONT-01, BIDI-01, BIDI-02, CLEAN-01, QUAL-01, QUAL-02]
completed: 2026-12-03
status: complete
---

# Phase 6 Plan 01: Typed text to DOCX Summary

**Typed messages in "send me" now arrive in the `in` folder as Calibri Word documents with correct Arabic, English and mixed layout.**

## Task Commits
1. Tasks 1 and 2 (pipeline, direction handling, tests) - `30c58e3`
2. Task 3 (README) - `0d8d9c1`

## Deviations from Plan
- Node requirement is documented as 20, not 22.12, and no `engines` field was added: the docx CommonJS build is self-contained. npm may print an engine warning for nanoid on Node 20. Not tested on Node 20 (development machine has Node 24).
- Tasks 1 and 2 share one commit.
- One existing test asserted that typed text is ignored; its text message was replaced by a reaction.
- Self-review found four defects, fixed with tests before commit: tatweel split Arabic words; Arabic ligature symbols were not right-to-left; spaced number ranges read backwards in Arabic; words such as CURRENT became page-number fields.

## Verification
- `npm test`: 106 passing.
- Sample documents opened in Microsoft Word: reading order, alignment and Calibri confirmed; rendering inspected as an image. PDF export from Word automation hung and was replaced by Word's own picture rendering.

## Dependency audit
`npm audit --omit=dev` reports 3 advisories (music-metadata, sharp, ws), all under Baileys; none involve docx.
