#!/usr/bin/env node
'use strict';
// Package a game build folder as a launcher-installable version and add it to a
// version repository (a folder you can host on any static web server).
//
//   node tools/pack-version.js --src build/ --repo site/ --id 0.1.0 --type release \
//        --mod-api 1.0.0 --exe "Blockhaven.exe" [--platform win32-x64] [--changelog "..."]
//
// Or reuse a zip that is already built (e.g. the game's `npm run build:linux` output):
//   node tools/pack-version.js --zip Blockhaven-linux-x64.zip --repo site/ --id 2.1.0 \
//        --platform linux-x64 --exe Blockhaven-linux-x64/blockhaven --mod-api 1.0.0
//
// Produces:
//   <repo>/version_manifest.json         (created or updated)
//   <repo>/versions/<id>.json
//   <repo>/packages/<id>-<platform>.zip
// Run it once per platform for the same --id to add more platform packages.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

function packVersion({ src, zip: zipFile, repo, id, type = 'release', platform = 'any', modApi = null, executable, script, args, changelog = '', releaseTime, minLauncherVersion }) {
  if (!/^[A-Za-z0-9._+-]{1,64}$/.test(id)) throw new Error(`Invalid version id: ${id}`);
  if (!['release', 'snapshot', 'beta', 'alpha'].includes(type)) throw new Error(`Invalid type: ${type}`);
  if (!executable) throw new Error('--exe is required');
  let buf;
  if (zipFile) buf = fs.readFileSync(zipFile);
  else {
    const zip = new AdmZip();
    zip.addLocalFolder(src);
    buf = zip.toBuffer();
  }
  const pkgName = `${id}-${platform}.zip`;
  fs.mkdirSync(path.join(repo, 'packages'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'packages', pkgName), buf);

  const versionFile = path.join(repo, 'versions', `${id}.json`);
  const existing = readJson(versionFile, null);
  const version = existing || { schemaVersion: 1, id, type, releaseTime: releaseTime || new Date().toISOString(), packages: {} };
  Object.assign(version, { type, changelog: changelog || version.changelog || '', modApi: modApi || version.modApi || null });
  if (minLauncherVersion) version.minLauncherVersion = minLauncherVersion;
  version.packages[platform] = { url: `../packages/${pkgName}`, sha256: sha256(buf), size: buf.length };
  const exe = existing && existing.launch && typeof existing.launch.executable === 'object' ? existing.launch.executable : {};
  version.launch = { ...(existing && existing.launch), executable: platform === 'any' ? executable : { ...exe, [platform]: executable } };
  if (script) version.launch.script = script;
  if (args) version.launch.arguments = args;
  writeJson(versionFile, version);

  const manifestFile = path.join(repo, 'version_manifest.json');
  const manifest = readJson(manifestFile, { schemaVersion: 1, latest: {}, versions: [] });
  manifest.versions = manifest.versions.filter((v) => v.id !== id);
  manifest.versions.push({ id, type, releaseTime: version.releaseTime, url: `versions/${id}.json` });
  manifest.versions.sort((a, b) => Date.parse(b.releaseTime) - Date.parse(a.releaseTime));
  for (const t of ['release', 'snapshot']) {
    const newest = manifest.versions.find((v) => v.type === t);
    if (newest) manifest.latest[t] = newest.id;
  }
  // "Latest snapshot" should never be older than the latest release.
  const rel = manifest.versions.find((v) => v.type === 'release');
  const snap = manifest.versions.find((v) => v.type === 'snapshot');
  if (rel && (!snap || Date.parse(rel.releaseTime) > Date.parse(snap.releaseTime))) manifest.latest.snapshot = rel.id;
  writeJson(manifestFile, manifest);
  return { versionFile, manifestFile };
}

function parseCli(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--')) throw new Error(`Unexpected argument: ${argv[i]}`);
    o[argv[i].slice(2)] = argv[i + 1];
  }
  return o;
}

if (require.main === module) {
  try {
    const o = parseCli(process.argv.slice(2));
    if (!(o.src || o.zip) || !o.repo || !o.id) throw new Error('Usage: pack-version (--src <dir> | --zip <file>) --repo <dir> --id <id> --exe <path> [--type release] [--platform any] [--mod-api 1.0.0] [--changelog text] [--min-launcher 0.1.0]');
    const r = packVersion({ src: o.src, zip: o.zip, repo: o.repo, id: o.id, type: o.type, platform: o.platform, modApi: o['mod-api'], executable: o.exe, changelog: o.changelog, minLauncherVersion: o['min-launcher'] });
    console.log(`Wrote ${r.versionFile}\nUpdated ${r.manifestFile}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { packVersion };
