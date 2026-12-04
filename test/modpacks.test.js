'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { Mods } = require('../src/core/mods');
const { Modpacks, readPack, validatePackManifest } = require('../src/core/modpacks');
const { Launcher } = require('../src/core/launcher');
const { build } = require('../tools/build-dev-repo');
const { tmpDir, writeMod } = require('./helpers');

// Build a pack zip: mods is a list of mod manifests; listed defaults to all of them.
function writePack(dir, manifest, mods, { listed, extraEntries = {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const src = tmpDir();
  const zip = new AdmZip();
  const full = { schemaVersion: 1, name: manifest.id, version: '1.0.0', ...manifest };
  full.mods = full.mods || (listed || mods).map((m) => ({ id: m.id, version: `^${m.version || '1.0.0'}` }));
  zip.addFile('modpack.json', Buffer.from(JSON.stringify(full)));
  for (const m of mods) {
    const file = writeMod(src, m);
    zip.addFile(`mods/${path.basename(file)}`, fs.readFileSync(file));
  }
  for (const [name, data] of Object.entries(extraEntries)) zip.addFile(name, Buffer.from(data));
  const p = path.join(dir, `${full.id}-${full.version}.zip`);
  zip.writeZip(p);
  return p;
}

const ids = (list) => list.map((m) => m.manifest.id).sort();

test('validatePackManifest checks the required fields', () => {
  assert.deepStrictEqual(validatePackManifest({ schemaVersion: 1, id: 'my_pack', name: 'My pack', version: '1.0.0', mods: [{ id: 'alpha', version: '^1.0.0' }] }), []);
  const errors = validatePackManifest({ schemaVersion: 2, id: 'Bad', version: 'x', mods: [{ id: 'a b' }, { id: 'ok', version: '!!' }] });
  assert.ok(errors.length >= 5, errors.join('\n'));
});

test('readPack lists mods and reports missing, out-of-range and unlisted ones', () => {
  const dir = tmpDir();
  const good = readPack(writePack(dir, { id: 'good_pack' }, [{ id: 'alpha' }, { id: 'beta', dependencies: { alpha: '^1.0.0' } }]));
  assert.deepStrictEqual(good.errors, []);
  assert.deepStrictEqual(good.mods.map((m) => m.id), ['alpha', 'beta']);

  const bad = readPack(writePack(dir, {
    id: 'bad_pack',
    mods: [{ id: 'alpha', version: '^2.0.0' }, { id: 'missing' }, { id: 'needs_dep' }],
  }, [{ id: 'alpha' }, { id: 'needs_dep', dependencies: { gone: '^1.0.0' } }, { id: 'extra' }]));
  const text = bad.errors.join('\n');
  assert.match(text, /alpha 1\.0\.0 is outside the pack's range \^2\.0\.0/);
  assert.match(text, /missing is listed .* but missing from mods\//);
  assert.match(text, /needs_dep requires gone/);
  assert.match(bad.warnings.join('\n'), /extra.*not listed/);

  assert.match(readPack(path.join(dir, 'nope.txt')).errors[0], /must be \.zip or \.bhpack/);
  fs.writeFileSync(path.join(dir, 'junk.zip'), 'not a zip');
  assert.ok(readPack(path.join(dir, 'junk.zip')).errors.length);
});

test('unsafe entry names are never written', () => {
  const dir = tmpDir();
  const file = writePack(dir, { id: 'sneaky' }, [{ id: 'alpha' }], { extraEntries: { 'mods/../../evil.bhmod': 'x' } });
  const pack = readPack(file);
  // The odd entry is not directly in mods/, so it is ignored with a warning; alpha installs normally.
  assert.deepStrictEqual(pack.errors, []);
  const gameDir = tmpDir();
  new Modpacks(new Mods()).install(gameDir, file);
  assert.deepStrictEqual(fs.readdirSync(path.join(gameDir, 'mods')), ['alpha-1.0.0.bhmod']);
  assert.ok(!fs.existsSync(path.join(gameDir, '..', 'evil.bhmod')));
});

test('install, update and uninstall keep the player\'s own mods and disabled choices', () => {
  const dir = tmpDir();
  const gameDir = tmpDir();
  const mods = new Mods();
  const packs = new Modpacks(mods);
  writeMod(path.join(gameDir, 'mods'), { id: 'my_own' });

  const r1 = packs.install(gameDir, writePack(dir, { id: 'pack', version: '1.0.0' }, [{ id: 'alpha' }, { id: 'beta' }, { id: 'gamma' }]));
  assert.deepStrictEqual(r1.added, ['alpha', 'beta', 'gamma']);
  assert.deepStrictEqual(ids(mods.list(gameDir)), ['alpha', 'beta', 'gamma', 'my_own']);
  assert.strictEqual(packs.installed(gameDir).version, '1.0.0');

  mods.setEnabled(gameDir, 'beta-1.0.0.bhmod', false);
  // 1.1.0: alpha unchanged, beta updated (stays disabled), gamma dropped, delta added.
  const r2 = packs.install(gameDir, writePack(dir, { id: 'pack', version: '1.1.0' }, [{ id: 'alpha' }, { id: 'beta', version: '1.2.0' }, { id: 'delta' }]));
  assert.deepStrictEqual([r2.unchanged, r2.updated, r2.removed, r2.added], [['alpha'], ['beta'], ['gamma'], ['delta']]);
  const list = mods.list(gameDir);
  assert.deepStrictEqual(ids(list), ['alpha', 'beta', 'delta', 'my_own']);
  const beta = list.find((m) => m.manifest.id === 'beta');
  assert.deepStrictEqual([beta.manifest.version, beta.enabled], ['1.2.0', false]);

  assert.throws(() => packs.install(gameDir, writePack(dir, { id: 'other_pack' }, [{ id: 'alpha' }])), /already has the modpack "pack"/);

  assert.deepStrictEqual(packs.uninstall(gameDir).sort(), ['alpha', 'beta', 'delta']);
  assert.deepStrictEqual(ids(mods.list(gameDir)), ['my_own']);
  assert.strictEqual(packs.installed(gameDir), null);
});

test('a pack with errors installs nothing', () => {
  const gameDir = tmpDir();
  const file = writePack(tmpDir(), { id: 'broken', mods: [{ id: 'alpha' }, { id: 'missing' }] }, [{ id: 'alpha' }]);
  assert.throws(() => new Modpacks(new Mods()).install(gameDir, file), /cannot be installed[\s\S]*missing/);
  assert.ok(!fs.existsSync(path.join(gameDir, 'mods')));
});

test('export writes enabled mods, including dev folders, as a pack that reads back cleanly', () => {
  const gameDir = tmpDir();
  writeMod(path.join(gameDir, 'mods'), { id: 'alpha', version: '1.3.0' });
  writeMod(path.join(gameDir, 'mods'), { id: 'beta' }, { asFolder: true });
  writeMod(path.join(gameDir, 'mods', '.disabled'), { id: 'off' });
  const out = path.join(tmpDir(), 'export.zip');
  new Modpacks(new Mods()).export(gameDir, out, { id: 'exported', name: 'Exported', version: '0.1.0' });
  const pack = readPack(out);
  assert.deepStrictEqual(pack.errors, []);
  assert.deepStrictEqual(pack.mods.map((m) => [m.id, m.version]), [['alpha', '1.3.0'], ['beta', '1.0.0']]);
  assert.deepStrictEqual(pack.manifest.mods[0], { id: 'alpha', version: '^1.3.0' });
});

// ---------- through the launcher, with the dev version repo ----------
const manifestPath = build(tmpDir('bh-repo-'));
function newLauncher() {
  const l = new Launcher({ home: tmpDir(), launcherVersion: '0.1.0' });
  l.settings.update({ manifestUrl: manifestPath, playerName: 'Tester' });
  return l;
}

test('installing a pack creates an installation on a compatible version', async () => {
  const l = newLauncher();
  const dir = tmpDir();
  // Needs mod API 1.0 only: the latest release (0.2.0, API 1.1) qualifies.
  const file = writePack(dir, { id: 'starter', name: 'Starter', gameVersions: '>=0.1.0', modApi: '^1.0.0', profile: { name: 'Starter Pack', version: 'latest-release', icon: 'gold' } },
    [{ id: 'alpha', gameVersions: '>=0.1.0', modApi: '^1.0.0' }]);
  const info = await l.inspectModpack(file);
  assert.deepStrictEqual([info.name, info.compatibleVersion.versionId, info.installedIn.length], ['Starter', '0.2.0', 0]);

  const { profile, result } = await l.installModpack(file);
  assert.deepStrictEqual([profile.name, profile.version, profile.icon, profile.modpack.id], ['Starter Pack', 'latest-release', 'gold', 'starter']);
  assert.deepStrictEqual(result.added, ['alpha']);
  const mods = await l.modsFor(profile.id);
  assert.strictEqual(mods.modpack.id, 'starter');
  assert.deepStrictEqual(mods.issues, []);
  assert.strictEqual((await l.inspectModpack(file)).installedIn[0].profileId, profile.id);

  // Exactly game 0.1.0: pinned to that version rather than "latest release".
  const old = writePack(dir, { id: 'retro', gameVersions: '<0.2.0', modApi: '^1.0.0' }, [{ id: 'beta' }]);
  const r = await l.installModpack(old);
  assert.strictEqual(r.profile.version, '0.1.0');

  const future = writePack(dir, { id: 'future', gameVersions: '>=5.0.0' }, [{ id: 'gamma' }]);
  assert.strictEqual((await l.inspectModpack(future)).compatibleVersion, null);
  await assert.rejects(l.installModpack(future), (e) => e.code === 'NO_COMPATIBLE_VERSION');

  // Update in place, then remove the pack.
  const v2 = writePack(dir, { id: 'starter', name: 'Starter', version: '1.1.0', gameVersions: '>=0.1.0', modApi: '^1.0.0' }, [{ id: 'alpha', version: '1.1.0' }]);
  const up = await l.installModpack(v2, { profileId: profile.id });
  assert.deepStrictEqual([up.profile.modpack.version, up.result.updated], ['1.1.0', ['alpha']]);
  assert.deepStrictEqual(l.removeModpack(profile.id), ['alpha']);
  assert.strictEqual(l.profiles.get(profile.id).modpack, null);
});

test('exporting an installation round-trips into a new installation', async () => {
  const l = newLauncher();
  const profile = l.profiles.create({ name: 'My Mods!', version: '0.2.0' });
  writeMod(path.join(l.gameDir(profile.id), 'mods'), { id: 'alpha', modApi: '^1.0.0' });
  const out = path.join(tmpDir(), 'mine.zip');
  const r = await l.exportModpack(profile.id, out);
  const pack = readPack(r.file);
  assert.deepStrictEqual([pack.manifest.id, pack.manifest.gameVersions, pack.manifest.modApi], ['my_mods', '>=0.2.0', '^1.1.0']);
  const { profile: copy } = await l.installModpack(out);
  assert.strictEqual(copy.version, '0.2.0');
  assert.deepStrictEqual((await l.modsFor(copy.id)).mods.map((m) => m.manifest.id), ['alpha']);
});
