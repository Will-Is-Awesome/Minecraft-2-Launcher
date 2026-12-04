'use strict';
// Installing and removing game versions.
//
// A version is installed one of two ways (see docs/version-format.md):
// - "package": the whole platform build (game plus its own Electron) is unpacked into
//   versions/<id>/.
// - "runtime": when the version file has `runtime` and `app`, the runtime is unpacked
//   once into runtimes/<runtime id>/ and shared by every version that needs it, and
//   versions/<id>/ holds just the game's own files. A new version is then a few MB
//   instead of a full build.
// The installed version.json records which in `localInstall`.
const fs = require('fs');
const path = require('path');
const semver = require('semver');
const { downloadFile, resolveRef } = require('./download');
const { extractZip, withoutAsar } = require('./zip');
const { readJson, writeJson } = require('./store');
const { checkRemoteRef } = require('./versions');

const RUNTIME_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

function platformKeys(platform = process.platform, arch = process.arch) {
  return [`${platform}-${arch}`, platform, 'any'];
}

function pickFrom(map, platform, arch) {
  if (!map || typeof map !== 'object') return null;
  for (const key of platformKeys(platform, arch)) {
    if (map[key]) return { key, value: map[key] };
  }
  return null;
}

function pickPackage(versionJson, platform, arch) {
  const found = pickFrom(versionJson.packages, platform, arch);
  return found && { key: found.key, pkg: found.value };
}

// A relative path that must stay inside its folder.
function insidePath(rel, what) {
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || rel.replace(/\\/g, '/').split('/').includes('..')) {
    throw new Error(`${what} must be a relative path inside its folder: ${JSON.stringify(rel)}`);
  }
  return rel;
}

/**
 * The shared-runtime plan for this computer, or null when the version must be
 * installed as a full package (no runtime for this platform, or none at all).
 * Returns { id, name, version, pkg, executable, app }.
 */
function runtimePlan(versionJson, platform = process.platform, arch = process.arch) {
  const { runtime, app } = versionJson;
  if (!runtime || !app) return null;
  if (!RUNTIME_NAME_RE.test(runtime.name || '') || !semver.valid(runtime.version || '')) {
    throw new Error(`Version ${versionJson.id} has an invalid runtime (needs a name and a version)`);
  }
  const pkg = pickFrom(runtime.packages, platform, arch);
  const exe = pickFrom(runtime.executable, platform, arch);
  if (!pkg || !exe) return null;
  if (!app.url || !app.sha256) throw new Error(`Version ${versionJson.id}: app needs a url and sha256`);
  if (!pkg.value.url || !pkg.value.sha256) throw new Error(`Version ${versionJson.id}: runtime package needs a url and sha256`);
  return {
    id: `${runtime.name}-${runtime.version}-${pkg.key}`,
    name: runtime.name,
    version: runtime.version,
    pkg: pkg.value,
    executable: insidePath(exe.value, 'runtime.executable'),
    app: { ...app, path: insidePath(app.path || 'app.asar', 'app.path') },
  };
}

class Installer {
  constructor(paths, versions, launcherVersion) {
    this.paths = paths;
    this.versions = versions;
    this.launcherVersion = launcherVersion;
    this.active = new Map(); // version id -> AbortController
    this.runtimeJobs = new Map(); // runtime id -> Promise (two versions may need the same runtime at once)
  }

  isInstalled(id) {
    return fs.existsSync(path.join(this.paths.versionDir(id), '.installed'));
  }

  isRuntimeInstalled(id) {
    return fs.existsSync(path.join(this.paths.runtimeDir(id), '.installed'));
  }

  /**
   * Install version `id`. onProgress({ phase, part, received, total }) with phase
   * one of: resolving | downloading | extracting | done, and part 'runtime' while
   * the shared runtime is being fetched.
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
      const source = vj._source || this.versions.manifestUrl();
      const rt = runtimePlan(vj);
      let download;
      let localInstall;
      if (rt) {
        await this.ensureRuntime(rt, source, { onProgress, signal: controller.signal });
        download = { ...rt.app, what: `Version ${id}'s game files` };
        localInstall = { mode: 'runtime', runtime: rt.id, runtimeExecutable: rt.executable, app: rt.app.path };
      } else {
        const picked = pickPackage(vj);
        if (!picked) throw new Error(`Version ${id} is not available for ${process.platform}-${process.arch}`);
        download = { ...picked.pkg, what: `Version ${id}'s download` };
        localInstall = { mode: 'package' };
      }
      if (!download.sha256) throw new Error(`${download.what} has no sha256; refusing to install an unverified download`);
      const ref = checkRemoteRef(source, resolveRef(source, download.url), download.what);
      const archive = path.join(this.paths.downloads, `${download.sha256}.zip`);
      onProgress({ phase: 'downloading', received: 0, total: download.size || 0 });
      await downloadFile(ref, archive, {
        sha256: download.sha256,
        size: download.size,
        signal: controller.signal,
        onProgress: (p) => onProgress({ phase: 'downloading', ...p }),
      });
      onProgress({ phase: 'extracting' });
      const { _source, ...clean } = vj;
      withoutAsar(() => {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        extractZip(archive, stagingDir);
        if (localInstall.mode === 'runtime' && !fs.existsSync(path.join(stagingDir, localInstall.app))) {
          throw new Error(`Version ${id}'s game files have no ${localInstall.app}`);
        }
        writeJson(path.join(stagingDir, 'version.json'), { ...clean, localInstall });
        fs.writeFileSync(path.join(stagingDir, '.installed'), new Date().toISOString());
        fs.rmSync(finalDir, { recursive: true, force: true });
        fs.renameSync(stagingDir, finalDir);
      });
      fs.rmSync(archive, { force: true });
      onProgress({ phase: 'done' });
      return { ...clean, localInstall };
    } catch (err) {
      withoutAsar(() => fs.rmSync(stagingDir, { recursive: true, force: true }));
      throw err;
    } finally {
      this.active.delete(id);
    }
  }

  /** Make sure an installed version's runtime is there (it is fetched again if it was deleted). */
  async ensureRuntimeFor(versionJson, { onProgress = () => {} } = {}) {
    const local = versionJson.localInstall;
    if (!local || local.mode !== 'runtime' || this.isRuntimeInstalled(local.runtime)) return;
    const rt = runtimePlan(versionJson);
    if (!rt || rt.id !== local.runtime) throw new Error(`Version ${versionJson.id}'s runtime is missing. Remove the version and install it again.`);
    await this.ensureRuntime(rt, this.versions.manifestUrl(), { onProgress, signal: undefined });
  }

  /** Download and unpack a shared runtime unless it is already installed. */
  ensureRuntime(rt, source, opts) {
    if (this.isRuntimeInstalled(rt.id)) return Promise.resolve();
    if (!this.runtimeJobs.has(rt.id)) {
      const job = this.installRuntime(rt, source, opts).finally(() => this.runtimeJobs.delete(rt.id));
      this.runtimeJobs.set(rt.id, job);
    }
    return this.runtimeJobs.get(rt.id);
  }

  async installRuntime(rt, source, { onProgress, signal }) {
    const ref = checkRemoteRef(source, resolveRef(source, rt.pkg.url), `Runtime ${rt.id}`);
    const archive = path.join(this.paths.downloads, `${rt.pkg.sha256}.zip`);
    onProgress({ phase: 'downloading', part: 'runtime', received: 0, total: rt.pkg.size || 0 });
    await downloadFile(ref, archive, {
      sha256: rt.pkg.sha256,
      size: rt.pkg.size,
      signal,
      onProgress: (p) => onProgress({ phase: 'downloading', part: 'runtime', ...p }),
    });
    onProgress({ phase: 'extracting', part: 'runtime' });
    const finalDir = this.paths.runtimeDir(rt.id);
    const stagingDir = `${finalDir}.staging`;
    withoutAsar(() => {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        extractZip(archive, stagingDir);
        if (!fs.existsSync(path.join(stagingDir, rt.executable))) throw new Error(`Runtime ${rt.id} has no ${rt.executable}`);
        writeJson(path.join(stagingDir, 'runtime.json'), { id: rt.id, name: rt.name, version: rt.version, executable: rt.executable, sha256: rt.pkg.sha256 });
        fs.writeFileSync(path.join(stagingDir, '.installed'), new Date().toISOString());
        fs.rmSync(finalDir, { recursive: true, force: true });
        fs.renameSync(stagingDir, finalDir);
      } catch (err) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        throw err;
      }
    });
    fs.rmSync(archive, { force: true });
  }

  cancel(id) {
    const c = this.active.get(id);
    if (c) c.abort();
  }

  uninstall(id) {
    withoutAsar(() => fs.rmSync(this.paths.versionDir(id), { recursive: true, force: true }));
    this.pruneRuntimes();
  }

  /** Runtime ids used by installed versions. */
  runtimesInUse() {
    const used = new Set();
    if (!fs.existsSync(this.paths.versions)) return used;
    for (const id of fs.readdirSync(this.paths.versions)) {
      const vj = readJson(path.join(this.paths.versions, id, 'version.json'), null);
      if (vj && vj.localInstall && vj.localInstall.mode === 'runtime') used.add(vj.localInstall.runtime);
    }
    return used;
  }

  /** Remove runtimes no installed version uses. Returns the removed ids. */
  pruneRuntimes() {
    if (!fs.existsSync(this.paths.runtimes)) return [];
    const used = this.runtimesInUse();
    const removed = [];
    for (const id of fs.readdirSync(this.paths.runtimes)) {
      const base = id.replace(/\.staging$/, ''); // a runtime being unpacked right now
      if (used.has(base) || this.runtimeJobs.has(base)) continue;
      withoutAsar(() => fs.rmSync(path.join(this.paths.runtimes, id), { recursive: true, force: true }));
      removed.push(id);
    }
    return removed;
  }
}

module.exports = { Installer, pickPackage, platformKeys, runtimePlan };
