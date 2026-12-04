'use strict';
// Mod discovery, validation and dependency resolution for an installation.
//
// Mods live in <gameDir>/mods/ as either:
//   - a .bhmod file (a zip with blockhaven.mod.json at its root), or
//   - a folder containing blockhaven.mod.json (handy while developing a mod).
// Disabled mods are moved to <gameDir>/mods/.disabled/.
//
// Before launching, the launcher writes <gameDir>/.launcher/mods.json: the
// enabled mods in load order. The game reads that file instead of scanning.
// See the Minecraft-2-Modding-Support repo for the full format spec.
const fs = require('fs');
const path = require('path');
const semver = require('semver');
const crypto = require('crypto');
const { readZipEntry, extractZip } = require('./zip');
const { writeJson } = require('./store');

const MANIFEST_NAME = 'blockhaven.mod.json';
const MOD_EXT = '.bhmod';
const DISABLED_DIR = '.disabled';
const ID_RE = /^[a-z][a-z0-9_]{1,63}$/;
const RESERVED_IDS = ['blockhaven', 'core', 'minecraft2', 'launcher'];

/** Validate a parsed blockhaven.mod.json. Returns a list of error strings. */
function validateModManifest(m) {
  const errors = [];
  if (!m || typeof m !== 'object' || Array.isArray(m)) return ['manifest must be a JSON object'];
  if (m.schemaVersion !== 1) errors.push(`schemaVersion must be 1 (got ${JSON.stringify(m.schemaVersion)})`);
  if (typeof m.id !== 'string' || !ID_RE.test(m.id)) errors.push('id must be 2-64 chars: lowercase letters, digits, underscores, starting with a letter');
  else if (RESERVED_IDS.includes(m.id)) errors.push(`id "${m.id}" is reserved`);
  if (typeof m.name !== 'string' || !m.name.trim()) errors.push('name is required');
  if (typeof m.version !== 'string' || !semver.valid(m.version)) errors.push('version must be a semantic version, e.g. 1.0.0');
  for (const key of ['gameVersions', 'modApi']) {
    if (m[key] !== undefined && (typeof m[key] !== 'string' || !semver.validRange(m[key]))) errors.push(`${key} must be a semver range`);
  }
  for (const key of ['dependencies', 'optionalDependencies', 'incompatibilities']) {
    if (m[key] === undefined) continue;
    if (typeof m[key] !== 'object' || Array.isArray(m[key])) { errors.push(`${key} must be an object of { modId: versionRange }`); continue; }
    for (const [id, range] of Object.entries(m[key])) {
      if (!ID_RE.test(id)) errors.push(`${key}: invalid mod id "${id}"`);
      if (typeof range !== 'string' || !semver.validRange(range)) errors.push(`${key}.${id}: invalid version range`);
    }
  }
  if (m.authors !== undefined && (!Array.isArray(m.authors) || m.authors.some((a) => typeof a !== 'string'))) errors.push('authors must be an array of strings');
  if (m.entrypoints !== undefined) {
    if (typeof m.entrypoints !== 'object' || m.entrypoints === null || Array.isArray(m.entrypoints)) errors.push('entrypoints must be an object');
    else for (const [k, v] of Object.entries(m.entrypoints)) {
      if (typeof v !== 'string' || !v || v.startsWith('/') || v.split(/[\\/]/).includes('..')) errors.push(`entrypoints.${k} must be a relative path inside the mod`);
    }
  }
  if (m.environment !== undefined && !['client', 'server', 'both'].includes(m.environment)) errors.push('environment must be client, server or both');
  return errors;
}

function readManifestFrom(modPath) {
  const stat = fs.statSync(modPath);
  const raw = stat.isDirectory()
    ? fs.readFileSync(path.join(modPath, MANIFEST_NAME), 'utf8')
    : (() => {
        const buf = readZipEntry(modPath, MANIFEST_NAME);
        if (!buf) throw new Error(`${MANIFEST_NAME} not found at the root of the archive`);
        return buf.toString('utf8');
      })();
  return JSON.parse(raw);
}

function isModCandidate(dir, name) {
  if (name.startsWith('.')) return false;
  const full = path.join(dir, name);
  if (name.toLowerCase().endsWith(MOD_EXT)) return true;
  try {
    return fs.statSync(full).isDirectory() && fs.existsSync(path.join(full, MANIFEST_NAME));
  } catch {
    return false;
  }
}

class Mods {
  modsDir(gameDir) {
    return path.join(gameDir, 'mods');
  }

  /** List all mods (enabled and disabled) in a game directory. */
  list(gameDir) {
    const modsDir = this.modsDir(gameDir);
    const out = [];
    for (const [dir, enabled] of [[modsDir, true], [path.join(modsDir, DISABLED_DIR), false]]) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir).sort()) {
        if (!isModCandidate(dir, name)) continue;
        const file = path.join(dir, name);
        const mod = { file: name, path: file, enabled, kind: name.toLowerCase().endsWith(MOD_EXT) ? 'archive' : 'folder' };
        try {
          const manifest = readManifestFrom(file);
          const errors = validateModManifest(manifest);
          Object.assign(mod, { manifest, errors });
        } catch (err) {
          Object.assign(mod, { manifest: null, errors: [err.message] });
        }
        out.push(mod);
      }
    }
    return out;
  }

  setEnabled(gameDir, fileName, enabled) {
    const modsDir = this.modsDir(gameDir);
    const disabledDir = path.join(modsDir, DISABLED_DIR);
    const name = path.basename(fileName);
    const from = path.join(enabled ? disabledDir : modsDir, name);
    const to = path.join(enabled ? modsDir : disabledDir, name);
    if (!fs.existsSync(from)) throw new Error(`Mod not found: ${name}`);
    if (fs.existsSync(to)) throw new Error(`A mod named ${name} already exists there`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
  }

  /** Copy a .bhmod file into the mods folder after validating it. Returns the mod entry. */
  install(gameDir, sourceFile) {
    if (!sourceFile.toLowerCase().endsWith(MOD_EXT)) throw new Error(`Mods must be ${MOD_EXT} files`);
    const manifest = readManifestFrom(sourceFile);
    const errors = validateModManifest(manifest);
    if (errors.length) throw new Error(`Invalid mod: ${errors.join('; ')}`);
    const modsDir = this.modsDir(gameDir);
    fs.mkdirSync(modsDir, { recursive: true });
    // Replace any existing copy of the same mod id (an update).
    for (const m of this.list(gameDir)) {
      if (m.manifest && m.manifest.id === manifest.id) fs.rmSync(m.path, { recursive: true, force: true });
    }
    const dest = path.join(modsDir, `${manifest.id}-${manifest.version}${MOD_EXT}`);
    fs.copyFileSync(sourceFile, dest);
    return { file: path.basename(dest), manifest };
  }

  remove(gameDir, fileName, enabled) {
    const modsDir = this.modsDir(gameDir);
    const name = path.basename(fileName);
    fs.rmSync(path.join(enabled ? modsDir : path.join(modsDir, DISABLED_DIR), name), { recursive: true, force: true });
  }

  /**
   * Check the enabled mods against each other and the game version.
   * Returns { order, issues } where order is the load order (dependencies first)
   * and issues is a list of { severity: 'error'|'warning', modId, message }.
   */
  resolve(mods, { gameVersion, modApi }) {
    const issues = [];
    const enabled = mods.filter((m) => m.enabled);
    const byId = new Map();
    const opts = { includePrerelease: true };

    for (const m of enabled) {
      if (!m.manifest || m.errors.length) {
        issues.push({ severity: 'error', modId: m.file, message: `Invalid mod: ${m.errors.join('; ')}` });
        continue;
      }
      const id = m.manifest.id;
      if (byId.has(id)) {
        issues.push({ severity: 'error', modId: id, message: `Installed twice (${byId.get(id).file} and ${m.file})` });
        continue;
      }
      byId.set(id, m);
    }

    for (const [id, m] of byId) {
      const man = m.manifest;
      const gv = gameVersion && (semver.valid(gameVersion) || (semver.coerce(gameVersion) || {}).version);
      if (man.gameVersions && gv && !semver.satisfies(gv, man.gameVersions, opts)) {
        issues.push({ severity: 'error', modId: id, message: `Needs game version ${man.gameVersions} (this is ${gameVersion})` });
      }
      if (man.modApi && modApi && !semver.satisfies(modApi, man.modApi, opts)) {
        issues.push({ severity: 'error', modId: id, message: `Needs mod API ${man.modApi} (this game version provides ${modApi})` });
      }
      for (const [dep, range] of Object.entries(man.dependencies || {})) {
        const d = byId.get(dep);
        if (!d) issues.push({ severity: 'error', modId: id, message: `Requires mod "${dep}" ${range}, which is not installed or not enabled` });
        else if (!semver.satisfies(d.manifest.version, range, opts)) issues.push({ severity: 'error', modId: id, message: `Requires "${dep}" ${range}, but ${d.manifest.version} is installed` });
      }
      for (const [dep, range] of Object.entries(man.optionalDependencies || {})) {
        const d = byId.get(dep);
        if (d && !semver.satisfies(d.manifest.version, range, opts)) issues.push({ severity: 'warning', modId: id, message: `Works best with "${dep}" ${range}, but ${d.manifest.version} is installed` });
      }
      for (const [other, range] of Object.entries(man.incompatibilities || {})) {
        const o = byId.get(other);
        if (o && semver.satisfies(o.manifest.version, range, opts)) issues.push({ severity: 'error', modId: id, message: `Incompatible with "${other}" ${o.manifest.version}` });
      }
    }

    // Topological sort: required and optional dependencies load first; ties keep id order.
    const order = [];
    const state = new Map(); // id -> 'visiting' | 'done'
    const visit = (id, chain) => {
      const s = state.get(id);
      if (s === 'done') return;
      if (s === 'visiting') {
        issues.push({ severity: 'error', modId: id, message: `Circular dependency: ${[...chain, id].join(' -> ')}` });
        return;
      }
      state.set(id, 'visiting');
      const man = byId.get(id).manifest;
      const deps = [...Object.keys(man.dependencies || {}), ...Object.keys(man.optionalDependencies || {})].filter((d) => byId.has(d)).sort();
      for (const d of deps) visit(d, [...chain, id]);
      state.set(id, 'done');
      order.push(byId.get(id));
    };
    for (const id of [...byId.keys()].sort()) visit(id, []);
    return { order, issues };
  }

  /**
   * The game only loads folders, so .bhmod archives are unpacked into
   * <gameDir>/.launcher/mod-cache/ (reused while the archive is unchanged).
   * Returns Map(mod -> folder path).
   */
  prepareFolders(gameDir, mods) {
    const cacheRoot = path.join(gameDir, '.launcher', 'mod-cache');
    const out = new Map();
    const keep = new Set();
    for (const m of mods) {
      if (m.kind === 'folder') { out.set(m, m.path); continue; }
      const st = fs.statSync(m.path);
      const tag = crypto.createHash('sha1').update(`${m.path}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 12);
      const name = `${m.manifest.id}-${tag}`;
      const dir = path.join(cacheRoot, name);
      if (!fs.existsSync(path.join(dir, MANIFEST_NAME))) {
        fs.rmSync(dir, { recursive: true, force: true });
        extractZip(m.path, dir);
      }
      keep.add(name);
      out.set(m, dir);
    }
    if (fs.existsSync(cacheRoot)) {
      for (const name of fs.readdirSync(cacheRoot)) if (!keep.has(name)) fs.rmSync(path.join(cacheRoot, name), { recursive: true, force: true });
    }
    return out;
  }

  /** Write the resolved load order for the game to read. Returns the file path. */
  writeLaunchManifest(gameDir, order, { gameVersion, modApi }) {
    const file = path.join(gameDir, '.launcher', 'mods.json');
    const folders = this.prepareFolders(gameDir, order);
    writeJson(file, {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      gameVersion,
      modApi: modApi || null,
      mods: order.map((m) => ({
        id: m.manifest.id,
        name: m.manifest.name,
        version: m.manifest.version,
        path: folders.get(m),
        source: m.path,
        kind: m.kind,
        entrypoints: m.manifest.entrypoints || {},
      })),
    });
    return file;
  }
}

module.exports = { Mods, validateModManifest, readManifestFrom, MANIFEST_NAME, MOD_EXT };
