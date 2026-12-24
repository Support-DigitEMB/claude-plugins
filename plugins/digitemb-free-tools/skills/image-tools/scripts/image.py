#!/usr/bin/env python3
"""DigitEMB picture tools: info, convert, resize, crop, rotate, flip, compress, trace (to SVG). Local only; needs Pillow."""
import argparse, json, os, subprocess, sys, tempfile
try:
    from PIL import Image, ImageOps
except ImportError:
    sys.exit("Pillow is needed: pip install Pillow")

a = argparse.ArgumentParser()
a.add_argument("command", choices=["info", "convert", "resize", "crop", "rotate", "flip", "compress", "trace"])
a.add_argument("file")
a.add_argument("--out")
a.add_argument("--width", type=int)
a.add_argument("--height", type=int)
a.add_argument("--box", help="crop: left,top,width,height")
a.add_argument("--degrees", type=int, help="rotate clockwise")
a.add_argument("--direction", choices=["horizontal", "vertical"])
a.add_argument("--quality", type=int, default=85)
a.add_argument("--colors", type=int, default=8, help="trace: 2-16")
a.add_argument("--mono", action="store_true", help="trace: one colour")
a = a.parse_args()

src = Image.open(a.file)
if a.command == "info":
    dpi = src.info.get("dpi")
    print(json.dumps({"format": src.format, "width": src.width, "height": src.height, "mode": src.mode,
                      "dpi": [round(float(v)) for v in dpi] if dpi else None, "bytes": os.path.getsize(a.file)}))
    sys.exit()
if not a.out:
    sys.exit("--out is required")
if os.path.exists(a.out):
    sys.exit(a.out + " already exists; give another --out")
if getattr(src, "n_frames", 1) > 1:
    print("note: only the first frame is used", file=sys.stderr)
im = ImageOps.exif_transpose(src)

if a.command == "trace":
    im = im.convert("RGBA")
    full = im.size
    scale = min(1.0, (1_500_000 / (im.width * im.height)) ** 0.5)
    if scale < 1:
        im = im.resize((max(1, round(im.width * scale)), max(1, round(im.height * scale))), Image.LANCZOS)
    with tempfile.NamedTemporaryFile(delete=False) as t:
        t.write(im.tobytes())
    try:
        opt = {"mode": "mono" if a.mono else "color", "colors": max(2, min(16, a.colors)), "removeWhite": True,
               "invert": False, "smooth": 40, "specks": 4, "detail": 60, "off": [], "outW": full[0], "outH": full[1]}
        sys.exit(subprocess.run(["node", os.path.join(os.path.dirname(os.path.abspath(__file__)), "trace.js"),
                                 t.name, str(im.width), str(im.height), json.dumps(opt), a.out]).returncode)
    finally:
        os.unlink(t.name)

if a.command == "resize":
    if not (a.width or a.height):
        sys.exit("give --width and/or --height")
    w = a.width or round(im.width * a.height / im.height)
    h = a.height or round(im.height * a.width / im.width)
    im = im.resize((w, h), Image.LANCZOS)
elif a.command == "crop":
    l, t_, w, h = (int(v) for v in a.box.split(","))
    if l < 0 or t_ < 0 or w < 1 or h < 1 or l + w > im.width or t_ + h > im.height:
        sys.exit("the box is outside the picture")
    im = im.crop((l, t_, l + w, t_ + h))
elif a.command == "rotate":
    im = im.rotate(-a.degrees, expand=True)
elif a.command == "flip":
    im = ImageOps.mirror(im) if a.direction != "vertical" else ImageOps.flip(im)

ext = os.path.splitext(a.out)[1].lower()
if ext in (".jpg", ".jpeg") and im.mode != "RGB":
    im = im.convert("RGBA")
    bg = Image.new("RGB", im.size, "white")
    bg.paste(im, mask=im.getchannel("A"))
    im = bg
kw = {"quality": a.quality} if ext in (".jpg", ".jpeg", ".webp") else {}
if ext == ".png":
    kw = {"optimize": True}
if src.info.get("dpi"):
    kw["dpi"] = src.info["dpi"]
im.save(a.out, **kw)
print(f"saved {a.out} {im.width}x{im.height} {os.path.getsize(a.out)} bytes")
