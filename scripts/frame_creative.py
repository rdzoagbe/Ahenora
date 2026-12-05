"""App Store creative assets: the product page header and the search result.

Usage: python3 scripts/frame_creative.py <raw_dir> <out_dir> [lang]

`raw_dir` is what scripts/store_capture.py wrote (phone viewport). Sizes and
safe areas are Apple's (App Store Connect Help, "Creative assets
specifications", read 2026-12-05):

    header          3840x1646 PNG   art safe area 1646x661  at (1097, 493)
    search results  3840x2560       art safe area 2168x1030 at (836, 765)

Everything a person must be able to read sits inside the safe area; the rest
of the canvas is background that a device may crop.
"""
import os, sys
from PIL import Image, ImageDraw, ImageFont, ImageFilter

RAW, OUT = sys.argv[1], sys.argv[2]
LANG = sys.argv[3] if len(sys.argv) > 3 else "en"
os.makedirs(OUT, exist_ok=True)

GOLD, ORANGE = (250, 178, 46), (211, 84, 0)
FONT_B = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
FONT_R = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
COPY = {
    "en": ("Chores kids\nwant to finish", "Stars, a weekend treat,\npocket money on time"),
    "fr": ("Des corvées qu'ils\nont envie de finir", "Des étoiles, une récompense,\nl'argent de poche à l'heure"),
}
HEAD, SUB = COPY[LANG]


def gradient(w, h):
    img = Image.new("RGB", (w, h))
    d = ImageDraw.Draw(img)
    for y in range(h):
        t = (y / (h - 1)) ** 1.15
        d.line([(0, y), (w, y)], fill=tuple(int(GOLD[i] + (ORANGE[i] - GOLD[i]) * t) for i in range(3)))
    return img.convert("RGBA")


def phone(name, width):
    im = Image.open(os.path.join(RAW, name)).convert("RGB")
    im = im.resize((width, int(im.height * width / im.width)), Image.LANCZOS)
    mask = Image.new("L", im.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, *im.size], radius=width // 9, fill=255)
    im = im.convert("RGBA"); im.putalpha(mask)
    return im


def place(canvas, im, x, y):
    sh = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    ImageDraw.Draw(sh).rounded_rectangle([x + 14, y + 34, x + im.width + 14, y + im.height + 34],
                                         radius=im.width // 9, fill=(60, 20, 0, 120))
    canvas.alpha_composite(sh.filter(ImageFilter.GaussianBlur(40)))
    canvas.alpha_composite(im, (x, y))


def fit(draw, text, path, box_w, box_h, start):
    for size in range(start, 20, -4):
        f = ImageFont.truetype(path, size)
        l, t, r, b = draw.multiline_textbbox((0, 0), text, font=f, spacing=size // 5)
        if r - l <= box_w and b - t <= box_h:
            return f, r - l, b - t
    raise SystemExit("text does not fit")


def text_block(canvas, box, align):
    """Headline and subhead, vertically centred in box = (x, y, w, h)."""
    x, y, w, h = box
    pad = 50  # keep the words off the very edge of the safe area
    x, y, w, h = x + pad, y + pad, w - 2 * pad, h - 2 * pad
    d = ImageDraw.Draw(canvas)
    hf, hw, hh = fit(d, HEAD, FONT_B, w, int(h * 0.50), 260)
    sf, sw, sh = fit(d, SUB, FONT_R, w, int(h * 0.24), int(hf.size * 0.45))
    # textbbox heights leave out the descender room of the last line.
    hh += hf.size // 4
    gap = int(h * 0.09)
    top = y + (h - hh - gap - sh) // 2
    for txt, f, tw, yy in ((HEAD, hf, hw, top), (SUB, sf, sw, top + hh + gap)):
        xx = x + (w - tw) // 2 if align == "center" else x
        d.multiline_text((xx, yy), txt, font=f, fill=(255, 255, 255), spacing=f.size // 5, align=align)


# Header: words in the safe area, the app either side of it.
W, H = 3840, 1646
c = gradient(W, H)
place(c, phone("01-kids.png", 760), 170, 150)
place(c, phone("02-people.png", 760), W - 170 - 760, 150)
text_block(c, (1097, 493, 1646, 661), "center")
c.convert("RGB").save(os.path.join(OUT, "header-3840x1646.png"), "PNG", optimize=True)

# Search result: words on the left of the safe area, the child's page on the
# right, its top (stars, today's jobs) inside the safe area.
W, H = 3840, 2560
c = gradient(W, H)
sx, sy, sw_, sh_ = 836, 765, 2168, 1030
pw = 860
place(c, phone("01-kids.png", pw), sx + sw_ - pw, sy)
text_block(c, (sx, sy, sw_ - pw - 110, sh_), "left")
c.convert("RGB").save(os.path.join(OUT, "search-3840x2560.png"), "PNG", optimize=True)
print("creative assets written to", OUT)
