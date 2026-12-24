---
name: image-tools
description: Convert pictures between JPG, PNG and WebP, resize, crop, rotate, flip or compress them, check size and DPI, or trace a logo PNG/JPG into an SVG. Use when the user asks to convert, shrink or vectorize a picture.
---
Needs Python with Pillow; tracing also needs Node. Everything runs locally and the source file is never changed.

    python3 "${CLAUDE_SKILL_DIR}/scripts/image.py" info FILE
    python3 "${CLAUDE_SKILL_DIR}/scripts/image.py" convert FILE --out name.webp [--quality 85]
    python3 "${CLAUDE_SKILL_DIR}/scripts/image.py" resize FILE --width 800 --out name.png
    python3 "${CLAUDE_SKILL_DIR}/scripts/image.py" crop FILE --box 0,0,500,500 --out name.png
    python3 "${CLAUDE_SKILL_DIR}/scripts/image.py" rotate FILE --degrees 90 --out name.png
    python3 "${CLAUDE_SKILL_DIR}/scripts/image.py" flip FILE --direction horizontal --out name.png
    python3 "${CLAUDE_SKILL_DIR}/scripts/image.py" compress FILE --out small.jpg --quality 70
    python3 "${CLAUDE_SKILL_DIR}/scripts/image.py" trace FILE --out name.svg [--colors 8 | --mono]

Tracing suits flat logos and line art, not photos; say so and ask the user to look at the SVG.
