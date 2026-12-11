"""Draws the lounge couch Earl and Kessler share, as pixel art at sprite resolution
(the lounge scene is 256x128 and one scene unit is one sprite pixel), with the same
near-black outlines and three-tone shading as the character sprites.

  couch_back.png   back and cushions, drawn behind the two sprites
  couch_front.png  the rolled arms, drawn in front of them
Run: python tools/couch.py [--preview out.png]
"""
import os, sys
from PIL import Image, ImageDraw

W, H = 256, 128
OUTLINE = (20, 12, 16, 255)
MAT = {   # base, highlight, shadow: the butterscotch leather from the episode
    "leather":    ((198, 136, 52), (234, 182, 96), (146, 90, 30)),
    "cushion":    ((210, 148, 62), (240, 192, 108), (160, 100, 36)),
    "arm":        ((186, 124, 44), (226, 172, 88), (132, 80, 24)),
}
IDS = {k: i + 1 for i, k in enumerate(MAT)}
NAMES = {v: k for k, v in IDS.items()}

def render(mat_img, details=()):
    m = mat_img.load(); out = Image.new("RGBA", (W, H), (0, 0, 0, 0)); o = out.load()
    nb = lambda x, y: m[x, y] if 0 <= x < W and 0 <= y < H else 0
    for y in range(H):
        for x in range(W):
            k = m[x, y]
            if not k: continue
            base, hi, sh = MAT[NAMES[k]]
            edge_bottom = y == H - 1            # the frame cuts the couch off; no outline there
            if not nb(x-1, y) or not nb(x+1, y) or not nb(x, y-1) or (not nb(x, y+1) and not edge_bottom):
                o[x, y] = OUTLINE; continue
            if nb(x, y+1) not in (k, 0) or nb(x+1, y) not in (k, 0) and nb(x+1, y) > k:
                o[x, y] = OUTLINE; continue      # seam where one part meets the next
            if nb(x, y-1) != k or nb(x, y-2) != k: c = hi
            elif nb(x+1, y) != k or nb(x+2, y) != k: c = sh
            else: c = base
            o[x, y] = c + (255,)
    for (x, y, rgb) in details:
        if o[x, y][3]: o[x, y] = rgb + (255,)
    return out

def couch():
    back = Image.new("L", (W, H), 0); db = ImageDraw.Draw(back)
    front = Image.new("L", (W, H), 0); df = ImageDraw.Draw(front)
    db.rounded_rectangle([18, 86, 237, 140], radius=10, fill=IDS["leather"])          # frame of the back
    db.rounded_rectangle([30, 80, 128, 140], radius=8, fill=IDS["cushion"])           # Earl's back cushion
    db.rounded_rectangle([128, 80, 226, 140], radius=8, fill=IDS["cushion"])          # Kessler's back cushion
    for x0 in (6, 216):                                                              # rolled arms, in front
        df.rounded_rectangle([x0, 100, x0 + 34, 140], radius=6, fill=IDS["arm"])
        df.ellipse([x0 - 2, 92, x0 + 36, 112], fill=IDS["arm"])
    det = []
    for cx in (79, 177):                                                              # tufting buttons
        for dx in (-30, 0, 30):
            for y in (96, 112):
                det += [(cx + dx, y, MAT["cushion"][2]), (cx + dx + 1, y, MAT["cushion"][2])]
    return render(back, det), render(front)

if __name__ == "__main__":
    root = os.path.join(os.path.dirname(__file__), "..")
    b, f = couch()
    b.save(os.path.join(root, "couch_back.png")); f.save(os.path.join(root, "couch_front.png"))
    if "--preview" in sys.argv:
        comp = Image.new("RGBA", (W, H), (60, 188, 252, 255))
        comp.alpha_composite(b)
        for name, left in (("cajun", 36), ("kessler", 124)):
            spr = Image.open(os.path.join(root, f"{name}_idle.png")).convert("RGBA").crop((0, 0, 96, 96)).transpose(Image.FLIP_LEFT_RIGHT)
            comp.alpha_composite(spr, (left, H - 88))
        comp.alpha_composite(f)
        comp.resize((W * 4, H * 4), Image.NEAREST).save(sys.argv[sys.argv.index("--preview") + 1])
