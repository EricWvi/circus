# Circus Keys

The keyboard symbols the UI writes in shortcuts and hints (⌘ ⇧ ⌥ ⌃ ⎋ ⇪ ↵ ⏎
↩ ⌫ ⌦ ⇥ ⇤ ← →), drawn as tall as Geist Mono's capitals and standing on its
baseline. `src/index.css` loads them as the font family "Circus Keys", first
in `--font-sans`, limited by `unicode-range` to these code points, so any text
in the interface font draws them from here and no markup is needed. See
"Keyboard shortcuts" in `web/docs/design.md`.

Geist Mono has no ⌘, ⌥ or ⌃, and the Geist Mono subsets the app loads leave
out the other symbols, so before these fonts the browser drew each one from
whatever fallback font the machine had, at that font's size and height.

- `circus-keys-{400,500,600,700}.woff2`: one file per weight the app loads,
  about 1.7 KB each.
- The modifier and key symbols are Inter's (4.1, opsz 14), scaled so that
  Inter's cap height becomes Geist Mono's, at the Inter weight whose stems
  match Geist Mono's at that weight. A symbol taller than a capital (⇧, ⇪, ↩)
  is scaled to fit, overshooting as far as Geist Mono's O does. ← and → are
  Geist Mono's own; ↑ and ↓ come with the Geist Mono webfont already.
- The line metrics are Geist Mono's, and the fonts have no space character,
  so Geist Mono keeps setting the line's height.
- Licence: SIL Open Font License 1.1, see `OFL.txt` (Inter and Geist are both
  under it; neither declares a Reserved Font Name).

## Rebuilding

`web/scripts/build-key-font.py` writes the four files; its docstring names the
inputs (Inter's release and the `geist` npm package). With fonttools and
brotli in a venv under `.tmp`:

```sh
python -m venv .tmp/venv && .tmp/venv/bin/pip install fonttools brotli
.tmp/venv/bin/python -I web/scripts/build-key-font.py <InterVariable.ttf> <geist-mono dir> web/src/fonts
```

To add a symbol, add its code point to the script's list and to the
`unicode-range` of the four `@font-face` rules in `src/index.css`.
