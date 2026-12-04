'use strict';
// Checking for new game versions and installing them (keeping or replacing older ones).
const test = require('node:test');
const assert = require('node:assert');
const { Launcher } = require('../src/core/launcher');
const { build } = require('../tools/build-dev-repo');
const { tmpDir, writeMod } = require('./helpers');

// The dev repo: releases 0.1.0 and 0.2.0 (latest), snapshot 0.3.0-snap.1, alpha 0.0.5-alpha.
const manifestPath = build(tmpDir('bh-repo-'));

function newLauncher() {
  const l = new Launcher({ home: tmpDir(), launcherVersion: '0.5.1' });
  l.settings.update({ manifestUrl: manifestPath });
  return l;
}

test('nothing is offered before any version is installed', async () => {
  assert.strictEqual(await newLauncher().checkGameUpdate(), null);
});

test('offers the latest release when only older versions are installed', async () => {
  const l = newLauncher();
  await l.installVersion('0.1.0');
  const u = await l.checkGameUpdate();
  assert.strictEqual(u.versionId, '0.2.0');
  assert.strictEqual(u.type, 'release');
  assert.match(u.changelog, /Caves update/);
  assert.deepStrictEqual(u.replace, { remove: ['0.1.0'], move: [], keep: [] });
});

test('snapshots are never offered, even when they are shown', async () => {
  const l = newLauncher();
  await l.installVersion('0.2.0');
  l.settings.update({ showSnapshots: true, showOldVersions: true });
  assert.strictEqual(await l.checkGameUpdate(), null);
  assert.strictEqual(await l.checkGameUpdate({ force: true }), null);
});

test('a new release is offered to someone playing a newer snapshot or an alpha', async () => {
  const l = newLauncher();
  await l.installVersion('0.3.0-snap.1');
  assert.strictEqual((await l.checkGameUpdate()).versionId, '0.2.0');
  const l2 = newLauncher();
  await l2.installVersion('0.0.5-alpha');
  assert.strictEqual((await l2.checkGameUpdate()).versionId, '0.2.0');
});

test('nothing is offered when the latest release is installed', async () => {
  const l = newLauncher();
  await l.installVersion('0.1.0');
  await l.installVersion('0.2.0');
  assert.strictEqual(await l.checkGameUpdate(), null);
});

test('a skipped version is not offered again, unless forced; "off" stops checks', async () => {
  const l = newLauncher();
  await l.installVersion('0.1.0');
  l.skipGameVersion('0.2.0');
  assert.strictEqual(await l.checkGameUpdate(), null);
  assert.strictEqual((await l.checkGameUpdate({ force: true })).versionId, '0.2.0');
  l.settings.update({ skippedGameVersion: '', gameUpdates: 'off' });
  assert.strictEqual(await l.checkGameUpdate(), null);
  assert.strictEqual((await l.checkGameUpdate({ force: true })).versionId, '0.2.0');
  assert.throws(() => l.settings.update({ gameUpdates: 'sometimes' }), /Invalid gameUpdates/);
});

test('install and keep: older versions stay installed', async () => {
  const l = newLauncher();
  await l.installVersion('0.1.0');
  const pinned = l.profiles.create({ name: 'Old', version: '0.1.0' });
  const r = await l.applyGameUpdate('0.2.0', 'keep');
  assert.deepStrictEqual(r, { versionId: '0.2.0', removed: [], moved: [], kept: [] });
  assert.deepStrictEqual(l.versions.installedIds().sort(), ['0.1.0', '0.2.0']);
  assert.strictEqual(l.profiles.get(pinned.id).version, '0.1.0');
});

test('install and replace: older releases are removed and their installations move over', async () => {
  const l = newLauncher();
  await l.installVersion('0.0.5-alpha');
  await l.installVersion('0.1.0');
  const pinned = l.profiles.create({ name: 'Old', version: '0.1.0' });
  const alpha = l.profiles.create({ name: 'Alpha', version: '0.0.5-alpha' });
  l.skipGameVersion('0.2.0');
  const r = await l.applyGameUpdate('0.2.0', 'replace');
  assert.deepStrictEqual(r.removed, ['0.1.0']);
  assert.deepStrictEqual(r.moved, [{ profileId: pinned.id, name: 'Old', from: '0.1.0' }]);
  assert.deepStrictEqual(r.kept, []);
  assert.deepStrictEqual(l.versions.installedIds().sort(), ['0.0.5-alpha', '0.2.0'], 'an alpha installed by hand stays');
  assert.strictEqual(l.profiles.get(pinned.id).version, '0.2.0');
  assert.strictEqual(l.profiles.get(alpha.id).version, '0.0.5-alpha');
  assert.strictEqual(l.profiles.get('latest-release').version, 'latest-release');
  assert.strictEqual(l.settings.get().skippedGameVersion, '', 'installing a skipped version un-skips it');
});

test('replace keeps a version whose installation has mods that need it', async () => {
  const l = newLauncher();
  await l.installVersion('0.1.0');
  const modded = l.profiles.create({ name: 'Modded', version: '0.1.0' });
  const plain = l.profiles.create({ name: 'Plain', version: '0.1.0', modsEnabled: false });
  // Only works on mod API 1.0.x; game 0.2.0 has mod API 1.1.0.
  writeMod(`${l.gameDir(modded.id)}/mods`, { id: 'old_mod', modApi: '~1.0.0' });
  const u = await l.checkGameUpdate();
  assert.deepStrictEqual(u.replace, { remove: [], move: [{ profileId: plain.id, name: 'Plain', from: '0.1.0' }], keep: [{ id: '0.1.0', profiles: ['Modded'], reason: 'mods' }] });
  const r = await l.applyGameUpdate('0.2.0', 'replace');
  assert.deepStrictEqual(r.removed, []);
  assert.deepStrictEqual(l.versions.installedIds().sort(), ['0.1.0', '0.2.0']);
  assert.strictEqual(l.profiles.get(modded.id).version, '0.1.0');
  assert.strictEqual(l.profiles.get(plain.id).version, '0.2.0', 'installations without blocking mods still move');
});

test('replace keeps a version that is running', async () => {
  const l = newLauncher();
  await l.installVersion('0.1.0');
  l.running.set(99, { versionId: '0.1.0', profileId: 'latest-release' });
  const r = await l.applyGameUpdate('0.2.0', 'replace');
  assert.deepStrictEqual(r.kept, [{ id: '0.1.0', profiles: [], reason: 'running' }]);
  assert.deepStrictEqual(l.versions.installedIds().sort(), ['0.1.0', '0.2.0']);
});
