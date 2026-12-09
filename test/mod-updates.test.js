'use strict';
// Offering newer mod and pack versions for the game version an installation already runs.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Launcher } = require('../src/core/launcher');
const { build } = require('../tools/build-dev-repo');
const { tmpDir, writeRepo } = require('./helpers');
const { readModState, updateModState, updateOffer } = require('../src/core/mod-match');

const manifestPath = build(tmpDir('bh-repo-'));

function newLauncher(contentSource) {
  const l = new Launcher({ home: tmpDir(), launcherVersion: '0.8.0' });
  l.settings.update({ manifestUrl: manifestPath, playerName: 'Tester', contentSources: [contentSource] });
  return l;
}

function waitForExit(l, runId) {
  return new Promise((resolve) => {
    const onGame = (e) => { if (e.runId === runId && e.state === 'exited') { l.off('game', onGame); resolve(e.code); } };
    l.on('game', onGame);
  });
}

const alpha = (version, extra = {}) => ({ id: 'alpha', name: 'Alpha', version, gameVersions: '>=0.1.0', ...extra });
const beta = (version, extra = {}) => ({ id: 'beta', name: 'Beta', version, gameVersions: '>=0.1.0', ...extra });
const oldRepo = writeRepo({ mods: [alpha('1.0.0'), beta('1.0.0')] });
const newerRepo = writeRepo({ mods: [alpha('1.0.0'), alpha('1.1.0'), beta('1.0.0')] });
const newestRepo = writeRepo({ mods: [alpha('1.0.0'), alpha('1.1.0'), alpha('1.2.0'), beta('1.0.0')] });
const majorRepo = writeRepo({ mods: [alpha('1.0.0'), alpha('2.0.0'), beta('1.0.0')] });

const folder = (l, profileId) => l.mods.list(l.gameDir(profileId)).map((m) => [m.file, m.enabled]);

// An installation on game 0.2.0, already played on it, with the catalog's Alpha 1.0.0;
// then the catalog moves on to `repo`.
async function played(repo, { version = '0.2.0' } = {}) {
  const l = newLauncher(oldRepo.index);
  const profile = l.profiles.create({ name: 'World', version, env: { SAMPLE_GAME_SECONDS: '0' } });
  await l.installCatalogMod(profile.id, 'alpha');
  updateModState(l.gameDir(profile.id), (s) => { s.lastLaunchedVersion = version; });
  l.settings.update({ contentSources: [repo.index] });
  let output = '';
  l.on('log', (e) => { output += e.text; });
  return { l, id: profile.id, gameDir: l.gameDir(profile.id), output: () => output };
}

const brief = (offers) => offers.map((o) => ({ name: o.name, lines: o.lines, risky: o.risky, skipped: o.skipped }));

test('offers a newer mod version for the game version an installation already runs, and applies it', async () => {
  const { l, id } = await played(newerRepo);
  const offers = await l.checkModUpdates();
  assert.deepStrictEqual(brief(offers), [{ name: 'World', lines: ['Alpha 1.0.0 → 1.1.0'], risky: false, skipped: false }]);
  assert.deepStrictEqual(offers[0].versions, { alpha: '1.1.0' });
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', true]], 'checking changes nothing');
  const r = await l.applyModUpdates(offers.map((o) => ({ profileId: o.profileId, lines: o.lines })));
  assert.deepStrictEqual(r, { updated: [{ profileId: id, name: 'World', lines: ['Alpha 1.0.0 → 1.1.0'] }], changed: [], failed: [] });
  assert.deepStrictEqual(folder(l, id), [['alpha-1.1.0.bhmod', true]]);
  assert.deepStrictEqual(await l.checkModUpdates(), []);
});

test('nothing is offered when nothing is newer, or for installations the launch already asks about', async () => {
  const same = await played(oldRepo);
  assert.deepStrictEqual(await same.l.checkModUpdates(), []);

  // Last launched on another version: Play asks about matching, not this.
  const moved = await played(newerRepo);
  updateModState(moved.gameDir, (s) => { s.lastLaunchedVersion = '0.1.0'; });
  assert.deepStrictEqual(await moved.l.checkModUpdates(), []);

  // Mods switched off for the installation.
  const off = await played(newerRepo);
  off.l.profiles.update(off.id, { modsEnabled: false });
  assert.deepStrictEqual(await off.l.checkModUpdates(), []);

  // A mod installed from a file is never offered an update.
  const file = await played(newerRepo);
  updateModState(file.gameDir, (s) => { s.origins.alpha = 'file'; });
  assert.deepStrictEqual(await file.l.checkModUpdates(), []);

  // The catalog cannot be reached.
  const offline = await played(newerRepo);
  offline.l.settings.update({ contentSources: [path.join(tmpDir(), 'gone', 'index.json')] });
  assert.deepStrictEqual(await offline.l.checkModUpdates(), []);
});

test('skipped versions are not offered again; a newer one is', async () => {
  const { l, gameDir } = await played(newerRepo);
  const offers = await l.checkModUpdates();
  l.skipModUpdates(offers.map((o) => ({ profileId: o.profileId, versions: o.versions })));
  assert.deepStrictEqual(readModState(gameDir).skippedUpdates, { alpha: '1.1.0' });
  assert.deepStrictEqual(await l.checkModUpdates(), []);
  assert.deepStrictEqual(brief(await l.checkModUpdates({ force: true })).map((o) => o.skipped), [true]);
  l.settings.update({ contentSources: [newestRepo.index] });
  assert.deepStrictEqual(brief(await l.checkModUpdates()), [{ name: 'World', lines: ['Alpha 1.0.0 → 1.2.0'], risky: false, skipped: false }]);
  const r = await l.applyModUpdates((await l.checkModUpdates()).map((o) => ({ profileId: o.profileId, lines: o.lines })));
  assert.strictEqual(r.updated.length, 1);
  assert.deepStrictEqual(readModState(gameDir).skippedUpdates, {}, 'updating forgets the skip');
});

test('the setting: off checks nothing unless forced', async () => {
  const { l } = await played(newerRepo);
  l.settings.update({ modUpdates: 'off' });
  assert.deepStrictEqual(await l.checkModUpdates(), []);
  assert.strictEqual((await l.checkModUpdates({ force: true })).length, 1);
  assert.throws(() => l.settings.update({ modUpdates: 'sometimes' }), /Invalid modUpdates/);
  assert.strictEqual(newLauncher(oldRepo.index).settings.get().modUpdates, 'ask');
});

test('a new major version is risky', async () => {
  const { l, id } = await played(majorRepo);
  const offers = await l.checkModUpdates();
  assert.deepStrictEqual(brief(offers), [{ name: 'World', risky: true, skipped: false,
    lines: ['Alpha 1.0.0 → 2.0.0', 'Blocks and items a mod no longer has will be missing from worlds in this installation.'] }]);
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', true]]);
});

test('an update whose lines changed since the player saw them is offered again, not applied', async () => {
  const { l, id } = await played(newerRepo);
  const shown = (await l.checkModUpdates()).map((o) => ({ profileId: o.profileId, lines: o.lines }));
  l.settings.update({ contentSources: [newestRepo.index] });
  await l.catalog.get({ refresh: true });
  const r = await l.applyModUpdates(shown);
  assert.deepStrictEqual([r.updated, r.failed], [[], []]);
  assert.deepStrictEqual(r.changed.map((o) => o.lines), [['Alpha 1.0.0 → 1.2.0']]);
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', true]]);
});

test('automatic: the check returns only risky updates; Play takes safe ones before starting', async () => {
  const { l, id, output } = await played(newerRepo);
  l.settings.update({ modUpdates: 'auto' });
  assert.deepStrictEqual(await l.checkModUpdates(), []);
  assert.strictEqual((await l.checkModUpdates({ force: true })).length, 1);
  await l.catalog.get({ refresh: true });
  const run = await l.launch(id);
  assert.deepStrictEqual(run.modsUpdated, ['Alpha 1.0.0 → 1.1.0']);
  assert.strictEqual(await waitForExit(l, run.runId), 0, output());
  assert.deepStrictEqual(folder(l, id), [['alpha-1.1.0.bhmod', true]]);
  assert.match(output(), /Updated mods:\n {2}Alpha 1\.0\.0 → 1\.1\.0/);
  assert.match(output(), /\+ alpha 1\.1\.0/, 'the game loaded the new version');
});

test('automatic: Play asks about risky updates and leaves skipped ones alone', async () => {
  const risky = await played(majorRepo);
  risky.l.settings.update({ modUpdates: 'auto' });
  assert.strictEqual((await risky.l.checkModUpdates()).length, 1, 'the pop-up still asks');
  await risky.l.catalog.get({ refresh: true });
  await assert.rejects(risky.l.launch(risky.id), (err) => {
    assert.strictEqual(err.code, 'MOD_UPDATE');
    assert.deepStrictEqual([err.offer.name, err.offer.lines[0], err.offer.risky, 'plan' in err.offer], ['World', 'Alpha 1.0.0 → 2.0.0', true, false]);
    return true;
  });
  assert.strictEqual(risky.l.runningGames().length, 0);
  const run = await risky.l.launch(risky.id, { modUpdates: 'asked' });
  assert.strictEqual(run.modsUpdated, null);
  assert.strictEqual(await waitForExit(risky.l, run.runId), 0, risky.output());
  assert.deepStrictEqual(folder(risky.l, risky.id), [['alpha-1.0.0.bhmod', true]]);

  const skipped = await played(newerRepo);
  skipped.l.skipModUpdates((await skipped.l.checkModUpdates()).map((o) => ({ profileId: o.profileId, versions: o.versions })));
  skipped.l.settings.update({ modUpdates: 'auto' });
  const run2 = await skipped.l.launch(skipped.id);
  assert.strictEqual(run2.modsUpdated, null);
  assert.strictEqual(await waitForExit(skipped.l, run2.runId), 0, skipped.output());
  assert.deepStrictEqual(folder(skipped.l, skipped.id), [['alpha-1.0.0.bhmod', true]]);
});

test('ask (the default): Play changes nothing', async () => {
  const { l, id, output } = await played(newerRepo);
  const run = await l.launch(id);
  assert.strictEqual(run.modsUpdated, null);
  assert.strictEqual(await waitForExit(l, run.runId), 0, output());
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', true]]);
});

test('a newer pack version is offered and applied with its mods', async () => {
  const packV = (version, a) => ({ id: 'pack', name: 'Pack', version, gameVersions: '>=0.1.0', mods: [alpha(a)] });
  const before = writeRepo({ packs: [packV('1.0.0', '1.0.0')] });
  const after = writeRepo({ packs: [packV('1.0.0', '1.0.0'), packV('1.1.0', '1.1.0')] });
  const l = newLauncher(before.index);
  const profile = l.profiles.create({ name: 'Packed', version: '0.2.0' });
  await l.installCatalogModpack('pack', { profileId: profile.id });
  updateModState(l.gameDir(profile.id), (s) => { s.lastLaunchedVersion = '0.2.0'; });
  l.settings.update({ contentSources: [after.index] });
  const offers = await l.checkModUpdates();
  assert.deepStrictEqual(brief(offers), [{ name: 'Packed', lines: ['Pack 1.0.0 → 1.1.0'], risky: false, skipped: false }]);
  await l.applyModUpdates(offers.map((o) => ({ profileId: o.profileId, lines: o.lines })));
  assert.strictEqual(l.profiles.get(profile.id).modpack.version, '1.1.0');
  assert.deepStrictEqual(folder(l, profile.id).map(([f]) => f), ['alpha-1.1.0.bhmod']);
});

test('updateOffer', () => {
  const plan = (p) => ({ offline: false, empty: false, changes: [], disable: [], enable: [], untouched: [], majorChange: false, ...p });
  const up = { id: 'a', name: 'A', kind: 'mod', from: '1.0.0', to: '1.1.0' };
  assert.strictEqual(updateOffer(plan({ offline: true, changes: [up] }), {}), null);
  assert.strictEqual(updateOffer(plan({ empty: true }), {}), null);
  // Only a change down, or only a mod turned off: not an update.
  assert.strictEqual(updateOffer(plan({ changes: [{ ...up, from: '1.1.0', to: '1.0.0' }] }), {}), null);
  assert.strictEqual(updateOffer(plan({ disable: [{ id: 'b', name: 'B', kind: 'mod', reason: 'r' }] }), {}), null);
  const file = { id: 'f', name: 'F', reason: 'file' };
  assert.deepStrictEqual(updateOffer(plan({ changes: [up], untouched: [file] }), {}),
    { lines: ['A 1.0.0 → 1.1.0'], risky: false, skipped: false, anySkipped: false, versions: { a: '1.1.0' } });
  assert.strictEqual(updateOffer(plan({ changes: [up], disable: [{ id: 'b', name: 'B', kind: 'mod', reason: 'r' }] }), {}).risky, true);
  assert.strictEqual(updateOffer(plan({ changes: [up, { ...up, id: 'c', from: '2.0.0', to: '1.0.0' }] }), {}).risky, true);
  assert.strictEqual(updateOffer(plan({ changes: [up], untouched: [{ id: 'p', name: 'P', reason: 'file', kind: 'pack', text: 'held back' }] }), {}).risky, true);
  const on = updateOffer(plan({ enable: [{ id: 'e', name: 'E' }] }), { skippedUpdates: { e: 'on' } });
  assert.deepStrictEqual(on, { lines: ['E will be turned back on'], risky: false, skipped: true, anySkipped: true, versions: { e: 'on' } });
});

test('the skip record survives a rewrite by launcher 0.7.0 code paths', async () => {
  const { l, gameDir } = await played(newerRepo);
  l.skipModUpdates((await l.checkModUpdates()).map((o) => ({ profileId: o.profileId, versions: o.versions })));
  updateModState(gameDir, (s) => { s.lastLaunchedVersion = '0.2.0'; });
  const raw = JSON.parse(fs.readFileSync(path.join(gameDir, '.launcher', 'mod-state.json'), 'utf8'));
  assert.deepStrictEqual(raw.skippedUpdates, { alpha: '1.1.0' });
});

test('automatic: an offer that repeats a skipped version is left to the pop-up', async () => {
  const twoRepo = writeRepo({ mods: [alpha('1.0.0'), alpha('1.1.0'), beta('1.0.0'), beta('1.1.0')] });
  const { l, id, output } = await played(newerRepo);
  await l.installCatalogMod(id, 'beta');
  l.skipModUpdates((await l.checkModUpdates()).map((o) => ({ profileId: o.profileId, versions: o.versions })));
  l.settings.update({ contentSources: [twoRepo.index], modUpdates: 'auto' });
  await l.catalog.get({ refresh: true });
  const forced = await l.checkModUpdates({ force: true });
  assert.deepStrictEqual(forced.map((o) => [o.skipped, o.anySkipped]), [[false, true]]);
  const run = await l.launch(id);
  assert.strictEqual(run.modsUpdated, null);
  assert.strictEqual(await waitForExit(l, run.runId), 0, output());
  assert.deepStrictEqual(folder(l, id).map(([f]) => f), ['alpha-1.0.0.bhmod', 'beta-1.0.0.bhmod']);
});

test('Play waits while an installation\'s mods are being updated; a running game in a shared folder blocks updates', async () => {
  const { l, id, gameDir, output } = await played(newerRepo);
  l.updatingMods.add(gameDir);
  await assert.rejects(l.launch(id), /being updated/);
  l.updatingMods.delete(gameDir);

  const twin = l.profiles.create({ name: 'Twin', version: '0.2.0', gameDir, env: { SAMPLE_GAME_SECONDS: '2' } });
  assert.strictEqual(l.gameDir(twin.id), gameDir);
  const shown = (await l.checkModUpdates()).filter((o) => o.profileId === id).map((o) => ({ profileId: o.profileId, lines: o.lines }));
  assert.strictEqual(shown.length, 1);
  const run = await l.launch(twin.id);
  assert.deepStrictEqual(await l.checkModUpdates(), []);
  const r = await l.applyModUpdates(shown);
  assert.deepStrictEqual([r.updated, r.failed.map((f) => f.name)], [[], ['World']]);
  assert.strictEqual(await waitForExit(l, run.runId), 0, output());
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', true]]);
});
