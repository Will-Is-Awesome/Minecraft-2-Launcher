# Block Haven Launcher

The desktop launcher for **Minecraft 2 "Block Haven"**. Like other modern game launchers, it lets players:

- **Play** with one button. The selected version is downloaded and installed the first time.
- **Install several game versions** side by side: releases, snapshots, betas and alphas. Versions share one copy of the game runtime (Electron), so each new version is a few MB instead of a full build. Downloads are checked with SHA-256, and the cached version list is used offline.
- **Manage installations** (profiles): name, icon, game version (a fixed version, "latest release" or "latest snapshot"), game folder, window size and fullscreen, memory, extra game arguments, environment variables, and mods on or off. Each installation keeps its own worlds, settings and mods.
- **Manage mods** per installation: add `.bhmod` files, enable and disable, remove, and see the load order. The launcher checks game and mod-API compatibility, dependencies, incompatibilities and duplicates before launch. **Safe mode** starts without mods.
- **Browse mods and modpacks** from the Blockhaven-Mods and Blockhaven-Modpacks repositories (or any other source). Install with one click: required dependencies come along, and the launcher picks the newest version the installation's game can run. Updates are offered on the Mods page.
- **Install modpacks**: import a pack zip as a new installation on a compatible game version. You can later update it in place (mods you added and mods you turned off are left as they are) or remove it. You can also export an installation's mods as a pack.
- See the game's output in a **console**, with logs saved to disk, and stop a running game.
- **Get new game versions**: when a new release comes out, the launcher asks whether to install it. Snapshots, betas and alphas are never offered; players install those from Versions. The player can say no (it won't ask about that version again), install it and keep the older versions, or install it and replace them. Replacing moves installations from an older release to the new one and uninstalls the older releases; snapshots, betas and alphas stay. An installation whose mods don't load on the new version stays on its version. Settings can make the choice permanent.
- **Update itself**: the launcher checks for a new release when it starts. On Windows, and with the AppImage and the `.deb`, it downloads the new version and installs it on restart. On macOS it opens the download page, because macOS only lets signed apps update themselves.
- Change **settings**: player name, version source, which version types are shown, what the launcher does after the game starts, and updates.

## Mods follow the game version

When an installation's game version changes, the launcher swaps its catalog mods and its modpack to the newest versions that fit the new version, up or down. This happens when you change the version in **Edit**, when you choose **Install and replace** in the new-version prompt, and at the first **Play** after an installation's game version changed (for example one set to "latest release" when a new release comes out). That includes the first Play after upgrading to this launcher, for every installation that has mods. The **Match mods to this version** button on the Mods page does it on request.

When a newer mod or modpack version comes out for the game version an installation already runs, the launcher offers it: at start, every 6 hours and on **Check for updates now**, a pop-up lists each installation's updates with **Update**, **Not now** and **Skip these versions** (a newer version is offered again). In Settings → Updates you can have them taken automatically at the next **Play** instead, or turn the check off. Automatic updates still ask first when they would move a mod to a new major version, turn a mod off or hold a pack back. Mods installed from a file are never updated. Skipped versions are kept in `<gameDir>/.launcher/mod-state.json` under `skippedUpdates`.

When Settings makes "Install and replace" happen without asking, the launcher moves installations to the new release but doesn't change their mods. Each installation whose mods should change asks about them, with the list of changes, the next time you play it, and a message says how many will ask. An installation that would have mods turned off on the new release stays on its version, as before.

The launcher always shows what will change first, and changes nothing until you agree:
- A mod or pack with no version for the new game is turned off, never deleted. It is turned back on when a later change finds a version that fits.
- Mods you turned off yourself stay off (they are still swapped to the fitting version).
- Mods you added from a file are never swapped or turned off.
- When a mod or the pack changes major version, it says that blocks and items a mod no longer has will be missing from worlds in that installation.
- If the mod catalog can't be reached, nothing changes; the usual mod checks run at Play.

Also fixed in 0.7.0:
- Browse no longer offers "Update to …" for a mod that came with the installation's pack; it updates with its pack.
- A mod's "needs" text in Browse shows what the version that fits the installation needs, not what the newest version needs.
- A modpack in Browse shows the version that fits the selected installation (before, a 2.5 installation could be shown 1.0.0 although installing picks 2.0.0), and each installation is offered the update that fits it.

Built with Electron. The backend (`src/core/`) has no Electron dependency and is covered by tests.

## Download

Get the launcher for Windows, macOS or Linux from the [Releases page](https://github.com/Will-Is-Awesome/Minecraft-2-Launcher/releases/latest). On Windows, download `Block-Haven-Launcher-Setup-<version>.exe` and run it: it installs the launcher for your user (no administrator rights needed), adds Desktop and Start menu shortcuts, and starts it. Uninstall it from Windows Settings → Apps; your installations, worlds and mods are kept. The builds aren't code-signed yet, so Windows and macOS warn the first time you open them; the release notes say how to get past that.

## Releasing

Bump `version` in `package.json` in a pull request and merge it. The **Release** workflow (`.github/workflows/release.yml`) checks whether that version has a release yet. If not, it builds on GitHub's Windows, macOS and Linux machines and creates the release `v<version>` on the merged commit with:

- Windows: installer (`Block-Haven-Launcher-Setup-<version>.exe`)
- macOS: `.dmg` for Apple Silicon and for Intel
- Linux: AppImage and `.deb`

The release also carries `latest.yml`, `latest-linux.yml` (and `latest-mac.yml` if built) and `.blockmap` files. Installed launchers read these to update themselves, so keep them in the release. Launchers before 0.6.0 can't update themselves: install 0.6.0 once by hand.

Merges that don't change the version stop after the check. Pushing a matching tag (`v0.5.0`) releases the same way; running the workflow by hand only builds the files as artifacts. A version with a prerelease part (`0.5.0-beta.1`) is released as a prerelease.

## Run it

```bash
npm install
npm run dev     # builds a local repository of sample versions and starts the launcher in dev mode
npm start       # starts the launcher normally
npm test        # backend tests
npm run dist    # installers via electron-builder for this computer's platform (Windows NSIS, macOS DMG, Linux AppImage/deb)
```

Dev mode keeps its data in `.dev-home/` and points at `dev-repo/`. That repo holds four stand-in "versions" (a small Node script that follows the launch contract) and three sample mods in `dev-repo/sample-mods/`, a sample modpack in `dev-repo/sample-modpacks/`, and a catalog of both (`dev-repo/content-index.json`) that the Browse page uses in dev mode, so the whole launcher can be tried without a real game build.

### With the real game

Out of the box, the launcher lists the game versions published in the `Minecraft-2` repo: the version list in its [`releases/`](https://github.com/Will-Is-Awesome/Minecraft-2/tree/main/releases) folder, with the builds on its GitHub Releases. Pushing a version tag there (for example `v2.4.0`) builds and publishes that version; see that folder's README.

To try a build you haven't published, make a self-hosted version folder in the `Minecraft-2` repo:

```bash
npm run build:linux                      # or build:win / build:mac / build:all
node desktop/launcher-release.mjs        # -> dist/launcher/version_manifest.json
```

Then in the launcher, open **Settings → Version source** and choose `Minecraft-2/dist/launcher/version_manifest.json` (or the URL where that folder is hosted). To go back to the published versions, set it back to `https://raw.githubusercontent.com/Will-Is-Awesome/Minecraft-2/main/releases/version_manifest.json`.

## Where things live

| | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Launcher data | `%APPDATA%\.blockhaven` | `~/Library/Application Support/blockhaven` | `~/.local/share/blockhaven` |

Set `BLOCKHAVEN_HOME` to use another folder. Inside it:

```
settings.json, profiles.json
versions/<id>/            installed game versions
instances/<profile id>/   default game folder per installation: data/ (saves), mods/, .launcher/
cache/                    version list, version files, downloads
logs/                     one log per game session
```

## Docs

- [docs/version-format.md](docs/version-format.md): the version manifest and version files (how to publish game versions)
- [docs/launch-contract.md](docs/launch-contract.md): the arguments and environment the game is started with
- [docs/content-sources.md](docs/content-sources.md): the Browse page's sources, and how installs and updates are chosen
- [docs/modpack-format.md](docs/modpack-format.md): modpack files, and how importing, updating and exporting work
- Mods: see the `Minecraft-2-Modding-Support` repo

## Code layout

| Path | Purpose |
| --- | --- |
| `src/core/launcher.js` | Backend facade: versions, installs, mods, launching, events |
| `src/core/versions.js` | Version manifest fetch, cache and resolution |
| `src/core/installer.js` | Download, verify, unpack and remove versions and their shared runtimes |
| `src/core/profiles.js`, `settings.js` | Installations and settings (JSON files) |
| `src/core/mods.js` | Mod discovery, validation, dependency resolution, `mods.json` |
| `src/core/catalog.js` | Mod and modpack sources: fetch, cache, choose versions, verified downloads |
| `src/core/modpacks.js` | Reading, installing, updating, removing and exporting modpacks |
| `src/core/launch.js` | Command-line building and process start |
| `src/core/launcher-updates.js` | Checks GitHub for a newer launcher; how this copy can update |
| `src/main/self-update.js` | Downloads and installs launcher updates (electron-updater) |
| `src/core/download.js`, `zip.js`, `store.js`, `paths.js` | Helpers |
| `src/main/` | Electron main process and preload (IPC bridge) |
| `src/renderer/` | UI (plain HTML/CSS/JS) |
| `tools/pack-version.js` | Add a build to a version repository |
| `tools/build-dev-repo.js`, `dev/sample-game/` | Local sample versions for development |

## Not done yet

- Accounts and online sign-in. The player name is a plain setting for now.
- Signed catalogs. Downloads are checked against the catalog's sha256, and catalogs must come over https, but they aren't signed yet.
- Code signing for the Windows and macOS builds.
