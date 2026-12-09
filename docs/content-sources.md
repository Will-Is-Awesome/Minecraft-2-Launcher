# Mod and modpack sources

The **Browse** page lists mods and modpacks from *content sources*: catalogs (`index.json`) that
content repositories publish. By default the launcher reads the two official repositories,
from their `main` branches:

```
https://raw.githubusercontent.com/Will-Is-Awesome/Blockhaven-Mods/main/repository/index.json
https://raw.githubusercontent.com/Will-Is-Awesome/Blockhaven-Modpacks/main/repository/index.json
```

You can change the list in **Settings › Mod and modpack sources**:
- A source must be an `https://` link or a file on this computer. Plain `http://` is only allowed for `localhost`, for testing.
- If two sources list the same id, the first one is used.
- In dev mode (`npm run dev`), the launcher browses the sample catalog in `dev-repo/content-index.json` unless you've changed the sources.

The catalog format, and how to publish to one with `bhmod publish`, is described in
Minecraft-2-Modding-Support's `docs/content-index.md`.

## What happens when you install

**Mods** install into the installation chosen in **Install into**:
- The launcher picks the newest version that the installation's game version and mod API can run. Prereleases are only used when nothing else fits.
- It also installs every required dependency, from any source, unless a matching version is already installed. A matching dependency that was disabled is turned back on instead.
- Every file is downloaded and checked against its `sha256` before anything changes. A failed download or checksum leaves the installation as it was.
- A source on the web can only point downloads at the web, never at files on your computer.
- Mods that need a newer game show what they need instead of an Install button.

**Modpacks** install as a new installation on the newest game version that can run them. If an installation already has the pack, the launcher offers to update it to the newest pack version that fits that installation's game. With an installation chosen in **Versions for**, each pack shows the version that fits it. Updating works like importing a newer pack file (see [modpack-format.md](modpack-format.md)).

**Updates.** The Mods page checks the sources for newer compatible versions:
- **Update all** updates the mods you installed yourself.
- **Update pack** updates a modpack and its mods together. Mods that came with a pack aren't updated one by one.
- A mod you disabled stays disabled after an update.
- In Browse, a mod that came with the installation's pack has no update button of its own: it updates with its pack.

**When the game version changes** (Edit, Install and replace, or the first Play on a new version), the launcher swaps catalog mods and the pack to the newest versions that fit, up or down, after showing what will change. **Match mods to this version** on the Mods page does the same on request. **When a newer version comes out for the game version an installation already runs** (launcher 0.8.0 and newer), the launcher offers it in a pop-up, or takes it at the next Play when Settings → Updates says to update automatically; a new major version, a mod turned off or a pack held back always asks. See the README.

## Offline

Each source is cached after it loads. If a source can't be reached, Browse shows its last copy and says that it is offline. Files you already downloaded are reused from `<home>/cache/downloads/catalog/`.
