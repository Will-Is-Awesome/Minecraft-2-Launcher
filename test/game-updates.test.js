'use strict';
// Checking for new game versions and installing them (keeping or replacing older ones).
const test = require('node:test');
const assert = require('node:assert');
const { Launcher } = require('../src/core/launcher');
const { build } = require('../tools/build-dev-repo');
const path = require('path');
const { tmpDir, writeMod, writeRepo } = require('./helpers');

// The dev repo: releases 0.1.0 and 0.2.0 (latest), snapshot 0.3.0-snap.1, alpha 0.0.5-alpha.
const manifestPath = build(tmpDir('bh-repo-'));
const devCatalog = path.join(path.dirname(manifestPath), 'content-index.json');

// contentSource: the mod catalog (default: the dev repo's, on disk, so no test reaches the network).
function newLauncher(contentSource = devCatalog) {
  const l = new Launcher({ home: tmpDir(), launcherVersion: '0.5.1' });
  l.settings.update({ manifestUrl: manifestPath, contentSources: [contentSource] });
  return l;
}

// A catalog where Alpha 1.0.0 only runs on game 0.1.x and Alpha 2.0.0 on 0.2.0 and later;
// Beta only has a version for 0.1.x.
const swapRepo = writeRepo({ mods: [
  { id: 'alpha', name: 'Alpha', version: '1.0.0', gameVersions: '>=0.1.0 <0.2.0' },
  { id: 'alpha', name: 'Alpha', version: '2.0.0', gameVersions: '>=0.2.0' },
  { id: 'beta', name: 'Beta', version: '1.0.0', gameVersions: '>=0.1.0 <0.2.0' },
] });
const folder = (l, profileId) => l.mods.list(l.gameDir(profileId)).map((m) => [m.file, m.enabled]);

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
  assert.deepStrictEqual(r.moved.map(({ match, ...m }) => m), [{ profileId: pinned.id, name: 'Old', from: '0.1.0' }]);
  assert.strictEqual(r.moved[0].match.empty, true, 'an installation without mods has nothing to match');
  assert.deepStrictEqual(r.kept, []);
  assert.deepStrictEqual(l.versions.installedIds().sort(), ['0.0.5-alpha', '0.2.0'], 'an alpha installed by hand stays');
  assert.strictEqual(l.profiles.get(pinned.id).version, '0.2.0');
  assert.strictEqual(l.profiles.get(alpha.id).version, '0.0.5-alpha');
  assert.strictEqual(l.profiles.get('latest-release').version, 'latest-release');
  assert.strictEqual(l.settings.get().skippedGameVersion, '', 'installing a skipped version un-skips it');
});

test('replace keeps a version whose installation has mods that need it when the catalog cannot be reached', async () => {
  const l = newLauncher(path.join(tmpDir(), 'gone', 'index.json'));
  await l.installVersion('0.1.0');
  const modded = l.profiles.create({ name: 'Modded', version: '0.1.0' });
  const plain = l.profiles.create({ name: 'Plain', version: '0.1.0', modsEnabled: false });
  // Only works on mod API 1.0.x; game 0.2.0 has mod API 1.1.0.
  writeMod(`${l.gameDir(modded.id)}/mods`, { id: 'old_mod', name: 'Old Mod', modApi: '~1.0.0' });
  const u = await l.checkGameUpdate();
  assert.deepStrictEqual(u.replace.remove, []);
  assert.deepStrictEqual(u.replace.move.map(({ match, ...m }) => m), [{ profileId: plain.id, name: 'Plain', from: '0.1.0' }]);
  assert.deepStrictEqual(u.replace.keep, [{ id: '0.1.0', profiles: ['Modded'], reason: 'mods', mods: ['Old Mod'] }]);
  const r = await l.applyGameUpdate('0.2.0', 'replace');
  assert.deepStrictEqual(r.removed, []);
  assert.deepStrictEqual(l.versions.installedIds().sort(), ['0.1.0', '0.2.0']);
  assert.strictEqual(l.profiles.get(modded.id).version, '0.1.0');
  assert.strictEqual(l.profiles.get(plain.id).version, '0.2.0', 'installations without blocking mods still move');
});

test('replace moves an installation whose own mod files would not load (the mod check flags them at launch)', async () => {
  const l = newLauncher();
  await l.installVersion('0.1.0');
  const modded = l.profiles.create({ name: 'Modded', version: '0.1.0' });
  writeMod(`${l.gameDir(modded.id)}/mods`, { id: 'old_mod', modApi: '~1.0.0' });
  const u = await l.checkGameUpdate();
  assert.deepStrictEqual(u.replace.keep, []);
  assert.deepStrictEqual(u.replace.move.map((m) => [m.name, m.match.untouched.map((x) => x.id)]), [['Modded', ['old_mod']]]);
});

test('replace update moves an installation and swaps its mods instead of holding it back', async () => {
  const l = newLauncher(swapRepo.index);
  await l.installVersion('0.1.0');
  const modded = l.profiles.create({ name: 'Modded', version: '0.1.0' });
  await l.installCatalogMod(modded.id, 'alpha');
  assert.deepStrictEqual(folder(l, modded.id), [['alpha-1.0.0.bhmod', true]]);
  const u = await l.checkGameUpdate();
  assert.deepStrictEqual(u.replace.remove, ['0.1.0']);
  assert.deepStrictEqual(u.replace.keep, []);
  assert.deepStrictEqual(u.replace.move.map(({ match, ...m }) => m), [{ profileId: modded.id, name: 'Modded', from: '0.1.0' }]);
  assert.deepStrictEqual(u.replace.move[0].match.changes, [{ id: 'alpha', name: 'Alpha', kind: 'mod', from: '1.0.0', to: '2.0.0' }]);
  assert.deepStrictEqual(folder(l, modded.id), [['alpha-1.0.0.bhmod', true]], 'asking changes nothing');

  const r = await l.applyGameUpdate('0.2.0', 'replace', { matchMods: 'apply' }); // the prompt the player confirmed
  assert.deepStrictEqual(r.removed, ['0.1.0']);
  assert.strictEqual(r.moved[0].modsDeferred, undefined);
  assert.deepStrictEqual(r.moved.map((m) => [m.name, m.match.changes.map((c) => `${c.id} ${c.from}->${c.to}`)]), [['Modded', ['alpha 1.0.0->2.0.0']]]);
  assert.strictEqual(l.profiles.get(modded.id).version, '0.2.0');
  assert.deepStrictEqual(folder(l, modded.id), [['alpha-2.0.0.bhmod', true]]);
});

test('an unattended replace moves installations without changing their mods; the next launch asks', async () => {
  const { l, a, b } = await twoModded();
  const { readModState, updateModState } = require('../src/core/mod-match');
  for (const p of [a, b]) updateModState(l.gameDir(p.id), (s) => { s.lastLaunchedVersion = '0.1.0'; });
  const plain = l.profiles.create({ name: 'Plain', version: '0.1.0' });
  const n = countCatalog(l);
  const r = await l.applyGameUpdate('0.2.0', 'replace', { matchMods: 'defer' });
  assert.deepStrictEqual(r.removed, ['0.1.0']);
  assert.deepStrictEqual(r.moved.map((m) => [m.name, Boolean(m.modsDeferred)]), [['A', true], ['B', true], ['Plain', false]]);
  assert.strictEqual(n.download, 0, 'no mod file is downloaded');
  for (const p of [a, b]) {
    assert.strictEqual(l.profiles.get(p.id).version, '0.2.0');
    assert.deepStrictEqual(folder(l, p.id), [['alpha-1.0.0.bhmod', true]], 'the mods folder is not changed');
    assert.strictEqual(readModState(l.gameDir(p.id)).lastLaunchedVersion, '0.1.0');
  }
  await assert.rejects(l.launch(a.id), (err) => err.code === 'MOD_MATCH' && err.plan.changes.map((c) => c.to).join() === '2.0.0');
  assert.deepStrictEqual(folder(l, a.id), [['alpha-1.0.0.bhmod', true]]);
});

test('an unattended replace still holds back an installation whose mod would be turned off', async () => {
  const l = newLauncher(swapRepo.index);
  await l.installVersion('0.1.0');
  const modded = l.profiles.create({ name: 'Modded', version: '0.1.0' });
  await l.installCatalogMod(modded.id, 'beta');
  const r = await l.applyGameUpdate('0.2.0', 'replace', { matchMods: 'defer' });
  assert.deepStrictEqual(r.kept, [{ id: '0.1.0', profiles: ['Modded'], reason: 'mods', mods: ['Beta'] }]);
  assert.strictEqual(l.profiles.get(modded.id).version, '0.1.0');
  assert.deepStrictEqual(folder(l, modded.id), [['beta-1.0.0.bhmod', true]]);
  await assert.rejects(l.applyGameUpdate('0.2.0', 'replace', { matchMods: 'skip' }), /Unknown matchMods/);
});

test('holds back an installation whose enabled mod would be turned off, and names the mod', async () => {
  const l = newLauncher(swapRepo.index);
  await l.installVersion('0.1.0');
  const modded = l.profiles.create({ name: 'Modded', version: '0.1.0' });
  await l.installCatalogMod(modded.id, 'alpha');
  await l.installCatalogMod(modded.id, 'beta');
  // An installation whose mod with no fitting version is already off by the player moves.
  const off = l.profiles.create({ name: 'Off', version: '0.1.0' });
  await l.installCatalogMod(off.id, 'beta');
  l.mods.setEnabled(l.gameDir(off.id), 'beta-1.0.0.bhmod', false);
  const u = await l.checkGameUpdate();
  assert.deepStrictEqual(u.replace.remove, []);
  assert.deepStrictEqual(u.replace.keep, [{ id: '0.1.0', profiles: ['Modded'], reason: 'mods', mods: ['Beta'] }]);
  assert.deepStrictEqual(u.replace.move.map((m) => m.name), ['Off']);
  const r = await l.applyGameUpdate('0.2.0', 'replace');
  assert.strictEqual(l.profiles.get(modded.id).version, '0.1.0');
  assert.deepStrictEqual(folder(l, modded.id), [['alpha-1.0.0.bhmod', true], ['beta-1.0.0.bhmod', true]], 'a held-back installation is not changed');
  assert.deepStrictEqual(r.kept, [{ id: '0.1.0', profiles: ['Modded'], reason: 'mods', mods: ['Beta'] }]);
  assert.strictEqual(l.profiles.get(off.id).version, '0.2.0');
});

test('replace keeps a version that is running', async () => {
  const l = newLauncher();
  await l.installVersion('0.1.0');
  l.running.set(99, { versionId: '0.1.0', profileId: 'latest-release' });
  const r = await l.applyGameUpdate('0.2.0', 'replace');
  assert.deepStrictEqual(r.kept, [{ id: '0.1.0', profiles: [], reason: 'running' }]);
  assert.deepStrictEqual(l.versions.installedIds().sort(), ['0.1.0', '0.2.0']);
});

// Counts catalog fetches and catalog downloads from here on.
function countCatalog(l) {
  const n = { refresh: 0, download: 0 };
  const refresh = l.catalog.refresh.bind(l.catalog);
  const download = l.catalog.download.bind(l.catalog);
  l.catalog.refresh = (...a) => { n.refresh++; return refresh(...a); };
  l.catalog.download = (...a) => { n.download++; return download(...a); };
  return n;
}

// Two installations on 0.1.0 with the catalog's Alpha 1.0.0 (2.0.0 fits 0.2.0).
async function twoModded(repo = swapRepo) {
  const l = newLauncher(repo.index);
  await l.installVersion('0.1.0');
  const a = l.profiles.create({ name: 'A', version: '0.1.0' });
  const b = l.profiles.create({ name: 'B', version: '0.1.0' });
  await l.installCatalogMod(a.id, 'alpha');
  await l.installCatalogMod(b.id, 'alpha');
  return { l, a, b };
}

test('the update check fetches the catalog once and downloads no mod files', async () => {
  const { l } = await twoModded();
  const n = countCatalog(l);
  const u = await l.checkGameUpdate();
  assert.deepStrictEqual(u.replace.move.map((m) => [m.name, m.match.changes.map((c) => c.to)]), [['A', ['2.0.0']], ['B', ['2.0.0']]]);
  assert.deepStrictEqual(n, { refresh: 1, download: 0 });
});

test('with game updates set to keep or replace, the check does no planning', async () => {
  const { l } = await twoModded();
  const n = countCatalog(l);
  for (const mode of ['keep', 'replace']) {
    l.settings.update({ gameUpdates: mode });
    const u = await l.checkGameUpdate();
    assert.deepStrictEqual([u.versionId, u.replace], ['0.2.0', null]);
  }
  assert.deepStrictEqual(n, { refresh: 0, download: 0 });
  l.settings.update({ gameUpdates: 'keep' });
  assert.ok((await l.checkGameUpdate({ force: true })).replace, 'a forced check asks, so it plans');
});

test('replace leaves an installation whose mods fail to change on its version, and keeps that version', async () => {
  const { l, a, b } = await twoModded();
  const apply = l.applyModMatch.bind(l);
  l.applyModMatch = (plan) => (plan.profileId === a.id ? Promise.reject(new Error('disk full')) : apply(plan));
  const r = await l.applyGameUpdate('0.2.0', 'replace');
  assert.deepStrictEqual(r.moved.map((m) => m.name), ['B']);
  assert.deepStrictEqual(r.kept, [{ id: '0.1.0', profiles: ['A'], reason: 'the mods of "A" could not be matched: disk full' }]);
  assert.deepStrictEqual(r.removed, []);
  assert.deepStrictEqual(l.versions.installedIds().sort(), ['0.1.0', '0.2.0']);
  assert.strictEqual(l.profiles.get(a.id).version, '0.1.0');
  assert.deepStrictEqual(folder(l, a.id), [['alpha-1.0.0.bhmod', true]]);
  assert.strictEqual(l.profiles.get(b.id).version, '0.2.0');
  assert.deepStrictEqual(folder(l, b.id), [['alpha-2.0.0.bhmod', true]]);
});

test('a mod file that cannot be downloaded during the update keeps the installation on its version', async () => {
  const repo = writeRepo({ mods: [
    { id: 'alpha', name: 'Alpha', version: '1.0.0', gameVersions: '>=0.1.0 <0.2.0' },
    { id: 'alpha', name: 'Alpha', version: '2.0.0', gameVersions: '>=0.2.0' },
  ] });
  const { l, a } = await twoModded(repo);
  require('fs').rmSync(repo.files['alpha@2.0.0']);
  const r = await l.applyGameUpdate('0.2.0', 'replace');
  assert.deepStrictEqual(r.moved, []);
  assert.deepStrictEqual(r.kept, [{ id: '0.1.0', profiles: ['A', 'B'], reason: 'mods', mods: ['Alpha'] }]);
  assert.deepStrictEqual(folder(l, a.id), [['alpha-1.0.0.bhmod', true]]);
});

test('an error that is not about the catalog is not taken for an unreachable catalog', async () => {
  const { l } = await twoModded();
  l.planModMatch = () => Promise.reject(new TypeError('a bug'));
  await assert.rejects(l.checkGameUpdate(), /a bug/);
});
