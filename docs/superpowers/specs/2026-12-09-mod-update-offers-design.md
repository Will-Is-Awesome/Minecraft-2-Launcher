# Design: the launcher offers mod and modpack updates

Date: 2026-12-09. For launcher 0.8.0. Status: approved 2026-12-09 (pop-up by default, automatic as a setting).

## The problem

Launcher 0.7.0 picks the right mod and pack versions for an installation only when its game
version changes. When a newer mod or pack version comes out for the game version a player is
already on (like Haven Unbound 2.1.0 for game 2.5.1), nothing happens until the player finds the
"Match mods to this version" button on the Mods page.

## What the player sees

A new setting in Settings, **Mod and modpack updates**, with three choices:

- **Ask** (the default): a small pop-up appears when there is something to update.
- **Update automatically**: updates happen by themselves; the pop-up only appears for the risky
  cases listed below.
- **Off**: the launcher never checks. The "Match mods to this version" button still works.

**When it checks.** When the launcher opens, every 6 hours while it stays open (the same rhythm
as the game update check), and when you press "Check for updates" in Settings.

**The pop-up** names each installation with updates and what would change, in the same words the
"Match mods" dialog uses today, for example:

> **Mod updates**
> My Survival World: Haven Unbound 2.0.0 → 2.1.0
> Creative: Brassworks 2.0.0 → 2.1.0
>
> [Not now] [Skip these versions] [Update]

- **Update** updates every listed installation and shows a short "Updated" note.
- **Not now** closes it; the same updates are offered again the next time the launcher opens
  (with "Update automatically", an update that needs care is also asked about at Play).
- **Skip these versions** stops asking about exactly these versions. A newer one asks again.

**Automatic updates** happen when you press Play, just before the game starts, so the launcher
never changes the mods of a game that is running. A short note says what was updated. They still
stop and ask (with the same pop-up) when an update:

- moves a mod or pack to a new major version (for example 2.x to 3.0), because blocks and items
  the mod no longer has would go missing from worlds;
- would turn a mod off or leave a pack as it is because it clashes with a mod installed from a file.

## Rules that stay the same

- Mods installed from a file are never changed, updated or removed.
- Only newer versions start an offer. If the same plan would also move a mod down (a mod on a
  prerelease when a stable version now fits), that line is shown and the update always asks.
- Only versions that work with the installation's game version and mod API are offered.
- An installation whose game is running (or that shares its folder with one) is left alone until
  it stops, and Play waits while an installation's mods are being updated.
- Under "Update automatically", an update that repeats a skipped version waits for the pop-up.
- If the catalog can't be reached, nothing is shown; it tries again at the next check.

## What I recommend

Ask by default, with "Update automatically" as the setting. It is the gentler change: players see
what is happening to their worlds the first time, and anyone who doesn't want to be asked can
switch it on once (the pop-up will also have a "Don't ask again, always update" tick box, like the
game update pop-up has today).

The other options: automatic by default (faster, but mods change without the player noticing), or
the pop-up only with no automatic setting (simplest, but always asks).

## Shipping it

This needs launcher 0.8.0. Merging a version bump to `main` releases it, and installed launchers
(0.6.0 and newer) update themselves to it. Nothing about the mod or pack catalogs changes, so old
launchers keep working as before.

## Not in this design

- A badge or dot on installations with updates (could come later).
- Updating mods on the Mods page one by one stays as it is.
