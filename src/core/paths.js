'use strict';
// Layout of the launcher's data directory.
//
//   <home>/settings.json            launcher settings
//   <home>/profiles.json            installations (profiles)
//   <home>/cache/                   cached manifests and downloads
//   <home>/versions/<id>/           installed game versions
//   <home>/runtimes/<id>/           runtimes shared by game versions (e.g. electron-45.6.1-win32-x64)
//   <home>/instances/<profileId>/   default game directory per installation
//   <home>/logs/                    game logs
//   <home>/identity.json            the player's key for servers (made and read by the game)
//   <home>/servers.json             the servers the player knows (shared with the game)
//   <home>/join-request.json        left by a game that wants to be restarted into a server
const os = require('os');
const path = require('path');

function defaultHome() {
  if (process.env.BLOCKHAVEN_HOME) return path.resolve(process.env.BLOCKHAVEN_HOME);
  const home = os.homedir();
  switch (process.platform) {
    case 'win32':
      return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), '.blockhaven');
    case 'darwin':
      return path.join(home, 'Library', 'Application Support', 'blockhaven');
    default:
      return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'blockhaven');
  }
}

function createPaths(home = defaultHome()) {
  return {
    home,
    settings: path.join(home, 'settings.json'),
    profiles: path.join(home, 'profiles.json'),
    cache: path.join(home, 'cache'),
    downloads: path.join(home, 'cache', 'downloads'),
    manifestCache: path.join(home, 'cache', 'version_manifest.json'),
    versionJsonCache: path.join(home, 'cache', 'versions'),
    versions: path.join(home, 'versions'),
    instances: path.join(home, 'instances'),
    logs: path.join(home, 'logs'),
    serversFile: path.join(home, 'servers.json'),
    joinRequest: path.join(home, 'join-request.json'),
    versionDir: (id) => path.join(home, 'versions', safeSegment(id)),
    runtimes: path.join(home, 'runtimes'),
    runtimeDir: (id) => path.join(home, 'runtimes', safeSegment(id)),
    instanceDir: (profileId) => path.join(home, 'instances', safeSegment(profileId)),
  };
}

// Version and profile ids end up in file paths; never let them escape.
function safeSegment(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9._+-]{1,64}$/.test(id) || id === '.' || id === '..') {
    throw new Error(`Invalid id: ${JSON.stringify(id)}`);
  }
  return id;
}

module.exports = { defaultHome, createPaths, safeSegment };
