# Block Haven Launcher

Electron app that installs game versions, manages installations (profiles), mods and modpacks, and
starts the game. Core logic in `src/core/` (plain Node, tested), Electron main process in
`src/main/`, the window in `src/renderer/`.

## Commands

```bash
npm test         # backend tests (node --test test/*.test.js)
npm run dev      # sample versions and mods in dev-repo/, data in .dev-home/
npm start
```

- `test/real-catalogs.test.js` is skipped unless `BLOCKHAVEN_MODS_REPO` and
  `BLOCKHAVEN_MODPACKS_REPO` point at the `repository/` folders of checkouts of those repositories.
- `xvfb-run -a node test/servers.electron.mjs [shots]` (by hand) drives the real launcher against a
  real game server from the game checkout beside this one: invite, the host's own mod, Play, the
  game joining.
- The window (`src/renderer/app.js`) has no automated tests. Check window changes by driving it:
  Playwright `_electron.launch` with `--no-sandbox`, under `xvfb-run` on a headless machine, and
  look at screenshots.

## Pitfalls

- Everything that crosses from main to the window goes through the envelope in `preload.js`
  (`{ok, value, error}`). Electron strips custom fields from thrown errors, so a bare `throw` loses
  `code`, `issues` and `plan`, and dialogs that depend on them never open.
- Old launchers stay in use. A change to a format (`docs/version-format.md`,
  `docs/content-sources.md`, `docs/modpack-format.md`, `docs/launch-contract.md`) must keep
  launchers 0.5.0 and 0.6.0 working against the published catalogs.
- Mods a player installed from a file are never changed, updated or removed by the launcher.
- One Electron or browser process at a time in a cloud container.

## Layout

- `src/core/launcher.js`: the facade the window calls. `prepare` is a launch up to the point of starting the game; the Server app (Blockhaven-Multiplayer-Server) depends on this repository and uses `Launcher` with its own data folder, so keep `src/core` free of Electron and keep `prepare`, `recordLaunched` and the mods methods working for it. `mod-match.js`: picks the mod versions that
  fit a game version (state in `<gameDir>/.launcher/mod-state.json`), and `updateOffer` says when
  that is an update to offer for the version an installation already runs (`checkModUpdates`). `catalog.js`, `mods.js`,
  `modpacks.js`, `versions.js`, `installer.js`, `launch.js`, `profiles.js`: what their names say.
- Servers: `servers.js` (the list shared with the game, `<home>/servers.json`, and the game's
  `join-request.json`), `server-about.js` (asks a server what it runs and checks its signature),
  `server-mods.js` (which mods to fetch, from the catalog or the server). `Launcher.playServer`
  keeps one hidden installation per server (`profile.hidden`, `profile.server`); hidden ones never
  show in lists, are never selected and skip mod matching.
- `docs/`: the formats and the launch contract the game must follow.
- `docs/superpowers/plans`: the 0.7 plan. Its design is in Blockhaven-Mods
  (`docs/superpowers/specs/2026-12-08-mods-2.0-and-launcher-version-matching-design.md`). Also the
  0.8 mod update offers plan, with its design in `docs/superpowers/specs`.

## Publishing

Merging a change to `version` in `package.json` into `main` releases the launcher: the Release
workflow builds Windows, macOS and Linux and creates release `v<version>`. Installed launchers
(0.6.0 and newer) update themselves from it. Don't bump the version unless asked.

## The whole project

This repository is one of six. The shared picture (how they fit, where things stand, what is
parked, decisions made and why) is in the game repository: [docs/handoff.md](https://github.com/Will-Is-Awesome/Minecraft-2/blob/main/docs/handoff.md).
Read it when a task touches more than this repository.

## Working with the owner

- Open a pull request only when asked. Never create releases or tags by hand unless asked.
- Don't watch or subscribe to pull requests; the owner reports problems.
- Merging to `main` can publish to players (see "Publishing" above). Say so before asking for a merge.
- When you settle something the owner didn't decide, list it in your final message as a ruling,
  with what it costs if wrong, and list what you did not verify.
- All art, names and content are original. Never recreate a specific existing game's content.
- No AI model names in commits, code or docs.

## Keep this file current

This file and `docs/handoff.md` in the game repository are how the next session learns the
project. In the same pull request as your work, update this file when commands, layout, publishing
steps or pitfalls here change, and update the handoff's "Where things stand", "Parked" and
"Decisions" sections when a version ships, something is parked or picked up, or a decision is made.
Keep both short: state facts that will still be true next month, link to docs for detail, and
delete what stopped being true.
