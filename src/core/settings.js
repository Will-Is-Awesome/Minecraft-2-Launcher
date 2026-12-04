'use strict';
const { readJson, writeJson } = require('./store');

const DEFAULT_SETTINGS = Object.freeze({
  playerName: 'Player',
  // Where the launcher looks for the list of game versions. http(s):// URL or a local file path.
  // Empty means "not configured yet" (the dev build points it at the local dev repo).
  manifestUrl: '',
  showSnapshots: false,
  showOldVersions: false,
  // What to do with the launcher window after the game starts: keep-open | minimize | close
  afterLaunch: 'keep-open',
  openConsoleOnLaunch: false,
  theme: 'dark',
  language: 'en',
});

const AFTER_LAUNCH = ['keep-open', 'minimize', 'close'];

class Settings {
  constructor(paths) {
    this.paths = paths;
  }

  get() {
    return { ...DEFAULT_SETTINGS, ...readJson(this.paths.settings, {}) };
  }

  update(patch) {
    const next = { ...this.get() };
    for (const [key, value] of Object.entries(patch || {})) {
      if (!(key in DEFAULT_SETTINGS)) continue; // ignore unknown keys
      if (typeof value !== typeof DEFAULT_SETTINGS[key]) {
        throw new Error(`Setting "${key}" must be a ${typeof DEFAULT_SETTINGS[key]}`);
      }
      next[key] = value;
    }
    if (!AFTER_LAUNCH.includes(next.afterLaunch)) throw new Error('Invalid afterLaunch value');
    next.playerName = next.playerName.trim().slice(0, 32) || DEFAULT_SETTINGS.playerName;
    writeJson(this.paths.settings, next);
    return next;
  }
}

module.exports = { Settings, DEFAULT_SETTINGS };
