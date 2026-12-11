"""Reshapes the original sprite sheets into the episode's look. Every transform is
applied identically to all 4 frames of each sheet, so blinks and mouths still line up.

  Earl (cajun_*.png -> earl_*.png): Earl Haffler is a heavy Texan, so the face gets
      wider and jowlier, the torso shorter and broader, the hat goes gray felt and the
      denim jacket becomes a charcoal suit.
  Kessler (kessler_*.png -> kramer_*.png): taller, wilder pompadour, longer face,
      and the cream patterned shirt under the brown jacket.
Output frames are 96 wide; Kramer's are 104 tall to make room for the hair.
Run: python tools/cast.py [--preview out.png]
"""
import os, sys, colorsys
from PIL import Image

ROOT = os.path.join(os.path.dirname(__file__), "..")
FW = 96

def hsv(p):
    r, g, b, a = p
    h, s, v = colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)
    return h * 360, s, v

def remap_rows(fr, rows_map, H):
    """rows_map: list of source row indices (or None) for each output row"""
    out = Image.new("RGBA", (FW, H), (0, 0, 0, 0)); s = fr.load(); o = out.load()
    for y, sy in enumerate(rows_map):
        if sy is None: continue
        for x in range(FW): o[x, y] = s[x, sy]
    return out

def stretch_x(fr, sx_for_row, anchor):
    W, H = fr.size; out = Image.new("RGBA", (W, H), (0, 0, 0, 0)); s = fr.load(); o = out.load()
    for y in range(H):
        k = sx_for_row(y)
        for x in range(W):
            sxp = round(anchor + (x - anchor) / k)
            if 0 <= sxp < W: o[x, y] = s[sxp, y]
    return out

def recolor(fr, fn):
    o = fr.load()
    for y in range(fr.height):
        for x in range(fr.width):
            p = o[x, y]
            if p[3] < 128: continue
            q = fn(x, y, p)
            if q: o[x, y] = q + (p[3],)
    return fr

def lum(p): return 0.3 * p[0] + 0.59 * p[1] + 0.11 * p[2]

# ---------------- Earl ----------------
def earl(fr):
    # rows: hat 13-44, face 45-60, collar 61-64, jacket 65-87.
    # Face +5 rows (jowls), jacket -2 rows (a touch squatter); bottom lands at 90 and the frame trims the rest.
    rows = list(range(0, 45))
    rows += [45 + int(i * 16 / 21) for i in range(21)]          # 16 face rows -> 21
    rows += list(range(61, 66))                                   # collar
    rows += list(range(66, 70)) + list(range(72, 88))             # jacket minus 2 rows
    rows += [None] * (96 - len(rows))
    fr = remap_rows(fr, rows, 96)
    def sx(y):
        if y < 46: return 1.16                                    # bigger hat to match the bigger man
        if y < 56: return 1.3                                     # full cheeks
        if y < 68: return 1.42                                    # jowls into the neck
        return 1.5                                                # broad body
    fr = stretch_x(fr, sx, anchor=47)
    def col(x, y, p):
        h, s, v = hsv(p)
        if y < 48 and 25 <= h <= 60 and s > 0.15 and v > 0.45:     # tan hat -> gray felt
            L = lum(p); return (int(L * .86 + 8), int(L * .84 + 6), int(L * .78 + 4))
        if y >= 64 and 45 <= h <= 160 and s > 0.15 and v > 0.25:   # green shirt -> pale blue stripes, like the episode
            L = lum(p) / 255; k = 0.6 + 0.4 * L
            return (int(150 * k), int(176 * k), int(220 * k)) if x % 3 == 0 else (int(214 * k), int(226 * k), int(246 * k))
        if y >= 62 and 180 <= h <= 290 and v > 0.06:               # blue denim -> charcoal suit
            L = lum(p); return (int(L * .95 + 30), int(L * .95 + 30), int(L * 1.0 + 34))
    return recolor(fr, col)

# ---------------- Kramer ----------------
KH = 104
def kramer(fr):
    # rows: hair 0-30, face 31-56, jacket/shirt 57-87. Hair x1.3 taller, face x1.12 longer.
    rows = [int(i * 31 / 40) for i in range(40)]                  # 31 hair rows -> 40
    rows += [31 + int(i * 26 / 29) for i in range(29)]            # 26 face rows -> 29
    rows += list(range(57, 88))
    rows += [None] * (KH - len(rows))
    fr = remap_rows(fr, rows, KH)
    def sx(y): return 1.12 if y < 30 else 1.0                     # a little wider up top: more hair
    fr = stretch_x(fr, sx, anchor=34)
    def col(x, y, p):
        h, s, v = hsv(p)
        if y >= 60 and 80 <= h <= 175 and s > 0.15:                # green shirt -> cream with a small print
            L = lum(p) / 255
            base = (int(236 * (0.55 + 0.45 * L)), int(224 * (0.55 + 0.45 * L)), int(190 * (0.55 + 0.45 * L)))
            if (x + 2 * y) % 6 == 0: return (base[0] - 70, base[1] - 80, base[2] - 90)
            return base
    return recolor(fr, col)

def build(src, dst, fn, H):
    for kind in ("idle", "talk"):
        sheet = Image.open(os.path.join(ROOT, f"{src}_{kind}.png")).convert("RGBA")
        out = Image.new("RGBA", (FW * 4, H), (0, 0, 0, 0))
        for i in range(4): out.alpha_composite(fn(sheet.crop((i * FW, 0, (i + 1) * FW, 96))), (i * FW, 0))
        out.save(os.path.join(ROOT, f"{dst}_{kind}.png"))

if __name__ == "__main__":
    build("cajun", "earl", earl, 96)
    build("kessler", "kramer", kramer, KH)
    if "--preview" in sys.argv:
        sheet = Image.new("RGBA", (FW * 4, 96 + KH + 8), (60, 188, 252, 255))
        for r, (n, h, y0) in enumerate((("earl", 96, 0), ("kramer", KH, 104))):
            for c, k in enumerate(("idle", "talk")):
                im = Image.open(os.path.join(ROOT, f"{n}_{k}.png"))
                sheet.alpha_composite(im.crop((0, 0, FW, h)), (c * 192, y0)); sheet.alpha_composite(im.crop((FW, 0, 2 * FW, h)), (c * 192 + 96, y0))
        sheet.resize((sheet.width * 4, sheet.height * 4), Image.NEAREST).save(sys.argv[sys.argv.index("--preview") + 1])
