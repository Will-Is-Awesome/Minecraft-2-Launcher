'use strict';
// Matching an installation's mods to its game version.
//
// When an installation's game version changes, its catalog pack and catalog mods
// are swapped to the newest versions that fit that game version and mod API, up or
// down. It always happens in two steps:
//   planModMatch  works out what would change and downloads the files. Nothing in
//                 the installation changes.
//   applyModMatch carries a plan out once the player has agreed.
// A catalog mod or pack with no version that fits is disabled, never deleted. A mod
// installed from a file is never swapped or disabled.
//
// Where each mod came from, and which mods the launcher itself disabled, is kept in
// <gameDir>/.launcher/mod-state.json:
//   { "origins": { "<modId>": "catalog" | "file" }, "autoDisabled": ["<modId>"],
//     "lastLaunchedVersion": "<game version id>" | null,
//     "skippedUpdates": { "<modId or packId>": "<version>" | "on" } }   (0.8.0 and newer)
// (Not .launcher/mods.json: that is the load order the launcher writes for the game
// at every launch.)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const semver = require('semver');
const { bestVersion } = require('./catalog');
const { readPack } = require('./modpacks');
const { readJson, writeJson } = require('./store');

const SEMVER_OPTS = { includePrerelease: true };
const MAJOR_CHANGE_LINE = 'Blocks and items a mod no longer has will be missing from worlds in this installation.';
const MOD_STATE_FILE = (gameDir) => path.join(gameDir, '.launcher', 'mod-state.json');

// ---------- the state file ----------

/** The file as stored: a plain object, or {} when it is missing or cannot be read for any reason. */
function readRawModState(gameDir) {
  let s;
  try { s = readJson(MOD_STATE_FILE(gameDir), null); } catch { s = null; }
  return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
}

/**
 * The installation's mod state; a missing, broken or unreadable file means empty values.
 * Fields this launcher does not know are kept (so rewriting a file a newer launcher wrote
 * strips nothing), and so are origin values it does not know (originOf treats them as unknown).
 */
function readModState(gameDir) {
  const s = readRawModState(gameDir);
  const origins = {};
  if (s.origins && typeof s.origins === 'object' && !Array.isArray(s.origins)) {
    for (const [id, o] of Object.entries(s.origins)) if (typeof o === 'string') origins[id] = o;
  }
  return {
    ...s,
    origins,
    autoDisabled: Array.isArray(s.autoDisabled) ? s.autoDisabled.filter((id) => typeof id === 'string') : [],
    lastLaunchedVersion: typeof s.lastLaunchedVersion === 'string' ? s.lastLaunchedVersion : null,
  };
}

/**
 * Change the mod state: `change(state)` edits it in place. Returns the saved state, or
 * null when the file could not be written: it only helps matching (where a mod came from,
 * what the launcher turned off, the last launched version), so a file that cannot be
 * written never stops installing, matching or launching.
 */
function updateModState(gameDir, change) {
  const s = readModState(gameDir);
  change(s);
  s.autoDisabled = [...new Set(s.autoDisabled)].sort();
  try {
    writeJson(MOD_STATE_FILE(gameDir), s);
  } catch {
    try { fs.rmSync(`${MOD_STATE_FILE(gameDir)}.${process.pid}.tmp`, { force: true }); } catch { /* ignore */ }
    return null;
  }
  return s;
}

function recordOrigin(gameDir, id, origin) {
  updateModState(gameDir, (s) => { s.origins[id] = origin; });
}

/** Forget everything recorded about a mod (it was removed). */
function forgetMod(gameDir, id) {
  updateModState(gameDir, (s) => {
    delete s.origins[id];
    s.autoDisabled = s.autoDisabled.filter((x) => x !== id);
  });
}

// ---------- where a mod came from ----------

function fileSha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * 'pack' | 'catalog' | 'file'. A mod listed in the installation's pack record is the
 * pack's; else its recorded origin; else the catalog's only when its file is
 * byte-for-byte a published version of that id; else it was installed from a file.
 * ctx: { packIds: Set, origins: {}, catalogEntry: catalog entry of the mod's id or null }.
 */
function originOf(mod, { packIds = new Set(), origins = {}, catalogEntry = null } = {}) {
  const id = mod.manifest && mod.manifest.id;
  if (!id) return 'file';
  if (packIds.has(id)) return 'pack';
  if (origins[id] === 'catalog' || origins[id] === 'file') return origins[id];
  if (catalogEntry && mod.kind === 'archive') {
    const sha = fileSha256(mod.path);
    if (catalogEntry.versions.some((v) => v.sha256 === sha)) return 'catalog';
  }
  return 'file';
}

// ---------- planning ----------

/** Versions of a catalog entry that fit the game, in the order bestVersion prefers them. */
function fittingVersions(entry, ctx) {
  const fits = entry.versions.filter((v) => bestVersion({ versions: [v] }, ctx));
  return [...fits.filter((v) => !semver.prerelease(v.version)), ...fits.filter((v) => semver.prerelease(v.version))];
}

async function modApiOf(launcher, versionId) {
  if (!versionId) return null;
  try {
    const vj = launcher.versions.installedVersionJson(versionId) || await launcher.versions.versionJson(versionId);
    return (vj && vj.modApi) || null;
  } catch {
    return null;
  }
}

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * A file from the catalog. A failure (unreachable, wrong checksum) gets
 * err.code 'CATALOG_FILE', so callers can tell it from a bug.
 */
async function catalogFile(launcher, version, kind) {
  try {
    return await launcher.catalog.download(version, kind);
  } catch (cause) {
    const err = new Error(cause.message, { cause });
    err.code = 'CATALOG_FILE';
    throw err;
  }
}

/**
 * Work out how to match an installation's mods to a game version (default: the
 * version it runs). Downloads every file the plan needs; changes nothing else.
 * Rejects if a download fails (err.code 'CATALOG_FILE'). Returns a Plan (see
 * Launcher.planModMatch).
 * options.refresh false: use the catalog as last fetched (fetched again only when
 *   older than Catalog.get's limit) instead of fetching it now.
 * options.download false: only work out the plan; the mod files are downloaded by
 *   applyModMatch (still before it changes anything). A newer pack version's file is
 *   still fetched, since only it says which mod versions the pack holds.
 */
async function planModMatch(launcher, profileId, { versionId, refresh = true, download = true } = {}) {
  const profile = launcher.profiles.get(profileId);
  const gameDir = launcher.profiles.gameDirFor(profile);
  if (!versionId) versionId = (await launcher.gameContext(profileId)).versionId;
  const modApi = await modApiOf(launcher, versionId);
  const plan = { profileId, versionId, modApi, offline: false, empty: true, changes: [], disable: [], enable: [], untouched: [], majorChange: false };
  if (!modApi) return plan; // this game version cannot load mods: leave them as they are

  const cat = await launcher.catalog.get({ refresh });
  if (cat.sources.some((s) => !s.ok)) return { ...plan, offline: true };

  const ctx = { gameVersion: versionId, modApi };
  const noFit = `no version works with game ${versionId}`;
  const state = readModState(gameDir);
  const auto = new Set(state.autoDisabled);
  const pack = launcher.modpacks.installed(gameDir);
  const packIds = new Set(pack ? pack.mods.map((m) => m.id) : []);

  // One node per installed mod id: the version it will have and whether it will be off.
  //   kind 'catalog': swapped by this plan; 'fixed': its version is given (file, pack, not in the catalog).
  const nodes = new Map();
  const fromFile = new Map(); // id -> name of mods installed from a file
  for (const m of launcher.mods.list(gameDir)) {
    if (!m.manifest || m.errors.length || nodes.has(m.manifest.id)) continue;
    const id = m.manifest.id;
    const entry = launcher.catalog.mod(id);
    const origin = originOf(m, { packIds, origins: state.origins, catalogEntry: entry });
    const node = { id, name: m.manifest.name, installed: m.manifest.version, version: m.manifest.version, enabled: m.enabled,
      autoOff: !m.enabled && auto.has(id), kind: 'fixed', deps: m.manifest.dependencies || {}, off: false, removed: false };
    node.off = node.autoOff;
    if (origin === 'file') {
      plan.untouched.push({ id, name: m.manifest.name, reason: 'file' });
      fromFile.set(id, m.manifest.name);
    }
    if (origin === 'catalog' && entry) {
      Object.assign(node, { kind: 'catalog', name: entry.name, candidates: fittingVersions(entry, ctx), idx: 0, off: false });
      if (node.candidates.length) node.version = node.candidates[0].version;
      else Object.assign(node, { off: true, reason: noFit });
    }
    nodes.set(id, node);
  }

  // The pack: the newest version that fits and does not include a mod installed from
  // a file (that would be written over); or off with all its mods when none fits.
  const packEntry = pack && launcher.catalog.modpack(pack.id);
  let packChange = null;
  let packOff = null;
  const nextPackIds = new Set(packIds);
  if (packEntry) {
    const packNodes = [...nodes.values()].filter((n) => packIds.has(n.id));
    const fitting = fittingVersions(packEntry, ctx);
    let chosen = null; // { version, read } ; read is null for the installed version
    let blockedBy = null; // name of the first file-installed mod a newer version includes
    for (const v of fitting) {
      if (v.version === pack.version) { chosen = { version: v, read: null }; break; }
      const read = readPack(await catalogFile(launcher, v, 'modpack'));
      if (read.errors.length) {
        const err = new Error(`${packEntry.name} ${v.version} cannot be installed:\n${read.errors.map((e) => `- ${e}`).join('\n')}`);
        err.code = 'CATALOG_FILE';
        throw err;
      }
      const clash = read.mods.find((m) => fromFile.has(m.id));
      if (clash) { blockedBy = blockedBy || fromFile.get(clash.id); continue; }
      chosen = { version: v, read };
      break;
    }
    if (!fitting.length) {
      for (const n of packNodes) n.off = true;
      if (packNodes.some((n) => n.enabled)) packOff = { id: pack.id, name: packEntry.name, kind: 'pack', reason: noFit };
    } else if (!chosen || (blockedBy && !chosen.read)) {
      // Only versions that would write over a mod from a file: the pack stays exactly as it is.
      plan.untouched.push({ id: pack.id, name: packEntry.name, reason: 'file', kind: 'pack',
        text: `${packEntry.name} is left as it is: its new version includes ${blockedBy}, which you installed from a file` });
    } else {
      if (chosen.read) {
        packChange = { id: pack.id, name: packEntry.name, kind: 'pack', from: pack.version, to: chosen.version.version };
        const next = new Map(chosen.read.mods.map((m) => [m.id, m]));
        for (const n of packNodes) {
          const m = next.get(n.id);
          if (m) Object.assign(n, { version: m.version, name: m.name, deps: m.manifest.dependencies || {} });
          else Object.assign(n, { off: true, removed: true });
        }
        for (const [id, m] of next) {
          nextPackIds.add(id);
          const n = nodes.get(id);
          if (!n) nodes.set(id, { id, name: m.name, installed: null, version: m.version, enabled: true, autoOff: false, kind: 'fixed', deps: m.manifest.dependencies || {}, off: false, removed: false });
          else if (!packIds.has(id)) {
            // A catalog mod the new pack version includes becomes the pack's: it changes with the pack.
            Object.assign(n, { kind: 'fixed', version: m.version, name: m.name, deps: m.manifest.dependencies || {}, off: n.autoOff, joinsPack: true });
          }
        }
      }
      for (const n of packNodes) if (!n.removed) n.off = false; // turned back on below if the launcher had turned it off
    }
  }

  // Catalog mods: the newest fitting version whose dependencies are met by the others,
  // preferring versions inside the ranges other kept mods ask for. Versions only move
  // down and mods only turn off, so this ends.
  const catalogNodes = [...nodes.values()].filter((n) => n.kind === 'catalog').sort(byId);
  const unmetDep = (version) => {
    for (const [dep, range] of Object.entries(version.dependencies || {})) {
      const d = nodes.get(dep);
      if (!d) continue; // never installed: the usual mod check reports it
      if (d.off || !semver.satisfies(d.version, range, SEMVER_OPTS)) return { d, range };
    }
    return null;
  };
  const depsOf = (x) => (x.kind === 'catalog' ? x.candidates[x.idx].dependencies || {} : x.deps);
  const wantedBy = (n, version) => [...nodes.values()]
    .filter((x) => x !== n && !x.off)
    .every((x) => {
      const range = depsOf(x)[n.id];
      return !range || semver.satisfies(version, range, SEMVER_OPTS);
    });
  const move = (n, i) => { n.idx = i; n.version = n.candidates[i].version; };
  let changed = true;
  while (changed) {
    changed = false;
    // 1. A mod steps down to a version the mods that need it accept, if one works.
    for (const n of catalogNodes) {
      if (n.off || wantedBy(n, n.version)) continue;
      for (let i = n.idx + 1; i < n.candidates.length; i++) {
        if (wantedBy(n, n.candidates[i].version) && !unmetDep(n.candidates[i])) { move(n, i); changed = true; break; }
      }
    }
    if (changed) continue;
    // 2. A mod whose dependencies are not met steps down to a version whose are, or turns off.
    for (const n of catalogNodes) {
      if (n.off) continue;
      const problem = unmetDep(n.candidates[n.idx]);
      if (!problem) continue;
      changed = true;
      let next = -1;
      for (let i = n.idx + 1; i < n.candidates.length && next < 0; i++) {
        if (!unmetDep(n.candidates[i]) && wantedBy(n, n.candidates[i].version)) next = i;
      }
      for (let i = n.idx + 1; i < n.candidates.length && next < 0; i++) if (!unmetDep(n.candidates[i])) next = i;
      if (next >= 0) move(n, next);
      else Object.assign(n, { off: true, reason: dependencyReason(problem, { pack: packChange }) });
    }
  }

  // 3. A mod held down by mods that are now off goes back up to the newest version whose
  // dependencies are met and that every kept mod accepts. Nothing else is broken by it.
  for (let raised = true; raised;) {
    raised = false;
    for (const n of catalogNodes) {
      if (n.off) continue;
      for (let i = 0; i < n.idx; i++) {
        if (!unmetDep(n.candidates[i]) && wantedBy(n, n.candidates[i].version)) { move(n, i); raised = true; break; }
      }
    }
  }

  // What the player sees.
  if (packChange) plan.changes.push(packChange);
  if (packOff) plan.disable.push(packOff);
  for (const n of catalogNodes) {
    if (n.off) {
      if (n.enabled) plan.disable.push({ id: n.id, name: n.name, kind: 'mod', reason: n.reason });
      continue;
    }
    if (n.version !== n.installed) plan.changes.push({ id: n.id, name: n.name, kind: 'mod', from: n.installed, to: n.version });
  }
  for (const n of [...nodes.values()].sort(byId)) {
    if (n.autoOff && !n.off && (n.kind === 'catalog' || nextPackIds.has(n.id))) plan.enable.push({ id: n.id, name: n.name });
  }
  plan.untouched.sort(byId);
  plan.empty = !plan.changes.length && !plan.disable.length && !plan.enable.length;
  // A version that is not semver (a hand-edited record) counts as a major change.
  plan.majorChange = plan.changes.some((c) => !semver.valid(c.from) || !semver.valid(c.to) || semver.major(c.from) !== semver.major(c.to));

  // Download everything now, so the player is not asked about a plan whose files cannot be had.
  if (download) {
    for (const c of plan.changes) {
      if (c.kind === 'mod') await catalogFile(launcher, nodes.get(c.id).candidates[nodes.get(c.id).idx], 'mod');
    }
  }
  return plan;
}

function dependencyReason({ d, range }, { pack }) {
  if (d.removed) return `it needs ${d.name}, which ${pack.name} ${pack.to} no longer includes`;
  if (d.off) return `it needs ${d.name}, which ${d.enabled ? 'will be turned off' : 'is turned off'}`;
  return `it needs ${d.name} ${range}, but this installation will have ${d.name} ${d.version}`;
}

// ---------- applying ----------

/**
 * Carry out a plan: the pack, then mods, then disables, then enables. Every file is
 * fetched first (from the download cache when planning filled it), so a failed
 * download changes nothing. Returns { changed, disabled, enabled }.
 */
async function applyModMatch(launcher, plan) {
  const gameDir = launcher.gameDir(plan.profileId);
  const result = { changed: plan.changes, disabled: plan.disable, enabled: plan.enable };
  if (plan.offline || plan.empty) return result;

  await launcher.catalog.get();
  const files = [];
  for (const c of plan.changes) {
    const entry = c.kind === 'pack' ? launcher.catalog.modpack(c.id) : launcher.catalog.mod(c.id);
    const version = entry && entry.versions.find((v) => v.version === c.to);
    if (!version) throw new Error(`${c.name} ${c.to} is no longer in the catalog`);
    files.push({ change: c, file: await catalogFile(launcher, version, c.kind === 'pack' ? 'modpack' : 'mod') });
  }
  const find = (id, enabled) => launcher.mods.list(gameDir).find((m) => m.manifest && m.manifest.id === id && (enabled === undefined || m.enabled === enabled));

  for (const { file } of files.filter((f) => f.change.kind === 'pack')) {
    launcher.modpacks.install(gameDir, file);
    const p = launcher.modpacks.installed(gameDir);
    launcher.profiles.update(plan.profileId, { modpack: { id: p.id, name: p.name, version: p.version } });
    // The pack's mods are the pack's now, including catalog mods the new version took over.
    updateModState(gameDir, (st) => { for (const m of p.mods) delete st.origins[m.id]; });
  }
  for (const { change, file } of files.filter((f) => f.change.kind === 'mod')) {
    const prev = find(change.id);
    const { file: name } = launcher.mods.install(gameDir, file);
    if (prev && !prev.enabled) launcher.mods.setEnabled(gameDir, name, false); // a disabled mod stays disabled
    recordOrigin(gameDir, change.id, 'catalog');
  }
  const turnedOff = [];
  for (const d of plan.disable) {
    const pack = d.kind === 'pack' ? launcher.modpacks.installed(gameDir) : null;
    const ids = pack ? pack.mods.map((m) => m.id) : [d.id];
    for (const id of ids) {
      const m = find(id, true);
      if (!m) continue;
      launcher.mods.setEnabled(gameDir, m.file, false);
      turnedOff.push(id);
    }
  }
  const turnedOn = [];
  for (const e of plan.enable) {
    const m = find(e.id, false);
    if (!m) continue;
    launcher.mods.setEnabled(gameDir, m.file, true);
    turnedOn.push(e.id);
  }
  const disabledNow = new Set(launcher.mods.list(gameDir).filter((m) => m.manifest && !m.enabled).map((m) => m.manifest.id));
  updateModState(gameDir, (s) => {
    s.autoDisabled = [...s.autoDisabled, ...turnedOff].filter((id) => !turnedOn.includes(id) && disabledNow.has(id));
  });
  return result;
}

// ---------- describing ----------

/** The lines the player sees for a plan, in order. */
function describeModMatch(plan) {
  return [
    ...plan.changes.map((c) => `${c.name} ${c.from} → ${c.to}`),
    ...plan.disable.map((d) => `${d.name} will be turned off: ${d.reason}`),
    ...plan.enable.map((e) => `${e.name} will be turned back on`),
    ...plan.untouched.map((u) => u.text || `${u.name} was installed from a file and is left as it is`),
    ...(plan.majorChange ? [MAJOR_CHANGE_LINE] : []),
  ];
}

// ---------- updates on the same game version ----------

/**
 * Whether a match plan made for the game version an installation already runs is an
 * update to offer the player. Returns null when it is not (offline, empty, or nothing
 * moves to a newer version and nothing is turned back on), else
 *   { lines, risky, skipped, versions }
 * lines: what the pop-up shows (describeModMatch without "installed from a file" notes);
 * risky: it should never happen without asking (a new major version, a mod turned off,
 *   a change to an older version, a pack held back by a mod installed from a file);
 * versions: { id: version } it moves to (a mod turned back on: { id: 'on' }), what
 *   skipping records; skipped: the player skipped every one of these versions before;
 *   anySkipped: at least one of them (automatic updates then leave it to the pop-up).
 * state: the installation's mod state (readModState).
 */
function updateOffer(plan, state) {
  if (!plan || plan.offline || plan.empty) return null;
  const newer = (c) => semver.valid(c.from) && semver.valid(c.to) && semver.gt(c.to, c.from, SEMVER_OPTS);
  const ups = plan.changes.filter(newer);
  if (!ups.length && !plan.enable.length) return null;
  const versions = {};
  for (const c of ups) versions[c.id] = c.to;
  for (const e of plan.enable) versions[e.id] = 'on';
  const skippedMap = (state && state.skippedUpdates && typeof state.skippedUpdates === 'object') ? state.skippedUpdates : {};
  const skippedIds = Object.entries(versions).filter(([id, v]) => skippedMap[id] === v).map(([id]) => id);
  const skipped = skippedIds.length === Object.keys(versions).length;
  const anySkipped = skippedIds.length > 0;
  const heldBack = plan.untouched.some((u) => u.kind === 'pack');
  const risky = plan.majorChange || plan.disable.length > 0 || ups.length !== plan.changes.length || heldBack;
  const lines = describeModMatch({ ...plan, untouched: plan.untouched.filter((u) => u.kind === 'pack') });
  return { lines, risky, skipped, anySkipped, versions };
}

/** Remember that the player skipped these versions (updateOffer's `versions`). */
function skipUpdates(gameDir, versions) {
  return updateModState(gameDir, (s) => {
    const prev = s.skippedUpdates && typeof s.skippedUpdates === 'object' && !Array.isArray(s.skippedUpdates) ? s.skippedUpdates : {};
    s.skippedUpdates = { ...prev, ...versions };
  });
}

/** Forget skipped versions of these ids (they were updated). */
function clearSkippedUpdates(gameDir, ids) {
  const s = readModState(gameDir);
  if (!s.skippedUpdates || typeof s.skippedUpdates !== 'object' || !ids.some((id) => id in s.skippedUpdates)) return;
  updateModState(gameDir, (st) => {
    const next = { ...st.skippedUpdates };
    for (const id of ids) delete next[id];
    st.skippedUpdates = next;
  });
}

module.exports = {
  updateOffer, skipUpdates, clearSkippedUpdates,
  planModMatch, applyModMatch, describeModMatch, originOf,
  readModState, updateModState, recordOrigin, forgetMod, MOD_STATE_FILE, MAJOR_CHANGE_LINE,
};
