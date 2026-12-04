'use strict';
// The catalog: mods and modpacks listed by content repositories (index.json files
// served over HTTPS or read from disk). See docs/content-sources.md.
//
// Each source is fetched and cached; when a source can't be reached, its cached
// copy is used and the source is reported as offline. If two sources list the
// same id, the first source in the settings wins.
const path = require('path');
const crypto = require('crypto');
const semver = require('semver');
const { fetchJson, resolveRef, downloadFile } = require('./download');
const { readJson, writeJson } = require('./store');

const ID_RE = /^[a-z][a-z0-9_]{1,63}$/;
const SHA_RE = /^[a-f0-9]{64}$/i;
const SEMVER_OPTS = { includePrerelease: true };

const str = (v, max = 500) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const range = (v) => (typeof v === 'string' && semver.validRange(v) ? v : undefined);
const depMap = (o) => {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return {};
  const out = {};
  for (const [k, v] of Object.entries(o)) if (ID_RE.test(k) && range(v)) out[k] = v;
  return out;
};

/**
 * Check an index.json and normalise it. Bad entries and versions are dropped
 * with a warning instead of failing the whole source.
 * Returns { name, description, homepage, mods, modpacks, warnings }.
 */
function normalizeIndex(idx, sourceUrl) {
  if (!idx || typeof idx !== 'object' || Array.isArray(idx)) throw new Error('index.json is not an object');
  if (idx.schemaVersion !== 1) throw new Error(`Unsupported index schemaVersion: ${JSON.stringify(idx.schemaVersion)}`);
  const warnings = [];
  const out = { name: str(idx.name, 80) || sourceUrl, description: str(idx.description) || '', homepage: str(idx.homepage, 300) || null, mods: [], modpacks: [], warnings };
  for (const kind of ['mods', 'modpacks']) {
    if (idx[kind] === undefined) continue;
    if (!Array.isArray(idx[kind])) { warnings.push(`${kind} is not a list`); continue; }
    for (const e of idx[kind]) {
      if (!e || !ID_RE.test(e.id) || !Array.isArray(e.versions)) { warnings.push(`Skipped a ${kind} entry with a bad id or no versions`); continue; }
      const versions = [];
      for (const v of e.versions) {
        if (!v || !semver.valid(v.version) || typeof v.url !== 'string' || !SHA_RE.test(v.sha256 || '')) {
          warnings.push(`${e.id}: skipped a version without a valid version, url and sha256`);
          continue;
        }
        let url;
        try { url = resolveRef(sourceUrl, v.url); } catch { warnings.push(`${e.id} ${v.version}: bad url`); continue; }
        // A source on the web may only point at the web, never at files on this computer.
        if (/^https?:\/\//i.test(sourceUrl) && !/^https?:\/\//i.test(url)) { warnings.push(`${e.id} ${v.version}: url must be http(s)`); continue; }
        const base = {
          version: v.version, url, sha256: v.sha256.toLowerCase(), size: Number.isFinite(v.size) ? v.size : null,
          gameVersions: range(v.gameVersions) || null, modApi: range(v.modApi) || null,
        };
        if (kind === 'mods') {
          Object.assign(base, { dependencies: depMap(v.dependencies), optionalDependencies: depMap(v.optionalDependencies), incompatibilities: depMap(v.incompatibilities) });
        } else {
          base.mods = Array.isArray(v.mods) ? v.mods.filter((m) => m && ID_RE.test(m.id)).map((m) => ({ id: m.id, version: range(m.version) || '*' })) : [];
        }
        versions.push(base);
      }
      if (!versions.length) continue;
      versions.sort((a, b) => semver.rcompare(a.version, b.version));
      out[kind].push({
        id: e.id, name: str(e.name, 80) || e.id, description: str(e.description, 1000) || '',
        authors: Array.isArray(e.authors) ? e.authors.filter((a) => typeof a === 'string').map((a) => a.slice(0, 80)) : [],
        license: str(e.license, 40) || null, homepage: str(e.homepage, 300) || null, versions,
      });
    }
  }
  return out;
}

/**
 * Newest version of an entry that runs on a game version / mod API and fits an
 * optional extra range. Prereleases only when nothing else fits `want`.
 */
function bestVersion(entry, { gameVersion, modApi, want } = {}) {
  const gv = gameVersion && (semver.valid(gameVersion) || (semver.coerce(gameVersion) || {}).version);
  const fits = (v) =>
    (!v.gameVersions || !gv || semver.satisfies(gv, v.gameVersions, SEMVER_OPTS)) &&
    (!v.modApi || !modApi || semver.satisfies(modApi, v.modApi, SEMVER_OPTS)) &&
    (!want || semver.satisfies(v.version, want, SEMVER_OPTS));
  return entry.versions.find((v) => !semver.prerelease(v.version) && fits(v)) || entry.versions.find(fits) || null;
}

class Catalog {
  constructor(paths, settings) {
    this.paths = paths;
    this.settings = settings;
    this.last = null;
  }

  sources() {
    return this.settings.get().contentSources;
  }

  cacheFile(url) {
    return path.join(this.paths.cache, 'catalog', `${crypto.createHash('sha1').update(url).digest('hex').slice(0, 16)}.json`);
  }

  /** Fetch every source (falling back to cached copies). Returns the merged catalog. */
  async refresh() {
    const sources = [];
    const mods = new Map();
    const modpacks = new Map();
    const results = await Promise.all(this.sources().map(async (url) => {
      try {
        const index = normalizeIndex(await fetchJson(url, { timeoutMs: 15000 }), url);
        writeJson(this.cacheFile(url), { url, fetchedAt: new Date().toISOString(), index });
        return { url, index, offline: false, error: null };
      } catch (err) {
        const cached = readJson(this.cacheFile(url), null);
        return { url, index: cached ? cached.index : null, offline: true, error: err.message, fetchedAt: cached && cached.fetchedAt };
      }
    }));
    for (const r of results) {
      const src = { url: r.url, name: r.index ? r.index.name : r.url, homepage: r.index ? r.index.homepage : null, ok: !r.error, offline: r.offline && Boolean(r.index), error: r.error,
        warnings: r.index ? r.index.warnings : [], mods: r.index ? r.index.mods.length : 0, modpacks: r.index ? r.index.modpacks.length : 0 };
      sources.push(src);
      if (!r.index) continue;
      for (const m of r.index.mods) if (!mods.has(m.id)) mods.set(m.id, { ...m, source: { url: r.url, name: src.name } });
      for (const p of r.index.modpacks) if (!modpacks.has(p.id)) modpacks.set(p.id, { ...p, source: { url: r.url, name: src.name } });
    }
    this.last = { sources, mods: [...mods.values()], modpacks: [...modpacks.values()], fetchedAt: new Date().toISOString() };
    return this.last;
  }

  /** The catalog from the last refresh, refreshing first if there is none or it is older than maxAgeMs. */
  async get({ refresh = false, maxAgeMs = 10 * 60 * 1000 } = {}) {
    if (refresh || !this.last || Date.now() - Date.parse(this.last.fetchedAt) > maxAgeMs) return this.refresh();
    return this.last;
  }

  mod(id) { return this.last && this.last.mods.find((m) => m.id === id); }
  modpack(id) { return this.last && this.last.modpacks.find((p) => p.id === id); }

  /** Download a catalog version (verified by sha256) and return the local file. */
  async download(version, kind) {
    if (!SHA_RE.test(version.sha256 || '')) throw new Error('Refusing a download without a sha256 checksum');
    const ext = kind === 'modpack' ? '.zip' : '.bhmod';
    const dest = path.join(this.paths.downloads, 'catalog', `${version.sha256}${ext}`);
    return downloadFile(version.url, dest, { sha256: version.sha256, size: version.size || undefined });
  }
}

module.exports = { Catalog, normalizeIndex, bestVersion };
