# Contributing

Issues and pull requests are welcome. Small and focused is easiest to take.

## Before a pull request

- Run the checks for what you touched (below). They must pass.
- `cd site && wrangler deploy --dry-run` must pass for a change under `site/`.
- Don't add game files, decompiled game code, icons, saves, keys or tokens. Code that
  reimplements a rule of the game is fine and should name the game's class it follows,
  as the existing code does; pasted decompiled source is not.
- Don't add a dependency that needs an install step for the site: there is no
  `npm install` here, and what little is vendored is listed in `NOTICE.md`.
- Text a visitor reads on the site is lowercase, short and has no closing full stop.
  Match what is there.
- A new page or tool counts what people do on it: see "Visitor statistics" in
  `CLAUDE.md`.

## The checks

None of these need the game installed.

    node tools/test-save-format.mjs        # needs save files given as arguments
    node tools/test-combat-sim.mjs
    node tools/test-gp-mods.mjs && node tools/test-gp-gather.mjs
    node tools/test-luck.mjs && node tools/test-luck-share.mjs
    node tools/test-bank-config.mjs
    node tools/test-sortable.mjs && node tools/test-stats.mjs
    node tools/test-mods.mjs && node tools/test-mod-release.mjs
    dotnet run --project modding/tests     # .NET 10

Two need a local database first (`cd site && wrangler d1 migrations apply melvor-db
--local`): `tools/test-banks.mjs` and `tools/test-bank-admin.mjs`.

Three need the game's data, so the game installed and extracted: `tools/test-gp.mjs`,
and `tools/test-presence.mjs` and `tools/test-live-history.mjs` (the local database
with an import in it).

The checks that start the game (`modding/tests/*.sh`) need it installed and Steam
running, on Linux; say in the pull request if you couldn't run one that applies.

`CLAUDE.md` describes every part in detail, including which check goes with which file.

## Licence

By contributing you agree that your contribution is under the MIT licence (`LICENSE`).
