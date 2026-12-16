'use strict';
// Installations ("profiles"): a named combination of game version, game directory,
// window/memory options, extra arguments and mod settings.
const crypto = require('crypto');
const { readJson, writeJson } = require('./store');

const LATEST_RELEASE = 'latest-release';
const LATEST_SNAPSHOT = 'latest-snapshot';

const PROFILE_DEFAULTS = Object.freeze({
  name: 'New Installation',
  icon: 'grass',
  version: LATEST_RELEASE,
  gameDir: '',              // empty = <home>/instances/<id>
  resolution: { width: 1280, height: 720, fullscreen: false },
  memoryMb: 4096,
  extraArgs: '',            // extra command-line arguments, space separated, quotes supported
  env: {},
  modsEnabled: true,
  modpack: null,            // { id, name, version } when made from a modpack
});

const ICONS = ['grass', 'stone', 'dirt', 'sand', 'wood', 'leaves', 'brick', 'gold', 'diamond', 'tnt'];

function newId() {
  return crypto.randomBytes(8).toString('hex');
}

function defaultProfiles() {
  const now = new Date().toISOString();
  return [
    { ...structuredClone(PROFILE_DEFAULTS), id: LATEST_RELEASE, name: 'Latest Release', builtin: true, created: now, lastPlayed: null },
    { ...structuredClone(PROFILE_DEFAULTS), id: LATEST_SNAPSHOT, name: 'Latest Snapshot', icon: 'tnt', version: LATEST_SNAPSHOT, builtin: true, created: now, lastPlayed: null },
  ];
}

function sanitize(input, base) {
  const p = { ...base };
  if (input.name !== undefined) p.name = String(input.name).trim().slice(0, 48) || base.name;
  if (input.icon !== undefined) p.icon = ICONS.includes(input.icon) ? input.icon : base.icon;
  if (input.version !== undefined) p.version = String(input.version);
  if (input.gameDir !== undefined) p.gameDir = String(input.gameDir).trim();
  if (input.resolution !== undefined) {
    const r = input.resolution || {};
    p.resolution = {
      width: clampInt(r.width, 320, 16384, base.resolution.width),
      height: clampInt(r.height, 240, 16384, base.resolution.height),
      fullscreen: Boolean(r.fullscreen),
    };
  }
  if (input.memoryMb !== undefined) p.memoryMb = clampInt(input.memoryMb, 512, 65536, base.memoryMb);
  if (input.extraArgs !== undefined) p.extraArgs = String(input.extraArgs);
  if (input.env !== undefined) {
    p.env = {};
    for (const [k, v] of Object.entries(input.env || {})) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) p.env[k] = String(v);
    }
  }
  if (input.modsEnabled !== undefined) p.modsEnabled = Boolean(input.modsEnabled);
  if (input.modpack !== undefined) {
    const m = input.modpack;
    p.modpack = m && typeof m === 'object' && typeof m.id === 'string'
      ? { id: m.id.slice(0, 64), name: String(m.name || m.id).slice(0, 64), version: String(m.version || '').slice(0, 32) }
      : null;
  }
  return p;
}

function clampInt(v, min, max, fallback) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

class Profiles {
  constructor(paths) {
    this.paths = paths;
  }

  /**
   * The installations. Those the launcher keeps for servers (hidden: true, server: the server's
   * fingerprint) are left out unless asked for: they are not the player's to pick or change.
   */
  list({ hidden = false } = {}) {
    const all = this.all();
    return hidden ? all : all.filter((p) => !p.hidden);
  }

  /** The installation kept for a server, or null. */
  forServer(fingerprint) {
    return this.all().find((p) => p.hidden && p.server === fingerprint) || null;
  }

  all() {
    const data = readJson(this.paths.profiles, null);
    if (!data || !Array.isArray(data.profiles)) {
      const profiles = defaultProfiles();
      this._save({ profiles, selected: LATEST_RELEASE });
      return profiles;
    }
    return data.profiles;
  }

  selectedId() {
    const data = readJson(this.paths.profiles, null);
    const list = this.list();
    const sel = data && data.selected;
    return list.some((p) => p.id === sel) ? sel : (list[0] && list[0].id) || null;
  }

  select(id) {
    if (this.get(id).hidden) throw new Error('That installation cannot be selected');
    this._save({ profiles: this.all(), selected: id });
  }

  get(id) {
    const p = this.all().find((x) => x.id === id);
    if (!p) throw new Error(`Installation not found: ${id}`);
    return p;
  }

  create(input = {}) {
    const profiles = this.all();
    const p = sanitize(input, { ...structuredClone(PROFILE_DEFAULTS), id: newId(), created: new Date().toISOString(), lastPlayed: null });
    // What an installation is for is set only when it is made.
    if (input.hidden === true && typeof input.server === 'string') { p.hidden = true; p.server = input.server.slice(0, 64); }
    profiles.push(p);
    this._save({ profiles, selected: this.selectedId() });
    return p;
  }

  update(id, input) {
    const profiles = this.all();
    const i = profiles.findIndex((x) => x.id === id);
    if (i < 0) throw new Error(`Installation not found: ${id}`);
    profiles[i] = sanitize(input, profiles[i]);
    this._save({ profiles, selected: this.selectedId() });
    return profiles[i];
  }

  duplicate(id) {
    const src = this.get(id);
    const { id: _id, builtin: _b, created: _c, lastPlayed: _l, hidden: _h, server: _s, ...rest } = src;
    return this.create({ ...rest, name: `${src.name} (copy)` });
  }

  remove(id) {
    const profiles = this.all();
    const p = profiles.find((x) => x.id === id);
    if (!p) return;
    const rest = profiles.filter((x) => x.id !== id);
    const shown = rest.filter((x) => !x.hidden);
    const selected = this.selectedId() === id ? (shown[0] && shown[0].id) || null : this.selectedId();
    this._save({ profiles: rest, selected });
  }

  touch(id) {
    const profiles = this.all();
    const p = profiles.find((x) => x.id === id);
    if (p) {
      p.lastPlayed = new Date().toISOString();
      this._save({ profiles, selected: p.hidden ? this.selectedId() : id });
    }
  }

  gameDirFor(profile) {
    return profile.gameDir || this.paths.instanceDir(profile.id);
  }

  _save(data) {
    writeJson(this.paths.profiles, data);
  }
}

module.exports = { Profiles, PROFILE_DEFAULTS, LATEST_RELEASE, LATEST_SNAPSHOT, ICONS };
