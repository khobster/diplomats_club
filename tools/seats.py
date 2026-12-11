"""Draws the seated half of Earl and Kessler (club chair + legs) as pixel art on the
sprites' own 96px grid, so it matches their outlines and shading.

Each figure gets two layers, both in the sprite's RAW orientation (the game mirrors the
whole seated figure so they face each other):
  <name>_seat_back.png   chair back, far arm, cushion, base: drawn behind the sprite
  <name>_seat_front.png  lap, legs, shoes: drawn in front of the sprite
Run: python tools/seats.py [--preview out.png]
"""
import sys
from PIL import Image, ImageDraw

W, H = 150, 142          # canvas, in sprite pixels
OUTLINE = (20, 12, 16, 255)

MAT = {   # base, highlight, shadow
    "leather": ((196, 132, 48), (232, 178, 92), (140, 86, 26)),
    "leather_dk": ((150, 96, 34), (186, 130, 60), (104, 62, 18)),
    "wood": ((92, 54, 26), (128, 80, 40), (58, 32, 14)),
    "gray": ((122, 124, 134), (168, 170, 180), (78, 80, 90)),
    "khaki": ((214, 190, 140), (240, 222, 178), (166, 138, 92)),
    "boot": ((112, 60, 28), (156, 92, 44), (64, 32, 14)),
    "loafer": ((84, 46, 22), (124, 74, 38), (46, 24, 10)),
    "sole": ((34, 22, 18), (60, 44, 36), (20, 12, 10)),
}
IDS = {k: i + 1 for i, k in enumerate(MAT)}
NAMES = {v: k for k, v in IDS.items()}

def render(mat_img, details=()):
    """material-index image -> shaded, outlined RGBA"""
    m = mat_img.load(); out = Image.new("RGBA", (W, H), (0, 0, 0, 0)); o = out.load()
    for y in range(H):
        for x in range(W):
            k = m[x, y]
            if not k: continue
            base, hi, sh = MAT[NAMES[k]]
            nb = lambda dx, dy: m[x+dx, y+dy] if 0 <= x+dx < W and 0 <= y+dy < H else 0
            if not nb(-1, 0) or not nb(1, 0) or not nb(0, -1) or not nb(0, 1):
                o[x, y] = OUTLINE; continue
            if nb(0, 1) != k or nb(-1, 0) != k and nb(-1,0) > k: o[x, y] = OUTLINE; continue  # seam with the part below / in front
            if nb(0, -1) != k or nb(0, -2) != k: c = hi
            elif nb(0, 2) != k or nb(0, 3) != k: c = sh
            else: c = base
            o[x, y] = c + (255,)
    for (x, y, rgb) in details:
        if 0 <= x < W and 0 <= y < H and o[x, y][3]: o[x, y] = rgb + (255,)
    return out

def figure(hx, F, pants, shoe, sprawl, ox):
    """hx: hip x in sprite coords; F: facing (-1 left, +1 right); ox: sprite x offset on canvas"""
    X = lambda dx: ox + hx + F * dx            # 'forward' distance from the hip -> canvas x
    def box(a, b, y0, y1):                      # rect between two forward distances
        x0, x1 = sorted((X(a), X(b))); return [x0, y0, x1, y1]
    back = Image.new("L", (W, H), 0); db = ImageDraw.Draw(back)
    front = Image.new("L", (W, H), 0); df = ImageDraw.Draw(front)
    L, LD, WD = IDS["leather"], IDS["leather_dk"], IDS["wood"]

    # --- club chair, side view ---
    db.rectangle(box(-30, -26, 124, 131), fill=WD); db.rectangle(box(26, 30, 124, 131), fill=WD)   # feet
    db.rounded_rectangle(box(-34, 32, 102, 125), radius=4, fill=LD)                                 # base
    db.rounded_rectangle(box(-38, -16, 30, 112), radius=8, fill=L)                                  # tall back
    db.rounded_rectangle(box(-36, 26, 72, 94), radius=6, fill=LD)                                   # far arm
    cx = X(26); db.ellipse([cx - 9, 71, cx + 9, 95], fill=LD)                                       # its rolled front
    db.rounded_rectangle(box(-28, 34, 92, 104), radius=5, fill=L)                                   # seat cushion

    # --- legs ---
    P = IDS[pants]; S = IDS[shoe]; SO = IDS["sole"]
    knee, kneey = 34, 92 + sprawl
    df.polygon([(X(-26), 84), (X(knee), 85 + sprawl), (X(knee), 99 + sprawl), (X(-26), 100)], fill=P)   # lap + thigh
    df.ellipse([min(X(knee - 7), X(knee + 7)), kneey - 7, max(X(knee - 7), X(knee + 7)), kneey + 7], fill=P)
    ank = knee + 2 + sprawl * 4                                                                     # sprawl kicks the foot out
    df.polygon([(X(knee - 7), kneey), (X(knee + 6), kneey), (X(ank + 6), 128), (X(ank - 6), 128)], fill=P)  # shin
    if shoe == "boot":   # cowboy boot: shaft up the shin, pointed toe, heel
        df.polygon([(X(ank - 7 - sprawl), 112), (X(ank + 7), 112), (X(ank + 7), 128), (X(ank - 7), 128)], fill=S)
        df.polygon([(X(ank - 8), 127), (X(ank + 10), 127), (X(ank + 22), 133), (X(ank + 22), 136), (X(ank - 8), 136)], fill=S)
        df.rectangle(box(ank - 8, ank - 3, 136, 139), fill=SO); df.rectangle(box(ank + 2, ank + 22, 136, 137), fill=SO)
    else:                # loafer
        df.polygon([(X(ank - 7), 127), (X(ank + 8), 127), (X(ank + 19), 132), (X(ank + 19), 136), (X(ank - 7), 136)], fill=S)
        df.rectangle(box(ank - 7, ank + 19, 136, 138), fill=SO)

    # details: trouser crease along the thigh, chair buttons
    det = []
    crease = MAT[pants][1]
    for d in range(-10, knee - 4): det.append((X(d), 91 + round(sprawl * (d + 10) / (knee + 10)), crease))
    btn = MAT["leather"][2]
    for y in (48, 62, 76):
        for d in (-31, -23): det.append((X(d), y, btn)); det.append((X(d) + 1, y, btn))
    return render(back), render(front, det)

CAST = {
    # Earl's raw sprite faces left (F=-1); he sprawls: thighs sloped, boots kicked out
    "earl":    dict(hx=48, F=-1, pants="gray",  shoe="boot",   sprawl=3, ox=44),
    # Kessler's raw sprite faces right; knees up, feet planted, ready to spring
    "kessler": dict(hx=40, F=1,  pants="khaki", shoe="loafer", sprawl=0, ox=8),
}

if __name__ == "__main__":
    import os
    root = os.path.join(os.path.dirname(__file__), "..")
    previews = []
    for name, c in CAST.items():
        b, f = figure(**c)
        b.save(os.path.join(root, f"{name}_seat_back.png")); f.save(os.path.join(root, f"{name}_seat_front.png"))
        if "--preview" in sys.argv:
            spr = Image.open(os.path.join(root, ("cajun" if name == "earl" else name) + "_idle.png")).convert("RGBA").crop((0, 0, 96, 96))
            comp = Image.new("RGBA", (W, H), (60, 70, 160, 255))
            comp.alpha_composite(b); comp.alpha_composite(spr, (c["ox"], 0)); comp.alpha_composite(f)
            previews.append(comp.transpose(Image.FLIP_LEFT_RIGHT))
    if previews:
        sheet = Image.new("RGBA", (W * 2 + 10, H), (0, 0, 0, 255))
        sheet.paste(previews[0], (0, 0)); sheet.paste(previews[1], (W + 10, 0))
        sheet.resize((sheet.width * 4, sheet.height * 4), Image.NEAREST).save(sys.argv[sys.argv.index("--preview") + 1])
