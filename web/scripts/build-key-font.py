"""Builds "Circus Keys": the keyboard symbols the UI writes (⌘ ⇧ ⌥ ⌃ …),
drawn as tall as Geist Mono's capitals and sitting on its baseline.

Geist Mono has no ⌘, ⌥ or ⌃, and the webfont subsets we load leave out
the other key symbols, so the browser took each from whatever fallback font
the machine had: a different size and height on every machine. These fonts
carry the symbols themselves, so every machine draws the same ones. See
web/docs/design.md, "Keyboard shortcuts".

The modifier and key symbols come from Inter (one design, so ⇧⌘F reads as
one group), scaled so Inter's cap height becomes Geist Mono's, at the weight
whose stems match Geist Mono's at each weight the app loads. The left and
right arrows are Geist Mono's own (its ↑ and ↓ are in the webfont already).
The line metrics are Geist Mono's, so a line with a symbol is exactly as tall
as one without.

Inputs (both SIL Open Font License 1.1):
  - Inter 4.1, InterVariable.ttf:
    https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip
  - Geist Mono from the `geist` npm package 1.10.0,
    package/dist/fonts/geist-mono/GeistMono-{Regular,Medium,SemiBold,Bold}.ttf

Usage (fonttools and brotli in a venv under .tmp):
  python build-key-font.py <InterVariable.ttf> <geist-mono dir> <out dir>
Writes circus-keys-{400,500,600,700}.woff2.
"""

import sys
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

# Drawn from Inter. Keep in sync with the unicode-range in src/index.css.
INTER = [
    0x2318,  # ⌘ Command
    0x21E7,  # ⇧ Shift
    0x2325,  # ⌥ Option
    0x2303,  # ⌃ Control
    0x238B,  # ⎋ Escape
    0x21EA,  # ⇪ Caps Lock
    0x21B5,  # ↵ Return
    0x23CE,  # ⏎ Return
    0x21A9,  # ↩ Return
    0x232B,  # ⌫ Delete
    0x2326,  # ⌦ Forward delete
    0x21E5,  # ⇥ Tab
    0x21E4,  # ⇤ Back tab
]
# Geist Mono's own.
GEIST = [
    0x2190,  # ←
    0x2192,  # →
]

# CSS weight → Geist Mono's style, and Inter's weight whose stems, scaled,
# match Geist Mono's at that weight (measured on the H: 86, 105, 124 and 142
# units at 1000 per em).
WEIGHTS = {
    400: ("Regular", 375),
    500: ("Medium", 475),
    600: ("SemiBold", 575),
    700: ("Bold", 675),
}

UPM = 1000
CAP = 710  # Geist Mono's cap height
INTER_CAP = 1490
SCALE = CAP / INTER_CAP
# How far a round or pointed symbol may pass the baseline and the cap height:
# as far as Geist Mono's own O does (Inter's ⌘ does the same). A taller
# symbol is scaled down to fit.
OVERSHOOT = 16
# The space on each side of a symbol drawn from Inter.
SIDE = 50


def outline(glyph_set, name):
    pen = DecomposingRecordingPen(glyph_set)
    glyph_set[name].draw(pen)
    return pen


def bounds(recording):
    pen = BoundsPen(None)
    recording.replay(pen)
    return pen.bounds


def ttglyph(recording, transform):
    pen = TTGlyphPen(None)
    recording.replay(TransformPen(pen, transform))
    return pen.glyph()


def build(inter_path, geist_dir, out_dir, weight):
    style, inter_weight = WEIGHTS[weight]
    inter = instancer.instantiateVariableFont(TTFont(inter_path), {"wght": inter_weight, "opsz": 14})
    geist = TTFont(Path(geist_dir) / f"GeistMono-{style}.ttf")
    assert geist["head"].unitsPerEm == UPM and geist["OS/2"].sCapHeight == CAP

    order = [".notdef"]
    cmap = {}
    glyphs = {".notdef": TTGlyphPen(None).glyph()}
    metrics = {".notdef": (600, 0)}

    inter_set, inter_cmap = inter.getGlyphSet(), inter.getBestCmap()
    for cp in INTER:
        name = f"uni{cp:04X}"
        rec = outline(inter_set, inter_cmap[cp])
        x0, y0, x1, y1 = (v * SCALE for v in bounds(rec))
        k, dy = 1.0, 0.0
        if y0 < -OVERSHOOT or y1 > CAP + OVERSHOOT:
            # Too tall: fit between the baseline and the cap height (with the
            # overshoot above), standing on the baseline.
            k = (CAP + OVERSHOOT) / (y1 - y0)
            dy = -y0 * k if y0 < 0 else 0.0
        s = SCALE * k
        dx = SIDE - x0 * k
        glyphs[name] = ttglyph(rec, (s, 0, 0, s, dx, dy))
        metrics[name] = (round((x1 - x0) * k + 2 * SIDE), SIDE)
        order.append(name)
        cmap[cp] = name

    geist_set, geist_cmap = geist.getGlyphSet(), geist.getBestCmap()
    for cp in GEIST:
        name = f"uni{cp:04X}"
        rec = outline(geist_set, geist_cmap[cp])
        glyphs[name] = ttglyph(rec, (1, 0, 0, 1, 0, 0))
        metrics[name] = geist["hmtx"][geist_cmap[cp]]
        order.append(name)
        cmap[cp] = name

    fb = FontBuilder(UPM, isTTF=True)
    fb.setupGlyphOrder(order)
    fb.setupCharacterMap(cmap)
    fb.setupGlyf(glyphs)
    # Left side bearings from the outlines.
    fb.setupHorizontalMetrics({n: (adv, 0) for n, (adv, _) in metrics.items()})
    for n in order:
        g = fb.font["glyf"][n]
        g.recalcBounds(fb.font["glyf"])
        fb.font["hmtx"][n] = (metrics[n][0], getattr(g, "xMin", 0))

    # Geist Mono's line metrics, so the line box is the same with or without a symbol.
    hhea, os2 = geist["hhea"], geist["OS/2"]
    fb.setupHorizontalHeader(ascent=hhea.ascent, descent=hhea.descent, lineGap=hhea.lineGap)
    fb.setupOS2(
        version=4,
        usWeightClass=weight,
        sTypoAscender=os2.sTypoAscender,
        sTypoDescender=os2.sTypoDescender,
        sTypoLineGap=os2.sTypoLineGap,
        usWinAscent=os2.usWinAscent,
        usWinDescent=os2.usWinDescent,
        sxHeight=os2.sxHeight,
        sCapHeight=CAP,
        fsSelection=(os2.fsSelection & (1 << 7)) | (0x20 if weight == 700 else 0x40),
        achVendID="NONE",
    )
    fb.setupNameTable(
        {
            "copyright": "Copyright (c) 2016 The Inter Project Authors (https://github.com/rsms/inter). "
            "Copyright (c) 2023 Vercel, in collaboration with basement.studio (Geist, https://github.com/vercel/geist-font).",
            "familyName": "Circus Keys",
            "styleName": style,
            "uniqueFontIdentifier": f"Circus Keys {style}",
            "fullName": f"Circus Keys {style}",
            "psName": f"CircusKeys-{style}",
            "version": "Version 1.000",
            "licenseDescription": "This Font Software is licensed under the SIL Open Font License, Version 1.1.",
            "licenseInfoURL": "https://openfontlicense.org",
        }
    )
    fb.setupPost(isFixedPitch=0)
    font = fb.font
    font["head"].macStyle = 1 if weight == 700 else 0
    # The same file from the same inputs.
    font["head"].created = font["head"].modified = geist["head"].created
    font.recalcTimestamp = False
    font.flavor = "woff2"
    out = Path(out_dir) / f"circus-keys-{weight}.woff2"
    font.save(out)
    print(out, out.stat().st_size, "bytes")


def main():
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    inter_path, geist_dir, out_dir = sys.argv[1:]
    for weight in WEIGHTS:
        build(inter_path, geist_dir, out_dir, weight)


if __name__ == "__main__":
    main()
