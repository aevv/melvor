# Melvor Idle 2 tools

Tools for [Melvor Idle 2](https://store.steampowered.com/app/3218350/), published at
**[melvor.aevv.net](https://melvor.aevv.net)**.

**This is a fan project. It is not affiliated with, endorsed by or supported by the
game's developer or publisher.** The game, its data, names and images belong to them
(see `NOTICE.md`).

## What is here

| | Where it runs | Code |
|---|---|---|
| Game database: every item, skill, monster and more, with search | [db.melvor.aevv.net](https://db.melvor.aevv.net) | `site/src/db/`, `tools/build-db.mjs` |
| Combat calculator: a tick-for-tick simulation of a fight | [/combat/](https://melvor.aevv.net/combat/) | `site/public/combat/` |
| gp/hour ranking of everything you can do | [/gp/](https://melvor.aevv.net/gp/) | `site/public/gp/` |
| Luck: how lucky or unlucky a save has been | [/luck/](https://melvor.aevv.net/luck/) | `site/public/luck/` |
| Save editor, in the browser | [/save-editor/](https://melvor.aevv.net/save-editor/) | `site/public/save-editor/` |
| Bank layouts to share | [db.melvor.aevv.net/banks/](https://db.melvor.aevv.net/banks/) | `site/src/db/banks.js` |
| Live player counts per action | [db.melvor.aevv.net/live](https://db.melvor.aevv.net/live) | `site/src/presence.js` |
| Umitoo: a mod host, a mod manager and a mod registry | under way | `modding/`, `site/src/mods/` |

Three directories:

- `site/` is one Cloudflare Worker with its static pages. The calculators and the save
  editor run entirely in the browser.
- `tools/` are the Node scripts that turn the game's data into what the site serves,
  and the checks for all of it.
- `modding/` is Umitoo: the host that loads mods into the game, the command line for
  mod authors (`umitoo`), the manager players use, and example mods.
  `modding/docs/making-a-mod.md` is the guide to writing a mod.

`CLAUDE.md` is the detailed description of every part: how it works, what it assumes
and which check goes with it. It is written for the AI coding assistant most of this
was built with, and reads just as well for a person.

## Download

The mod manager for players is on the
[releases page](https://github.com/aevv/melvor/releases): one archive with the manager
and the host, nothing else to install. The manager fetches a newer host by itself when
there is one, so a fix to the host doesn't need a new download.

**Linux only for now.** Windows and macOS packages are built on every change so that
they keep building, but the game can't be started with mods on those two yet, so they
aren't released.

    tar -xzf umitoo-<version>-linux-x64.tar.gz
    umitoo-<version>-linux-x64/umitoo-manager

The manager finds the game through Steam, installs mods from the registry and starts
the game with them. When there is a newer manager it says so under "about", and
replaces itself when you ask it to. "about" also has the uninstall, which deletes the
mods, their settings and the manager itself and leaves the game as it was (the copies
of your saves are kept unless you say otherwise); `umitoo-manager --uninstall` does
the same from a terminal, and only lists what it would delete until given `--yes`. To have Steam's Play button do the same, set the game's launch
options to:

    <full path>/umitoo-manager --play # %command%

Each release is built by this repository's own workflow from the tagged commit, and
you can check that the file you have is the one it built:

    sha256sum -c SHA256SUMS --ignore-missing
    gh attestation verify umitoo-<version>-linux-x64.tar.gz --repo aevv/melvor

Nothing is code-signed. Mods run inside the game with everything the game can do:
read `SECURITY.md` first.

## Running the site

You need [wrangler](https://developers.cloudflare.com/workers/wrangler/) and Node. There
is no `npm install`.

    cd site
    wrangler d1 migrations apply melvor-db --local
    wrangler dev                                             # melvor.aevv.net
    wrangler dev --local-upstream db.melvor.aevv.net         # the database host
    wrangler dev --local-upstream mods.melvor.aevv.net       # the mod registry

The calculators work straight away, and also from any static server
(`cd site/public && python3 -m http.server`). The database is empty until the game's
data is imported: that needs the game installed and extracted (`tools/db-pipeline.sh
local --extract`; "Getting at game data" in `CLAUDE.md` lists the tools it uses). Game
icons are not in this repository.

## Running the mod host

Linux only for now: the code builds for Windows and macOS, but the way into the game
exists only on Linux. You need the game installed through Steam and the .NET 10 SDK
(`mise install` reads `mise.toml`).

    modding/build.sh                       # the host, the tools and the example mods
    modding/umitoo where                   # what it found on this machine
    modding/umitoo new yourname.mymod      # a new mod project
    modding/manager.sh                     # the manager's window
    modding/package.sh linux-x64           # the download a player gets, in build/package
    modding/package.sh host                # the host alone, as a release for the registry

Mods run inside the game with everything the game can do. The host loads only releases
signed by the registry unless developer mode is on; `SECURITY.md` says what that does
and doesn't protect against. Back up your saves before trying anything: the manager
does it for you before every start.

## Checks

    node tools/test-combat-sim.mjs
    dotnet run --project modding/tests

and the rest in `CONTRIBUTING.md`.

## Licence

MIT (`LICENSE`) for the code written here. The game's data and other people's code
that is included are listed, with their own terms, in `NOTICE.md`.
