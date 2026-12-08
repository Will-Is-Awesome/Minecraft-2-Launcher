'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');

function tmpDir(prefix = 'bh-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMod(dir, manifest, { asFolder = false, fileName } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const full = { schemaVersion: 1, name: manifest.id, version: '1.0.0', ...manifest };
  if (asFolder) {
    const p = path.join(dir, fileName || full.id);
    fs.mkdirSync(path.join(p, 'data'), { recursive: true });
    fs.writeFileSync(path.join(p, 'blockhaven.mod.json'), JSON.stringify(full));
    return p;
  }
  const zip = new AdmZip();
  zip.addFile('blockhaven.mod.json', Buffer.from(JSON.stringify(full)));
  const p = path.join(dir, fileName || `${full.id}-${full.version}.bhmod`);
  zip.writeZip(p);
  return p;
}

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// A content repository on disk (index.json plus files), like catalog.test.js, with packs.
// mods: [{ id, name, version, gameVersions, modApi, dependencies }]
// packs: [{ id, name, version, gameVersions, modApi, mods: [mod specs] }]
function writeRepo({ mods = [], packs = [] } = {}) {
  const repo = tmpDir('bh-content-');
  const index = { schemaVersion: 1, name: 'Test repo', mods: [], modpacks: [] };
  const entries = new Map();
  const files = {};
  const add = (list, spec, file, extra) => {
    const data = fs.readFileSync(file);
    const key = `${list}:${spec.id}`;
    if (!entries.has(key)) { entries.set(key, { id: spec.id, name: spec.name || spec.id, versions: [] }); index[list].push(entries.get(key)); }
    entries.get(key).versions.push({ version: spec.version, gameVersions: spec.gameVersions, modApi: spec.modApi, ...extra,
      url: path.relative(repo, file).split(path.sep).join('/'), sha256: sha256(data), size: data.length });
  };
  for (const m of mods) {
    const file = writeMod(path.join(repo, 'mods', m.id), m);
    files[`${m.id}@${m.version}`] = file;
    add('mods', m, file, { dependencies: m.dependencies || {} });
  }
  for (const p of packs) {
    const zip = new AdmZip();
    zip.addFile('modpack.json', Buffer.from(JSON.stringify({ schemaVersion: 1, id: p.id, name: p.name || p.id, version: p.version,
      gameVersions: p.gameVersions, modApi: p.modApi, mods: p.mods.map((m) => ({ id: m.id, version: m.version })) })));
    for (const m of p.mods) zip.addFile(`mods/${m.id}-${m.version}.bhmod`, fs.readFileSync(writeMod(tmpDir('bh-packmod-'), m)));
    const file = path.join(repo, 'packs', `${p.id}-${p.version}.zip`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    zip.writeZip(file);
    files[`pack:${p.id}@${p.version}`] = file;
    add('modpacks', p, file, { mods: p.mods.map((m) => ({ id: m.id, version: m.version })) });
  }
  fs.writeFileSync(path.join(repo, 'index.json'), JSON.stringify(index));
  return { index: path.join(repo, 'index.json'), files };
}

module.exports = { tmpDir, writeMod, writeRepo, sha256 };
