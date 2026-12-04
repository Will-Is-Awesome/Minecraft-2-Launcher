# Modpack format

A modpack is a set of mods with version ranges that are known to work together, in one file
the launcher can import. Packs are published in
[Blockhaven-Modpacks](https://github.com/Will-Is-Awesome/Blockhaven-Modpacks).

## The file

A modpack is a zip file. Its extension can be `.zip` or `.bhpack`. It contains:

```
modpack.json               the pack manifest (required, at the root)
mods/<id>-<version>.bhmod  every mod the manifest lists, directly inside mods/
anything else              ignored by the launcher (e.g. INSTALL.txt)
```

## modpack.json

```json
{
  "schemaVersion": 1,
  "id": "haven_unbound",
  "name": "Haven Unbound",
  "version": "1.0.0",
  "description": "A kitchen-sink pack…",
  "authors": ["Haven Unbound contributors"],
  "gameVersions": ">=2.3.0",
  "modApi": "^1.1.0",
  "mods": [
    { "id": "deepvein_ores", "version": "^1.0.0" },
    { "id": "forgewright", "version": "^1.0.0" }
  ],
  "profile": { "name": "Haven Unbound", "version": "latest-release", "icon": "diamond", "memoryMb": 4096 }
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `schemaVersion` | yes | Always `1` |
| `id` | yes | 2–64 chars: lowercase letters, digits and `_`, starting with a letter. Identifies the pack across versions, so updates can find older installs |
| `name`, `version` | yes | Display name; semver version of the pack itself |
| `description`, `authors` | no | Shown before installing |
| `gameVersions`, `modApi` | no | Semver ranges. Used to choose the game version for a new installation |
| `mods` | yes | `{ id, version }` for each mod. `version` is a semver range the bundled `.bhmod` must satisfy |
| `profile` | no | Suggested settings for the installation the launcher creates: `name`, `version` (`"latest-release"` or a version id), `icon`, `memoryMb` |

Load order is not part of the pack: the launcher works it out from each mod's dependencies, as usual.

## What the launcher checks

When you choose a pack, the launcher shows its details. It refuses to install a pack if:

- `modpack.json` is missing or invalid, or the file isn't a zip
- a listed mod is missing from `mods/`, is in the pack twice, or has a version outside its range
- a bundled mod has an invalid `blockhaven.mod.json`
- a mod requires another mod that is not in the pack

A `.bhmod` that is in `mods/` but not listed only produces a warning, and it is not installed.

## Installing, updating and removing

- **Install as a new installation.** The launcher picks the newest release whose version satisfies `gameVersions` and whose mod API satisfies `modApi`. It creates an installation named after `profile.name` and copies the mods into that installation's `mods/` folder. The installation follows "latest release" only if the pack asks for it and the latest release can run the pack; otherwise it is pinned to the version that was chosen.
- **Update.** Import a newer version of the same pack (same `id`) into the installation, from **Mods › Update pack…** or from the import dialog. The launcher then:
  - replaces the pack's mods with the new versions
  - deletes mods the new version no longer lists
  - keeps mods the player added themselves
  - keeps pack mods the player disabled turned off

  An installation holds one pack at a time.
- **Remove pack.** Deletes the mods that came from the pack and keeps everything else.

The launcher records which mods came from the pack in `<gameDir>/.launcher/modpack.json`, and the installation's `modpack` field shows the pack's name and version.

## Exporting

**Mods › Export as modpack** writes an installation's enabled mods as a pack:
- Each mod's range is `^<installed version>`.
- `gameVersions` and `modApi` come from the installation's game version.
- Development folder mods are zipped into `.bhmod` files.

## Building packs from source

Blockhaven-Modpacks has `tools/build.mjs`. It packs each listed mod from Blockhaven-Mods, runs the checks above, and writes `dist/<id>-<version>.zip`.
