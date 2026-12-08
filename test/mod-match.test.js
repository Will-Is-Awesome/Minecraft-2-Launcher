'use strict';
// Matching an installation's catalog mods and pack to its game version.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const { Launcher } = require('../src/core/launcher');
const { describeModMatch, readModState } = require('../src/core/mod-match');
const { tmpDir, writeMod } = require('./helpers');

const MAJOR_LINE = 'Blocks and items a mod no longer has will be missing from worlds in this installation.';

// A version source with game versions that only need a version file (nothing is installed or launched).
const GAME_VERSIONS = [
  { id: '0.9.0', modApi: null, date: '2025-01-01' },
  { id: '2.3.0', modApi: '1.2.0', date: '2026-01-01' },
  { id: '2.4.0', modApi: '1.2.0', date: '2026-04-01' },
  { id: '2.5.0-snapshot.7', modApi: '1.3.0', date: '2026-07-01', type: 'snapshot' },
  { id: '2.5.0', modApi: '1.3.0', date: '2026-08-01' },
];
function writeVersionSource() {
  const dir = tmpDir('bh-versions-');
  const manifest = { schemaVersion: 1, latest: { release: '2.5.0', snapshot: '2.5.0-snapshot.7' }, versions: [] };
  for (const v of GAME_VERSIONS) {
    const type = v.type || 'release';
    const releaseTime = new Date(v.date).toISOString();
    manifest.versions.push({ id: v.id, type, url: `${v.id}.json`, releaseTime });
    fs.writeFileSync(path.join(dir, `${v.id}.json`), JSON.stringify({
      schemaVersion: 1, id: v.id, type, releaseTime, packages: {}, launch: { executable: 'game' }, ...(v.modApi ? { modApi: v.modApi } : {}),
    }));
  }
  fs.writeFileSync(path.join(dir, 'version_manifest.json'), JSON.stringify(manifest));
  return path.join(dir, 'version_manifest.json');
}
const versionSource = writeVersionSource();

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

function newLauncher(source) {
  const l = new Launcher({ home: tmpDir(), launcherVersion: '0.7.0' });
  l.settings.update({ manifestUrl: versionSource, playerName: 'Tester', contentSources: [source] });
  return l;
}

// Every file under a folder with its sha256, to prove nothing changed.
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else out[path.relative(dir, full)] = sha256(fs.readFileSync(full));
    }
  };
  walk(dir);
  return out;
}

// The mods folder as [file, enabled] pairs.
const folder = (l, profileId) => l.mods.list(l.gameDir(profileId)).map((m) => [m.file, m.enabled]);

const ALPHA = [
  { id: 'alpha', name: 'Alpha', version: '1.0.0', gameVersions: '>=2.3.0' },
  { id: 'alpha', name: 'Alpha', version: '2.0.0', gameVersions: '>=2.5.0' },
];

async function setup(repoSpec, version = '2.4.0') {
  const repo = writeRepo(repoSpec);
  const l = newLauncher(repo.index);
  const profile = l.profiles.create({ name: 'P', version });
  return { l, repo, id: profile.id, gameDir: l.gameDir(profile.id) };
}

const emptyLists = { changes: [], disable: [], enable: [], untouched: [] };

test('moves a catalog mod up when the game moves up', async () => {
  const { l, id } = await setup({ mods: ALPHA });
  await l.installCatalogMod(id, 'alpha');
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', true]]);
  l.profiles.update(id, { version: '2.5.0' });
  const plan = await l.planModMatch(id);
  assert.deepStrictEqual(plan, {
    profileId: id, versionId: '2.5.0', modApi: '1.3.0', offline: false, empty: false,
    ...emptyLists, changes: [{ id: 'alpha', name: 'Alpha', kind: 'mod', from: '1.0.0', to: '2.0.0' }], majorChange: true,
  });
  const r = await l.applyModMatch(plan);
  assert.deepStrictEqual(r, { changed: plan.changes, disabled: [], enabled: [] });
  assert.deepStrictEqual(folder(l, id), [['alpha-2.0.0.bhmod', true]]);
});

test('moves a catalog mod down when the game moves down', async () => {
  const { l, id } = await setup({ mods: ALPHA }, '2.5.0');
  await l.installCatalogMod(id, 'alpha');
  assert.deepStrictEqual(folder(l, id), [['alpha-2.0.0.bhmod', true]]);
  const plan = await l.planModMatch(id, { versionId: '2.4.0' });
  assert.deepStrictEqual([plan.versionId, plan.modApi, plan.changes, plan.majorChange],
    ['2.4.0', '1.2.0', [{ id: 'alpha', name: 'Alpha', kind: 'mod', from: '2.0.0', to: '1.0.0' }], true]);
  await l.applyModMatch(plan);
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', true]]);
});

test('changes nothing while planning', async () => {
  const { l, id, gameDir } = await setup({ mods: ALPHA });
  await l.installCatalogMod(id, 'alpha');
  const before = snapshot(gameDir);
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.strictEqual(plan.changes.length, 1);
  assert.deepStrictEqual(snapshot(gameDir), before);
  assert.strictEqual(l.profiles.get(id).version, '2.4.0');
});

test('disables, not deletes, a mod with no fitting version', async () => {
  const { l, id, gameDir } = await setup({ mods: [{ id: 'alpha', name: 'Alpha', version: '1.0.0', gameVersions: '>=2.3.0 <2.5.0' }] });
  await l.installCatalogMod(id, 'alpha');
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual(plan, {
    profileId: id, versionId: '2.5.0', modApi: '1.3.0', offline: false, empty: false,
    ...emptyLists, disable: [{ id: 'alpha', name: 'Alpha', kind: 'mod', reason: 'no version works with game 2.5.0' }], majorChange: false,
  });
  const r = await l.applyModMatch(plan);
  assert.deepStrictEqual(r.disabled, plan.disable);
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', false]]);
  assert.ok(fs.existsSync(path.join(gameDir, 'mods', '.disabled', 'alpha-1.0.0.bhmod')));
  assert.deepStrictEqual(readModState(gameDir).autoDisabled, ['alpha']);
});

test('turns a launcher-disabled mod back on when a version fits again', async () => {
  const { l, id, gameDir } = await setup({ mods: [{ id: 'alpha', name: 'Alpha', version: '1.0.0', gameVersions: '>=2.3.0 <2.5.0' }] });
  await l.installCatalogMod(id, 'alpha');
  await l.applyModMatch(await l.planModMatch(id, { versionId: '2.5.0' }));
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', false]]);
  const plan = await l.planModMatch(id, { versionId: '2.4.0' });
  assert.deepStrictEqual(plan, {
    profileId: id, versionId: '2.4.0', modApi: '1.2.0', offline: false, empty: false,
    ...emptyLists, enable: [{ id: 'alpha', name: 'Alpha' }], majorChange: false,
  });
  const r = await l.applyModMatch(plan);
  assert.deepStrictEqual(r.enabled, [{ id: 'alpha', name: 'Alpha' }]);
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', true]]);
  assert.deepStrictEqual(readModState(gameDir).autoDisabled, []);
});

test('leaves a player-disabled mod off but swaps its version', async () => {
  const { l, id, gameDir } = await setup({ mods: ALPHA });
  await l.installCatalogMod(id, 'alpha');
  l.mods.setEnabled(gameDir, 'alpha-1.0.0.bhmod', false);
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual([plan.changes, plan.disable, plan.enable],
    [[{ id: 'alpha', name: 'Alpha', kind: 'mod', from: '1.0.0', to: '2.0.0' }], [], []]);
  await l.applyModMatch(plan);
  assert.deepStrictEqual(folder(l, id), [['alpha-2.0.0.bhmod', false]]);
  assert.deepStrictEqual(readModState(gameDir).autoDisabled, []);
  // A version that fits again never turns a mod the player turned off back on.
  const back = await l.planModMatch(id, { versionId: '2.4.0' });
  assert.deepStrictEqual([back.changes.map((c) => c.to), back.enable], [['1.0.0'], []]);
});

test('leaves a file-installed mod alone, even under a catalog id', async () => {
  const { l, id, gameDir } = await setup({ mods: ALPHA });
  // A fork with the catalog's id and version but other bytes, copied in before 0.7.0 (no origin record).
  const fork = writeMod(tmpDir(), { id: 'alpha', name: 'Alpha (fork)', version: '1.0.0', gameVersions: '>=2.3.0', description: 'my fork' });
  l.mods.install(gameDir, fork);
  const before = snapshot(gameDir);
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual(plan, {
    profileId: id, versionId: '2.5.0', modApi: '1.3.0', offline: false, empty: true,
    ...emptyLists, untouched: [{ id: 'alpha', name: 'Alpha (fork)', reason: 'file' }], majorChange: false,
  });
  await l.applyModMatch(plan);
  assert.deepStrictEqual(snapshot(gameDir), before);
});

test('treats an unrecorded mod with a catalog sha256 as the catalog\'s', async () => {
  const { l, id, repo, gameDir } = await setup({ mods: ALPHA });
  fs.mkdirSync(path.join(gameDir, 'mods'), { recursive: true });
  fs.copyFileSync(repo.files['alpha@1.0.0'], path.join(gameDir, 'mods', 'alpha-1.0.0.bhmod'));
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual([plan.changes, plan.untouched], [[{ id: 'alpha', name: 'Alpha', kind: 'mod', from: '1.0.0', to: '2.0.0' }], []]);
  await l.applyModMatch(plan);
  assert.deepStrictEqual(folder(l, id), [['alpha-2.0.0.bhmod', true]]);
});

test('picks an older version of a mod when its newest needs a dependency version that does not fit', async () => {
  const { l, id } = await setup({ mods: [
    { id: 'lib', name: 'Lib', version: '1.0.0', gameVersions: '>=2.3.0' },
    { id: 'lib', name: 'Lib', version: '2.0.0', gameVersions: '>=2.6.0' },
    { id: 'app', name: 'App', version: '1.0.0', gameVersions: '>=2.3.0', dependencies: { lib: '^1.0.0' } },
    { id: 'app', name: 'App', version: '1.5.0', gameVersions: '>=2.5.0', dependencies: { lib: '^1.0.0' } },
    { id: 'app', name: 'App', version: '2.0.0', gameVersions: '>=2.5.0', dependencies: { lib: '^2.0.0' } },
  ] });
  await l.installCatalogMod(id, 'app');
  assert.deepStrictEqual(folder(l, id), [['app-1.0.0.bhmod', true], ['lib-1.0.0.bhmod', true]]);
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual([plan.changes, plan.disable, plan.majorChange], [[{ id: 'app', name: 'App', kind: 'mod', from: '1.0.0', to: '1.5.0' }], [], false]);
  await l.applyModMatch(plan);
  assert.deepStrictEqual(folder(l, id), [['app-1.5.0.bhmod', true], ['lib-1.0.0.bhmod', true]]);
});

test('keeps a dependency at an older version rather than turning off the mod that needs it', async () => {
  const { l, id } = await setup({ mods: [
    { id: 'lib', name: 'Lib', version: '1.0.0', gameVersions: '>=2.3.0' },
    { id: 'lib', name: 'Lib', version: '2.0.0', gameVersions: '>=2.5.0' },
    { id: 'app', name: 'App', version: '1.0.0', gameVersions: '>=2.3.0', dependencies: { lib: '^1.0.0' } },
  ] });
  await l.installCatalogMod(id, 'app');
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual([plan.empty, plan.changes, plan.disable], [true, [], []]);
});

test('disables a mod whose dependency cannot be met and says which', async () => {
  const { l, id, gameDir } = await setup({ mods: [
    { id: 'lib', name: 'Lib', version: '1.0.0', gameVersions: '>=2.3.0 <2.5.0' },
    { id: 'app', name: 'App', version: '1.0.0', gameVersions: '>=2.3.0', dependencies: { lib: '^1.0.0' } },
  ] });
  await l.installCatalogMod(id, 'app');
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual(plan.disable, [
    { id: 'app', name: 'App', kind: 'mod', reason: 'it needs Lib, which will be turned off' },
    { id: 'lib', name: 'Lib', kind: 'mod', reason: 'no version works with game 2.5.0' },
  ]);
  await l.applyModMatch(plan);
  assert.deepStrictEqual(folder(l, id), [['app-1.0.0.bhmod', false], ['lib-1.0.0.bhmod', false]]);
  assert.deepStrictEqual(readModState(gameDir).autoDisabled, ['app', 'lib']);
  // Both come back together when the game moves back.
  const back = await l.planModMatch(id, { versionId: '2.4.0' });
  assert.deepStrictEqual(back.enable, [{ id: 'app', name: 'App' }, { id: 'lib', name: 'Lib' }]);
});

const PACK = (v1Range = '>=2.3.0') => ({
  mods: [{ id: 'extra', name: 'Extra', version: '1.0.0', gameVersions: '>=2.3.0' }],
  packs: [
    { id: 'starter', name: 'Starter', version: '1.0.0', gameVersions: v1Range, mods: [{ id: 'alpha', name: 'Alpha', version: '1.0.0', gameVersions: '>=2.3.0' }] },
    ...(v1Range === '>=2.3.0' ? [{ id: 'starter', name: 'Starter', version: '2.0.0', gameVersions: '>=2.5.0', mods: [
      { id: 'alpha', name: 'Alpha', version: '2.0.0', gameVersions: '>=2.5.0' },
      { id: 'beta', name: 'Beta', version: '1.0.0', gameVersions: '>=2.5.0' },
    ] }] : []),
  ],
});

test('swaps a pack and its mods together', async () => {
  const { l, id, gameDir } = await setup(PACK());
  await l.installCatalogModpack('starter', { profileId: id });
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', true]]);
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual([plan.changes, plan.disable, plan.enable, plan.majorChange],
    [[{ id: 'starter', name: 'Starter', kind: 'pack', from: '1.0.0', to: '2.0.0' }], [], [], true]);
  await l.applyModMatch(plan);
  assert.deepStrictEqual(folder(l, id), [['alpha-2.0.0.bhmod', true], ['beta-1.0.0.bhmod', true]]);
  assert.strictEqual(l.modpacks.installed(gameDir).version, '2.0.0');
  assert.strictEqual(l.profiles.get(id).modpack.version, '2.0.0');
});

test('disables the pack\'s mods when no pack version fits', async () => {
  const { l, id, gameDir } = await setup(PACK('>=2.3.0 <2.5.0'));
  await l.installCatalogModpack('starter', { profileId: id });
  await l.installCatalogMod(id, 'extra');
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual([plan.changes, plan.disable],
    [[], [{ id: 'starter', name: 'Starter', kind: 'pack', reason: 'no version works with game 2.5.0' }]]);
  await l.applyModMatch(plan);
  assert.deepStrictEqual(folder(l, id), [['extra-1.0.0.bhmod', true], ['alpha-1.0.0.bhmod', false]]);
  assert.deepStrictEqual(readModState(gameDir).autoDisabled, ['alpha']);
  assert.strictEqual(l.modpacks.installed(gameDir).version, '1.0.0');
});

test('does nothing when the catalog cannot be reached', async () => {
  const { l, id, gameDir } = await setup({ mods: ALPHA });
  await l.installCatalogMod(id, 'alpha');
  l.settings.update({ contentSources: [path.join(tmpDir(), 'gone', 'index.json')] });
  const before = snapshot(gameDir);
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual(plan, { profileId: id, versionId: '2.5.0', modApi: '1.3.0', offline: true, empty: true, ...emptyLists, majorChange: false });
  await l.applyModMatch(plan);
  assert.deepStrictEqual(snapshot(gameDir), before);
});

test('does nothing for a game version without a mod API', async () => {
  const { l, id, gameDir } = await setup({ mods: ALPHA });
  await l.installCatalogMod(id, 'alpha');
  const before = snapshot(gameDir);
  const plan = await l.planModMatch(id, { versionId: '0.9.0' });
  assert.deepStrictEqual(plan, { profileId: id, versionId: '0.9.0', modApi: null, offline: false, empty: true, ...emptyLists, majorChange: false });
  await l.applyModMatch(plan);
  assert.deepStrictEqual(snapshot(gameDir), before);
});

test('works with a snapshot game version', async () => {
  const { l, id } = await setup({ mods: [...ALPHA, { id: 'alpha', name: 'Alpha', version: '2.1.0', gameVersions: '>=2.5.0-snapshot.7' }] });
  await l.installCatalogMod(id, 'alpha');
  const plan = await l.planModMatch(id, { versionId: '2.5.0-snapshot.7' });
  assert.deepStrictEqual(plan.changes, [{ id: 'alpha', name: 'Alpha', kind: 'mod', from: '1.0.0', to: '2.1.0' }]);
});

test('a failed download changes nothing', async () => {
  const { l, id, repo, gameDir } = await setup({ mods: [...ALPHA,
    { id: 'beta', name: 'Beta', version: '1.0.0', gameVersions: '>=2.3.0' },
    { id: 'beta', name: 'Beta', version: '2.0.0', gameVersions: '>=2.5.0' }] });
  await l.installCatalogMod(id, 'alpha');
  await l.installCatalogMod(id, 'beta');
  fs.rmSync(repo.files['beta@2.0.0']);
  const before = snapshot(gameDir);
  await assert.rejects(l.planModMatch(id, { versionId: '2.5.0' }));
  assert.deepStrictEqual(snapshot(gameDir), before);
});

test('describeModMatch', () => {
  const plan = {
    profileId: 'p', versionId: '2.5.0', modApi: '1.3.0', offline: false, empty: false,
    changes: [{ id: 'starter', name: 'Starter', kind: 'pack', from: '1.0.0', to: '2.0.0' }, { id: 'alpha', name: 'Alpha', kind: 'mod', from: '1.0.0', to: '1.1.0' }],
    disable: [{ id: 'lib', name: 'Lib', kind: 'mod', reason: 'no version works with game 2.5.0' }],
    enable: [{ id: 'beta', name: 'Beta' }],
    untouched: [{ id: 'fork', name: 'Fork', reason: 'file' }],
    majorChange: true,
  };
  assert.deepStrictEqual(describeModMatch(plan), [
    'Starter 1.0.0 → 2.0.0',
    'Alpha 1.0.0 → 1.1.0',
    'Lib will be turned off: no version works with game 2.5.0',
    'Beta will be turned back on',
    'Fork was installed from a file and is left as it is',
    MAJOR_LINE,
  ]);
  assert.deepStrictEqual(describeModMatch({ ...plan, majorChange: false, changes: [], disable: [], enable: [], untouched: [] }), []);
});

test('records the origin', async () => {
  const { l, id, gameDir } = await setup({ mods: ALPHA });
  await l.installCatalogMod(id, 'alpha');
  const own = writeMod(tmpDir(), { id: 'mine', name: 'Mine', version: '1.0.0' });
  const added = l.installModFile(id, own);
  assert.strictEqual(added.manifest.id, 'mine');
  assert.deepStrictEqual(readModState(gameDir).origins, { alpha: 'catalog', mine: 'file' });
  l.removeMod(id, 'alpha-1.0.0.bhmod', true);
  l.removeMod(id, 'mine-1.0.0.bhmod', true);
  assert.deepStrictEqual(readModState(gameDir).origins, {});
  assert.deepStrictEqual(folder(l, id), []);
});

// ---------- fix round 1 ----------

const PACK_ADDS_BETA = {
  mods: [{ id: 'beta', name: 'Beta', version: '1.0.0', gameVersions: '>=2.3.0' }],
  packs: [
    { id: 'starter', name: 'Starter', version: '1.0.0', gameVersions: '>=2.3.0', mods: [{ id: 'alpha', name: 'Alpha', version: '1.0.0', gameVersions: '>=2.3.0' }] },
    { id: 'starter', name: 'Starter', version: '2.0.0', gameVersions: '>=2.5.0', mods: [
      { id: 'alpha', name: 'Alpha', version: '2.0.0', gameVersions: '>=2.5.0' },
      { id: 'beta', name: 'Beta', version: '2.0.0', gameVersions: '>=2.5.0' },
    ] },
  ],
};

test('leaves a pack as it is when its new version includes a mod installed from a file', async () => {
  const { l, id, gameDir } = await setup(PACK_ADDS_BETA);
  await l.installCatalogModpack('starter', { profileId: id });
  l.installModFile(id, writeMod(tmpDir(), { id: 'beta', name: 'Beta (fork)', version: '1.5.0', description: 'my fork' }));
  const before = snapshot(gameDir);
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual(snapshot(gameDir), before);
  assert.deepStrictEqual([plan.changes, plan.disable, plan.enable, plan.empty], [[], [], [], true]);
  assert.deepStrictEqual(describeModMatch(plan), [
    'Beta (fork) was installed from a file and is left as it is',
    'Starter is left as it is: its new version includes Beta (fork), which you installed from a file',
  ]);
  await l.applyModMatch(plan);
  assert.deepStrictEqual(snapshot(gameDir), before);
});

test('a catalog mod that a new pack version includes becomes the pack\'s', async () => {
  const { l, id, gameDir } = await setup(PACK_ADDS_BETA);
  await l.installCatalogModpack('starter', { profileId: id });
  await l.installCatalogMod(id, 'beta');
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual([plan.changes, plan.disable, plan.untouched],
    [[{ id: 'starter', name: 'Starter', kind: 'pack', from: '1.0.0', to: '2.0.0' }], [], []]);
  await l.applyModMatch(plan);
  assert.deepStrictEqual(folder(l, id), [['alpha-2.0.0.bhmod', true], ['beta-2.0.0.bhmod', true]]);
  assert.deepStrictEqual(l.modpacks.installed(gameDir).mods, [{ id: 'alpha', file: 'alpha-2.0.0.bhmod' }, { id: 'beta', file: 'beta-2.0.0.bhmod' }]);
  assert.deepStrictEqual(readModState(gameDir).origins, {});
});

test('planning does not throw on a mod or pack record with an invalid version', async () => {
  const { l, id, gameDir } = await setup(PACK());
  await l.installCatalogModpack('starter', { profileId: id });
  writeMod(path.join(gameDir, 'mods'), { id: 'alpha', version: 'banana' }, { fileName: 'broken.bhmod' });
  const record = l.modpacks.installed(gameDir);
  fs.writeFileSync(path.join(gameDir, '.launcher', 'modpack.json'), JSON.stringify({ ...record, version: 'one' }));
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual([plan.changes, plan.majorChange], [[{ id: 'starter', name: 'Starter', kind: 'pack', from: 'one', to: '2.0.0' }], true]);
});

test('moves a dependency back up when the mod that held it down is turned off', async () => {
  const { l, id } = await setup({ mods: [
    { id: 'lib', name: 'Lib', version: '1.0.0', gameVersions: '>=2.3.0' },
    { id: 'lib', name: 'Lib', version: '2.0.0', gameVersions: '>=2.5.0' },
    { id: 'base', name: 'Base', version: '1.0.0', gameVersions: '>=2.3.0 <2.5.0' },
    { id: 'app', name: 'App', version: '1.0.0', gameVersions: '>=2.3.0', dependencies: { lib: '^1.0.0', base: '^1.0.0' } },
  ] });
  await l.installCatalogMod(id, 'app');
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual(plan.changes, [{ id: 'lib', name: 'Lib', kind: 'mod', from: '1.0.0', to: '2.0.0' }]);
  assert.deepStrictEqual(plan.disable.map((d) => [d.id, d.reason]), [['app', 'it needs Base, which will be turned off'], ['base', 'no version works with game 2.5.0']]);
});

test('says which version of a dependency is in the way when no version fits it', async () => {
  const { l, id } = await setup({ mods: [
    { id: 'app', name: 'App', version: '1.0.0', gameVersions: '>=2.3.0 <2.5.0' },
    { id: 'app', name: 'App', version: '2.0.0', gameVersions: '>=2.5.0', dependencies: { lib: '^2.0.0' } },
  ] });
  await l.installCatalogMod(id, 'app');
  l.installModFile(id, writeMod(tmpDir(), { id: 'lib', name: 'Lib', version: '1.0.0' }));
  const plan = await l.planModMatch(id, { versionId: '2.5.0' });
  assert.deepStrictEqual(plan.disable, [{ id: 'app', name: 'App', kind: 'mod', reason: 'it needs Lib ^2.0.0, but this installation will have Lib 1.0.0' }]);
});

test('a failed pack download changes nothing', async () => {
  const { l, id, repo, gameDir } = await setup(PACK());
  await l.installCatalogModpack('starter', { profileId: id });
  fs.rmSync(repo.files['pack:starter@2.0.0']);
  const before = snapshot(gameDir);
  await assert.rejects(l.planModMatch(id, { versionId: '2.5.0' }));
  assert.deepStrictEqual(snapshot(gameDir), before);
});
