# Notices

The code in this repository is under the MIT licence (`LICENSE`), with the exceptions
below. This project is not affiliated with, endorsed by or supported by the developer
or publisher of Melvor Idle 2.

## The game's data is not ours

Four files are generated from the game's own data package and are the property of the
game's developer. They are here because the site serves them, the way a wiki shows a
game's numbers, and they are **not** under the MIT licence:

- `site/public/gp/gp-data.json`
- `site/public/combat/combat-data.json`
- `site/public/luck/luck-data.json`
- `site/public/save-editor/game-data.json`

The same goes for the game's icons and images, which the site serves from storage and
which are not in this repository, and for the game's names and text wherever they
appear. No decompiled source of the game is in this repository, and none is accepted.

## Other people's code in this repository

| What | Where | Licence | From |
|---|---|---|---|
| resvg (WebAssembly build, `@resvg/resvg-wasm` 2.6.2) | `site/src/vendor/resvg-wasm-2.6.2/` | MPL-2.0 | https://github.com/yisibl/resvg-js (source there, unmodified) |
| brotli-wasm 3.0.1 | `site/public/save-editor/vendor/brotli-wasm-3.0.1/` | Apache-2.0 (its `LICENSE` is beside it) | https://github.com/httptoolkit/brotli-wasm |
| JetBrains Mono (Regular, Bold) | `site/src/vendor/jetbrains-mono/` | SIL Open Font License 1.1 (`OFL.txt` beside it) | https://github.com/JetBrains/JetBrainsMono |
| Godot Engine: a patch against its source, and two of its shaders with changes | `modding/engine-patches/`, `modding/examples/crt/shaders/`, `modding/examples/shadertheme/shaders/` | MIT | https://github.com/godotengine/godot |

## Other people's code in the downloads

The packages built by `modding/package.sh` also contain:

| What | Licence | From |
|---|---|---|
| .NET runtime | MIT | https://github.com/dotnet/runtime |
| Avalonia (and SkiaSharp, HarfBuzzSharp, which it brings) | MIT | https://github.com/AvaloniaUI/Avalonia |
| Harmony (`0Harmony.dll`) | MIT | https://github.com/pardeike/Harmony |
| JetBrains Mono | SIL Open Font License 1.1 | https://github.com/JetBrains/JetBrainsMono |

The host is compiled against GodotSharp (MIT, part of the Godot Engine) and does not
include it.
