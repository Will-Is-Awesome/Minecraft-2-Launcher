'use strict';
// The launcher's backend: ties settings, profiles, versions, installs, mods and
// launching together. Electron-free so it can be tested and reused (e.g. a CLI).
//
// Events:
//   'progress' { versionId, phase, received, total }
//   'log'      { runId, stream, text }
//   'game'     { runId, profileId, versionId, state: 'running'|'exited', code }
const path = require('path');
const EventEmitter = require('events');
const { createPaths } = require('./paths');
const { Settings } = require('./settings');
const { Profiles } = require('./profiles');
const { Versions, compareVersions } = require('./versions');
const { Installer } = require('./installer');
const semver = require('semver');
const { Mods } = require('./mods');
const { Modpacks, readPack, packSummary } = require('./modpacks');
const { buildLaunchPlan, startGame } = require('./launch');

class Launcher extends EventEmitter {
  constructor({ home, launcherVersion = '0.0.0' } = {}) {
    super();
    this.launcherVersion = launcherVersion;
    this.paths = createPaths(home);
    this.settings = new Settings(this.paths);
    this.profiles = new Profiles(this.paths);
    this.versions = new Versions(this.paths, this.settings);
    this.installer = new Installer(this.paths, this.versions, launcherVersion);
    this.mods = new Mods();
    this.modpacks = new Modpacks(this.mods);
    this.running = new Map(); // runId -> { child, profileId, versionId, startedAt }
    this.nextRunId = 1;
  }

  /** Version list for the UI: manifest entries merged with installed state. */
  async listVersions({ refresh = true } = {}) {
    const result = refresh ? await this.versions.refresh() : { manifest: this.versions.cachedManifest() || { versions: [], latest: {} } };
    const installed = new Set(this.versions.installedIds());
    const map = new Map();
    for (const v of result.manifest.versions) map.set(v.id, { ...v, installed: installed.has(v.id), available: true });
    for (const id of installed) {
      if (!map.has(id)) {
        const vj = this.versions.installedVersionJson(id) || { id, type: 'release' };
        map.set(id, { id, type: vj.type, releaseTime: vj.releaseTime, installed: true, available: false });
      }
    }
    const versions = [...map.values()].sort(compareVersions).reverse();
    return { versions, latest: result.manifest.latest || {}, offline: Boolean(result.offline), error: result.error || null };
  }

  async installVersion(id) {
    return this.installer.install(id, { onProgress: (p) => this.emit('progress', { versionId: id, ...p }) });
  }

  uninstallVersion(id) {
    for (const run of this.running.values()) {
      if (run.versionId === id) throw new Error(`Version ${id} is running`);
    }
    this.installer.uninstall(id);
  }

  gameDir(profileId) {
    return this.profiles.gameDirFor(this.profiles.get(profileId));
  }

  /** Mods for an installation plus compatibility issues for its version. */
  async modsFor(profileId) {
    const profile = this.profiles.get(profileId);
    const gameDir = this.profiles.gameDirFor(profile);
    const mods = this.mods.list(gameDir);
    if (!this.versions.cachedManifest() && this.versions.manifestUrl()) await this.versions.refresh();
    const versionId = this.versions.resolveId(profile.version);
    let vj = null;
    if (versionId) {
      vj = this.versions.installedVersionJson(versionId);
      if (!vj) { try { vj = await this.versions.versionJson(versionId); } catch { vj = null; } }
    }
    const { order, issues } = this.mods.resolve(mods, { gameVersion: versionId, modApi: vj && vj.modApi });
    return {
      gameDir,
      modsDir: this.mods.modsDir(gameDir),
      versionId,
      modApi: (vj && vj.modApi) || null,
      modsSupported: Boolean(vj && vj.modApi),
      modsEnabled: profile.modsEnabled,
      modpack: this.modpacks.installed(gameDir),
      mods: mods.map((m) => ({ ...m, loadIndex: order.indexOf(m) })),
      issues,
    };
  }

  /**
   * Newest release that a pack can run on: its id satisfies the pack's gameVersions
   * and its mod API satisfies the pack's modApi. Returns { versionId, modApi } or null.
   */
  async compatibleVersion(packManifest) {
    const manifest = this.versions.cachedManifest() || (await this.versions.refresh()).manifest;
    const ids = new Set([...manifest.versions.filter((v) => v.type === 'release').map((v) => v.id), ...this.versions.installedIds()]);
    const entries = [...ids].map((id) => manifest.versions.find((v) => v.id === id) || this.versions.installedVersionJson(id) || { id })
      .filter((v) => !v.type || v.type === 'release')
      .sort(compareVersions).reverse();
    const opts = { includePrerelease: true };
    let tried = 0;
    for (const v of entries) {
      const gv = semver.valid(v.id) || (semver.coerce(v.id) || {}).version;
      if (packManifest.gameVersions && (!gv || !semver.satisfies(gv, packManifest.gameVersions, opts))) continue;
      if (++tried > 10) break;
      let vj;
      try { vj = await this.versions.versionJson(v.id, manifest); } catch { continue; }
      if (!vj.modApi) continue;
      if (packManifest.modApi && !semver.satisfies(vj.modApi, packManifest.modApi, opts)) continue;
      return { versionId: v.id, modApi: vj.modApi };
    }
    return null;
  }

  /** Read a modpack file and say which game version it would use. Nothing is installed. */
  async inspectModpack(file) {
    const pack = readPack(file);
    const summary = packSummary(pack);
    summary.compatibleVersion = pack.manifest && !pack.errors.length ? await this.compatibleVersion(pack.manifest) : null;
    // Installations that already have this pack (they can be updated instead).
    summary.installedIn = this.profiles.list()
      .map((p) => ({ p, s: this.modpacks.installed(this.profiles.gameDirFor(p)) }))
      .filter(({ s }) => s && s.id === summary.id)
      .map(({ p, s }) => ({ profileId: p.id, name: p.name, version: s.version }));
    return summary;
  }

  /**
   * Install a modpack. With options.profileId, installs into (or updates) that installation;
   * otherwise creates a new installation for it. Returns { profile, result }.
   */
  async installModpack(file, { profileId = null, name } = {}) {
    const pack = readPack(file);
    if (pack.errors.length) throw new Error(`This modpack cannot be installed:\n${pack.errors.map((e) => `- ${e}`).join('\n')}`);
    const m = pack.manifest;
    const compatible = await this.compatibleVersion(m);
    let profile;
    if (profileId) {
      profile = this.profiles.get(profileId);
    } else {
      if (!compatible) {
        const err = new Error(`No available game version can run "${m.name}" (needs game ${m.gameVersions || 'any'}, mod API ${m.modApi || 'any'}). Check your version source in Settings.`);
        err.code = 'NO_COMPATIBLE_VERSION';
        throw err;
      }
      const wanted = m.profile || {};
      const manifest = this.versions.cachedManifest();
      const latest = manifest && manifest.latest && manifest.latest.release;
      // Follow "latest release" only if the pack asks for it and the latest release can run it.
      const version = wanted.version === 'latest-release' && latest === compatible.versionId ? 'latest-release' : compatible.versionId;
      profile = this.profiles.create({
        name: name || wanted.name || m.name,
        icon: wanted.icon,
        version,
        ...(wanted.memoryMb ? { memoryMb: wanted.memoryMb } : {}),
        modsEnabled: true,
      });
    }
    const result = this.modpacks.install(this.profiles.gameDirFor(profile), file);
    profile = this.profiles.update(profile.id, { modpack: { id: m.id, name: m.name, version: m.version }, modsEnabled: true });
    return { profile, result, compatibleVersion: compatible };
  }

  /** Remove an installation's modpack mods; mods the player added stay. */
  removeModpack(profileId) {
    const removed = this.modpacks.uninstall(this.gameDir(profileId));
    this.profiles.update(profileId, { modpack: null });
    return removed;
  }

  /** Export an installation's enabled mods as a modpack file. */
  async exportModpack(profileId, outFile, meta = {}) {
    const profile = this.profiles.get(profileId);
    const versionId = this.versions.resolveId(profile.version);
    let vj = null;
    if (versionId) { try { vj = this.versions.installedVersionJson(versionId) || await this.versions.versionJson(versionId); } catch { vj = null; } }
    const id = meta.id || ((meta.name || profile.name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '') || 'my_pack').slice(0, 64);
    return this.modpacks.export(this.profiles.gameDirFor(profile), outFile, {
      id: id.length < 2 ? `${id}_pack` : id,
      name: meta.name || profile.name,
      version: meta.version || '1.0.0',
      description: meta.description || '',
      authors: meta.authors || [this.settings.get().playerName].filter(Boolean),
      gameVersions: versionId && semver.valid(versionId) ? `>=${versionId}` : undefined,
      modApi: vj && vj.modApi && semver.valid(vj.modApi) ? `^${vj.modApi}` : undefined,
      profile: { name: meta.name || profile.name, version: profile.version, icon: profile.icon },
    });
  }

  /**
   * Launch an installation. Installs the version first if needed.
   * options.safeMode: start without mods. options.ignoreModErrors: launch even with mod errors.
   */
  async launch(profileId, { safeMode = false, ignoreModErrors = false } = {}) {
    const profile = this.profiles.get(profileId);
    const settings = this.settings.get();
    if (!this.versions.cachedManifest()) await this.versions.refresh();
    const versionId = this.versions.resolveId(profile.version);
    if (!versionId) throw new Error('No game version available. Check your version source in Settings.');
    const versionJson = this.installer.isInstalled(versionId)
      ? this.versions.installedVersionJson(versionId)
      : await this.installVersion(versionId);
    const versionDir = this.paths.versionDir(versionId);
    const gameDir = this.profiles.gameDirFor(profile);

    let modsManifest = null;
    const useMods = profile.modsEnabled && !safeMode && Boolean(versionJson.modApi);
    if (useMods) {
      const mods = this.mods.list(gameDir);
      const { order, issues } = this.mods.resolve(mods, { gameVersion: versionId, modApi: versionJson.modApi });
      const errors = issues.filter((i) => i.severity === 'error');
      if (errors.length && !ignoreModErrors) {
        const err = new Error(`Mod problems found:\n${errors.map((e) => `- ${e.modId}: ${e.message}`).join('\n')}`);
        err.code = 'MOD_ERRORS';
        err.issues = errors;
        throw err;
      }
      // When ignoring errors, only load mods that have no errors of their own.
      const bad = new Set(errors.map((e) => e.modId));
      const loadable = order.filter((m) => !bad.has(m.manifest.id));
      modsManifest = this.mods.writeLaunchManifest(gameDir, loadable, { gameVersion: versionId, modApi: versionJson.modApi });
    }

    const plan = buildLaunchPlan({ versionJson, versionDir, profile, gameDir, settings, modsManifest, safeMode, launcherVersion: this.launcherVersion });
    const runId = this.nextRunId++;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logFile = path.join(this.paths.logs, `${stamp}-${profile.id}.log`);
    const detached = settings.afterLaunch === 'close';
    const child = startGame(plan, {
      logFile,
      detached,
      onOutput: (stream, text) => this.emit('log', { runId, stream, text }),
    });
    this.running.set(runId, { child, profileId, versionId, startedAt: Date.now(), logFile });
    this.profiles.touch(profileId);
    this.emit('log', { runId, stream: 'launcher', text: `Starting ${versionId} for "${profile.name}"\n> ${plan.command} ${plan.args.join(' ')}\n` });
    this.emit('game', { runId, profileId, versionId, state: 'running' });
    const finish = (code, errMsg) => {
      if (!this.running.has(runId)) return;
      this.running.delete(runId);
      if (errMsg) this.emit('log', { runId, stream: 'launcher', text: `Failed to start: ${errMsg}\n` });
      this.emit('log', { runId, stream: 'launcher', text: `Game exited with code ${code}\n` });
      this.emit('game', { runId, profileId, versionId, state: 'exited', code });
    };
    child.on('error', (err) => finish(-1, err.message));
    child.on('exit', (code) => finish(code));
    return { runId, versionId, logFile, plan, detached };
  }

  stop(runId) {
    const run = this.running.get(runId);
    if (run) run.child.kill();
  }

  runningGames() {
    return [...this.running.entries()].map(([runId, r]) => ({ runId, profileId: r.profileId, versionId: r.versionId, startedAt: r.startedAt }));
  }
}

module.exports = { Launcher };
