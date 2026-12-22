'use strict';
// The launcher's backend: ties settings, profiles, versions, installs, mods and
// launching together. Electron-free so it can be tested and reused (e.g. a CLI).
//
// Events:
//   'progress' { versionId, phase, received, total }
//   'log'      { runId, stream, text }
//   'game'     { runId, profileId, versionId, state: 'running'|'exited', code }
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const { createPaths } = require('./paths');
const { Settings } = require('./settings');
const { Profiles } = require('./profiles');
const { Versions, compareVersions } = require('./versions');
const { Installer } = require('./installer');
const semver = require('semver');
const { Mods, readManifestFrom } = require('./mods');
const { Modpacks, readPack, packSummary } = require('./modpacks');
const { Catalog, bestVersion } = require('./catalog');
const { buildLaunchPlan, startGame } = require('./launch');
const { Servers } = require('./servers');
const { fetchAbout } = require('./server-about');
const serverMods = require('./server-mods');
const modMatch = require('./mod-match');

class Launcher extends EventEmitter {
  constructor({ home, launcherVersion = '0.0.0' } = {}) {
    super();
    this.launcherVersion = launcherVersion;
    this.paths = createPaths(home);
    this.settings = new Settings(this.paths);
    this.profiles = new Profiles(this.paths);
    this.servers = new Servers(this.paths);
    this.versions = new Versions(this.paths, this.settings);
    this.installer = new Installer(this.paths, this.versions, launcherVersion);
    this.mods = new Mods();
    this.modpacks = new Modpacks(this.mods);
    this.catalog = new Catalog(this.paths, this.settings);
    this.running = new Map(); // runId -> { child, profileId, versionId, startedAt }
    this.updatingMods = new Set(); // game folders whose mods applyModUpdates is changing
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

  /** Add a .bhmod file the player chose; it counts as installed from a file. Returns { file, manifest }. */
  installModFile(profileId, sourceFile) {
    const gameDir = this.gameDir(profileId);
    const r = this.mods.install(gameDir, sourceFile);
    modMatch.recordOrigin(gameDir, r.manifest.id, 'file');
    return r;
  }

  /** Delete a mod from an installation and forget where it came from. */
  removeMod(profileId, fileName, enabled) {
    const gameDir = this.gameDir(profileId);
    const name = path.basename(fileName);
    const mod = this.mods.list(gameDir).find((m) => m.file === name && m.enabled === Boolean(enabled));
    this.mods.remove(gameDir, name, enabled);
    const id = mod && mod.manifest && mod.manifest.id;
    if (id && !this.mods.list(gameDir).some((m) => m.manifest && m.manifest.id === id)) modMatch.forgetMod(gameDir, id);
  }

  // ---------- matching mods to the game version ----------

  /**
   * What matching an installation's catalog mods and pack to a game version would do
   * (default: the version it runs). Downloads the files it needs; changes nothing else.
   * Returns { profileId, versionId, modApi, offline, empty,
   *   changes: [{ id, name, kind: 'mod'|'pack', from, to }], disable: [{ id, name, kind, reason }],
   *   enable: [{ id, name }], untouched: [{ id, name, reason: 'file', kind?: 'pack', text?: line to show }], majorChange }.
   * options.refresh false: use the catalog as last fetched (see Catalog.get). options.download
   * false: only work out the plan (applyModMatch downloads before changing anything).
   */
  planModMatch(profileId, { versionId, refresh = true, download = true } = {}) {
    return modMatch.planModMatch(this, profileId, { versionId, refresh, download });
  }

  /** Carry out a plan from planModMatch. Returns { changed, disabled, enabled }. */
  applyModMatch(plan) {
    return modMatch.applyModMatch(this, plan);
  }

  /**
   * Set an installation's game version and match its mods to it (the edit dialog, once
   * the player agreed to the plan it got from planModMatch(profileId, { versionId })).
   * `version` may be 'latest-release'/'latest-snapshot': it is kept as the setting and
   * mods are matched to the version it resolves to. Plans before changing anything, so
   * a failed download leaves the old version and mods. options.matchMods false only sets
   * the version. options.plan: the plan the player was shown (from previewModMatch); it is
   * carried out as it is when it was made for this installation and the version `version`
   * resolves to, so the player gets what they agreed to; otherwise a plan is made here.
   * The plan is carried out before the version is saved: if it fails (a download), the call
   * rejects and the installation keeps its old version and mods.
   * Returns { profile, match } where match is applyModMatch's result, or null when nothing
   * was matched (matchMods false, catalog unreachable, version unknown).
   */
  async updateProfileVersion(profileId, version, { matchMods = true, plan: shown = null } = {}) {
    this.profiles.get(profileId);
    let plan = null;
    if (matchMods) {
      if (!this.versions.cachedManifest() && this.versions.manifestUrl()) await this.versions.refresh();
      const versionId = this.versions.resolveId(version);
      if (shown && versionId && shown.profileId === profileId && shown.versionId === versionId) plan = shown;
      else if (versionId) plan = await this.planModMatch(profileId, { versionId });
    }
    const match = plan && !plan.offline ? await this.applyModMatch(plan) : null;
    const profile = this.profiles.update(profileId, { version });
    return { profile, match };
  }

  /**
   * What matching would do, to show the player before asking (the edit dialog, the Mods
   * page). options.version: a version setting (an id, 'latest-release' or 'latest-snapshot')
   * to plan for; default the one the installation is set to. Downloads no mod files
   * (applyModMatch fetches them before changing anything) and does not reach the catalog
   * when the installation has no mods. A version that cannot be resolved gives an empty
   * plan with versionId null; a catalog that cannot be reached, an offline plan.
   */
  async previewModMatch(profileId, { version } = {}) {
    const profile = this.profiles.get(profileId);
    if (!this.versions.cachedManifest() && this.versions.manifestUrl()) await this.versions.refresh();
    const versionId = this.versions.resolveId(version || profile.version);
    let vj = null;
    if (versionId) { try { vj = this.versions.installedVersionJson(versionId) || await this.versions.versionJson(versionId); } catch { vj = null; } }
    return this.matchPlanFor(profile, versionId, vj, { download: false });
  }

  /**
   * planModMatch for game version `versionId` (options as planModMatch), without reaching
   * the catalog when the installation has no mods (nothing to match: an empty plan). A
   * catalog file that cannot be had counts as an unreachable catalog: an offline plan
   * with `error`. Other errors are thrown.
   */
  async matchPlanFor(profile, versionId, vj, options = {}) {
    const modApi = (vj && vj.modApi) || null;
    const empty = { profileId: profile.id, versionId, modApi, offline: false, empty: true, changes: [], disable: [], enable: [], untouched: [], majorChange: false };
    if (!versionId || !this.mods.list(this.profiles.gameDirFor(profile)).length) return empty;
    try {
      return await this.planModMatch(profile.id, { ...options, versionId });
    } catch (err) {
      if (err.code !== 'CATALOG_FILE') throw err;
      return { ...empty, offline: true, error: err.message };
    }
  }

  // ---------- mod and pack updates on the same game version ----------

  /**
   * Installations whose catalog mods or pack have newer versions for the game version they
   * already run. Returns [{ profileId, name, versionId, lines, risky, versions }] (see
   * modMatch.updateOffer). Only installations with mods turned on, whose game is not running
   * and that were last launched on the version they run now: the others are asked about at
   * Play, when their version changed. Versions the player skipped are left out. With the
   * modUpdates setting 'off' nothing is checked; with 'auto' only risky updates are returned
   * (the rest are made when the installation is played). options.force: check even when the
   * setting is 'off', include skipped versions and, with 'auto', every update.
   * Downloads no mod files; an unreachable catalog gives no offers.
   */
  async checkModUpdates({ force = false } = {}) {
    const mode = this.settings.get().modUpdates;
    if (mode === 'off' && !force) return [];
    if (!this.versions.cachedManifest() && this.versions.manifestUrl()) await this.versions.refresh();
    const running = this.runningGameDirs();
    const candidates = [];
    for (const profile of this.profiles.list()) {
      const gameDir = this.profiles.gameDirFor(profile);
      if (!profile.modsEnabled || running.has(gameDir)) continue;
      if (!this.mods.list(gameDir).length) continue;
      const versionId = this.versions.resolveId(profile.version);
      if (!versionId || modMatch.readModState(gameDir).lastLaunchedVersion !== versionId) continue;
      candidates.push({ profile, gameDir, versionId });
    }
    if (!candidates.length) return [];
    await this.catalog.get({ refresh: true });
    const offers = [];
    for (const { profile, gameDir, versionId } of candidates) {
      const offer = await this.updateOfferFor(profile, gameDir, versionId);
      if (!offer || (offer.skipped && !force) || (mode === 'auto' && !offer.risky && !force)) continue;
      offers.push(offer);
    }
    return offers;
  }

  /** Game folders of running games (two installations can share a folder). */
  runningGameDirs() {
    const dirs = new Set();
    for (const r of this.running.values()) { try { dirs.add(this.gameDir(r.profileId)); } catch { /* installation deleted */ } }
    return dirs;
  }

  /** The update offer for one installation on game version versionId, or null (see checkModUpdates). */
  async updateOfferFor(profile, gameDir, versionId) {
    let vj = null;
    try { vj = this.versions.installedVersionJson(versionId) || await this.versions.versionJson(versionId); } catch { vj = null; }
    let plan;
    try {
      plan = await this.matchPlanFor(profile, versionId, vj, { refresh: false, download: false });
    } catch {
      return null; // a broken catalog entry or pack file: no offer, the Mods page still shows it
    }
    const offer = modMatch.updateOffer(plan, modMatch.readModState(gameDir));
    return offer && { profileId: profile.id, name: profile.name, versionId, ...offer, plan };
  }

  /**
   * Carry out offers the player agreed to: [{ profileId, lines }] with the lines they were
   * shown. Each installation is planned again; when its lines differ from the ones shown
   * (the catalog changed), it is not changed and comes back in `changed` as a new offer.
   * An installation whose game is running is left for later.
   * Returns { updated: [{ profileId, name, lines }], changed: [offer], failed: [{ profileId, name, error }] }.
   */
  async applyModUpdates(shown) {
    const out = { updated: [], changed: [], failed: [] };
    if (!Array.isArray(shown) || !shown.length) return out;
    await this.catalog.get();
    for (const s of shown) {
      let profile;
      try { profile = this.profiles.get(s.profileId); } catch { continue; }
      const gameDir = this.profiles.gameDirFor(profile);
      if (this.runningGameDirs().has(gameDir) || this.updatingMods.has(gameDir)) {
        out.failed.push({ profileId: profile.id, name: profile.name, error: 'Its game is running. Try again once it has stopped.' });
        continue;
      }
      // Play waits for this folder until its mods are done (see launch).
      this.updatingMods.add(gameDir);
      try {
        const versionId = this.versions.resolveId(profile.version);
        const offer = versionId ? await this.updateOfferFor(profile, gameDir, versionId) : null;
        if (!offer) continue;
        if (JSON.stringify(offer.lines) !== JSON.stringify(s.lines)) { out.changed.push(offer); continue; }
        await this.applyModMatch(offer.plan);
        modMatch.clearSkippedUpdates(gameDir, Object.keys(offer.versions));
        out.updated.push({ profileId: profile.id, name: profile.name, lines: offer.lines });
      } catch (err) {
        out.failed.push({ profileId: profile.id, name: profile.name, error: err.message });
      } finally {
        this.updatingMods.delete(gameDir);
      }
    }
    return out;
  }

  /** Don't offer these updates again ([{ profileId, versions }] from checkModUpdates); newer versions are offered as usual. */
  skipModUpdates(offers) {
    for (const o of Array.isArray(offers) ? offers : []) {
      let profile;
      try { profile = this.profiles.get(o.profileId); } catch { continue; }
      const versions = {};
      for (const [id, v] of Object.entries(o.versions || {})) if (typeof v === 'string') versions[id] = v;
      modMatch.skipUpdates(this.profiles.gameDirFor(profile), versions);
    }
  }

  // ---------- game updates ----------

  /**
   * Is there a new game version the player should be asked about? Returns null, or
   * { versionId, type, releaseTime, changelog, replace } where `replace` is what
   * "install and replace" would do (see replacePlan). `replace` is null unless the
   * player will be asked (gameUpdates 'ask', or force): with 'keep' or 'replace' the
   * update is installed without asking and applyGameUpdate works it out itself.
   *
   * Only releases are offered: snapshots, betas and alphas are never asked about
   * (players install those from Versions). Asks when the latest release isn't
   * installed, is newer than every installed release, and wasn't skipped. Nothing is
   * asked before any version is installed: the first Play installs the latest anyway.
   * options.force: check even when update checks are off or the version was skipped.
   */
  async checkGameUpdate({ force = false } = {}) {
    const settings = this.settings.get();
    if (settings.gameUpdates === 'off' && !force) return null;
    const { manifest, offline } = await this.versions.refresh();
    if (offline || !manifest) return null;
    const latest = manifest.latest && manifest.latest.release;
    const candidate = latest && manifest.versions.find((v) => v.id === latest && v.type === 'release');
    if (!candidate) return null;
    const installed = this.versions.installedIds().map((id) => this.versions.installedVersionJson(id) || { id });
    if (!installed.length) return null;
    if (installed.some((v) => v.id === candidate.id)) return null;
    // Compared with installed releases only, so someone playing a snapshot still hears about a new release.
    if (installed.some((v) => v.type === 'release' && compareVersions(v, candidate) >= 0)) return null;
    if (!force && settings.skippedGameVersion === candidate.id) return null;
    let vj = null;
    try { vj = await this.versions.versionJson(candidate.id, manifest); } catch { vj = null; }
    return {
      versionId: candidate.id,
      type: candidate.type,
      releaseTime: candidate.releaseTime || null,
      changelog: (vj && vj.changelog) || '',
      replace: settings.gameUpdates === 'ask' || force ? await this.replacePlan(candidate.id, vj) : null,
    };
  }

  /** Don't ask about this game version again (a newer one is asked about as usual). */
  skipGameVersion(id) {
    this.settings.update({ skippedGameVersion: String(id) });
  }

  /**
   * What replacing older releases with `newId` would do. Only releases are replaced:
   * snapshots, betas and alphas the player installed stay, with their installations.
   *   remove: [id]                          older installed versions to uninstall
   *   move:   [{ profileId, name, from, match }]  installations set to an older version, moved
   *           to newId; match is the plan (see planModMatch) for their mods on newId
   *   keep:   [{ id, profiles: [name], reason, mods? }]  older versions kept: 'mods' when the
   *           installations named would have the enabled mods named in `mods` left off on
   *           newId (they stay on it), see modsLeftOff; 'running' when it is running
   * Installations that follow "latest release/snapshot" switch by themselves (the launch
   * matches their mods). Fetches the catalog once (when an installation has mods) and
   * downloads no mod files unless options.download; changes nothing else.
   */
  async replacePlan(newId, newVj = null, { download = false } = {}) {
    if (!newVj) { try { newVj = await this.versions.versionJson(newId); } catch { newVj = null; } }
    const newEntry = { id: newId, releaseTime: newVj && newVj.releaseTime };
    const older = this.versions.installedIds()
      .filter((id) => id !== newId)
      .filter((id) => (this.versions.installedVersionJson(id) || {}).type === 'release')
      .filter((id) => compareVersions(this.versions.installedVersionJson(id) || { id }, newEntry) < 0);
    const running = new Set([...this.running.values()].map((r) => r.versionId));
    const plan = { remove: [], move: [], keep: [] };
    const olderSet = new Set(older);
    const hasMods = (p) => this.mods.list(this.profiles.gameDirFor(p)).length > 0;
    if (this.profiles.list().some((p) => olderSet.has(p.version) && hasMods(p))) await this.catalog.get({ refresh: true });
    for (const id of older) {
      const blocked = [];
      const blockingMods = [];
      for (const p of this.profiles.list().filter((x) => x.version === id)) {
        const match = await this.matchPlanFor(p, newId, newVj, { refresh: false, download });
        const leftOff = this.modsLeftOff(p, newId, newVj, match);
        if (!leftOff.length) { plan.move.push({ profileId: p.id, name: p.name, from: id, match }); continue; }
        blocked.push(p.name);
        for (const n of leftOff) if (!blockingMods.includes(n)) blockingMods.push(n);
      }
      if (blocked.length) plan.keep.push({ id, profiles: blocked, reason: 'mods', mods: blockingMods });
      else if (running.has(id)) plan.keep.push({ id, profiles: [], reason: 'running' });
      else plan.remove.push(id);
    }
    return plan;
  }

  /**
   * Names of the enabled mods that moving this installation to game version `versionId`
   * would leave off: those its match plan turns off or, when the catalog cannot be
   * reached (offline plan), those that don't load there. None while its mods are switched off.
   */
  modsLeftOff(profile, versionId, vj, match) {
    if (!profile.modsEnabled) return [];
    const gameDir = this.profiles.gameDirFor(profile);
    const enabled = this.mods.list(gameDir).filter((m) => m.enabled);
    const nameOf = (m) => (m.manifest && m.manifest.name) || m.file;
    if (!enabled.length) return [];
    if (match.offline) {
      if (!vj || !vj.modApi) return enabled.map(nameOf); // the new version can't load mods at all
      const { issues } = this.mods.resolve(enabled, { gameVersion: versionId, modApi: vj.modApi });
      const bad = new Set(issues.filter((i) => i.severity === 'error').map((i) => i.modId));
      return enabled.filter((m) => bad.has(m.manifest ? m.manifest.id : m.file)).map(nameOf);
    }
    const on = new Set(enabled.filter((m) => m.manifest).map((m) => m.manifest.id));
    const pack = this.modpacks.installed(gameDir);
    return match.disable
      .filter((d) => (d.kind === 'pack' ? Boolean(pack && pack.mods.some((m) => on.has(m.id))) : on.has(d.id)))
      .map((d) => d.name);
  }

  /**
   * Install a new game version. mode 'keep' leaves older versions installed; 'replace'
   * also carries out replacePlan: moves installations set to an older version over to
   * the new one, matching their mods to it (each `moved` entry carries its plan as `match`),
   * and uninstalls the older versions. The plans are made (and their files downloaded)
   * here, right before they are applied. An installation whose mods cannot be matched
   * stays on its version, which is then kept (in `kept`, with the error as reason).
   * options.matchMods: 'apply' (default; the player confirmed the prompt that showed the
   * plans) or 'defer' (the update runs unattended, from the game-updates setting): an
   * installation whose mods would change moves to the new version with its mods as they
   * are, and its `moved` entry has `modsDeferred: true`; its last launched version is not
   * touched, so its next launch shows the plan and asks. Installations that would have
   * enabled mods turned off are held back either way.
   * Returns { versionId, removed, moved, kept }.
   */
  async applyGameUpdate(id, mode = 'keep', { matchMods = 'apply' } = {}) {
    if (mode !== 'keep' && mode !== 'replace') throw new Error(`Unknown update mode: ${mode}`);
    if (matchMods !== 'apply' && matchMods !== 'defer') throw new Error(`Unknown matchMods: ${matchMods}`);
    const vj = await this.installVersion(id);
    const result = { versionId: id, removed: [], moved: [], kept: [] };
    if (mode === 'replace') {
      const plan = await this.replacePlan(id, vj, { download: matchMods === 'apply' });
      const stays = new Set();
      for (const m of plan.move) {
        if (matchMods === 'defer' && !m.match.empty && !m.match.offline) {
          this.profiles.update(m.profileId, { version: id });
          result.moved.push({ ...m, modsDeferred: true });
          continue;
        }
        try {
          await this.applyModMatch(m.match); // before the version changes, so a failure leaves it as it was
        } catch (err) {
          stays.add(m.from);
          result.kept.push({ id: m.from, profiles: [m.name], reason: `the mods of "${m.name}" could not be matched: ${err.message}` });
          continue;
        }
        this.profiles.update(m.profileId, { version: id });
        result.moved.push(m);
      }
      for (const old of plan.remove.filter((v) => !stays.has(v))) {
        try {
          this.uninstallVersion(old);
          result.removed.push(old);
        } catch (err) {
          result.kept.push({ id: old, profiles: [], reason: err.message });
        }
      }
      result.kept.push(...plan.keep);
    }
    if (this.settings.get().skippedGameVersion === id) this.settings.update({ skippedGameVersion: '' });
    return result;
  }

  // ---------- catalog (Browse) ----------

  /** Game version and mod API an installation runs: { versionId, modApi }. */
  async gameContext(profileId) {
    const profile = this.profiles.get(profileId);
    if (!this.versions.cachedManifest() && this.versions.manifestUrl()) await this.versions.refresh();
    const versionId = this.versions.resolveId(profile.version);
    let vj = null;
    if (versionId) { try { vj = this.versions.installedVersionJson(versionId) || await this.versions.versionJson(versionId); } catch { vj = null; } }
    return { versionId, modApi: (vj && vj.modApi) || null };
  }

  /**
   * The catalog, annotated for one installation (when profileId is given): which version
   * would be installed, what is installed, and what can be updated.
   * Mods: `best` fits the installation; `needs` is the game and mod API ranges of that
   * version (of the newest when none fits); `update` is never set for a mod of the
   * installation's pack (it updates with its pack).
   * Modpacks: `best` is the version that fits the selected installation (without one,
   * what a new installation would get); `forNew` is what a new installation would get;
   * each `installedIn` entry has `best`, the version fitting that installation, and
   * `update` when it is newer than the one installed there.
   */
  async browse(profileId = null, { refresh = false } = {}) {
    const cat = await this.catalog.get({ refresh });
    const ctx = profileId ? await this.gameContext(profileId) : null;
    const gameDir = profileId ? this.gameDir(profileId) : null;
    const installed = new Map();
    if (gameDir) for (const m of this.mods.list(gameDir)) if (m.manifest) installed.set(m.manifest.id, m);
    const pack = gameDir ? this.modpacks.installed(gameDir) : null;
    const packMods = new Set(pack ? pack.mods.map((m) => m.id) : []);
    const ranges = (v) => ({ gameVersions: v.gameVersions, modApi: v.modApi });
    const mods = cat.mods.map((e) => {
      const best = ctx ? bestVersion(e, { gameVersion: ctx.versionId, modApi: ctx.modApi }) : e.versions[0];
      const inst = installed.get(e.id);
      return {
        id: e.id, name: e.name, description: e.description, authors: e.authors, license: e.license, homepage: e.homepage, source: e.source,
        latest: e.versions[0].version,
        best: best ? { version: best.version, dependencies: best.dependencies, optionalDependencies: best.optionalDependencies, size: best.size } : null,
        needs: ranges(best || e.versions[0]),
        installed: inst ? { version: inst.manifest.version, enabled: inst.enabled, fromPack: packMods.has(e.id) } : null,
        update: Boolean(inst && best && !packMods.has(e.id) && semver.gt(best.version, inst.manifest.version)),
      };
    });
    const profiles = this.profiles.list();
    const contexts = new Map(ctx ? [[profileId, ctx]] : []); // game context per installation, read once
    const contextOf = async (id) => {
      if (!contexts.has(id)) contexts.set(id, await this.gameContext(id));
      return contexts.get(id);
    };
    const modpacks = [];
    for (const e of cat.modpacks) {
      const installedIn = [];
      for (const p of profiles) {
        const s = this.modpacks.installed(this.profiles.gameDirFor(p));
        if (!s || s.id !== e.id) continue;
        const c = await contextOf(p.id);
        const fit = bestVersion(e, { gameVersion: c.versionId, modApi: c.modApi });
        installedIn.push({ profileId: p.id, name: p.name, version: s.version, best: fit ? fit.version : null,
          update: Boolean(fit && semver.valid(s.version) && semver.gt(fit.version, s.version)) });
      }
      const forNew = await this.bestPackVersion(e);
      const fitHere = ctx ? bestVersion(e, { gameVersion: ctx.versionId, modApi: ctx.modApi }) : null;
      const best = ctx ? (fitHere ? { version: fitHere, game: ctx } : null) : forNew;
      const summary = (b) => (b ? { version: b.version.version, mods: b.version.mods.length, size: b.version.size, gameVersion: b.game.versionId } : null);
      modpacks.push({
        id: e.id, name: e.name, description: e.description, authors: e.authors, license: e.license, homepage: e.homepage, source: e.source,
        latest: e.versions[0].version,
        best: summary(best),
        forNew: summary(forNew),
        needs: ranges(best ? best.version : e.versions[0]),
        installedIn,
      });
    }
    return { sources: cat.sources, fetchedAt: cat.fetchedAt, context: ctx, modpack: pack ? { id: pack.id, name: pack.name, version: pack.version } : null, mods, modpacks };
  }

  /** Newest pack version some available game version can run: { version, game } or null. */
  async bestPackVersion(entry, profileId = null) {
    if (profileId) {
      const ctx = await this.gameContext(profileId);
      const v = bestVersion(entry, { gameVersion: ctx.versionId, modApi: ctx.modApi });
      return v ? { version: v, game: ctx } : null;
    }
    for (const v of entry.versions) {
      if (semver.prerelease(v.version) && entry.versions.some((x) => !semver.prerelease(x.version))) continue;
      const game = await this.compatibleVersion({ gameVersions: v.gameVersions || undefined, modApi: v.modApi || undefined });
      if (game) return { version: v, game };
    }
    return null;
  }

  /**
   * Install a mod from the catalog into an installation, with its required
   * dependencies. Already-installed mods that satisfy a dependency are kept.
   * Returns { installed: [{ id, name, version }], enabled: [ids] }.
   */
  async installCatalogMod(profileId, modId, { want } = {}) {
    await this.catalog.get();
    const ctx = await this.gameContext(profileId);
    if (!ctx.modApi) throw new Error(`Game ${ctx.versionId || '(unknown)'} does not support mods`);
    const gameDir = this.gameDir(profileId);
    const installed = new Map(this.mods.list(gameDir).filter((m) => m.manifest).map((m) => [m.manifest.id, m]));
    const plan = new Map(); // id -> { entry, version }
    const enable = [];
    const visit = (id, range, requiredBy, force) => {
      if (plan.has(id)) {
        if (range && !semver.satisfies(plan.get(id).version.version, range, { includePrerelease: true })) {
          throw new Error(`${requiredBy} needs ${id} ${range}, which conflicts with another mod's needs`);
        }
        return;
      }
      const inst = installed.get(id);
      if (!force && inst && (!range || semver.satisfies(inst.manifest.version, range, { includePrerelease: true }))) {
        if (!inst.enabled) enable.push(inst);
        return;
      }
      const entry = this.catalog.mod(id);
      if (!entry) throw new Error(requiredBy ? `${requiredBy} requires "${id}", which is not in any mod source` : `"${id}" is not in any mod source`);
      const version = bestVersion(entry, { gameVersion: ctx.versionId, modApi: ctx.modApi, want: range || undefined });
      if (!version) {
        throw new Error(`No version of ${entry.name}${range ? ` matching ${range}` : ''} works with game ${ctx.versionId} (mod API ${ctx.modApi})`);
      }
      plan.set(id, { entry, version });
      for (const [dep, r] of Object.entries(version.dependencies)) visit(dep, r, entry.name, false);
    };
    visit(modId, want || null, null, true);
    // Download everything first, so a failed download changes nothing.
    const files = [];
    for (const [id, { entry, version }] of plan) files.push({ id, name: entry.name, version: version.version, file: await this.catalog.download(version, 'mod') });
    for (const f of files) {
      const prev = installed.get(f.id);
      const { file } = this.mods.install(gameDir, f.file);
      if (prev && !prev.enabled) this.mods.setEnabled(gameDir, file, false); // an update keeps a disabled mod disabled
      modMatch.recordOrigin(gameDir, f.id, 'catalog');
    }
    for (const m of enable) this.mods.setEnabled(gameDir, m.file, true);
    return { installed: files.map(({ id, name, version }) => ({ id, name, version })), enabled: enable.map((m) => m.manifest.id) };
  }

  /** Update mods that have newer compatible catalog versions (all, or the given ids). Pack mods update with their pack. */
  async updateCatalogMods(profileId, ids = null) {
    const b = await this.browse(profileId);
    const todo = b.mods.filter((m) => m.update && !m.installed.fromPack && (!ids || ids.includes(m.id)));
    const updated = [];
    for (const m of todo) updated.push(...(await this.installCatalogMod(profileId, m.id)).installed);
    return { updated };
  }

  /**
   * Install a modpack from the catalog: into an installation (an update when it
   * already has the pack) or, without profileId, as a new installation.
   */
  async installCatalogModpack(packId, { profileId = null } = {}) {
    await this.catalog.get();
    const entry = this.catalog.modpack(packId);
    if (!entry) throw new Error(`"${packId}" is not in any modpack source`);
    const best = await this.bestPackVersion(entry, profileId);
    if (!best) {
      const err = new Error(profileId
        ? `No version of ${entry.name} works with this installation's game version`
        : `No available game version can run ${entry.name}. Check your version source in Settings.`);
      err.code = 'NO_COMPATIBLE_VERSION';
      throw err;
    }
    const file = await this.catalog.download(best.version, 'modpack');
    return this.installModpack(file, { profileId });
  }

  /**
   * Launch an installation. Installs the version first if needed.
   * options.safeMode: start without mods. options.ignoreModErrors: launch even with mod errors
   * (leaving out mods with errors and every mod that needs a left-out mod).
   *
   * When the resolved game version differs from the one the installation last launched
   * (or it has mods and never launched), its mods are matched first: a plan that changes
   * something rejects with err.code 'MOD_MATCH' and err.plan, unless options.matchMods is
   * 'apply' (carry it out, then launch). The version
   * is recorded as launched only once the game process has started. If the catalog cannot
   * be reached the launch goes on to the usual mod checks, and is asked again next time.
   * options.shownLines: with 'apply', the lines (describeModMatch) the player agreed to; the
   * plan is made again here, and if its lines differ it rejects with 'MOD_MATCH' again.
   * With the modUpdates setting 'auto' and the version unchanged, newer mod versions that are
   * safe to take are taken first (result.modsUpdated: their lines); one that needs care
   * (see modMatch.updateOffer) rejects with err.code 'MOD_UPDATE' and err.offer, unless
   * options.modUpdates is 'asked' (the player was shown it).
   */
  /**
   * Everything a launch does before the game starts: the version resolved and installed, mods
   * matched to it, the mods manifest written, the runtime present. Starts nothing. The Server app
   * runs a server from what this returns. Rejects as launch does ('MOD_MATCH', 'MOD_UPDATE',
   * 'MOD_ERRORS').
   */
  async prepare(profileId, { safeMode = false, ignoreModErrors = false, matchMods, shownLines = null, modUpdates } = {}) {
    if (matchMods !== undefined && matchMods !== 'apply') throw new Error(`Unknown matchMods: ${matchMods}`);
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
    if (this.updatingMods.has(gameDir)) throw new Error('This installation\'s mods are being updated. Try again in a moment.');

    // Match mods to a game version not launched before. Skipped in safe mode and while the
    // installation's mods are switched off (nothing is recorded then, so it is asked later).
    let recordVersion = false;
    let modsUpdated = null;
    let modsUpdateError = null;
    // An installation kept for a server holds exactly the server's mods (playServer): never matched.
    if (!safeMode && profile.modsEnabled && !profile.hidden) {
      const last = modMatch.readModState(gameDir).lastLaunchedVersion;
      const changed = last === null ? this.mods.list(gameDir).length > 0 : last !== versionId;
      recordVersion = true;
      if (changed) {
        // The catalog as last fetched (fetched again when over 10 minutes old), so an
        // unreachable catalog costs at most one try every 10 minutes, not every launch.
        const plan = await this.matchPlanFor(profile, versionId, versionJson, { refresh: false });
        if (plan.offline) {
          recordVersion = false;
        } else if (!plan.empty) {
          const lines = modMatch.describeModMatch(plan);
          const agreed = matchMods === 'apply' && (!shownLines || JSON.stringify(lines) === JSON.stringify(shownLines));
          if (!agreed) {
            const err = new Error(`Mods need to change for game ${versionId}:\n${lines.map((l) => `- ${l}`).join('\n')}`);
            err.code = 'MOD_MATCH';
            err.plan = plan;
            throw err;
          }
          await this.applyModMatch(plan);
        }
      } else if (settings.modUpdates === 'auto' && modUpdates !== 'asked' && !this.runningGameDirs().has(gameDir)) {
        // Same version as last time: with automatic mod updates, take newer versions that are
        // safe to take without asking. One that needs care rejects with 'MOD_UPDATE' and
        // err.offer, so the window can ask, then launch again with modUpdates 'asked'.
        // Anything that goes wrong here never stops the launch.
        let offer = null;
        try {
          offer = await this.updateOfferFor(profile, gameDir, versionId);
          if (offer && !offer.risky && !offer.anySkipped) {
            await this.applyModMatch(offer.plan);
            modMatch.clearSkippedUpdates(gameDir, Object.keys(offer.versions));
            modsUpdated = offer.lines;
          }
        } catch (err) {
          offer = null;
          modsUpdateError = err.message;
        }
        if (offer && offer.risky && !offer.skipped) {
          const err = new Error(`Mod updates for "${profile.name}" need your OK:\n${offer.lines.map((l) => `- ${l}`).join('\n')}`);
          err.code = 'MOD_UPDATE';
          const { plan: _plan, ...forWindow } = offer;
          err.offer = forWindow;
          throw err;
        }
      }
    }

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
      // When ignoring errors, leave out mods with errors and every mod that needs a left-out mod.
      const bad = new Set(errors.map((e) => e.modId));
      for (let grew = true; grew;) {
        grew = false;
        for (const m of order) {
          if (bad.has(m.manifest.id)) continue;
          if (Object.keys(m.manifest.dependencies || {}).some((dep) => bad.has(dep))) { bad.add(m.manifest.id); grew = true; }
        }
      }
      const loadable = order.filter((m) => !bad.has(m.manifest.id));
      modsManifest = this.mods.writeLaunchManifest(gameDir, loadable, { gameVersion: versionId, modApi: versionJson.modApi });
    }

    const local = versionJson.localInstall;
    let runtimeDir = null;
    if (local && local.mode === 'runtime') {
      await this.installer.ensureRuntimeFor(versionJson, { onProgress: (p) => this.emit('progress', { versionId, ...p }) });
      runtimeDir = this.paths.runtimeDir(local.runtime);
    }
    return { profile, settings, versionId, versionJson, versionDir, gameDir, runtimeDir, modsManifest, recordVersion, modsUpdated, modsUpdateError };
  }

  /** Record that `versionId` was started in `gameDir` (mods are matched again when it changes). Returns whether it was written. */
  recordLaunched(gameDir, versionId) {
    return modMatch.updateModState(gameDir, (st) => { st.lastLaunchedVersion = versionId; });
  }

  async launch(profileId, { safeMode = false, server = null, ...options } = {}) {
    const { profile, settings, versionId, versionJson, versionDir, gameDir, runtimeDir, modsManifest, recordVersion, modsUpdated, modsUpdateError } = await this.prepare(profileId, { safeMode, ...options });
    const plan = buildLaunchPlan({ versionJson, versionDir, runtimeDir, profile, gameDir, settings, modsManifest, safeMode, launcherVersion: this.launcherVersion, launcherDir: this.paths.home, server });
    const runId = this.nextRunId++;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logFile = path.join(this.paths.logs, `${stamp}-${profile.id}.log`);
    const detached = settings.afterLaunch === 'close';
    const child = startGame(plan, {
      logFile,
      detached,
      onOutput: (stream, text) => this.emit('log', { runId, stream, text }),
    });
    if (recordVersion) {
      child.once('spawn', () => {
        if (!this.recordLaunched(gameDir, versionId)) {
          this.emit('log', { runId, stream: 'launcher', text: `Could not record the launched version in ${modMatch.MOD_STATE_FILE(gameDir)}\n` });
        }
      });
    }
    this.running.set(runId, { child, profileId, versionId, startedAt: Date.now(), logFile });
    this.profiles.touch(profileId);
    if (modsUpdated) this.emit('log', { runId, stream: 'launcher', text: `Updated mods:\n${modsUpdated.map((l) => `  ${l}`).join('\n')}\n` });
    if (modsUpdateError) this.emit('log', { runId, stream: 'launcher', text: `Could not update mods: ${modsUpdateError}\n` });
    this.emit('log', { runId, stream: 'launcher', text: `Starting ${versionId} for "${profile.name}"\n> ${plan.command} ${plan.args.map((a) => (a.startsWith('--server-invite=') ? '--server-invite=(hidden)' : a)).join(' ')}\n` });
    this.emit('game', { runId, profileId, versionId, state: 'running' });
    const finish = (code, errMsg) => {
      if (!this.running.has(runId)) return;
      this.running.delete(runId);
      if (errMsg) this.emit('log', { runId, stream: 'launcher', text: `Failed to start: ${errMsg}\n` });
      this.emit('log', { runId, stream: 'launcher', text: `Game exited with code ${code}\n` });
      this.emit('game', { runId, profileId, versionId, state: 'exited', code });
      // A game that wants to be started again in a server's setup left a request on its way out.
      let request = null;
      try { request = this.servers.takeJoinRequest(); } catch { request = null; }
      if (request) this.emit('joinRequest', request);
    };
    child.on('error', (err) => finish(-1, err.message));
    child.on('exit', (code) => finish(code));
    return { runId, versionId, logFile, plan, detached, modsUpdated };
  }

  // ---------- Servers ----------
  /** The known servers for the window, latest first: no invite text, and whether its installation exists. */
  serverList() {
    return this.servers.list().map((s) => ({
      fingerprint: s.fingerprint, name: s.name, address: s.address, last: s.last || null, added: s.added || null,
      hasInvite: Boolean(s.invite), installed: Boolean(this.profiles.forServer(s.fingerprint)), profileId: s.profileId || null,
    }));
  }

  /** Forget a server, and delete the installation kept for it (its game version stays installed). */
  removeServer(fingerprint) {
    const profile = this.profiles.forServer(fingerprint);
    if (profile) {
      if (this.runningGames().some((g) => g.profileId === profile.id)) throw new Error('The game is running on this server. Close it first.');
      const dir = this.profiles.gameDirFor(profile);
      this.profiles.remove(profile.id);
      if (!profile.gameDir && dir.startsWith(this.paths.instances)) fs.rmSync(dir, { recursive: true, force: true });
    }
    this.servers.remove(fingerprint);
  }

  /**
   * What playing on a known server takes, asked from the server itself:
   * { server, about, address, versionId, fileMods: [{ id, name, version }], needsConsent, plan }.
   * fileMods are mods no Blockhaven catalog has as that file (the host added them from a file).
   */
  async serverPlan(fingerprint) {
    const server = this.servers.get(fingerprint);
    if (!server) throw new Error('That server is not in the list any more.');
    const addresses = [...new Set([server.address, ...(Array.isArray(server.addresses) ? server.addresses : [])].filter((a) => typeof a === 'string' && a))];
    const { about, address } = await fetchAbout({ addresses, fingerprint, name: server.name });
    if (!this.versions.cachedManifest() && this.versions.manifestUrl()) await this.versions.refresh();
    let manifest = this.versions.cachedManifest();
    const has = () => Boolean(manifest && manifest.versions.some((v) => v.id === about.version)) || this.installer.isInstalled(about.version);
    if (!has()) { try { manifest = (await this.versions.refresh()).manifest; } catch { /* offline: as cached */ } }
    if (!has()) throw new Error(`This server runs Blockhaven ${about.version}, which this launcher cannot get.`);
    let catalogOk = true;
    try { await this.catalog.get(); } catch { catalogOk = false; }
    const inCatalog = (id, version, sha) => {
      if (!catalogOk || !sha) return null;
      const entry = this.catalog.mod(id);
      return (entry && entry.versions.find((v) => v.version === version && v.sha256 === sha)) || null;
    };
    const profile = this.profiles.forServer(fingerprint);
    const installed = profile ? await serverMods.installedWithHashes(this.mods, this.profiles.gameDirFor(profile)) : [];
    const plan = serverMods.planServerMods({ about, installed, inCatalog, allowed: new Set(Array.isArray(server.allowedMods) ? server.allowedMods : []) });
    return { server, about, address, versionId: about.version, fileMods: plan.fileMods.map(({ id, name, version }) => ({ id, name, version })), needsConsent: plan.needsConsent, plan };
  }

  /**
   * Ready the installation kept for a server: its game version and exactly its mods. Rejects with
   * code 'SERVER_MODS' (err.fileMods, err.serverName) when the host's own mod files need the
   * player's yes first; call again with allowFileMods: [the sha256 of each file shown]. Nothing changes until every file is here
   * and is the file the server said. Returns { profile, about, address, server }.
   */
  prepareServer(fingerprint, opts = {}) {
    return this._oneAtATime(`prepare:${fingerprint}`, () => this._prepareServer(fingerprint, opts));
  }

  /** One run of `fn` per key at a time: a second call while it runs gets the first one's result. */
  _oneAtATime(key, fn) {
    this._inFlight = this._inFlight || new Map();
    if (this._inFlight.has(key)) return this._inFlight.get(key);
    const p = (async () => fn())().finally(() => this._inFlight.delete(key));
    this._inFlight.set(key, p);
    return p;
  }

  async _prepareServer(fingerprint, { allowFileMods = [] } = {}) {
    const { server, about, address, plan } = await this.serverPlan(fingerprint);
    // A yes is for the files that were shown, by their hashes: one the server lists only now is asked about.
    const said = new Set(Array.isArray(allowFileMods) ? allowFileMods : []);
    const ask = plan.unallowed.filter((m) => !said.has(m.sha256));
    if (plan.unsendable.length) {
      const m = plan.unsendable[0];
      throw new Error(`${m.name} ${m.version} is on the server as a folder, not a mod file, so it cannot be sent to you. Ask the host to add it as a .bhmod file.`);
    }
    if (ask.length) {
      const err = new Error(`These mods are not from the Blockhaven catalog and come from ${server.name}. Only allow them if you trust the host.\n${ask.map((m) => `- ${m.name} ${m.version}`).join('\n')}`);
      err.code = 'SERVER_MODS';
      err.fileMods = ask.map(({ id, name, version, sha256 }) => ({ id, name, version, sha256 }));
      err.serverName = server.name;
      throw err;
    }
    // Every file first, checked, in a folder of its own.
    const staging = path.join(this.paths.downloads, 'servers', fingerprint);
    fs.rmSync(staging, { recursive: true, force: true });
    const files = [];
    try {
      for (const m of plan.fetch) {
        const file = m.catalog
          ? await this.catalog.download(m.catalog, 'mod')
          : await serverMods.fetchFromServer(address, m, path.join(staging, `${m.id}-${m.sha256.slice(0, 12)}.bhmod`));
        let manifest;
        try { manifest = readManifestFrom(file); } catch { manifest = null; }
        if (!manifest || manifest.id !== m.id || manifest.version !== m.version) throw new Error(`${m.name} from the server is not the mod it said it was. Nothing was changed.`);
        files.push(file);
      }
      const profile = this.profiles.forServer(fingerprint)
        || this.profiles.create({ name: `Server: ${server.name}`.slice(0, 48), version: about.version, hidden: true, server: fingerprint, modsEnabled: true });
      if (profile.version !== about.version) this.profiles.update(profile.id, { version: about.version });
      const gameDir = this.profiles.gameDirFor(profile);
      for (const m of plan.remove) this.mods.remove(gameDir, m.file, m.enabled);
      for (const m of plan.enable) this.mods.setEnabled(gameDir, m.file, true);
      for (const file of files) this.mods.install(gameDir, file);
      const allowed = new Set([...(Array.isArray(server.allowedMods) ? server.allowedMods : []), ...plan.fileMods.map((m) => m.sha256)]);
      const entry = this.servers.update(fingerprint, { profileId: profile.id, address, allowedMods: [...allowed].slice(-200) });
      return { profile: this.profiles.get(profile.id), about, address, server: entry };
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  /** Play on a known server: ready its installation, then start the game straight into it. */
  playServer(fingerprint, opts = {}) {
    return this._oneAtATime(`play:${fingerprint}`, () => this._playServer(fingerprint, opts));
  }

  async _playServer(fingerprint, { allowFileMods = [] } = {}) {
    const { profile, address, server, about } = await this.prepareServer(fingerprint, { allowFileMods });
    const r = await this.launch(profile.id, { server: { address, fingerprint, invite: server.invite || null } });
    return { runId: r.runId, versionId: r.versionId, logFile: r.logFile, profileId: profile.id, serverName: server.name, mods: about.mods.length };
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
