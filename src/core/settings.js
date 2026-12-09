'use strict';
const { readJson, writeJson } = require('./store');

const DEFAULT_SETTINGS = Object.freeze({
  playerName: 'Player',
  // Where the launcher looks for the list of game versions: https:// URL or a local file path.
  // The default is the version list the game repository publishes (its releases/ folder).
  // Empty means none (the dev build points it at the local dev repo).
  manifestUrl: 'https://raw.githubusercontent.com/Will-Is-Awesome/Minecraft-2/main/releases/version_manifest.json',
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
  // When a new game version comes out: ask | keep (install it, keep older versions) |
  // replace (install it, remove older versions) | off (don't check).
  gameUpdates: 'ask',
  // When a newer mod or modpack version fits an installation's game version: ask (a pop-up) |
  // auto (update when the installation is played; risky updates still ask) | off (don't check).
  modUpdates: 'ask',
  // A version the player chose not to install; they aren't asked about it again.
  skippedGameVersion: '',
  // Check GitHub for new launcher versions at startup.
  checkLauncherUpdates: true,
  theme: 'dark',
  language: 'en',
});

const AFTER_LAUNCH = ['keep-open', 'minimize', 'close'];
const GAME_UPDATES = ['ask', 'keep', 'replace', 'off'];
const MOD_UPDATES = ['ask', 'auto', 'off'];

// Sources must be https:// URLs or local files (http:// only for this computer, for testing).
function checkSource(s, what) {
  if (/^http:\/\//i.test(s) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(s)) throw new Error(`Use https:// for ${what}: ${s}`);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^(https?|file):\/\//i.test(s)) throw new Error(`Unsupported ${what}: ${s}`);
}

function cleanSources(list) {
  if (!Array.isArray(list)) throw new Error('Setting "contentSources" must be a list');
  const out = [];
  for (const raw of list) {
    const s = String(raw).trim();
    if (!s) continue;
    checkSource(s, 'mod sources');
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
    if (!GAME_UPDATES.includes(next.gameUpdates)) throw new Error('Invalid gameUpdates value');
    if (!MOD_UPDATES.includes(next.modUpdates)) throw new Error('Invalid modUpdates value');
    next.contentSources = cleanSources(next.contentSources);
    next.manifestUrl = next.manifestUrl.trim();
    if (next.manifestUrl) checkSource(next.manifestUrl, 'the version source');
    next.playerName = next.playerName.trim().slice(0, 32) || DEFAULT_SETTINGS.playerName;
    writeJson(this.paths.settings, next);
    return next;
  }
}

module.exports = { Settings, DEFAULT_SETTINGS };
