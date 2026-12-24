---
name: embroidery-files
description: Read, convert, preview or print embroidery stitch files (DST, PES, JEF, EXP). Use when the user wants to convert a stitch file to another format, check its stitch count, size or color stops, see a drawing of it, or get a PDF sheet.
---
Run the script with Node. It works on the user's machine and uploads nothing.

    node "${CLAUDE_SKILL_DIR}/scripts/embroidery.js" info FILE
    node "${CLAUDE_SKILL_DIR}/scripts/embroidery.js" convert FILE --to dst|pes|jef|exp [--out PATH]
    node "${CLAUDE_SKILL_DIR}/scripts/embroidery.js" preview FILE [--out drawing.svg]
    node "${CLAUDE_SKILL_DIR}/scripts/embroidery.js" pdf FILE [--out sheet.pdf]

Tell the user:
- Conversion keeps the stitches as they are. It does not resize or digitize; a picture cannot become a stitch file here.
- DST and EXP hold no thread colors, so colors shown for them are stand-ins.
- Sew a test on scrap fabric before production.
