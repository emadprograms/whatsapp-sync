# Retrospective

## Milestone: v3.1 — Text to DOCX

**Shipped:** 2026-12-03
**Phases:** 1 | **Plans:** 1

### What Was Built
Typed "send me" messages saved as Calibri .docx files with per-line Arabic/English direction.

### What Worked
Checking the layout in real Microsoft Word, not only in the XML.

### What Was Inefficient
Word PDF export through automation hung; Word's picture rendering worked instead.

### Key Lessons
- docx turns child strings such as "CURRENT" into fields: pass user text as `text`.
- The Arabic tatweel and ligature symbols need explicit right-to-left handling.
