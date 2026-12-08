'use strict';
// Exposes a small, explicit API to the renderer as window.bh.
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
  'checkGameUpdate', 'skipGameVersion', 'applyGameUpdate',
  'launcherUpdateState', 'checkLauncherUpdate', 'downloadLauncherUpdate', 'installLauncherUpdate',
  'openPath', 'pickFolder', 'pickManifestFile',
];
const EVENTS = ['progress', 'log', 'game', 'launcherUpdate'];

const api = {};
for (const m of METHODS) {
  api[m] = async (...args) => {
    const r = await ipcRenderer.invoke(`bh:${m}`, ...args);
    if (r.ok) return r.value;
    const err = new Error(r.error.message);
    err.code = r.error.code;
    err.issues = r.error.issues;
    err.plan = r.error.plan;
    throw err;
  };
}
api.on = (event, cb) => {
  if (!EVENTS.includes(event)) throw new Error(`Unknown event ${event}`);
  const listener = (_e, payload) => cb(payload);
  ipcRenderer.on(`bh:${event}`, listener);
  return () => ipcRenderer.removeListener(`bh:${event}`, listener);
};

contextBridge.exposeInMainWorld('bh', api);
