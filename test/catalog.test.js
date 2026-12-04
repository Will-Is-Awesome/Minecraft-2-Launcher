'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const { normalizeIndex, bestVersion } = require('../src/core/catalog');
const { Launcher } = require('../src/core/launcher');
const { build } = require('../tools/build-dev-repo');
const { tmpDir, writeMod } = require('./helpers');

const manifestPath = build(tmpDir('bh-repo-'));
const devIndex = path.join(path.dirname(manifestPath), 'content-index.json');

function newLauncher(sources = [devIndex]) {
  const l = new Launcher({ home: tmpDir(), launcherVersion: '0.3.0' });
  l.settings.update({ manifestUrl: manifestPath, playerName: 'Tester', contentSources: sources });
  return l;
}

// A content repository on disk: index.json plus files, like `bhmod publish` writes.
function writeRepo(mods, { name = 'Test repo', tamper = null } = {}) {
  const repo = tmpDir('bh-content-');
  const index = { schemaVersion: 1, name, mods: [], modpacks: [] };
  const byId = new Map();
  for (const m of mods) {
    const file = writeMod(path.join(repo, 'mods', m.id), m);
    const data = fs.readFileSync(file);
    const v = { version: m.version || '1.0.0', gameVersions: m.gameVersions, modApi: m.modApi, dependencies: m.dependencies || {},
      url: path.relative(repo, file).split(path.sep).join('/'), sha256: crypto.createHash('sha256').update(data).digest('hex'), size: data.length };
    if (!byId.has(m.id)) { byId.set(m.id, { id: m.id, name: m.name || m.id, versions: [] }); index.mods.push(byId.get(m.id)); }
    byId.get(m.id).versions.push(v);
  }
  if (tamper) tamper(index, repo);
  fs.writeFileSync(path.join(repo, 'index.json'), JSON.stringify(index));
  return path.join(repo, 'index.json');
}

test('normalizeIndex keeps good entries and drops bad ones with warnings', () => {
  const idx = normalizeIndex({
    schemaVersion: 1, name: 'X',
    mods: [
      { id: 'good', versions: [{ version: '1.0.0', url: 'a.bhmod', sha256: 'a'.repeat(64) }, { version: '2.0.0', url: 'b.bhmod', sha256: 'b'.repeat(64) }] },
      { id: 'nohash', versions: [{ version: '1.0.0', url: 'c.bhmod' }] },
      { id: 'Bad Id', versions: [] },
      { id: 'local', versions: [{ version: '1.0.0', url: '/etc/passwd', sha256: 'c'.repeat(64) }] },
    ],
  }, 'https://example.com/repo/index.json');
  assert.deepStrictEqual(idx.mods.map((m) => m.id), ['good']);
  assert.deepStrictEqual(idx.mods[0].versions.map((v) => [v.version, v.url]), [['2.0.0', 'https://example.com/repo/b.bhmod'], ['1.0.0', 'https://example.com/repo/a.bhmod']]);
  assert.ok(idx.warnings.length >= 3);
  assert.throws(() => normalizeIndex({ schemaVersion: 9 }, 'x'), /schemaVersion/);
});

test('bestVersion picks the newest version that fits the game, skipping prereleases', () => {
  const e = { versions: [
    { version: '3.0.0-beta.1', gameVersions: '>=0.1.0', modApi: '^1.0.0' },
    { version: '2.0.0', gameVersions: '>=0.2.0', modApi: '^1.1.0' },
    { version: '1.5.0', gameVersions: '>=0.1.0', modApi: '^1.0.0' },
  ] };
  assert.strictEqual(bestVersion(e, { gameVersion: '0.2.0', modApi: '1.1.0' }).version, '2.0.0');
  assert.strictEqual(bestVersion(e, { gameVersion: '0.1.0', modApi: '1.0.0' }).version, '1.5.0');
  assert.strictEqual(bestVersion(e, { gameVersion: '0.1.0', modApi: '1.0.0', want: '^3.0.0-0' }).version, '3.0.0-beta.1');
  assert.strictEqual(bestVersion(e, { gameVersion: '0.0.1', modApi: '1.0.0' }), null);
});

test('browse merges sources, reports a broken one, and annotates an installation', async () => {
  const l = newLauncher([devIndex, path.join(tmpDir(), 'missing.json')]);
  const profile = l.profiles.create({ name: 'Old', version: '0.1.0' });
  const b = await l.browse(profile.id);
  assert.deepStrictEqual(b.sources.map((s) => s.ok), [true, false]);
  assert.deepStrictEqual(b.context, { versionId: '0.1.0', modApi: '1.0.0' });
  const sky = b.mods.find((m) => m.id === 'sky_biomes');
  assert.strictEqual(sky.best, null, 'sky_biomes needs game 0.2.0');
  assert.strictEqual(b.mods.find((m) => m.id === 'more_ores').best.version, '1.2.0');
  assert.strictEqual(b.modpacks[0].best.gameVersion, '0.2.0');
});

test('installing a mod pulls in its required dependencies', async () => {
  const l = newLauncher();
  const profile = l.profiles.create({ name: 'P', version: '0.2.0' });
  const r = await l.installCatalogMod(profile.id, 'ore_tools');
  assert.deepStrictEqual(r.installed.map((m) => m.id).sort(), ['more_ores', 'ore_tools']);
  const info = await l.modsFor(profile.id);
  assert.deepStrictEqual(info.issues, []);
  assert.deepStrictEqual(info.mods.sort((a, b) => a.loadIndex - b.loadIndex).map((m) => m.manifest.id), ['more_ores', 'ore_tools']);
  // A disabled dependency is switched back on rather than downloaded again.
  l.mods.setEnabled(l.gameDir(profile.id), 'more_ores-1.2.0.bhmod', false);
  const again = await l.installCatalogMod(profile.id, 'ore_tools');
  assert.deepStrictEqual(again.enabled, ['more_ores']);
  await assert.rejects(l.installCatalogMod(profile.id, 'nope'), /not in any mod source/);
});

test('updates: newer compatible versions are offered and installed; disabled stays disabled', async () => {
  const v1 = writeRepo([{ id: 'alpha', version: '1.0.0', modApi: '^1.0.0' }, { id: 'beta', version: '1.0.0' }]);
  const l = newLauncher([v1]);
  const profile = l.profiles.create({ name: 'P', version: '0.1.0' });
  await l.installCatalogMod(profile.id, 'alpha');
  await l.installCatalogMod(profile.id, 'beta');
  l.mods.setEnabled(l.gameDir(profile.id), 'beta-1.0.0.bhmod', false);
  // The repo gains alpha 1.1.0 (API 1.0), alpha 2.0.0 (API 1.1 only) and beta 1.1.0.
  const v2 = writeRepo([
    { id: 'alpha', version: '2.0.0', modApi: '^1.1.0' }, { id: 'alpha', version: '1.1.0', modApi: '^1.0.0' }, { id: 'alpha', version: '1.0.0', modApi: '^1.0.0' },
    { id: 'beta', version: '1.1.0' },
  ]);
  l.settings.update({ contentSources: [v2] });
  const b = await l.browse(profile.id, { refresh: true });
  const alpha = b.mods.find((m) => m.id === 'alpha');
  assert.deepStrictEqual([alpha.latest, alpha.best.version, alpha.update], ['2.0.0', '1.1.0', true]);
  const r = await l.updateCatalogMods(profile.id);
  assert.deepStrictEqual(r.updated.map((m) => `${m.id}@${m.version}`).sort(), ['alpha@1.1.0', 'beta@1.1.0']);
  const list = l.mods.list(l.gameDir(profile.id));
  assert.deepStrictEqual(list.map((m) => [m.manifest.id, m.manifest.version, m.enabled]), [['alpha', '1.1.0', true], ['beta', '1.1.0', false]]);
  assert.ok((await l.browse(profile.id, { refresh: true })).mods.every((m) => !m.update));
});

test('a download that fails its checksum installs nothing', async () => {
  const src = writeRepo([{ id: 'alpha' }], { tamper: (index) => { index.mods[0].versions[0].sha256 = 'f'.repeat(64); } });
  const l = newLauncher([src]);
  const profile = l.profiles.create({ name: 'P', version: '0.1.0' });
  await assert.rejects(l.installCatalogMod(profile.id, 'alpha'), /Checksum mismatch/);
  assert.deepStrictEqual(l.mods.list(l.gameDir(profile.id)), []);
});

test('a source that goes offline is served from its cache', async () => {
  const src = writeRepo([{ id: 'alpha' }]);
  const l = newLauncher([src]);
  await l.browse(null, { refresh: true });
  fs.renameSync(src, `${src}.gone`);
  const b = await l.browse(null, { refresh: true });
  assert.deepStrictEqual([b.sources[0].ok, b.sources[0].offline, b.mods.length], [false, true, 1]);
});

test('modpacks install from the catalog as a new installation, then update in place', async () => {
  const l = newLauncher();
  const { profile, result } = await l.installCatalogModpack('ruby_starter');
  assert.deepStrictEqual([profile.name, profile.version, profile.modpack.id, result.added.length], ['Ruby Starter', 'latest-release', 'ruby_starter', 2]);
  const b = await l.browse(profile.id);
  assert.deepStrictEqual(b.modpacks[0].installedIn.map((i) => [i.profileId, i.update]), [[profile.id, false]]);
  assert.ok(b.mods.find((m) => m.id === 'more_ores').installed.fromPack);
  const again = await l.installCatalogModpack('ruby_starter', { profileId: profile.id });
  assert.deepStrictEqual(again.result.unchanged.sort(), ['more_ores', 'ore_tools']);
});
