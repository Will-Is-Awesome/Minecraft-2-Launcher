'use strict';
// Electron main process: window, IPC bridge to the launcher backend.
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');

const DEV = process.argv.includes('--dev');
if (DEV && !process.env.BLOCKHAVEN_HOME) {
  // Keep development data away from a real install.
  process.env.BLOCKHAVEN_HOME = path.join(__dirname, '..', '..', '.dev-home');
}

const { Launcher } = require('../core/launcher');
const { describeModMatch } = require('../core/mod-match');
const pkg = require('../../package.json');

const launcher = new Launcher({ launcherVersion: pkg.version });
const { SelfUpdate } = require('./self-update');

// Dev mode installs from the local dev repo unless the version source was changed.
if (DEV && launcher.settings.get().manifestUrl === require('../core/settings').DEFAULT_SETTINGS.manifestUrl) {
  const devManifest = path.join(__dirname, '..', '..', 'dev-repo', 'version_manifest.json');
  if (fs.existsSync(devManifest)) launcher.settings.update({ manifestUrl: devManifest });
}

// Dev mode browses the local sample catalog unless the sources were changed.
if (DEV) {
  const devIndex = path.join(__dirname, '..', '..', 'dev-repo', 'content-index.json');
  const { DEFAULT_SETTINGS } = require('../core/settings');
  if (fs.existsSync(devIndex) && JSON.stringify(launcher.settings.get().contentSources) === JSON.stringify(DEFAULT_SETTINGS.contentSources)) {
    launcher.settings.update({ contentSources: [devIndex] });
  }
}

let win = null;

// The launcher's own icon for its window and taskbar button (the installed program's
// file icon comes from build/icon.* via electron-builder). Windows wants an .ico.
const ICON = path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
// On Windows the taskbar groups windows by this id; it matches build.appId, which the
// installer also gives the Start-menu shortcut.
if (process.platform === 'win32') app.setAppUserModelId('com.blockhaven.launcher');

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 740,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#14161c',
    title: 'Block Haven Launcher',
    icon: ICON,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Open external links in the browser, never inside the launcher.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// The launcher's own updates come from the GitHub repository it is published to.
const publish = pkg.build && pkg.build.publish;
const selfUpdate = new SelfUpdate({
  repo: publish ? `${publish.owner}/${publish.repo}` : 'Will-Is-Awesome/Minecraft-2-Launcher',
  currentVersion: pkg.version,
  send: (state) => send('bh:launcherUpdate', state),
  log: (text) => send('bh:log', { runId: 0, stream: 'launcher', text: `${text}\n` }),
});
const UPDATE_CHECK_INTERVAL = 6 * 60 * 60 * 1000;
function checkLauncherUpdateInBackground() {
  if (selfUpdate.mode !== 'none' && launcher.settings.get().checkLauncherUpdates) selfUpdate.check();
}

launcher.on('progress', (p) => send('bh:progress', p));
launcher.on('log', (p) => send('bh:log', p));
// A game that could not join a server (another game version, other mods) asked to be started again
// in that server's setup: the window shows its Servers page and plays it.
launcher.on('joinRequest', (request) => {
  const fingerprint = launcher.servers.accept(request);
  if (!fingerprint) return;
  if (win && win.isMinimized()) win.restore();
  if (win) win.focus();
  send('bh:joinRequest', { fingerprint });
});
launcher.on('game', (p) => {
  send('bh:game', p);
  if (p.state === 'exited' && win && win.isMinimized() && launcher.runningGames().length === 0) win.restore();
});

// A mod-match plan with the lines the player sees, so the renderer builds no sentences.
const withLines = (plan) => (plan ? { ...plan, lines: describeModMatch(plan) } : plan);

// Errors cross IPC as plain objects so the renderer keeps code/issues/plan.
function handle(name, fn) {
  ipcMain.handle(`bh:${name}`, async (_event, ...args) => {
    try {
      return { ok: true, value: await fn(...args) };
    } catch (err) {
      return { ok: false, error: { message: err.message, code: err.code || null, issues: err.issues || null, plan: withLines(err.plan) || null, offer: err.offer || null, fileMods: err.fileMods || null, serverName: err.serverName || null } };
    }
  });
}

handle('getInfo', () => ({ launcherVersion: pkg.version, dev: DEV, home: launcher.paths.home, platform: process.platform, arch: process.arch }));
handle('getSettings', () => launcher.settings.get());
handle('updateSettings', (patch) => launcher.settings.update(patch));

handle('listProfiles', () => ({ profiles: launcher.profiles.list(), selected: launcher.profiles.selectedId() }));
handle('createProfile', (input) => launcher.profiles.create(input));
handle('updateProfile', (id, input) => launcher.profiles.update(id, input));
handle('duplicateProfile', (id) => launcher.profiles.duplicate(id));
handle('deleteProfile', async (id, { deleteFiles = false } = {}) => {
  const profile = launcher.profiles.get(id);
  const dir = launcher.profiles.gameDirFor(profile);
  launcher.profiles.remove(id);
  // Only delete files in the launcher-managed default folder, never a custom one.
  if (deleteFiles && !profile.gameDir && dir.startsWith(launcher.paths.instances)) fs.rmSync(dir, { recursive: true, force: true });
});
handle('selectProfile', (id) => launcher.profiles.select(id));

handle('listVersions', (opts) => launcher.listVersions(opts));
handle('installVersion', (id) => launcher.installVersion(id).then(() => true));
handle('cancelInstall', (id) => launcher.installer.cancel(id));
handle('uninstallVersion', (id) => launcher.uninstallVersion(id));
handle('versionDetails', (id) => launcher.versions.versionJson(id));

handle('listMods', (profileId) => launcher.modsFor(profileId));
handle('setModEnabled', (profileId, file, enabled) => launcher.mods.setEnabled(launcher.gameDir(profileId), file, enabled));
handle('removeMod', (profileId, file, enabled) => launcher.removeMod(profileId, file, enabled));
handle('addModFiles', async (profileId) => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Add mods',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Block Haven mods', extensions: ['bhmod'] }],
  });
  const added = [];
  const failed = [];
  for (const file of r.canceled ? [] : r.filePaths) {
    try { added.push(launcher.installModFile(profileId, file).manifest.name); } catch (err) { failed.push(`${path.basename(file)}: ${err.message}`); }
  }
  return { added, failed };
});

// Modpacks. The renderer never handles file paths: the main process opens the
// file picker and hands back a token for the chosen file.
const chosenPacks = new Map(); // token -> file path
handle('chooseModpack', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose a modpack',
    properties: ['openFile'],
    filters: [{ name: 'Block Haven modpacks', extensions: ['zip', 'bhpack'] }],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  const token = require('crypto').randomBytes(12).toString('hex');
  chosenPacks.set(token, r.filePaths[0]);
  const info = await launcher.inspectModpack(r.filePaths[0]);
  return { token, file: path.basename(r.filePaths[0]), ...info };
});
handle('installModpack', async (token, opts = {}) => {
  const file = chosenPacks.get(token);
  if (!file) throw new Error('Choose the modpack file again');
  const r = await launcher.installModpack(file, { profileId: opts.profileId || null });
  chosenPacks.delete(token);
  return { profile: r.profile, result: r.result };
});
handle('removeModpack', (profileId) => launcher.removeModpack(profileId));
handle('exportModpack', async (profileId, meta = {}) => {
  const profile = launcher.profiles.get(profileId);
  const safeName = String(meta.name || profile.name).replace(/[^A-Za-z0-9 _.-]+/g, '').trim() || 'modpack';
  const r = await dialog.showSaveDialog(win, {
    title: 'Export modpack',
    defaultPath: `${safeName}-${meta.version || '1.0.0'}.zip`,
    filters: [{ name: 'Block Haven modpack', extensions: ['zip'] }],
  });
  if (r.canceled || !r.filePath) return null;
  const out = await launcher.exportModpack(profileId, r.filePath, meta);
  shell.showItemInFolder(out.file);
  return { file: path.basename(out.file), mods: out.mods.length };
});

// Matching an installation's mods to a game version (see Launcher.previewModMatch).
handle('planModMatch', async (profileId, opts) => withLines(await launcher.previewModMatch(profileId, opts || {})));
handle('applyModMatch', (plan) => launcher.applyModMatch(plan));
handle('updateProfileVersion', (profileId, version, opts) => launcher.updateProfileVersion(profileId, version, opts || {}));

handle('browseCatalog', (profileId, opts) => launcher.browse(profileId || null, opts));
handle('installCatalogMod', (profileId, modId) => launcher.installCatalogMod(profileId, modId));
handle('updateCatalogMods', (profileId, ids) => launcher.updateCatalogMods(profileId, ids || null));
handle('installCatalogModpack', async (packId, opts = {}) => {
  const r = await launcher.installCatalogModpack(packId, { profileId: opts.profileId || null });
  return { profile: r.profile, result: r.result };
});
handle('openExternal', async (url) => {
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) throw new Error('Only https links can be opened');
  await shell.openExternal(url);
});

handle('launch', async (profileId, opts) => {
  const result = await launcher.launch(profileId, opts);
  const { afterLaunch } = launcher.settings.get();
  if (afterLaunch === 'minimize' && win) win.minimize();
  if (afterLaunch === 'close') setTimeout(() => app.quit(), 500);
  return { runId: result.runId, versionId: result.versionId, logFile: result.logFile };
});
handle('stopGame', (runId) => launcher.stop(runId));

// Servers: the ones the player knows (shared with the game's Multiplayer screen), and Play, which
// readies the server's own installation and starts the game straight into it.
handle('listServers', () => launcher.serverList());
handle('addServer', (inviteText) => launcher.servers.addInvite(inviteText).fingerprint);
handle('removeServer', (fingerprint) => launcher.removeServer(fingerprint));
handle('playServer', async (fingerprint, opts) => {
  const r = await launcher.playServer(fingerprint, opts || {});
  // The launcher stays (minimised if the player likes): it is what starts the game again if the
  // server changes its game version or mods.
  if (launcher.settings.get().afterLaunch !== 'keep-open' && win) win.minimize();
  return r;
});
// A request a game left while no launcher was open to hear it (the launcher closed after starting it).
handle('pendingJoinRequest', () => launcher.servers.accept(launcher.servers.takeJoinRequest({ maxAgeMs: 10 * 60 * 1000 })));

// Game updates (the renderer asks the player what to do).
handle('checkGameUpdate', async (opts) => {
  const u = await launcher.checkGameUpdate(opts || {});
  if (u && u.replace) u.replace.move = u.replace.move.map((m) => ({ ...m, match: withLines(m.match) }));
  return u;
});
handle('skipGameVersion', (id) => launcher.skipGameVersion(id));
// The plan stays in the main process: the window gets the lines and sends back the ones it showed.
const offerForWindow = ({ plan, ...o }) => o;
handle('checkModUpdates', async (opts) => (await launcher.checkModUpdates(opts || {})).map(offerForWindow));
handle('applyModUpdates', async (shown) => {
  const r = await launcher.applyModUpdates(shown);
  return { ...r, changed: r.changed.map(offerForWindow) };
});
handle('skipModUpdates', (offers) => launcher.skipModUpdates(offers));
handle('applyGameUpdate', (id, mode, opts) => launcher.applyGameUpdate(id, mode, opts || {}));

// The launcher's own updates.
handle('launcherUpdateState', () => selfUpdate.state);
handle('checkLauncherUpdate', () => selfUpdate.check());
handle('downloadLauncherUpdate', () => selfUpdate.download());
handle('installLauncherUpdate', () => {
  if (launcher.runningGames().length) throw new Error('Close the game first: restarting the launcher would stop it.');
  selfUpdate.install();
});
handle('runningGames', () => launcher.runningGames());

handle('openPath', async (which, profileId) => {
  const target = {
    home: launcher.paths.home,
    logs: launcher.paths.logs,
    gameDir: profileId && launcher.gameDir(profileId),
    mods: profileId && path.join(launcher.gameDir(profileId), 'mods'),
  }[which];
  if (!target) throw new Error(`Unknown folder: ${which}`);
  fs.mkdirSync(target, { recursive: true });
  const err = await shell.openPath(target);
  if (err) throw new Error(err);
});
handle('pickFolder', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
handle('pickManifestFile', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Version manifest', extensions: ['json'] }] });
  return r.canceled ? null : r.filePaths[0];
});

app.whenReady().then(() => {
  createWindow();
  // Check once the window is up, then every few hours while the launcher stays open.
  win.webContents.once('did-finish-load', () => setTimeout(checkLauncherUpdateInBackground, 3000));
  setInterval(checkLauncherUpdateInBackground, UPDATE_CHECK_INTERVAL).unref();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
