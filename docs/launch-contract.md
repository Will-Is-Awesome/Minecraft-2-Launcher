# Launch contract

How the launcher starts a game version. The game's desktop shell (`Minecraft-2/desktop/launch-args.js`) implements the game's side.

For a version installed on a shared runtime (see [version-format.md](version-format.md#shared-runtime-launcher-050-and-newer)), `<executable>` is the runtime's program and the path to the game's files comes first: `<runtime executable> <version folder>/app.asar --game-version …`. Games should ignore arguments that aren't flags.

## Default arguments

When a version file has no `launch.arguments`, the game is started with:

```
<executable> --game-version <id> --game-dir <dir> --player-name <name>
             --width <w> --height <h> --max-memory <mb>
             [--fullscreen] [--mods-manifest <dir>/.launcher/mods.json] [--safe-mode]
             <installation's extra arguments>
```

| Argument | Meaning |
| --- | --- |
| `--game-version` | Version id being launched |
| `--game-dir` | The installation's folder. The game keeps saves and settings in `<game-dir>/data` and runs with it as the working directory |
| `--player-name` | From launcher settings |
| `--width`, `--height`, `--fullscreen` | Window options from the installation |
| `--max-memory` | Memory limit in MB (the game passes it to V8 as `--max-old-space-size`) |
| `--mods-manifest` | Only when mods are on, the version has a `modApi`, and safe mode is off. Format: see the modding docs |
| `--safe-mode` | Start without mods |

Environment: `BLOCKHAVEN_GAME_DIR`, `BLOCKHAVEN_VERSION`, `BLOCKHAVEN_LAUNCHER_VERSION`, `BLOCKHAVEN_MODS_MANIFEST` (when mods are on), plus the installation's own variables.

## Custom templates

A version file can supply its own argument list. Strings may contain `${…}` variables; objects with `when` are added only when that condition is true:

```json
"arguments": [
  "--game-dir", "${game_dir}",
  { "when": "fullscreen", "value": ["--fullscreen"] },
  { "when": "mods", "value": ["--mods-manifest", "${mods_manifest}"] }
]
```

Variables: `version_id`, `version_type`, `version_dir`, `game_dir`, `mods_dir`, `mods_manifest`, `player_name`, `width`, `height`, `max_memory_mb`, `launcher_name`, `launcher_version`, `mod_api`.
Conditions: `fullscreen`, `mods`, `safe_mode`.

## Output

The game's stdout and stderr appear in the launcher's Console and are saved to `logs/<time>-<installation>.log`. With **After launch: close the launcher**, the game is started detached and only the log file is written.
