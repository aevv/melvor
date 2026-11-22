# Security

## Reporting a problem

Please report it privately, not in a public issue: use **Report a vulnerability** under
this repository's Security tab (GitHub's private vulnerability reporting). You will get
an answer there. There is no bounty.

What is in scope:

- **The mod host and manager** (`modding/`): anything that lets a mod be loaded that
  the host should have refused (a release that isn't signed by the registry, a changed
  file, a revoked release), an archive that writes outside its own directory when
  installed, a manager starting the game with a host that is not one the registry
  signed as reviewed, or anything that reaches a player's saves or login token when it
  shouldn't.
- **The mod registry** (mods.melvor.aevv.net, `site/src/mods/`): publishing as another
  author, getting a release signed or approved without review, serving something other
  than what was uploaded and checked.
- **The site** (melvor.aevv.net, db.melvor.aevv.net, `site/`): script injection through
  anything a visitor can type or upload (bank layouts, luck cards, mod names), getting
  into the admin pages, getting round the limits on what visitors can write.

## What the mod host does and does not protect against

A mod is code that runs inside the game with everything the game can do. The host does
not sandbox mods. What it does is check that a mod is exactly the release the registry
signed, tell you whether that release was reviewed, and switch off releases the
registry has revoked. Review lowers the risk and does not remove it: install mods from
authors you trust, and treat an unreviewed mod as you would any program from a stranger.

The manager keeps the host itself up to date: when the registry has a newer host it is
fetched and used from the next start. It is taken only as a release the registry signed
as reviewed, checked file by file before every start, and the registry can revoke it
like any release. Setting `UMITOO_HOST_UPDATES=0` keeps the manager on the host it came
with.

Cheat mods are allowed and labelled. A mod that changes your own game is not a
security problem; a mod that does something its description doesn't say is, and can be
reported the same way.
