# Theia Code logo masters

Vector source of truth for the Theia Code mark: a prism/eye outline with a
`T` monogram in the pupil. The upper eye arc and the `T` use ivory on dark
backgrounds (ink on light); the lower arc is amber, representing the
refracted prism facet.

| Master | Use |
| --- | --- |
| `theia-logo-dark.svg` | prod app icon (warm-black squircle `#171310`) |
| `theia-logo-light.svg` | light-background variant (`#F5F0E6`) |
| `theia-logo-dev.svg` | dev channel app icon (blueprint blue `#2456C8`, keeps dev builds distinguishable) |
| `theia-mark.svg` / `theia-mark-light.svg` | transparent mark-only versions for dark / light backgrounds |

Regenerate every derivative (macOS `icns` on the 824/1024 grid with soft
shadow, Windows `ico`, Linux/tray PNGs, the Liquid Glass `icon.icon` layer,
desktop-web PWA icons, and the shared `packages/ui` + site favicon sets) with:

```sh
bun packages/desktop/apps/desktop/assets/icon/build.mjs
```

The script needs `sharp` (resolved from `services/site/node_modules` or the
workspace store, or set `THEIA_SHARP`). Filenames and size sets are preserved
from the previous upstream icons; no upstream artwork remains in the outputs.
