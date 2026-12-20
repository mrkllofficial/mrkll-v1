#!/usr/bin/env python3
"""Builds web-ready copies of the photos in images/ into images/opt/.

The originals stay untouched in images/ (source of truth). Each photo gets
a JPEG and a WebP copy with the SAME framing and a lowercase name, re-encoded
and capped in size (long edge 2000 px, "-mobile" images 1080 px wide), so the
site looks the same but downloads a fraction of the bytes. Lowercase names
also fix files like records-desktop.JPG on case-sensitive hosts (Vercel).

  python3 scripts/optimize-images.py          # (re)build everything
  python3 scripts/optimize-images.py --check  # exit 1 if a copy is missing

Requires Pillow with WebP support.
"""

import os
import sys
from PIL import Image, ImageOps

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "images")
OUT = os.path.join(SRC, "opt")
PHOTO_EXT = (".jpg", ".jpeg")
ICONS = (("favicon-32.png", 32), ("apple-touch-icon.png", 180), ("icon-192.png", 192), ("icon-512.png", 512))

# Photos supplied already compressed and at (or below) their web size: a
# second lossy pass at the default quality visibly softens them (grain,
# fine print). For these the copies avoid re-compression where possible:
#   "jpeg": None keeps the master's JPEG bytes as they are; a number
#           re-encodes at that quality instead of the default 82.
#   "webp": the WebP quality (default 80), or
#   "webp_source": the original WebP as supplied, copied byte for byte when
#           it has exactly the master's pixel size (no re-encoding at all).
PRESERVE = {
    "img-19-clothing-hero": {"jpeg": 92, "webp_source": "public/images/incoming/2026-12-20-clothing-page.webp"},
    "img-40-records-artist": {"jpeg": None, "webp": 80},
    "img-22-rental-hero": {"jpeg": 90, "webp_source": "public/images/incoming/2026-12-20-rental-room.webp"},
}


def photos():
    for name in sorted(os.listdir(SRC)):
        path = os.path.join(SRC, name)
        if os.path.isfile(path) and name.lower().endswith(PHOTO_EXT):
            yield name, os.path.splitext(name)[0].lower()


def target_size(name, w, h):
    if "-mobile" in name.lower():
        scale = min(1.0, 1080 / w)
    else:
        scale = min(1.0, 2000 / max(w, h))
    return max(1, round(w * scale)), max(1, round(h * scale))


def copy(src, dst):
    with open(src, "rb") as fin, open(dst, "wb") as fout:
        fout.write(fin.read())


def build():
    os.makedirs(OUT, exist_ok=True)
    before = after = 0
    for name, base in photos():
        src = os.path.join(SRC, name)
        im = ImageOps.exif_transpose(Image.open(src)).convert("RGB")
        size = target_size(name, im.width, im.height)
        if size != im.size:
            im = im.resize(size, Image.LANCZOS)
        jpg = os.path.join(OUT, base + ".jpg")
        webp = os.path.join(OUT, base + ".webp")
        keep = PRESERVE.get(base, {})
        same_size = size == Image.open(src).size
        if keep.get("jpeg", 0) is None and same_size:
            copy(src, jpg)
        else:
            im.save(jpg, "JPEG", quality=keep.get("jpeg") or 82, optimize=True, progressive=True)
            # Already well compressed at the right size: keep the original bytes.
            if same_size and os.path.getsize(jpg) >= os.path.getsize(src):
                copy(src, jpg)
        original_webp = keep.get("webp_source") and os.path.join(ROOT, keep["webp_source"])
        if original_webp and Image.open(original_webp).size == size:
            copy(original_webp, webp)
        else:
            im.save(webp, "WEBP", quality=keep.get("webp", 80), method=6)
        before += os.path.getsize(src)
        after += os.path.getsize(jpg)
        print(f"{name:44s} {size[0]}x{size[1]}  {os.path.getsize(src)//1024:>6} KB -> jpg {os.path.getsize(jpg)//1024:>4} KB, webp {os.path.getsize(webp)//1024:>4} KB")

    logo = Image.open(os.path.join(SRC, "favicon.png")).convert("RGBA")
    for file, px in ICONS:
        logo.resize((px, px), Image.LANCZOS).save(os.path.join(SRC, file), optimize=True)

    # Social sharing image (1200x630), cropped from the home hero.
    og = ImageOps.exif_transpose(Image.open(os.path.join(SRC, "IMG-32-home-hero.jpg"))).convert("RGB")
    ImageOps.fit(og, (1200, 630), Image.LANCZOS).save(os.path.join(OUT, "og-mrkll.jpg"), "JPEG", quality=82, optimize=True, progressive=True)
    print(f"\nphotos: {before / 1e6:.1f} MB -> {after / 1e6:.1f} MB (JPEG copies)")


def check():
    missing = [f"opt/{base}{ext}" for _name, base in photos() for ext in (".jpg", ".webp")
               if not os.path.exists(os.path.join(OUT, base + ext))]
    missing += [f for f, _px in ICONS if not os.path.exists(os.path.join(SRC, f))]
    if not os.path.exists(os.path.join(OUT, "og-mrkll.jpg")):
        missing.append("opt/og-mrkll.jpg")
    if missing:
        print("missing:", ", ".join(missing))
        return 1
    print("images/opt is complete")
    return 0


if __name__ == "__main__":
    sys.exit(check() if "--check" in sys.argv else (build() or 0))
