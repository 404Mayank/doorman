"""Refresh name.json, the outlines of the name. Needs fontTools; build.py does not."""
import json
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

NAME = "doorman"
TRACKING = -20  # font units per 1000, between letters
HERE = Path(__file__).parent

font = TTFont(HERE / "fonts" / "instrument-sans-latin-600-normal.woff")
glyphs, cmap = font.getGlyphSet(), font.getBestCmap()
scale = 1000 / font["head"].unitsPerEm
pen = SVGPathPen(glyphs, ntos=lambda v: f"{v:.1f}".rstrip("0").rstrip("."))
x = 0
for char in NAME:
    glyph = glyphs[cmap[ord(char)]]
    glyph.draw(TransformPen(pen, (scale, 0, 0, -scale, x, 0)))
    x += glyph.width * scale + TRACKING
out = {"name": NAME, "unitsPerEm": 1000, "width": round(x - TRACKING, 1), "path": pen.getCommands()}
(HERE / "name.json").write_text(json.dumps(out, indent=1) + "\n")
