"""Refresh glyphs.json, the outlines of the lettering. Needs fontTools; build.py does not."""
import json
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

# key: (text, tracking in thousandths of an em, whether to kern)
SOURCES = {
    "name": ("doorman", -20, False),
    "line1": ("Claude asks for sudo.", -10, True),
    "line2": ("You decide, command by command.", -10, True),
}
HERE = Path(__file__).parent

font = TTFont(HERE / "fonts" / "instrument-sans-latin-600-normal.woff")
glyphs, cmap = font.getGlyphSet(), font.getBestCmap()
scale = 1000 / font["head"].unitsPerEm


def kern_tables():
    gpos = font["GPOS"].table
    indices = {
        i for f in gpos.FeatureList.FeatureRecord if f.FeatureTag == "kern" for i in f.Feature.LookupListIndex
    }
    for i in sorted(indices):
        for table in gpos.LookupList.Lookup[i].SubTable:
            yield table.ExtSubTable if table.LookupType == 9 else table


KERN_TABLES = list(kern_tables())


def kerning(left, right):
    for table in KERN_TABLES:
        if left not in table.Coverage.glyphs:
            continue
        if table.Format == 1:
            pairs = table.PairSet[table.Coverage.glyphs.index(left)].PairValueRecord
            value = next((p.Value1 for p in pairs if p.SecondGlyph == right), None)
            if value is None:
                continue
        else:
            first = table.ClassDef1.classDefs.get(left, 0)
            second = table.ClassDef2.classDefs.get(right, 0)
            value = table.Class1Record[first].Class2Record[second].Value1
        return getattr(value, "XAdvance", 0)
    return 0


def outline(text, tracking, kern):
    pen = SVGPathPen(glyphs, ntos=lambda v: f"{v:.1f}".rstrip("0").rstrip("."))
    names = [cmap[ord(char)] for char in text]
    x = 0
    for name, following in zip(names, [*names[1:], None]):
        glyphs[name].draw(TransformPen(pen, (scale, 0, 0, -scale, x, 0)))
        x += glyphs[name].width * scale + tracking
        if kern and following:
            x += kerning(name, following) * scale
    return {"text": text, "width": round(x - tracking, 1), "path": pen.getCommands()}


out = {key: outline(*source) for key, source in SOURCES.items()}
(HERE / "glyphs.json").write_text(json.dumps(out, indent=1) + "\n")
