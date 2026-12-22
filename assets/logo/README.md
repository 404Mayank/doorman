# The doorman logo

A pair of doors: one swung open with the root prompt, `#`, cut through it, the other still shut.

## The files

| File | What it is | Where it works |
| --- | --- | --- |
| `logo-square.svg`, `logo-square.png` | The icon, full bleed and square-cornered (the PNG is 1024px) | Plugin directories, app icons, avatars |
| `logo-square-16.svg` | The icon redrawn on a 16px grid, with the `#` upright | 16px, such as a favicon |
| `logo-mark.svg` | The mark alone, transparent | Light backgrounds |
| `logo-mark-on-dark.svg` | The mark alone, transparent | Dark backgrounds |
| `logo-wordmark.svg` | The mark and the name, transparent | Light backgrounds |
| `logo-wordmark-on-dark.svg` | The mark and the name, transparent | Dark backgrounds |
| `social-preview.svg`, `social-preview.png` | A 1280×640 card for links to the repository | GitHub's Settings → General → Social preview |

To show the wordmark in the repository's README, matching the reader's GitHub theme:

```html
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo/logo-wordmark-on-dark.svg">
  <img src="assets/logo/logo-wordmark.svg" alt="doorman" height="72">
</picture>
```

## Palette

| Colour | Hex | Used for |
| --- | --- | --- |
| Ink | `#15171A` | The background of the icon and the social preview; the open door and name on light |
| White | `#F2F4F6` | The open door and name on dark |
| Light blue | `#7DB3F5` | The shut door on dark |
| Blue | `#3B7DD8` | The shut door on light |
| Grey | `#A4ABB5` | The social preview's tagline |

## Rebuilding

`src/build.py` draws every file, so change the code rather than the SVGs. From the repo root:

```sh
python3 assets/logo/src/build.py          # the SVGs: needs only Python 3
python3 assets/logo/src/build.py --png    # and the PNGs: needs rsvg-convert (librsvg)
```

The colours, the doors' sizes and the `#` are the constants at the top. `logo-square-16.svg` has its own coordinates, in `square_16`.

## The lettering

The name and the social preview's tagline are set in [Instrument Sans](https://github.com/Instrument/instrument-sans) SemiBold and drawn as outlines, so the SVGs don't need the font. Instrument Sans is under the SIL Open Font License 1.1, in `src/fonts/OFL.txt`.

The outlines are cached in `src/glyphs.json`. To change them, edit `SOURCES` in `src/glyphs.py`, then refresh the cache (needs `fonttools`):

```sh
python3 assets/logo/src/glyphs.py
python3 assets/logo/src/build.py --png
```
