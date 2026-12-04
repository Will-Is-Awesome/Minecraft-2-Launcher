'use strict';
// The version manifest: the list of game versions the launcher can install.
// See docs/version-format.md for the format.
const fs = require('fs');
const path = require('path');
const semver = require('semver');
const { fetchJson, resolveRef } = require('./download');
const { readJson, writeJson } = require('./store');
const { safeSegment } = require('./paths');

const VERSION_TYPES = ['release', 'snapshot', 'beta', 'alpha'];

function validateManifest(m) {
  if (!m || typeof m !== 'object') throw new Error('Version manifest is not an object');
  if (m.schemaVersion !== 1) throw new Error(`Unsupported version manifest schemaVersion: ${m.schemaVersion}`);
  if (!Array.isArray(m.versions)) throw new Error('Version manifest has no "versions" array');
  for (const v of m.versions) {
    safeSegment(v.id);
    if (!VERSION_TYPES.includes(v.type)) throw new Error(`Version ${v.id} has unknown type "${v.type}"`);
    if (typeof v.url !== 'string') throw new Error(`Version ${v.id} has no url`);
  }
  return m;
}

// A version source on the web may only point at the web, never at files on this computer.
function checkRemoteRef(sourceUrl, ref, what) {
  if (/^https?:\/\//i.test(sourceUrl) && !/^https?:\/\//i.test(ref)) throw new Error(`${what} must be an http(s) link: ${ref}`);
  return ref;
}

function validateVersionJson(v, expectedId) {
  if (!v || typeof v !== 'object') throw new Error('Version file is not an object');
  if (v.schemaVersion !== 1) throw new Error(`Unsupported version schemaVersion: ${v.schemaVersion}`);
  if (expectedId && v.id !== expectedId) throw new Error(`Version file id "${v.id}" does not match "${expectedId}"`);
  if (!v.packages || typeof v.packages !== 'object') throw new Error(`Version ${v.id} has no packages`);
  if (!v.launch || !v.launch.executable) throw new Error(`Version ${v.id} has no launch.executable`);
  return v;
}

class Versions {
  constructor(paths, settings) {
    this.paths = paths;
    this.settings = settings;
  }

  manifestUrl() {
    return this.settings.get().manifestUrl.trim();
  }

  // Fetch the manifest; fall back to the cached copy when offline.
  async refresh() {
    const url = this.manifestUrl();
    if (!url) {
      return { manifest: { schemaVersion: 1, latest: {}, versions: [] }, offline: false, error: 'No version source is set. Set one in Settings.' };
    }
    try {
      const manifest = validateManifest(await fetchJson(url));
      writeJson(this.paths.manifestCache, { url, fetchedAt: new Date().toISOString(), manifest });
      return { manifest, offline: false };
    } catch (err) {
      const cached = readJson(this.paths.manifestCache, null);
      // A 404 means the source is reachable but has no version list (nothing published yet, or a wrong address).
      const message = /^HTTP 404 /.test(err.message) ? `The version source has no version list yet (${err.message})` : err.message;
      if (cached && cached.url === url) return { manifest: cached.manifest, offline: true, error: message };
      return { manifest: { schemaVersion: 1, latest: {}, versions: [] }, offline: !/^HTTP 404 /.test(err.message), error: message };
    }
  }

  cachedManifest() {
    const cached = readJson(this.paths.manifestCache, null);
    return cached && cached.url === this.manifestUrl() ? cached.manifest : null;
  }

  // Ids of versions present in <home>/versions with a completed install.
  installedIds() {
    if (!fs.existsSync(this.paths.versions)) return [];
    return fs.readdirSync(this.paths.versions).filter((id) => fs.existsSync(path.join(this.paths.versions, id, '.installed')));
  }

  installedVersionJson(id) {
    return readJson(path.join(this.paths.versionDir(id), 'version.json'), null);
  }

  // Map "latest-release"/"latest-snapshot" to a concrete id.
  resolveId(selector, manifest = this.cachedManifest()) {
    if (selector !== 'latest-release' && selector !== 'latest-snapshot') return selector;
    const type = selector === 'latest-release' ? 'release' : 'snapshot';
    if (manifest && manifest.latest && manifest.latest[type]) return manifest.latest[type];
    // Offline and no cache: pick the newest installed version of that type.
    const installed = this.installedIds()
      .map((id) => this.installedVersionJson(id))
      .filter((v) => v && (v.type === type || (type === 'snapshot' && v.type === 'release')))
      .sort(compareVersions)
      .reverse();
    return installed.length ? installed[0].id : null;
  }

  // Fetch (and cache) the version file for `id`.
  async versionJson(id, manifest) {
    safeSegment(id);
    const installed = this.installedVersionJson(id);
    manifest = manifest || this.cachedManifest() || (await this.refresh()).manifest;
    const entry = manifest.versions.find((v) => v.id === id);
    if (!entry) {
      if (installed) return installed;
      throw new Error(`Unknown version: ${id}`);
    }
    const cacheFile = path.join(this.paths.versionJsonCache, `${id}.json`);
    try {
      const ref = checkRemoteRef(this.manifestUrl(), resolveRef(this.manifestUrl(), entry.url), `Version ${id}'s file`);
      const json = validateVersionJson(await fetchJson(ref), id);
      json._source = ref;
      writeJson(cacheFile, json);
      return json;
    } catch (err) {
      const cached = readJson(cacheFile, null) || installed;
      if (cached) return cached;
      throw err;
    }
  }
}

// Order by releaseTime, then semver when both ids are valid semver.
function compareVersions(a, b) {
  const ta = Date.parse(a.releaseTime || 0) || 0;
  const tb = Date.parse(b.releaseTime || 0) || 0;
  if (ta !== tb) return ta - tb;
  if (semver.valid(a.id) && semver.valid(b.id)) return semver.compare(a.id, b.id);
  return a.id.localeCompare(b.id);
}

module.exports = { Versions, validateManifest, validateVersionJson, compareVersions, checkRemoteRef, VERSION_TYPES };
