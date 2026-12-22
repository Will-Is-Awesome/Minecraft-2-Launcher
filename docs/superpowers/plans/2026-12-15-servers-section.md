# Servers section and joining (multiplayer step 5C) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A friend pastes an invite into the launcher, presses Play, and lands in the server with exactly its game version and mods.

**Architecture:** A server answers a signed "about" (version, exact mod list with hashes) and hands out its mod archives over plain HTTP on its own port. The launcher keeps the servers a player knows in one file it shares with the game, keeps a hidden installation per server, makes that installation's mods exactly the server's, and starts the game with the server named on the command line. The game can ask the launcher to restart it into a server's setup by leaving a request file and quitting.

**Tech Stack:** Node `http` + `ws` (game server), Node `crypto` Ed25519 (launcher), the launcher's existing installer, catalog and mods code.

**Spec:** `/mnt/project-files/multiplayer/2026-12-12-multiplayer-design.md` sections 4 and 6, and "Calls made while writing this".

## Global Constraints

- Launchers 0.5.0 and 0.6.0 keep working: no change to the catalog, version, modpack or mods-manifest formats. New launch arguments go only to game versions `>= 2.6.0-0`.
- An invite is always needed for a first join; the server's fingerprint is checked before anything it says is believed.
- Mods not from a Blockhaven catalog at the same hash: the launcher asks once per server, with the words "These mods are not from the Blockhaven catalog and come from <server>. Only allow them if you trust the host."
- One identity key per launcher: `<launcher home>/identity.json` (the game already reads it there when given `--launcher-dir`).
- Mods a player installed from a file in their own installations are never touched (server installations are the launcher's own and hidden).
- No version bump, no release, nothing published.

## Review Focus

- A server that lies in "about" (wrong signature, another key, a mod whose bytes do not match its hash): refused with the reason, installation unchanged.
- An address that does not answer: the next address of the invite is tried; all dead says "could not reach".
- A mod file name or id from the server used as a path (`../`): never leaves the mods folder.
- An old game (2.5) started by the new launcher: gets no new arguments and starts as before.
- servers.json written by the game and the launcher in turn: neither drops the other's fields.

---

### Task 1 (game): the server says what it runs, and hands out its mod files

**Files:** `src/server/about.js` (new), `src/server/main.mjs`, `tests/unit/server-about.test.mjs`.

**Interfaces (produces):**
- `GET http://<address>/about?nonce=<16-64 hex>` → `200 application/json` `{ body, publicKey, signature }`. `body` is the text `JSON.stringify({ about, nonce })`; `signature` is the server identity's Ed25519 signature of `body` (base64); `about = { name, version, protocol, online, max, allowClientMods, mods: [{ id, name, version, environment, sha256, size }] }` (`sha256`/`size` null for a mod with no archive). Bad nonce → 400.
- `GET /mods/<id>` → the mod's `.bhmod` bytes (`application/octet-stream`), 404 for an unknown id or one with no archive. Anything else → 426.
- Mod archives come from the mods manifest's `source` when `kind === 'archive'` (launchers already write both).
- The WebSocket server shares the HTTP server (`new WebSocketServer({ server })`); port-in-use still gives the `failed` message.

- [ ] Tests (real server on port 0): about verifies with the public key and its fingerprint equals `host.fingerprint`; the nonce is echoed; mods carry the archive's sha256; `/mods/<id>` returns the same bytes; `/mods/../x`, unknown ids, POST → refused; multiplayer.mjs unit tests still connect. Implement. Commit.

### Task 2 (game): started into a server, one server list, and asking for a restart

**Files:** `desktop/launch-args.js`, `desktop/main.js`, `desktop/preload.js`, `desktop/player-files.js`, `src/client/multiplayer.js`, `src/main.js`, `src/server/host.js` (refusal codes), `src/client/remote.js`, tests `tests/unit/launch-args.test.mjs`, `player-files`, `multiplayer` units.

- `--server-address <host:port>`, `--server-fingerprint <fp>`, `--server-invite <text>` (all also `--x=value`): the window opens `index.html?join=ws://<address>&fp=…&invite=…&name=<player name>`.
- `servers.json` is read and written in `--launcher-dir` when given (else as today). `rememberServer` keeps fields it does not know and drops `invite` (it is used up); entries are `{ fingerprint, name, address, last, … }`.
- A refusal carries `code`: `'version'` or `'mods'` beside its words. On those, when the game was started by a launcher that gave `--launcher-dir`, the closed screen offers "Restart with this server's setup": writes `<launcher-dir>/join-request.json` `{ fingerprint, address, invite, at }` and quits. Without a launcher it says to open the launcher and press Play on the server.

- [ ] Tests first for each bullet; implement; commit.

### Task 3 (launcher): the servers a player knows, and asking a server what it runs

**Files:** `src/core/servers.js` (new), `src/core/server-about.js` (new), `src/core/paths.js`, tests.

**Interfaces (produces):**
- `readInvite(text)` → `{ server, addresses, fingerprint, secret, expires } | null` (same rules as the game's).
- `class Servers(paths)`: `list()` (latest first), `get(fp)`, `addInvite(text)` → entry `{ fingerprint, name, address, addresses, invite, last: null, added }` (an invite for a known server refreshes addresses and invite), `update(fp, patch)`, `remove(fp)`, `takeJoinRequest({ maxAgeMs = 120000 })` (reads and deletes `join-request.json`).
- `fetchAbout({ addresses, fingerprint, fetchImpl, timeoutMs = 4000 })` → `{ about, address }`; throws `Could not reach <name>` when none answers, `This is not the server the invite was for` on a wrong key or signature.

- [ ] Tests with a tiny fake HTTP server signing with Node crypto, and (when a game checkout is beside) the real server. Implement. Commit.

### Task 4 (launcher): the hidden installation with exactly the server's mods, and Play

**Files:** `src/core/profiles.js` (`hidden`, `server` fields; `list()` leaves hidden ones out unless `{ hidden: true }`), `src/core/server-mods.js` (new), `src/core/launcher.js` (`serverPlan`, `playServer`), `src/core/launch.js` (`--launcher-dir`, server arguments), `docs/launch-contract.md`, tests.

- `launcher.serverPlan(fp)` → `{ server, about, address, versionId, fileMods: [{ id, name, version }], needsConsent }`: asks about; `fileMods` are the mods not in a catalog at that version and hash, minus hashes the player already allowed for this server.
- `launcher.playServer(fp, { allowFileMods = false })`: plan; `needsConsent && !allowFileMods` → error code `SERVER_MODS` with `fileMods` and `serverName`; makes or reuses the hidden installation (`Server: <name>`, version = the server's); puts exactly the server's non-`server` mods in its mods folder (kept when id, version and sha256 already match; from the catalog when it has that hash; else `GET /mods/<id>` checked against sha256; a mod with no archive anywhere → error naming it); removes every other mod there; remembers allowed hashes; launches with `matchMods: false`, `--server-address`, `--server-fingerprint`, and `--server-invite` while the entry still holds one. Every 2.6+ launch gets `--launcher-dir=<home>`.
- A server whose game version the launcher cannot get: "This server runs Blockhaven <v>, which this launcher cannot get."
- After a game exits, `takeJoinRequest()`; a request emits `joinRequest` `{ fingerprint }`.

- [ ] Tests with the real server from a game checkout (skipped without): mods exact after play prep (extra removed, wrong hash refused and installation unchanged, catalog preferred, consent asked once), 2.5 version gets no new arguments, hidden installation not in `list()`. Implement. Commit.

### Task 5 (launcher): the Servers page

**Files:** `src/main/main.js`, `preload.js`, `src/renderer/index.html`, `app.js`, `styles.css`, `CLAUDE.md`.

- Sidebar "Servers". A box to paste an invite ("Add"), then the servers: name, address, last played, Play, Remove (asks). Play shows what it is doing (asking the server, getting Blockhaven X, getting N mods), the consent question when needed, and errors in their own words. A `joinRequest` from the game plays that server the same way.
- [ ] Drive it with Playwright `_electron` under xvfb against a real server and the packed game checkout: add an invite, Play, see the game process start with the server arguments. Screenshots looked at. Commit.

### Closing

- [ ] Game: `npm test`, `tests/e2e/multiplayer.mjs`, `modsonline.mjs`. Launcher: `npm test`. Docs: both CLAUDE.md files, `docs/handoff.md`, `docs/launch-contract.md`. Fresh whole-branch review, one fix pass, push.
