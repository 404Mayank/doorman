"""Draw every logo file. SVGs need only Python 3; --png also needs rsvg-convert."""
import json
import subprocess
import sys
from pathlib import Path

SRC = Path(__file__).parent
OUT = SRC.parent

INK = "#15171A"
WHITE = "#F2F4F6"
BLUE_ON_DARK = "#7DB3F5"
BLUE_ON_LIGHT = "#3B7DD8"
GREY = "#A4ABB5"

# Geometry, in a 256 box. Widths and heights are multiples of 10 so that at the
# square's .8 scale every straight edge lands on a whole pixel at 32 px.
LEFT, TOP = 43, 8
HEIGHT = 210
OPEN = 100  # width of the open door
DROP = 30  # how far its free edge swings down
GAP = 10
SHUT = 60  # width of the shut door
RIGHT = LEFT + OPEN + GAP + SHUT
FLOOR = TOP + HEIGHT  # the shut door's foot, and the name's baseline

HASH_STROKE = 13.5
HASH_SPREAD = 15  # from the centre to each bar
HASH_WIDTH, HASH_HEIGHT = 74, 82

NAME_SIZE = 180
NAME_GAP = 32

GLYPHS = json.loads((SRC / "glyphs.json").read_text())


def door_with_hole(mask_id, box, door, hole, fill):
    return (
        f'<mask id="{mask_id}" maskUnits="userSpaceOnUse" x="0" y="0" width="{box}" height="{box}">'
        f'<path fill="#fff" d="M0 0H{box}V{box}H0z"/>{hole}</mask>\n  '
        f'<path fill="{fill}" mask="url(#{mask_id})" d="{door}"/>'
    )


def mark(fill, blue):
    x, y, s = OPEN / 2, HEIGHT / 2, HASH_SPREAD
    w, h = HASH_WIDTH / 2, HASH_HEIGHT / 2
    root_sign = (
        f'<path stroke="#000" stroke-width="{HASH_STROKE}" '
        f'transform="matrix(1 {DROP / OPEN:g} 0 1 {LEFT} {TOP})" '
        f'd="M{x - s:g} {y - h:g}v{2 * h:g}M{x + s:g} {y - h:g}v{2 * h:g}'
        f'M{x - w:g} {y - s:g}h{2 * w:g}M{x - w:g} {y + s:g}h{2 * w:g}"/>'
    )
    open_door = f"M{LEFT} {TOP}l{OPEN} {DROP}v{HEIGHT}l{-OPEN} {-DROP}z"
    return (
        door_with_hole("doorman-root", 256, open_door, root_sign, fill)
        + f'\n  <path fill="{blue}" d="M{RIGHT - SHUT} {TOP}h{SHUT}v{HEIGHT}h{-SHUT}z"/>'
    )


def svg(viewbox, body, size=None):
    dims = f' width="{size[0]}" height="{size[1]}"' if size else ""
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{viewbox}"{dims} role="img" aria-label="doorman">\n'
        f"  {body}\n</svg>\n"
    )


def square():
    ground = f'<path fill="{INK}" d="M0 0H256V256H0z"/>'
    # Puts the mark's top left corner at 56,32: pixel 7,4 at 32 px.
    place = f"translate({56 - LEFT * 0.8:g} {32 - TOP * 0.8:g}) scale(.8)"
    return svg("0 0 256 256", f'{ground}\n  <g transform="{place}">\n  {mark(WHITE, BLUE_ON_DARK)}\n  </g>')


def square_16():
    """Drawn on a 16 px grid, with the # upright so its bars stay one pixel wide."""
    root_sign = '<path stroke="#000" d="M4.5 6v5M6.5 6v5M3 7.5h5M3 9.5h5"/>'
    return svg(
        "0 0 16 16",
        f'<path fill="{INK}" d="M0 0H16V16H0z"/>\n  '
        + door_with_hole("doorman-root", 16, "M2 2l7 2v10l-7-2z", root_sign, WHITE)
        + f'\n  <path fill="{BLUE_ON_DARK}" d="M10 2h4v10h-4z"/>',
    )


def lettering(key, x, baseline, size, fill):
    return (
        f'<path fill="{fill}" transform="translate({x} {baseline}) scale({size / 1000:g})" d="{GLYPHS[key]["path"]}"/>'
    )


def wordmark(fill, blue):
    width = round(RIGHT + NAME_GAP + GLYPHS["name"]["width"] * NAME_SIZE / 1000) - LEFT
    height = HEIGHT + DROP
    body = f"{mark(fill, blue)}\n  {lettering('name', RIGHT + NAME_GAP, FLOOR, NAME_SIZE, fill)}"
    return svg(f"{LEFT} {TOP} {width} {height}", body, (round(width * 0.3), round(height * 0.3)))


def social_preview():
    """The card for links to the repository, centred as a block."""
    size, text_gap, name_size, line_size = 1.5, 68, 164, 44
    text_width = GLYPHS["line2"]["width"] * line_size / 1000
    left = round((1280 - (RIGHT - LEFT) * size - text_gap - text_width) / 2)
    top = round((640 - (HEIGHT + DROP) * size) / 2)
    text = round(left + (RIGHT - LEFT) * size + text_gap)
    floor = round(top + HEIGHT * size)  # the last line stands on the shut door's foot
    return svg(
        "0 0 1280 640",
        "\n  ".join(
            [
                f'<path fill="{INK}" d="M0 0H1280V640H0z"/>',
                f'<g transform="translate({left - LEFT * size:g} {top - TOP * size:g}) scale({size})">',
                mark(WHITE, BLUE_ON_DARK),
                "</g>",
                lettering("name", text - 6, floor - 58 - 86, name_size, WHITE),
                lettering("line1", text, floor - 58, line_size, GREY),
                lettering("line2", text, floor, line_size, GREY),
            ]
        ),
    )


FILES = {
    "logo-square.svg": square,
    "logo-square-16.svg": square_16,
    "logo-mark.svg": lambda: svg("0 0 256 256", mark(INK, BLUE_ON_LIGHT)),
    "logo-mark-on-dark.svg": lambda: svg("0 0 256 256", mark(WHITE, BLUE_ON_DARK)),
    "logo-wordmark.svg": lambda: wordmark(INK, BLUE_ON_LIGHT),
    "logo-wordmark-on-dark.svg": lambda: wordmark(WHITE, BLUE_ON_DARK),
    "social-preview.svg": social_preview,
}

for filename, draw in FILES.items():
    (OUT / filename).write_text(draw())
if "--png" in sys.argv[1:]:
    for name, width in (("logo-square", 1024), ("social-preview", 1280)):
        subprocess.run(
            ["rsvg-convert", "-w", str(width), OUT / f"{name}.svg", "-o", OUT / f"{name}.png"], check=True
        )
