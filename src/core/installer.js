'use strict';
// Installing and removing game versions.
const fs = require('fs');
const path = require('path');
const semver = require('semver');
const { downloadFile, resolveRef } = require('./download');
const { extractZip, withoutAsar } = require('./zip');
const { writeJson } = require('./store');
const { checkRemoteRef } = require('./versions');

function platformKeys(platform = process.platform, arch = process.arch) {
  return [`${platform}-${arch}`, platform, 'any'];
}

function pickPackage(versionJson, platform, arch) {
  for (const key of platformKeys(platform, arch)) {
    if (versionJson.packages[key]) return { key, pkg: versionJson.packages[key] };
  }
  return null;
}

class Installer {
  constructor(paths, versions, launcherVersion) {
    this.paths = paths;
    this.versions = versions;
    this.launcherVersion = launcherVersion;
    this.active = new Map(); // id -> AbortController
  }

  isInstalled(id) {
    return fs.existsSync(path.join(this.paths.versionDir(id), '.installed'));
  }

  /**
   * Install version `id`. onProgress({ phase, received, total }) with phase
   * one of: resolving | downloading | extracting | done
   */
  async install(id, { onProgress = () => {} } = {}) {
    if (this.isInstalled(id)) return this.versions.installedVersionJson(id);
    if (this.active.has(id)) throw new Error(`Version ${id} is already being installed`);
    const controller = new AbortController();
    this.active.set(id, controller);
    const finalDir = this.paths.versionDir(id);
    const stagingDir = `${finalDir}.staging`;
    try {
      onProgress({ phase: 'resolving' });
      const vj = await this.versions.versionJson(id);
      if (vj.minLauncherVersion && semver.valid(vj.minLauncherVersion) && semver.lt(this.launcherVersion, vj.minLauncherVersion)) {
        throw new Error(`Version ${id} needs launcher ${vj.minLauncherVersion} or newer (this is ${this.launcherVersion}). Please update the launcher.`);
      }
      const picked = pickPackage(vj);
      if (!picked) throw new Error(`Version ${id} is not available for ${process.platform}-${process.arch}`);
      const { pkg } = picked;
      if (!pkg.sha256) throw new Error(`Version ${id} package has no sha256; refusing to install an unverified download`);
      const source = vj._source || this.versions.manifestUrl();
      const ref = checkRemoteRef(source, resolveRef(source, pkg.url), `Version ${id}'s download`);
      const archive = path.join(this.paths.downloads, `${pkg.sha256}.zip`);
      onProgress({ phase: 'downloading', received: 0, total: pkg.size || 0 });
      await downloadFile(ref, archive, {
        sha256: pkg.sha256,
        size: pkg.size,
        signal: controller.signal,
        onProgress: (p) => onProgress({ phase: 'downloading', ...p }),
      });
      onProgress({ phase: 'extracting' });
      const { _source, ...clean } = vj;
      withoutAsar(() => {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        extractZip(archive, stagingDir);
        writeJson(path.join(stagingDir, 'version.json'), clean);
        fs.writeFileSync(path.join(stagingDir, '.installed'), new Date().toISOString());
        fs.rmSync(finalDir, { recursive: true, force: true });
        fs.renameSync(stagingDir, finalDir);
      });
      fs.rmSync(archive, { force: true });
      onProgress({ phase: 'done' });
      return clean;
    } catch (err) {
      withoutAsar(() => fs.rmSync(stagingDir, { recursive: true, force: true }));
      throw err;
    } finally {
      this.active.delete(id);
    }
  }

  cancel(id) {
    const c = this.active.get(id);
    if (c) c.abort();
  }

  uninstall(id) {
    withoutAsar(() => fs.rmSync(this.paths.versionDir(id), { recursive: true, force: true }));
  }
}

module.exports = { Installer, pickPackage, platformKeys };
