"""Draw every logo file. SVGs need only Python 3; --png also needs rsvg-convert."""
import json
import subprocess
import sys
from pathlib import Path

SRC = Path(__file__).parent
OUT = SRC.parent

MARIGOLD = "#FFB81C"
COBALT = "#2747E8"
COBALT_DEEP = "#1930B4"
SCARLET = "#E3273D"
CREAM = "#FFF6E0"
INK = "#17122B"

# Geometry, in the mark's own units; the axis of symmetry is x = 256.
DOOR = (112, 400)
CAP = "M80 86Q256 -10 432 86L398 142H114Z"  # stroked 12 wide to round its corners
VISOR = "M92 180H420C428 206 418 228 394 230Q256 204 118 230C94 228 84 206 92 180Z"
EYES = (152, 268)  # left edge of each eye
EYE_WIDTH = 92
EYE_TOP = 264
PUPIL = 19  # radius
GLANCE = 14  # white left showing beside the pupil; less looks further sideways


def path(d, fill):
    return f'<path fill="{fill}" d="{d}"/>'


def lidded(left, width, drop, top=EYE_TOP):
    """A circle's lower half under a flat lid, `drop` below it."""
    r = width / 2
    return f"M{left:g} {top}h{width:g}v{drop}a{r:g} {r:g} 0 0 1 {-width:g} 0z"


def eye(left):
    pupil = left + EYE_WIDTH - GLANCE - 2 * PUPIL
    return path(lidded(left, EYE_WIDTH, 10), "#fff") + path(lidded(pupil, 2 * PUPIL, 18, EYE_TOP - 4), INK)


def root_sign(cx=256, cy=93):
    return (
        f'<path fill="none" stroke="{MARIGOLD}" stroke-width="13" stroke-linecap="round" '
        f'd="M{cx - 7} {cy - 31}l-9 62M{cx + 16} {cy - 31}l-9 62'
        f'M{cx - 30} {cy - 12}h62M{cx - 32} {cy + 12}h62"/>'
    )


def mark(bottom, step):
    """The door in its cap. `bottom` is where the door ends; `step` adds the doorstep."""
    left, right = DOOR
    foot = 474
    parts = [
        path(f"M{left} 176H{right}V{bottom}H{left}Z", COBALT),
        path(f"M140 378h96v{foot - 378}h-96zM252 378h96v{foot - 378}h-96z", COBALT_DEEP),
        f'<circle cx="374" cy="{(378 + foot) / 2:g}" r="15" fill="{MARIGOLD}"/>',
        f'<rect x="134" y="246" width="244" height="106" rx="20" fill="{INK}"/>',
        *map(eye, EYES),
        f'<path fill="{SCARLET}" stroke="{SCARLET}" stroke-width="12" stroke-linejoin="round" d="{CAP}"/>',
        path("M108 146H404V184H108Z", CREAM),
        path(VISOR, INK),
        root_sign(),
    ]
    if step:
        parts.append(f'<rect x="76" y="{bottom - 2}" width="360" height="26" rx="5" fill="{INK}"/>')
    return "\n  ".join(parts)


def svg(viewbox, body, size=None):
    dims = f' width="{size[0]}" height="{size[1]}"' if size else ""
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{viewbox}"{dims} role="img" aria-label="doorman">\n'
        f"  {body}\n</svg>\n"
    )


def square():
    ground = f'<rect width="512" height="512" fill="{MARIGOLD}"/>'
    return svg("0 0 512 512", f'{ground}\n  <g transform="translate(0 20)">\n  {mark(500, False)}\n  </g>')


def standalone(keyline):
    body = mark(500, True)
    if keyline:
        # The silhouette, stroked: ink parts keep their edge on a dark page.
        outline = f"M108 146H404V184H108Z{VISOR}M112 176H400V500H112Z M81 498H431V524H81Z"
        body = (
            f'<path fill="{CREAM}" stroke="{CREAM}" stroke-width="20" stroke-linejoin="round" d="{outline}"/>'
            f'<path fill="none" stroke="{CREAM}" stroke-width="32" stroke-linejoin="round" d="{CAP}"/>\n  '
            + body
        )
    return svg("-24 0 560 560", f'<g transform="translate(0 2)">\n  {body}\n  </g>')


def wordmark():
    name = json.loads((SRC / "name.json").read_text())
    height, scale, x = 320, 0.232, 312
    width = round(x + name["width"] * scale + 64)
    body = f"""<clipPath id="doorman-card"><rect width="{width}" height="{height}" rx="40"/></clipPath>
  <g clip-path="url(#doorman-card)">
  <rect width="{width}" height="{height}" fill="{MARIGOLD}"/>
  <g transform="translate(20 24) scale(.58)">
  {mark(520, False)}
  </g>
  <path fill="{INK}" transform="translate({x} 220) scale({scale})" d="{name['path']}"/>
  </g>"""
    return svg(f"0 0 {width} {height}", body, (width // 2, height // 2))


FILES = {
    "logo-square.svg": square,
    "logo-mark.svg": lambda: standalone(False),
    "logo-mark-on-dark.svg": lambda: standalone(True),
    "logo-wordmark.svg": wordmark,
}

for filename, draw in FILES.items():
    (OUT / filename).write_text(draw())
if "--png" in sys.argv[1:]:
    subprocess.run(
        ["rsvg-convert", "-w", "1024", OUT / "logo-square.svg", "-o", OUT / "logo-square.png"], check=True
    )
