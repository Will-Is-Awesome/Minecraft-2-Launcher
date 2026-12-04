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
  // Content repositories (index.json) the Browse page lists mods and modpacks from.
  contentSources: [
    'https://raw.githubusercontent.com/Will-Is-Awesome/Blockhaven-Mods/main/repository/index.json',
    'https://raw.githubusercontent.com/Will-Is-Awesome/Blockhaven-Modpacks/main/repository/index.json',
  ],
  theme: 'dark',
  language: 'en',
});

const AFTER_LAUNCH = ['keep-open', 'minimize', 'close'];

// Sources must be https:// URLs or local files (http:// only for this computer, for testing).
function cleanSources(list) {
  if (!Array.isArray(list)) throw new Error('Setting "contentSources" must be a list');
  const out = [];
  for (const raw of list) {
    const s = String(raw).trim();
    if (!s) continue;
    if (/^http:\/\//i.test(s) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(s)) throw new Error(`Use https:// for mod sources: ${s}`);
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^(https?|file):\/\//i.test(s)) throw new Error(`Unsupported mod source: ${s}`);
    if (!out.includes(s)) out.push(s);
  }
  if (out.length > 20) throw new Error('At most 20 mod sources');
  return out;
}

class Settings {
  constructor(paths) {
    this.paths = paths;
  }

  get() {
    return { ...structuredClone(DEFAULT_SETTINGS), ...readJson(this.paths.settings, {}) };
  }

  update(patch) {
    const next = { ...this.get() };
    for (const [key, value] of Object.entries(patch || {})) {
      if (!(key in DEFAULT_SETTINGS)) continue; // ignore unknown keys
      if (key !== 'contentSources' && typeof value !== typeof DEFAULT_SETTINGS[key]) {
        throw new Error(`Setting "${key}" must be a ${typeof DEFAULT_SETTINGS[key]}`);
      }
      next[key] = value;
    }
    if (!AFTER_LAUNCH.includes(next.afterLaunch)) throw new Error('Invalid afterLaunch value');
    next.contentSources = cleanSources(next.contentSources);
    next.playerName = next.playerName.trim().slice(0, 32) || DEFAULT_SETTINGS.playerName;
    writeJson(this.paths.settings, next);
    return next;
  }
}

module.exports = { Settings, DEFAULT_SETTINGS };
