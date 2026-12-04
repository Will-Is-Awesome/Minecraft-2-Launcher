'use strict';
// Modpacks: a zip with modpack.json at its root and the pack's mods as
// mods/<id>-<version>.bhmod. See docs/modpack-format.md.
//
// Installing a pack into an installation copies its mods into <gameDir>/mods and
// records what came from the pack in <gameDir>/.launcher/modpack.json, so that
// updating the pack replaces exactly those mods and leaves mods the player added
// alone. A pack mod the player disabled stays disabled after an update.
const fs = require('fs');
const os = require('os');
const path = require('path');
const semver = require('semver');
const AdmZip = require('adm-zip');
const { validateModManifest, MANIFEST_NAME, MOD_EXT } = require('./mods');
const { readJson, writeJson } = require('./store');

const PACK_MANIFEST = 'modpack.json';
const PACK_EXTS = ['.zip', '.bhpack'];
const ID_RE = /^[a-z][a-z0-9_]{1,63}$/;
const STATE_FILE = (gameDir) => path.join(gameDir, '.launcher', 'modpack.json');
const MAX_MODS = 500;

/** Validate a parsed modpack.json. Returns a list of error strings. */
function validatePackManifest(m) {
  const errors = [];
  if (!m || typeof m !== 'object' || Array.isArray(m)) return ['modpack.json must be a JSON object'];
  if (m.schemaVersion !== 1) errors.push(`schemaVersion must be 1 (got ${JSON.stringify(m.schemaVersion)})`);
  if (typeof m.id !== 'string' || !ID_RE.test(m.id)) errors.push('id must be 2-64 chars: lowercase letters, digits, underscores, starting with a letter');
  if (typeof m.name !== 'string' || !m.name.trim()) errors.push('name is required');
  if (typeof m.version !== 'string' || !semver.valid(m.version)) errors.push('version must be a semantic version, e.g. 1.0.0');
  for (const key of ['gameVersions', 'modApi']) {
    if (m[key] !== undefined && (typeof m[key] !== 'string' || !semver.validRange(m[key]))) errors.push(`${key} must be a semver range`);
  }
  if (!Array.isArray(m.mods)) errors.push('mods must be an array of { id, version }');
  else {
    if (m.mods.length > MAX_MODS) errors.push(`a pack can list at most ${MAX_MODS} mods`);
    const seen = new Set();
    m.mods.forEach((e, i) => {
      if (!e || typeof e.id !== 'string' || !ID_RE.test(e.id)) { errors.push(`mods[${i}]: invalid mod id`); return; }
      if (seen.has(e.id)) errors.push(`mods[${i}]: ${e.id} is listed twice`);
      seen.add(e.id);
      if (e.version !== undefined && (typeof e.version !== 'string' || !semver.validRange(e.version))) errors.push(`mods[${i}] (${e.id}): version must be a semver range`);
    });
  }
  if (m.profile !== undefined && (typeof m.profile !== 'object' || m.profile === null || Array.isArray(m.profile))) errors.push('profile must be an object');
  return errors;
}

function isPackFile(file) {
  return PACK_EXTS.some((ext) => file.toLowerCase().endsWith(ext));
}

/**
 * Read and check a pack file without installing anything.
 * Returns { manifest, mods: [{ id, name, version, description, entry, data, manifest }], errors, warnings }.
 * `errors` means the pack cannot be installed.
 */
function readPack(file) {
  const errors = [];
  const warnings = [];
  if (!isPackFile(file)) return { manifest: null, mods: [], errors: [`Modpacks must be ${PACK_EXTS.join(' or ')} files`], warnings };
  let zip;
  try { zip = new AdmZip(file); } catch (err) { return { manifest: null, mods: [], errors: [`Not a valid zip file: ${err.message}`], warnings }; }
  const entry = zip.getEntry(PACK_MANIFEST);
  if (!entry) return { manifest: null, mods: [], errors: [`${PACK_MANIFEST} not found at the root of the archive`], warnings };
  let manifest;
  try { manifest = JSON.parse(entry.getData().toString('utf8')); } catch (err) { return { manifest: null, mods: [], errors: [`${PACK_MANIFEST}: ${err.message}`], warnings }; }
  errors.push(...validatePackManifest(manifest).map((e) => `${PACK_MANIFEST}: ${e}`));
  if (errors.length) return { manifest, mods: [], errors, warnings };

  // Every .bhmod directly inside mods/ is a candidate.
  const found = new Map();
  for (const e of zip.getEntries()) {
    const name = e.entryName.replace(/\\/g, '/');
    if (e.isDirectory || !name.startsWith('mods/') || !name.toLowerCase().endsWith(MOD_EXT)) continue;
    if (name.slice(5).includes('/')) { warnings.push(`Ignoring ${name}: mods must be directly inside mods/`); continue; }
    const data = e.getData();
    let modManifest;
    try {
      const inner = new AdmZip(data).getEntry(MANIFEST_NAME);
      if (!inner) throw new Error(`${MANIFEST_NAME} not found`);
      modManifest = JSON.parse(inner.getData().toString('utf8'));
    } catch (err) {
      errors.push(`${name}: ${err.message}`);
      continue;
    }
    const modErrors = validateModManifest(modManifest);
    if (modErrors.length) { errors.push(`${name}: ${modErrors.join('; ')}`); continue; }
    if (found.has(modManifest.id)) { errors.push(`${modManifest.id} is in the pack twice`); continue; }
    found.set(modManifest.id, { entry: name, data, manifest: modManifest });
  }

  const mods = [];
  for (const want of manifest.mods) {
    const got = found.get(want.id);
    if (!got) { errors.push(`${want.id} is listed in ${PACK_MANIFEST} but missing from mods/`); continue; }
    if (want.version && !semver.satisfies(got.manifest.version, want.version, { includePrerelease: true })) {
      errors.push(`${want.id} ${got.manifest.version} is outside the pack's range ${want.version}`);
    }
    mods.push({
      id: want.id, name: got.manifest.name, version: got.manifest.version, description: got.manifest.description || '',
      entry: got.entry, data: got.data, manifest: got.manifest,
    });
    found.delete(want.id);
  }
  for (const [id, got] of found) warnings.push(`${got.entry} (${id}) is not listed in ${PACK_MANIFEST} and will not be installed`);
  const ids = new Set(mods.map((m) => m.id));
  for (const m of mods) {
    for (const dep of Object.keys(m.manifest.dependencies || {})) {
      if (!ids.has(dep)) errors.push(`${m.id} requires ${dep}, which is not in the pack`);
    }
  }
  return { manifest, mods, errors, warnings };
}

/** The parts of a read pack that are safe to send to the UI (no file data). */
function packSummary(pack) {
  const m = pack.manifest || {};
  return {
    id: m.id || null, name: m.name || null, version: m.version || null, description: m.description || '',
    authors: Array.isArray(m.authors) ? m.authors.filter((a) => typeof a === 'string') : [],
    gameVersions: m.gameVersions || null, modApi: m.modApi || null, profile: m.profile || null,
    mods: pack.mods.map(({ id, name, version, description }) => ({ id, name, version, description })),
    errors: pack.errors, warnings: pack.warnings,
  };
}

class Modpacks {
  constructor(mods) {
    this.mods = mods;
  }

  /** The pack installed in a game directory: { id, name, version, installedAt, mods: [{ id, file }] } or null. */
  installed(gameDir) {
    const s = readJson(STATE_FILE(gameDir), null);
    return s && s.id ? s : null;
  }

  /**
   * Install or update a pack in a game directory.
   * Throws if the pack has errors, or if a different pack is installed there.
   * Returns { pack, added, updated, removed, unchanged } (lists of mod ids).
   */
  install(gameDir, file) {
    const pack = readPack(file);
    if (pack.errors.length) throw new Error(`This modpack cannot be installed:\n${pack.errors.map((e) => `- ${e}`).join('\n')}`);
    const before = this.installed(gameDir);
    if (before && before.id !== pack.manifest.id) {
      throw new Error(`This installation already has the modpack "${before.name}". Create a new installation for "${pack.manifest.name}", or remove the current pack first.`);
    }
    const current = new Map(this.mods.list(gameDir).filter((m) => m.manifest).map((m) => [m.manifest.id, m]));
    const result = { pack: packSummary(pack), added: [], updated: [], removed: [], unchanged: [] };

    // Mods the previous version of the pack installed but this one dropped.
    const keep = new Set(pack.mods.map((m) => m.id));
    for (const old of before ? before.mods : []) {
      if (keep.has(old.id)) continue;
      const m = current.get(old.id);
      if (m) fs.rmSync(m.path, { recursive: true, force: true });
      result.removed.push(old.id);
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-pack-'));
    const record = [];
    try {
      for (const pm of pack.mods) {
        const existing = current.get(pm.id);
        const wasDisabled = existing && !existing.enabled;
        if (existing && existing.kind === 'archive' && existing.manifest.version === pm.version) {
          result.unchanged.push(pm.id);
          record.push({ id: pm.id, file: existing.file });
          continue;
        }
        const src = path.join(tmp, `${pm.id}-${pm.version}${MOD_EXT}`);
        fs.writeFileSync(src, pm.data);
        const { file: name } = this.mods.install(gameDir, src); // replaces any copy with the same id
        if (wasDisabled) this.mods.setEnabled(gameDir, name, false);
        record.push({ id: pm.id, file: name });
        (existing ? result.updated : result.added).push(pm.id);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    const m = pack.manifest;
    writeJson(STATE_FILE(gameDir), { id: m.id, name: m.name, version: m.version, installedAt: new Date().toISOString(), mods: record });
    return result;
  }

  /** Remove the installed pack's mods (mods the player added stay). Returns the removed mod ids. */
  uninstall(gameDir) {
    const state = this.installed(gameDir);
    if (!state) return [];
    const ids = new Set(state.mods.map((m) => m.id));
    const removed = [];
    for (const m of this.mods.list(gameDir)) {
      if (m.manifest && ids.has(m.manifest.id)) { fs.rmSync(m.path, { recursive: true, force: true }); removed.push(m.manifest.id); }
    }
    fs.rmSync(STATE_FILE(gameDir), { force: true });
    return removed;
  }

  /**
   * Write the enabled mods of a game directory as a pack.
   * meta: { id, name, version, description, authors, gameVersions, modApi, profile }.
   * Folder (development) mods are zipped into .bhmod files. Returns { file, mods }.
   */
  export(gameDir, outFile, meta) {
    const mods = this.mods.list(gameDir).filter((m) => m.enabled && m.manifest && !m.errors.length);
    if (!mods.length) throw new Error('There are no enabled mods to export');
    const manifest = {
      schemaVersion: 1,
      id: meta.id,
      name: meta.name,
      version: meta.version || '1.0.0',
      description: meta.description || '',
      authors: meta.authors || [],
      ...(meta.gameVersions ? { gameVersions: meta.gameVersions } : {}),
      ...(meta.modApi ? { modApi: meta.modApi } : {}),
      mods: mods.map((m) => ({ id: m.manifest.id, version: `^${m.manifest.version}` })),
      ...(meta.profile ? { profile: meta.profile } : {}),
    };
    const errors = validatePackManifest(manifest);
    if (errors.length) throw new Error(`Cannot export: ${errors.join('; ')}`);
    const zip = new AdmZip();
    zip.addFile(PACK_MANIFEST, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
    for (const m of mods) {
      const name = `mods/${m.manifest.id}-${m.manifest.version}${MOD_EXT}`;
      if (m.kind === 'archive') zip.addFile(name, fs.readFileSync(m.path));
      else {
        const inner = new AdmZip();
        inner.addLocalFolder(m.path);
        zip.addFile(name, inner.toBuffer());
      }
    }
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    zip.writeZip(outFile);
    return { file: outFile, mods: manifest.mods };
  }
}

module.exports = { Modpacks, readPack, packSummary, validatePackManifest, isPackFile, PACK_MANIFEST, PACK_EXTS };
