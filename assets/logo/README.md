# The doorman logo

A door in a doorman's cap, looking sideways through its peephole slot at whoever wants in. The `#` on the cap is the root prompt.

## The files

| File | What it is | Where it works |
| --- | --- | --- |
| `logo-square.svg`, `logo-square.png` | The icon, full bleed and square-cornered (the PNG is 1024px) | Plugin directories, app icons, avatars |
| `logo-wordmark.svg` | The mark and the name on a marigold card | Any background; the top of the README |
| `logo-mark.svg` | The mark alone, transparent | Light backgrounds |
| `logo-mark-on-dark.svg` | The mark alone with a cream outline, transparent | Dark backgrounds, or when the background is unknown |

## Palette

| Colour | Hex | Used for |
| --- | --- | --- |
| Marigold | `#FFB81C` | Background, `#`, doorknob |
| Cobalt | `#2747E8` | Door |
| Deep cobalt | `#1930B4` | Door panels |
| Scarlet | `#E3273D` | Cap |
| Cream | `#FFF6E0` | Cap band, dark-background outline |
| Ink | `#17122B` | Visor, slot, pupils, lettering |

The whites of the eyes are `#FFFFFF`.

## Rebuilding

`src/build.py` draws every file, so change the code rather than the SVGs. From the repo root:

```sh
python3 assets/logo/src/build.py          # the SVGs: needs only Python 3
python3 assets/logo/src/build.py --png    # and the PNG: needs rsvg-convert (librsvg)
```

The colours and shapes are the constants at the top of `src/build.py`. `GLANCE` sets how far sideways the eyes look.

## The lettering

The name is set in [Gabarito](https://github.com/naipefoundry/gabarito) Black and drawn as outlines, so the SVGs don't need the font. Gabarito is under the SIL Open Font License 1.1, in `src/fonts/OFL.txt`.

The outlines are cached in `src/name.json`. To change them, edit `src/glyphs.py`, then refresh the cache (needs `fonttools`):

```sh
python3 assets/logo/src/glyphs.py
python3 assets/logo/src/build.py --png
```
