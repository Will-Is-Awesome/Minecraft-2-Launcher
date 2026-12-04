'use strict';
// The launcher updating itself. Checks GitHub for a newer release; where this copy can
// update itself (Windows installer, AppImage, .deb) it downloads the new version with
// electron-updater and installs it on restart, otherwise it opens the download page.
//
// State, sent to the renderer as 'launcherUpdate' events:
//   { status: 'idle'|'checking'|'available'|'downloading'|'ready'|'error'|'none',
//     mode, current, version?, notes?, url?, percent?, error? }
const fs = require('fs');
const path = require('path');
const { app, net, shell } = require('electron');
const { checkLauncherRelease, updateMode } = require('../core/launcher-updates');

function detectMode() {
  let packageType = null;
  try { packageType = fs.readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim(); } catch { /* not a package */ }
  // The installer puts its uninstaller next to the program; an unpacked copy has none.
  const exeDir = path.dirname(process.execPath);
  const hasUninstaller = process.platform === 'win32'
    && fs.existsSync(exeDir) && fs.readdirSync(exeDir).some((f) => /^Uninstall .*\.exe$/i.test(f));
  return updateMode({ packaged: app.isPackaged, platform: process.platform, env: process.env, hasUninstaller, packageType });
}

class SelfUpdate {
  constructor({ repo, currentVersion, send, log = () => {} }) {
    this.repo = repo;
    this.mode = detectMode();
    this.send = send;
    this.log = log;
    this.state = { status: 'idle', mode: this.mode, current: currentVersion };
    this.updater = null;
  }

  set(patch) {
    this.state = { ...this.state, ...patch };
    this.send(this.state);
    return this.state;
  }

  /**
   * Is there a newer launcher? Never throws; the result is in the state.
   * Copies that update themselves ask electron-updater, which reads the release's
   * latest*.yml, so what is offered is exactly what it can download. Others ask the
   * GitHub API for the latest release.
   */
  async check() {
    if (['checking', 'downloading', 'ready'].includes(this.state.status)) return this.state;
    this.set({ status: 'checking', error: null });
    try {
      const release = this.mode === 'auto' ? await this.checkWithUpdater() : await checkLauncherRelease({
        currentVersion: this.state.current, repo: this.repo, fetchImpl: (url, init) => net.fetch(url, init),
      });
      if (!release) return this.set({ status: 'none', checkedAt: new Date().toISOString() });
      return this.set({ status: 'available', version: release.version, url: release.url, checkedAt: new Date().toISOString() });
    } catch (err) {
      this.log(`Launcher update check failed: ${err.message}`);
      return this.set({ status: 'error', version: null, error: `Couldn't check for launcher updates: ${err.message}` });
    }
  }

  async checkWithUpdater() {
    const result = await this.getUpdater().checkForUpdates();
    if (!result || !result.isUpdateAvailable) return null;
    const version = result.updateInfo.version;
    return { version, url: `https://github.com/${this.repo}/releases/tag/v${version}` };
  }

  /** Get the new version: download it ('auto'), or open its download page ('manual'). */
  async download() {
    if (this.state.status !== 'available' && this.state.status !== 'error') return this.state;
    if (this.mode !== 'auto') {
      await shell.openExternal(this.state.url || `https://github.com/${this.repo}/releases/latest`);
      return this.state;
    }
    this.set({ status: 'downloading', percent: 0, error: null });
    try {
      await this.getUpdater().downloadUpdate();
      return this.set({ status: 'ready', percent: 100 });
    } catch (err) {
      this.log(`Launcher update download failed: ${err.message}`);
      return this.set({ status: 'error', error: `The update couldn't be downloaded (${err.message}). You can download it from the release page instead.` });
    }
  }

  /** Quit, install the downloaded version and start it. */
  install() {
    if (this.state.status !== 'ready' || !this.updater) throw new Error('No update is ready to install');
    // isSilent: no installer pages (it is the same install, updated); isForceRunAfter: start it again.
    setImmediate(() => this.updater.quitAndInstall(true, true));
  }

  getUpdater() {
    if (this.updater) return this.updater;
    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true; // a downloaded update still installs if the player just quits
    autoUpdater.allowPrerelease = false;
    autoUpdater.logger = { info: (m) => this.log(String(m)), warn: (m) => this.log(String(m)), error: (m) => this.log(String(m)), debug: () => {} };
    autoUpdater.on('download-progress', (p) => this.set({ status: 'downloading', percent: Math.round(p.percent || 0) }));
    this.updater = autoUpdater;
    return autoUpdater;
  }
}

module.exports = { SelfUpdate };
