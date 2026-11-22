# Making a mod

For Melvor Idle 2 mods on the UmiToo host. Linux only for now. You need the game
(through Steam), the .NET 10 SDK and the host built (`modding/build.sh`). In this repo
the command line is `modding/umitoo`; below it is written `umitoo`.

## The short version

    umitoo new yourname.first-mod     a project in ./first-mod
    umitoo run first-mod              build it, start the game with it
    umitoo pack first-mod             its archive, in first-mod/bin

`run` uses the test profile: a separate user directory that starts as a copy of your
saves, with Steam Cloud saves off. Your real saves are not touched. `umitoo where` says
what it found on your machine (the game, its build, the host).

The mod manager's "make a mod" tab writes the same project as `umitoo new` and builds
it, for when the manager is all you have installed. Trying a mod in the game and
publishing it need the command line.

## What is in a project

    mod.json              what the mod is (below)
    FirstMod.csproj       builds against your copy of the game and the host
    Mod.cs                the code
    umitoo.local.props    the two paths the build needs; written by umitoo, not for git

Nothing of the game goes into the project or the built mod. The build output
(`bin/mod`) is the mod: your dll and `mod.json`. Any other library your mod uses is
copied in beside them, and is yours alone: another mod shipping a different version of
it gets its own.

## mod.json

    {
      "schema": 1,
      "id": "yourname.first-mod",       owner.name, in a-z, 0-9 and "-"
      "name": "First Mod",
      "version": "0.1.0",               three numbers
      "author": "yourname",
      "description": "",
      "host": ">=0.2",                  the host versions it works on
      "game": "26724394",               the game builds it works on (Steam's buildid)
      "assembly": "FirstMod.dll"
    }

Only `schema`, `id` and `version` are required. Also: `license`, `source`,
`dependencies` (`{ "other.mod": "^1.0" }`: loaded first, and must be there),
`conflicts`, `loadAfter`, `entry` (the class to use when there are several), `packs`
(`.pck` files, mounted before `Init`), `extensions` (`.gdextension` files), `tags`
(`"cheat"` for anything that makes the game easier). Ranges are written as `1.2.3`
(exactly), `>=1.2`, `>=1 <3`, `^1.2`, `~1.2` or `*`. A mod made for another build of
the game is not loaded; `MODHOST_IGNORE_GAME=1` loads it anyway. `modding/core/Manifest.cs`
is the full list.

## The code

One public class deriving from `Umitoo.Mod`. The host makes one instance and calls
the phases it overrides, each once:

| | when | what works |
|---|---|---|
| constructor, `Load()` | the game's code is loaded, none has run | no Godot calls. Patches go here |
| `Init()` | the engine is up, no scene exists | all of Godot. Packs are mounted |
| `Ready()` | the scene tree is up, the main scene in it | everything |

What the instance gives you, from the constructor on:

- `Log.Info / Warn / Error`: lines in the game's output starting with your id.
- `Settings.Toggle / Slider / Choice`: a setting on the **Mods** page of the game's
  settings. You get a `Setting<T>` back: read `Value`, set it, or listen to `Changed`.
  Values are remembered.
- `DataDirectory`: a directory of your own for anything you keep between runs.
  `ModDirectory` is where the mod was loaded from; treat it as read-only.
- `Harmony`: a Harmony instance with your id.
- `OnScene(path, handler)`: called for every instance of one of the game's scenes once
  it is in the tree. `OnNodeAdded(handler)`: called for every node entering the tree.
- `Info` (your own id, name, version) and `Mods` (everything loaded).

If a phase throws, the mod is reported as not loaded, with the reason, and the game
carries on without it. A handler that throws is reported under your id; one that
keeps throwing is switched off. The Mods page lists what loaded and what didn't.

## Releases, and developer mode

A host as a player has it only loads a **release**: a mod directory with a
`release.json` beside `mod.json`, which lists the SHA-256 of every file in the
directory and is signed (ECDSA P-256) by a key the host trusts. It is checked at every
start. A file changed, missing or added since signing, an edited `release.json`, or a
signature from a key the host doesn't know, and the mod is not loaded, with the reason
in the log and on the Mods page. The registry writes `release.json` when a release
is published (see "Publishing"), and its key is the only one built into the host.

Everything else needs **developer mode** (`MODHOST_DEV=1`): a mod you are working on,
and every legacy and loose mod, since those can't carry a release. `umitoo run` and
this repo's launch scripts switch it on. It is said in the log, on the main menu's
panel and at the top of the Mods page, and each mod that isn't a verified release is
marked.

    umitoo pack [dir]                 build, and write bin/<id>-<version>.zip: the mod as
                                      it would be sent to the registry
    umitoo keygen my.key              a signing key of your own (a secret; not for git)
    umitoo pack [dir] --key my.key    the same archive as a signed release
    umitoo sign <mod dir> --key my.key [--reviewed]
                                      write release.json into a built mod's directory
    umitoo verify <mod dir> --trust my.key
                                      the host's check, from the command line

A release signed with your own key says "unreviewed" unless you pass `--reviewed`,
and the game marks it so. A host only trusts the registry's key, so a release signed
with a key of your own loads in developer mode only (with a warning); `umitoo verify
--trust` is how to check it as the host would.

A mod's directory is read-only once it is a release: anything written into it fails
the next start's check. Keep what you write in `DataDirectory`.

The build is deterministic: the same source gives the same dll, whatever directory
it is built in (checked on one machine and SDK). `modding/core/Release.cs` has the
file's format and exactly what is signed.

## Publishing

The registry is being built and isn't linked from anywhere yet: the commands below
work against it, and reviewed mods are listed on its front page.

    umitoo login                      sign in with your GitHub account (it prints a code
                                      to type in at github.com/login/device)
    umitoo publish [dir]              build, pack and send the mod for review
    umitoo whoami | logout

A mod with no code (shaders, packs, data) needs no project: a directory with a
`mod.json` and no `.csproj` is built by copying its files, without hidden ones, `bin`,
`obj` and key files. `build`, `run`, `pack` and `publish` all take it.

Before the first `publish`, `mod.json` needs two more fields, and the mod's directory
has to be a git checkout with nothing uncommitted:

- `license`: the licence's SPDX name, like `MIT`.
- `source`: the mod's repository, `https://github.com/<owner>/<repo>`. The reviewer
  reads the source beside the package, at the commit `publish` sends with it.

What the registry does with it:

- It takes the package without a `release.json` and writes its own, signed with the
  registry's key, so the mod loads on any player's host.
- A new release is **unreviewed**. `publish` prints its direct link, which works
  straight away: whoever has the link can download it, with a warning, and the game
  marks the mod as unreviewed. It is not listed anywhere. That is also the way to hand
  someone a test build.
- A person then reads the package (decompiled, since that is what ships) and approves
  it, after which the same link gives a release marked reviewed, and the mod is on the
  registry's list (its newest reviewed version is the one offered).
- A release can also be taken down. That reaches copies people already have: the host
  fetches the registry's revocation list when the game starts, and a release on it
  doesn't load from the next start, with the reviewer's reason shown. If a review is
  taken back instead, installed copies still load, marked unreviewed.
- **Your mods**: `/me` on the registry, after signing in with GitHub in the browser,
  lists every release you have sent, where it stands (waiting for review, reviewed,
  not approved, taken down) and the reviewer's note.
- A version is never replaced: to change anything, raise `version` and publish again.
- The first part of the id (`owner` in `owner.name`) belongs to whoever publishes
  under it first.

What is refused: a package over 8 MB or 256 files, native code (an `.so`, a native
`.dll`, `extensions` in `mod.json`), the game's own assemblies or the host's, a
`mod.json` that isn't strict JSON or spells a field in another case, and anything the
host itself would refuse. Every reason is printed.

`UMITOO_REGISTRY` points the commands at another registry. The session is kept in
`~/.config/umitoo/credentials.json` (`%AppData%\umitoo` on Windows), for 90 days; it is
the registry's own token, not a GitHub one.

## Worked examples

Each is a directory under `modding/examples/`, built by `modding/build.sh`.

- **A setting, and one small patch: `speed`.** A slider that changes the engine's tick
  rate, which needs no game code. Time away is counted at the same speed, and that part
  is three Harmony prefixes on the game's offline counter (`ProgressCounter`).
- **Patching the game: `xpboost`.** A Harmony prefix on
  `ExperienceComponent.AddRawXp`, with the multiplier a setting. Game types are used
  by name, so the compiler tells you when an update renames one. Patch in `Load()`.
- **Replacing one of the game's rules, and fixing one of its scenes: `multitask`.** Up
  to five skills at once: a Harmony prefix that takes the place of
  `ActiveActionManager.TryStopActive`, and `OnScene` on the time away summary to make
  its row of panels scroll.
- **Adding interface: `minigame3d`.** A button over the game that opens a 3D window.
  Plain Godot from `Ready()`.
- **Changing what the game draws: `theme`.** Recolours every node as it enters the
  tree. (Still in the older static shape: see below.)
- **Native code: `native`** (a GDExtension listed in `extensions`) and **shaders:
  `crt`, `shadertheme`** (a `shaders/` directory).

To see what the game is made of: `modding/test.sh` starts a hidden copy you can ask
for the scene tree and screenshots (`examples/devtools`), and `modding/editor.sh`
attaches the Godot editor to it.

## Things to know

- A game update can break a patch mod. Say which builds you tested in `game`.
- Keep away from the game's backend and from `data/jwt.dat` in the user directory.
- The older shape (a public static class called `Mod` with static `ModLoad`,
  `ModInit`, `ModReady`) still loads but gets none of the above. Don't start from it.
- Not here yet: data-only mods, publishing (the registry), Windows.
