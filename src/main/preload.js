'use strict';
// Exposes a small, explicit API to the renderer as window.bhIpc. Each method resolves to
// { ok: true, value } or { ok: false, error: { message, code, issues, plan } }: an Error
// thrown across contextBridge keeps only its message, so the renderer (app.js) turns
// failures back into errors with their fields.
const { contextBridge, ipcRenderer } = require('electron');

const METHODS = [
  'getInfo', 'getSettings', 'updateSettings',
  'listProfiles', 'createProfile', 'updateProfile', 'duplicateProfile', 'deleteProfile', 'selectProfile',
  'listVersions', 'installVersion', 'cancelInstall', 'uninstallVersion', 'versionDetails',
  'listMods', 'setModEnabled', 'removeMod', 'addModFiles',
  'chooseModpack', 'installModpack', 'removeModpack', 'exportModpack',
  'planModMatch', 'applyModMatch', 'updateProfileVersion',
  'browseCatalog', 'installCatalogMod', 'updateCatalogMods', 'installCatalogModpack', 'openExternal',
  'launch', 'stopGame', 'runningGames',
  'listServers', 'addServer', 'removeServer', 'playServer', 'pendingJoinRequest',
  'checkGameUpdate', 'skipGameVersion', 'applyGameUpdate',
  'checkModUpdates', 'applyModUpdates', 'skipModUpdates',
  'launcherUpdateState', 'checkLauncherUpdate', 'downloadLauncherUpdate', 'installLauncherUpdate',
  'openPath', 'pickFolder', 'pickManifestFile',
];
const EVENTS = ['progress', 'log', 'game', 'launcherUpdate', 'joinRequest'];

const api = {};
for (const m of METHODS) api[m] = (...args) => ipcRenderer.invoke(`bh:${m}`, ...args);
api.on = (event, cb) => {
  if (!EVENTS.includes(event)) throw new Error(`Unknown event ${event}`);
  const listener = (_e, payload) => cb(payload);
  ipcRenderer.on(`bh:${event}`, listener);
  return () => ipcRenderer.removeListener(`bh:${event}`, listener);
};

contextBridge.exposeInMainWorld('bhIpc', api);
