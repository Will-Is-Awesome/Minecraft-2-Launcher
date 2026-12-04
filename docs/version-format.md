# Version repository format

A version repository is a folder of static files that you can host anywhere (GitHub Pages, S3, any web server) or use as a local folder. The launcher's **Version source** setting points at its `version_manifest.json`. It must be an `https://` link or a file on this computer (`http://` only for `localhost`).

By default it is the game repository's published list, `https://raw.githubusercontent.com/Will-Is-Awesome/Minecraft-2/main/releases/version_manifest.json`. There the zips are too large for git, so the version files link to the builds on the repository's GitHub Releases with absolute URLs (`https://github.com/Will-Is-Awesome/Minecraft-2/releases/download/v2.3.0/Blockhaven-2.3.0-win32-x64.zip`). Redirects are followed.

```
version_manifest.json
versions/<id>.json
packages/<zip files>
```

Generate it with the game's `desktop/launcher-release.mjs`, or with `tools/pack-version.js` here.

## version_manifest.json

```json
{
  "schemaVersion": 1,
  "latest": { "release": "2.2.0", "snapshot": "2.3.0-snap.1" },
  "versions": [
    { "id": "2.3.0-snap.1", "type": "snapshot", "releaseTime": "2026-12-20T00:00:00Z", "url": "versions/2.3.0-snap.1.json" },
    { "id": "2.2.0", "type": "release", "releaseTime": "2026-12-04T00:00:00Z", "url": "versions/2.2.0.json" }
  ]
}
```

- `type`: `release`, `snapshot`, `beta` or `alpha`. Snapshots, betas and alphas are hidden in installation version lists unless enabled in Settings.
- `id`: `A-Z a-z 0-9 . _ + -`, at most 64 characters. Semantic versions are recommended; mods check `gameVersions` against the id.
- `url`: relative to the manifest, or absolute. A manifest served over http(s) may only link to http(s) URLs; links to files on the computer are refused.
- `latest.snapshot` should be the newest of the latest snapshot and the latest release.

## versions/&lt;id&gt;.json

```json
{
  "schemaVersion": 1,
  "id": "2.2.0",
  "type": "release",
  "releaseTime": "2026-12-04T00:00:00Z",
  "modApi": "1.0.0",
  "minLauncherVersion": "0.1.0",
  "changelog": "Mod support!",
  "packages": {
    "win32-x64":    { "url": "../packages/Blockhaven-2.2.0-win32-x64.zip",    "sha256": "…", "size": 123 },
    "darwin-arm64": { "url": "../packages/Blockhaven-2.2.0-darwin-arm64.zip", "sha256": "…", "size": 123 },
    "linux-x64":    { "url": "../packages/Blockhaven-2.2.0-linux-x64.zip",    "sha256": "…", "size": 123 }
  },
  "launch": {
    "executable": {
      "win32-x64": "Blockhaven-win32-x64/Blockhaven.exe",
      "darwin-arm64": "Blockhaven-darwin-arm64/Blockhaven.app/Contents/MacOS/Blockhaven",
      "linux-x64": "Blockhaven-linux-x64/blockhaven"
    }
  }
}
```

| Field | Meaning |
| --- | --- |
| `modApi` | Mod API version this build provides; omit or set `null` if the build has no mod support. The launcher checks mods against it |
| `minLauncherVersion` | Refuse to install with older launchers |
| `changelog` | Shown on the Play page |
| `packages` | Zips keyed by `<platform>-<arch>`, `<platform>` or `any` (most specific wins). `sha256` is required |
| `launch.executable` | Path inside the unpacked zip: a string, or a map keyed like `packages` (plus `default`) |
| `launch.arguments` | Optional argument template (see [launch-contract.md](launch-contract.md)) |
| `launch.env` | Optional extra environment variables (templated) |

Platforms are Node's `process.platform` (`win32`, `darwin`, `linux`) and `process.arch` (`x64`, `arm64`).

## Shared runtime (launcher 0.5.0 and newer)

A Block Haven build is mostly Electron: the game's own files are well under 1 MB, the rest of each 120–160 MB zip is the same Electron runtime. A version file can therefore also describe the game as a small `app` package plus the `runtime` it runs on:

```json
{
  "runtime": {
    "name": "electron",
    "version": "45.6.1",
    "packages": {
      "win32-x64":    { "url": "https://github.com/electron/electron/releases/download/v45.6.1/electron-v45.6.1-win32-x64.zip", "sha256": "…" },
      "darwin-arm64": { "url": "https://github.com/electron/electron/releases/download/v45.6.1/electron-v45.6.1-darwin-arm64.zip", "sha256": "…" },
      "linux-x64":    { "url": "https://github.com/electron/electron/releases/download/v45.6.1/electron-v45.6.1-linux-x64.zip", "sha256": "…" }
    },
    "executable": {
      "win32-x64": "electron.exe",
      "darwin-arm64": "Electron.app/Contents/MacOS/Electron",
      "linux-x64": "electron"
    }
  },
  "app": { "url": "../packages/Blockhaven-2.4.0-app.zip", "sha256": "…", "size": 123, "path": "app.asar" }
}
```

When both are present and `runtime` has a package and executable for this computer, the launcher:

1. installs the runtime once into `<home>/runtimes/<name>-<version>-<platform>/`, shared by every version that names the same runtime;
2. unpacks `app` into `<home>/versions/<id>/`;
3. starts the game as `<runtime>/<executable> <version folder>/<app.path> <arguments>`.

The runtime is removed with the last installed version that uses it, and fetched again if its folder goes missing. Every download is checked against its `sha256` as usual, and a version list on the web may only link to http(s) URLs.

Keep `packages` and `launch` as well: launchers older than 0.5.0 ignore `runtime` and `app` and install the full package, and so does any launcher on a platform `runtime` doesn't list. The installed `version.json` records which way it went in `localInstall` (`{ "mode": "runtime", "runtime": "<id>", … }` or `{ "mode": "package" }`).

## Adding a build by hand

```bash
node tools/pack-version.js --zip ../Minecraft-2/dist/Blockhaven-linux-x64.zip --repo site \
  --id 2.2.0 --type release --platform linux-x64 --exe Blockhaven-linux-x64/blockhaven --mod-api 1.0.0
```

Run it once per platform with the same `--id`.
