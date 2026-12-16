'use strict';
// End-to-end: build the dev repo, install versions, set up mods, launch the sample game.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Launcher } = require('../src/core/launcher');
const { build } = require('../tools/build-dev-repo');
const { tmpDir, writeMod, writeRepo } = require('./helpers');
const { readModState, updateModState, describeModMatch } = require('../src/core/mod-match');

const manifestPath = build(tmpDir('bh-repo-'));
const devCatalog = path.join(path.dirname(manifestPath), 'content-index.json');

// contentSource: the mod catalog (default: the dev repo's, on disk, so no test reaches the network).
function newLauncher(contentSource = devCatalog) {
  const l = new Launcher({ home: tmpDir(), launcherVersion: '0.1.0' });
  l.settings.update({ manifestUrl: manifestPath, playerName: 'Tester', contentSources: [contentSource] });
  return l;
}

function waitForExit(l, runId) {
  return new Promise((resolve) => {
    const onGame = (e) => { if (e.runId === runId && e.state === 'exited') { l.off('game', onGame); resolve(e.code); } };
    l.on('game', onGame);
  });
}

test('default profiles exist and settings persist', () => {
  const l = newLauncher();
  assert.deepStrictEqual(l.profiles.list().map((p) => p.id), ['latest-release', 'latest-snapshot']);
  assert.strictEqual(new Launcher({ home: l.paths.home }).settings.get().playerName, 'Tester');
});

test('lists versions from the manifest, newest first', async () => {
  const l = newLauncher();
  const r = await l.listVersions();
  assert.strictEqual(r.error, null);
  assert.deepStrictEqual(r.versions.map((v) => v.id), ['0.3.0-snap.1', '0.2.0', '0.1.0', '0.0.5-alpha']);
  assert.strictEqual(r.latest.release, '0.2.0');
});

test('missing version source is reported, not thrown', async () => {
  const l = new Launcher({ home: tmpDir() });
  l.settings.update({ manifestUrl: '' });
  const r = await l.listVersions();
  assert.match(r.error, /No version source/);
});

test('installs with progress, survives offline, uninstalls', async () => {
  const l = newLauncher();
  const phases = new Set();
  l.on('progress', (p) => phases.add(p.phase));
  await l.installVersion('0.1.0');
  assert.ok(phases.has('downloading') && phases.has('done'));
  assert.deepStrictEqual(l.versions.installedIds(), ['0.1.0']);
  // Go "offline": cached manifest is used and the installed version is still listed.
  l.settings.update({ manifestUrl: manifestPath });
  fs.renameSync(manifestPath, `${manifestPath}.bak`);
  try {
    const r = await l.listVersions();
    assert.strictEqual(r.offline, true);
    assert.ok(r.versions.find((v) => v.id === '0.1.0').installed);
  } finally {
    fs.renameSync(`${manifestPath}.bak`, manifestPath);
  }
  l.uninstallVersion('0.1.0');
  assert.deepStrictEqual(l.versions.installedIds(), []);
});

test('a tampered package fails the checksum and leaves nothing installed', async () => {
  const l = newLauncher();
  const pkg = path.join(path.dirname(manifestPath), 'packages', '0.0.5-alpha-any.zip');
  const original = fs.readFileSync(pkg);
  fs.appendFileSync(pkg, 'tampered');
  try {
    await assert.rejects(l.installVersion('0.0.5-alpha'), /Checksum mismatch/);
    assert.deepStrictEqual(l.versions.installedIds(), []);
  } finally {
    fs.writeFileSync(pkg, original);
  }
});

test('launches the latest release with mods in dependency order', async () => {
  const l = newLauncher();
  const profile = l.profiles.create({ name: 'Modded', version: 'latest-release', env: { SAMPLE_GAME_SECONDS: '0' } });
  const gameDir = l.gameDir(profile.id);
  const sampleMods = path.join(path.dirname(manifestPath), 'sample-mods');
  for (const f of fs.readdirSync(sampleMods)) l.mods.install(gameDir, path.join(sampleMods, f));

  const info = await l.modsFor(profile.id);
  assert.strictEqual(info.versionId, '0.2.0');
  assert.deepStrictEqual(info.issues, []);

  let output = '';
  l.on('log', (e) => { output += e.text; });
  const run = await l.launch(profile.id);
  const code = await waitForExit(l, run.runId);
  assert.strictEqual(code, 0, output);
  assert.match(output, /Player: Tester/);
  assert.match(output, /Loading 3 mod\(s\)/);
  const loaded = JSON.parse(fs.readFileSync(path.join(gameDir, '.launcher', 'mods.json'), 'utf8')).mods.map((m) => m.id);
  assert.ok(loaded.indexOf('more_ores') < loaded.indexOf('ore_tools'));
  assert.ok(fs.existsSync(run.logFile));
  assert.ok(l.profiles.get(profile.id).lastPlayed);
});

test('mod errors block launch unless safe mode or ignored', async () => {
  const l = newLauncher();
  const profile = l.profiles.create({ name: 'Old', version: '0.1.0', env: { SAMPLE_GAME_SECONDS: '0' } });
  const gameDir = l.gameDir(profile.id);
  writeMod(path.join(gameDir, 'mods'), { id: 'future', gameVersions: '>=9.0.0' });
  writeMod(path.join(gameDir, 'mods'), { id: 'fine' });
  await assert.rejects(l.launch(profile.id), (err) => err.code === 'MOD_ERRORS');

  let output = '';
  l.on('log', (e) => { output += e.text; });
  const safe = await l.launch(profile.id, { safeMode: true });
  await waitForExit(l, safe.runId);
  assert.match(output, /Safe mode/);

  const forced = await l.launch(profile.id, { ignoreModErrors: true });
  await waitForExit(l, forced.runId);
  assert.match(output, /\+ fine 1\.0\.0/);
  assert.doesNotMatch(output, /\+ future/);
});

test('versions without a mod API launch without mods', async () => {
  const l = newLauncher();
  const profile = l.profiles.create({ version: '0.0.5-alpha', env: { SAMPLE_GAME_SECONDS: '0' } });
  writeMod(path.join(l.gameDir(profile.id), 'mods'), { id: 'fine' });
  let output = '';
  l.on('log', (e) => { output += e.text; });
  const run = await l.launch(profile.id);
  await waitForExit(l, run.runId);
  assert.match(output, /No mods/);
  assert.strictEqual((await l.modsFor(profile.id)).modsSupported, false);
});

test('profiles: create, update, duplicate, remove, sanitise', () => {
  const l = newLauncher();
  const p = l.profiles.create({ name: '  My World  ', memoryMb: 99999999, resolution: { width: 'x', height: 900 } });
  assert.strictEqual(p.name, 'My World');
  assert.strictEqual(p.memoryMb, 65536);
  assert.strictEqual(p.resolution.width, 1280);
  const d = l.profiles.duplicate(p.id);
  assert.strictEqual(d.name, 'My World (copy)');
  l.profiles.update(d.id, { icon: 'diamond', env: { 'BAD KEY': 1, GOOD: 2 } });
  assert.deepStrictEqual(l.profiles.get(d.id).env, { GOOD: '2' });
  l.profiles.select(d.id);
  l.profiles.remove(d.id);
  assert.notStrictEqual(l.profiles.selectedId(), d.id);
});

// ---------- matching mods when the game version changes ----------

// Alpha 1.0.0 only runs on game 0.1.x; Alpha 2.0.0 on 0.2.0 and later.
const strictRepo = writeRepo({ mods: [
  { id: 'alpha', name: 'Alpha', version: '1.0.0', gameVersions: '>=0.1.0 <0.2.0' },
  { id: 'alpha', name: 'Alpha', version: '2.0.0', gameVersions: '>=0.2.0' },
] });
// Alpha 1.0.0 still runs on 0.2.0, but 2.0.0 is the newest that fits it.
const looseRepo = writeRepo({ mods: [
  { id: 'alpha', name: 'Alpha', version: '1.0.0', gameVersions: '>=0.1.0' },
  { id: 'alpha', name: 'Alpha', version: '2.0.0', gameVersions: '>=0.2.0' },
] });
const folder = (l, profileId) => l.mods.list(l.gameDir(profileId)).map((m) => [m.file, m.enabled]);
const lastLaunched = (l, profileId) => readModState(l.gameDir(profileId)).lastLaunchedVersion;

// An installation on game 0.2.0 last launched on 0.1.0, with the catalog's Alpha 1.0.0.
function movedInstallation(repo, version = '0.2.0') {
  const l = newLauncher(repo.index);
  const profile = l.profiles.create({ name: 'Moved', version, env: { SAMPLE_GAME_SECONDS: '0' } });
  const gameDir = l.gameDir(profile.id);
  l.mods.install(gameDir, repo.files['alpha@1.0.0']);
  updateModState(gameDir, (s) => { s.origins.alpha = 'catalog'; s.lastLaunchedVersion = '0.1.0'; });
  let output = '';
  l.on('log', (e) => { output += e.text; });
  return { l, id: profile.id, gameDir, output: () => output };
}

test('updateProfileVersion swaps mods to the new version', async () => {
  const l = newLauncher(strictRepo.index);
  const profile = l.profiles.create({ name: 'Edited', version: '0.1.0' });
  await l.installCatalogMod(profile.id, 'alpha');
  assert.deepStrictEqual(folder(l, profile.id), [['alpha-1.0.0.bhmod', true]]);
  const r = await l.updateProfileVersion(profile.id, '0.2.0');
  assert.strictEqual(r.profile.version, '0.2.0');
  assert.strictEqual(l.profiles.get(profile.id).version, '0.2.0');
  assert.deepStrictEqual(r.match.changed, [{ id: 'alpha', name: 'Alpha', kind: 'mod', from: '1.0.0', to: '2.0.0' }]);
  assert.deepStrictEqual(folder(l, profile.id), [['alpha-2.0.0.bhmod', true]]);

  // "latest-release" is kept as the setting and matched to the version it resolves to; matchMods false only sets it.
  const back = await l.updateProfileVersion(profile.id, '0.1.0', { matchMods: false });
  assert.deepStrictEqual([back.profile.version, back.match], ['0.1.0', null]);
  assert.deepStrictEqual(folder(l, profile.id), [['alpha-2.0.0.bhmod', true]]);
  const latest = await l.updateProfileVersion(profile.id, 'latest-release');
  assert.strictEqual(latest.profile.version, 'latest-release');
  assert.deepStrictEqual(latest.match.changed, []);
});

// The strict repo plus Alpha 2.1.0: what the catalog looks like after the player was shown a plan.
const laterRepo = writeRepo({ mods: [
  { id: 'alpha', name: 'Alpha', version: '1.0.0', gameVersions: '>=0.1.0 <0.2.0' },
  { id: 'alpha', name: 'Alpha', version: '2.0.0', gameVersions: '>=0.2.0' },
  { id: 'alpha', name: 'Alpha', version: '2.1.0', gameVersions: '>=0.2.0' },
] });

test('the edit dialog applies the plan it showed, even when the catalog changed since', async () => {
  const l = newLauncher(strictRepo.index);
  const profile = l.profiles.create({ name: 'Edited', version: '0.1.0' });
  await l.installCatalogMod(profile.id, 'alpha');
  const shown = await l.previewModMatch(profile.id, { version: '0.2.0' });
  assert.deepStrictEqual(shown.changes, [{ id: 'alpha', name: 'Alpha', kind: 'mod', from: '1.0.0', to: '2.0.0' }]);
  assert.deepStrictEqual(folder(l, profile.id), [['alpha-1.0.0.bhmod', true]], 'previewing changes nothing');
  l.settings.update({ contentSources: [laterRepo.index] });
  const r = await l.updateProfileVersion(profile.id, '0.2.0', { plan: shown });
  assert.deepStrictEqual([r.profile.version, r.match.changed.map((c) => c.to)], ['0.2.0', ['2.0.0']]);
  assert.deepStrictEqual(folder(l, profile.id), [['alpha-2.0.0.bhmod', true]]);
  // A plan made for another version is not used: it plans again.
  const back = await l.updateProfileVersion(profile.id, '0.1.0', { plan: shown });
  assert.deepStrictEqual(back.match.changed.map((c) => c.to), ['1.0.0']);
});

test('a shown plan that fails to apply leaves the installation on its old version with its old mods', async () => {
  const repo = writeRepo({ mods: [
    { id: 'alpha', name: 'Alpha', version: '1.0.0', gameVersions: '>=0.1.0 <0.2.0' },
    { id: 'alpha', name: 'Alpha', version: '2.0.0', gameVersions: '>=0.2.0' },
  ] });
  const l = newLauncher(repo.index);
  const profile = l.profiles.create({ name: 'Edited', version: '0.1.0' });
  await l.installCatalogMod(profile.id, 'alpha');
  const shown = await l.previewModMatch(profile.id, { version: '0.2.0' });
  fs.rmSync(repo.files['alpha@2.0.0']);
  await assert.rejects(l.updateProfileVersion(profile.id, '0.2.0', { plan: shown }));
  assert.strictEqual(l.profiles.get(profile.id).version, '0.1.0');
  assert.deepStrictEqual(folder(l, profile.id), [['alpha-1.0.0.bhmod', true]]);
});

test('previewModMatch downloads nothing and leaves the catalog alone for an installation without mods', async () => {
  const l = newLauncher(path.join(tmpDir(), 'gone', 'index.json'));
  const plain = l.profiles.create({ name: 'Plain', version: '0.1.0' });
  const p = await l.previewModMatch(plain.id, { version: '0.2.0' });
  assert.deepStrictEqual([p.versionId, p.offline, p.empty], ['0.2.0', false, true]);
  // With mods and no catalog: an offline plan.
  l.mods.install(l.gameDir(plain.id), strictRepo.files['alpha@1.0.0']);
  assert.strictEqual((await l.previewModMatch(plain.id, { version: '0.2.0' })).offline, true);
  // With the catalog: the plan, without downloading the new file.
  l.settings.update({ contentSources: [strictRepo.index] });
  const q = await l.previewModMatch(plain.id, { version: '0.2.0' });
  assert.deepStrictEqual(q.changes.map((c) => c.to), ['2.0.0']);
  const cache = l.paths.downloads;
  const files = [];
  const walk = (d) => { if (fs.existsSync(d)) for (const n of fs.readdirSync(d)) { const f = path.join(d, n); if (fs.statSync(f).isDirectory()) walk(f); else files.push(n); } };
  walk(cache);
  assert.deepStrictEqual(files, []);
});

test('launch with apply asks again when the plan differs from the one the player was shown', async () => {
  const { l, id, output } = movedInstallation(strictRepo);
  let shown;
  await assert.rejects(l.launch(id), (err) => { shown = describeModMatch(err.plan); return err.code === 'MOD_MATCH'; });
  l.settings.update({ contentSources: [laterRepo.index] });
  await l.catalog.get({ refresh: true }); // launch plans from the catalog as last fetched
  let again;
  await assert.rejects(l.launch(id, { matchMods: 'apply', shownLines: shown }), (err) => { again = err.plan; return err.code === 'MOD_MATCH'; });
  assert.deepStrictEqual(again.changes.map((c) => c.to), ['2.1.0']);
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', true]]);
  const run = await l.launch(id, { matchMods: 'apply', shownLines: describeModMatch(again) });
  assert.strictEqual(await waitForExit(l, run.runId), 0, output());
  assert.deepStrictEqual(folder(l, id), [['alpha-2.1.0.bhmod', true]]);
});

test('launch asks before changing mods when the version changed since last launch', async () => {
  const { l, id, gameDir } = movedInstallation(strictRepo);
  const before = folder(l, id);
  await assert.rejects(l.launch(id), (err) => {
    assert.strictEqual(err.code, 'MOD_MATCH');
    assert.strictEqual(err.plan.versionId, '0.2.0');
    assert.deepStrictEqual(err.plan.changes, [{ id: 'alpha', name: 'Alpha', kind: 'mod', from: '1.0.0', to: '2.0.0' }]);
    return true;
  });
  assert.deepStrictEqual(folder(l, id), before);
  assert.strictEqual(lastLaunched(l, id), '0.1.0');
  assert.strictEqual(l.runningGames().length, 0);
  assert.ok(!fs.existsSync(path.join(gameDir, '.launcher', 'mods.json')), 'the game was not started');
});

test('launch with matchMods apply swaps then starts and records the version', async () => {
  const { l, id, output } = movedInstallation(strictRepo);
  const run = await l.launch(id, { matchMods: 'apply' });
  assert.strictEqual(await waitForExit(l, run.runId), 0, output());
  assert.deepStrictEqual(folder(l, id), [['alpha-2.0.0.bhmod', true]]);
  assert.match(output(), /\+ alpha 2\.0\.0/);
  assert.strictEqual(lastLaunched(l, id), '0.2.0');
});

test('launch takes no other matchMods choice', async () => {
  const { l, id } = movedInstallation(looseRepo);
  await assert.rejects(l.launch(id, { matchMods: 'skip' }), /Unknown matchMods/);
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', true]]);
  assert.strictEqual(lastLaunched(l, id), '0.1.0');
});

test('second launch on the same version does not ask', async () => {
  const { l, id, output } = movedInstallation(looseRepo);
  await assert.rejects(l.launch(id), (err) => err.code === 'MOD_MATCH');
  const first = await l.launch(id, { matchMods: 'apply' });
  await waitForExit(l, first.runId);
  // The player puts Alpha 1.0.0 back: the match would change it again, but the version is the one last launched.
  l.mods.install(l.gameDir(id), looseRepo.files['alpha@1.0.0']);
  const second = await l.launch(id);
  assert.strictEqual(await waitForExit(l, second.runId), 0, output());
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', true]]);
  // A new installation with mods (never launched) is asked once, then not again.
  const fresh = l.profiles.create({ name: 'Fresh', version: '0.2.0', env: { SAMPLE_GAME_SECONDS: '0' } });
  l.mods.install(l.gameDir(fresh.id), looseRepo.files['alpha@1.0.0']);
  await assert.rejects(l.launch(fresh.id), (err) => err.code === 'MOD_MATCH');
  const run = await l.launch(fresh.id, { matchMods: 'apply' });
  await waitForExit(l, run.runId);
  const again = await l.launch(fresh.id);
  await waitForExit(l, again.runId);
  assert.deepStrictEqual(folder(l, fresh.id), [['alpha-2.0.0.bhmod', true]]);
  // An installation without mods is never asked.
  const plain = l.profiles.create({ name: 'Plain', version: '0.1.0', env: { SAMPLE_GAME_SECONDS: '0' } });
  const p = await l.launch(plain.id);
  await waitForExit(l, p.runId);
  assert.strictEqual(lastLaunched(l, plain.id), '0.1.0');
});

test('a latest-release installation asks when the release moved', async () => {
  const { l, id } = movedInstallation(strictRepo, 'latest-release');
  await assert.rejects(l.launch(id), (err) => err.code === 'MOD_MATCH' && err.plan.versionId === '0.2.0');
  assert.strictEqual(lastLaunched(l, id), '0.1.0');
});

test('offline falls through to the mod-errors check', async () => {
  const { l, id } = movedInstallation(strictRepo);
  l.settings.update({ contentSources: [path.join(tmpDir(), 'gone', 'index.json')] });
  await assert.rejects(l.launch(id), (err) => err.code === 'MOD_ERRORS' && err.issues.some((i) => i.modId === 'alpha'));
  assert.deepStrictEqual(folder(l, id), [['alpha-1.0.0.bhmod', true]]);
  assert.strictEqual(lastLaunched(l, id), '0.1.0');
});

test('a state file that cannot be read never stops a launch', async () => {
  const { l, id, gameDir, output } = movedInstallation(strictRepo);
  const file = path.join(gameDir, '.launcher', 'mod-state.json');
  fs.rmSync(file);
  fs.mkdirSync(path.join(file, 'inside'), { recursive: true }); // EISDIR on read, and it cannot be replaced
  // Read as empty: never launched with mods, so it asks (instead of failing with EISDIR).
  await assert.rejects(l.launch(id), (err) => err.code === 'MOD_MATCH');
  const run = await l.launch(id, { matchMods: 'apply' });
  assert.strictEqual(await waitForExit(l, run.runId), 0, output());
  assert.deepStrictEqual(folder(l, id), [['alpha-2.0.0.bhmod', true]]);
});

test('play anyway leaves out mods that need a left-out mod', async () => {
  const l = newLauncher();
  const profile = l.profiles.create({ name: 'Broken', version: '0.1.0', env: { SAMPLE_GAME_SECONDS: '0' } });
  const gameDir = l.gameDir(profile.id);
  const mods = path.join(gameDir, 'mods');
  writeMod(mods, { id: 'mod_a', gameVersions: '>=9.0.0' });
  writeMod(mods, { id: 'mod_b', dependencies: { mod_a: '*' } });
  writeMod(mods, { id: 'mod_c', dependencies: { mod_b: '*' } });
  writeMod(mods, { id: 'fine' });
  await assert.rejects(l.launch(profile.id), (err) => err.code === 'MOD_ERRORS');
  const run = await l.launch(profile.id, { ignoreModErrors: true });
  await waitForExit(l, run.runId);
  const loaded = JSON.parse(fs.readFileSync(path.join(gameDir, '.launcher', 'mods.json'), 'utf8')).mods.map((m) => m.id);
  assert.deepStrictEqual(loaded, ['fine']);
});

test('play anyway keeps a mod that only optionally needs a left-out mod', async () => {
  const l = newLauncher();
  const profile = l.profiles.create({ name: 'Broken', version: '0.1.0', env: { SAMPLE_GAME_SECONDS: '0' } });
  const gameDir = l.gameDir(profile.id);
  writeMod(path.join(gameDir, 'mods'), { id: 'mod_a', gameVersions: '>=9.0.0' });
  writeMod(path.join(gameDir, 'mods'), { id: 'mod_b', optionalDependencies: { mod_a: '*' } });
  const run = await l.launch(profile.id, { ignoreModErrors: true });
  await waitForExit(l, run.runId);
  const loaded = JSON.parse(fs.readFileSync(path.join(gameDir, '.launcher', 'mods.json'), 'utf8')).mods.map((m) => m.id);
  assert.deepStrictEqual(loaded, ['mod_b']);
});

test('launch reaches the catalog only for mods, and at most once in 10 minutes when it is unreachable', async () => {
  const l = newLauncher(path.join(tmpDir(), 'gone', 'index.json'));
  let refreshes = 0;
  const refresh = l.catalog.refresh.bind(l.catalog);
  l.catalog.refresh = (...a) => { refreshes++; return refresh(...a); };
  // No mods, version changed since last launch: nothing to match, the version is recorded.
  const plain = l.profiles.create({ name: 'Plain', version: '0.2.0', env: { SAMPLE_GAME_SECONDS: '0' } });
  updateModState(l.gameDir(plain.id), (s) => { s.lastLaunchedVersion = '0.1.0'; });
  await waitForExit(l, (await l.launch(plain.id)).runId);
  assert.deepStrictEqual([refreshes, lastLaunched(l, plain.id)], [0, '0.2.0']);
  // With mods and the catalog unreachable: launches go on, the version is not recorded, one fetch.
  const modded = l.profiles.create({ name: 'Modded', version: '0.2.0', env: { SAMPLE_GAME_SECONDS: '0' } });
  writeMod(path.join(l.gameDir(modded.id), 'mods'), { id: 'fine' });
  await waitForExit(l, (await l.launch(modded.id)).runId);
  await waitForExit(l, (await l.launch(modded.id)).runId);
  assert.deepStrictEqual([refreshes, lastLaunched(l, modded.id)], [1, null]);
});

test('prepare readies an installation without starting the game (the Server app runs a server from it)', async () => {
  const l = newLauncher();
  const profile = l.profiles.create({ name: 'Server', version: 'latest-release' });
  const gameDir = l.gameDir(profile.id);
  const sampleMods = path.join(path.dirname(manifestPath), 'sample-mods');
  for (const f of fs.readdirSync(sampleMods)) l.mods.install(gameDir, path.join(sampleMods, f));
  const p = await l.prepare(profile.id);
  assert.strictEqual(p.versionId, '0.2.0');
  assert.strictEqual(p.gameDir, gameDir);
  assert.strictEqual(p.versionDir, l.paths.versionDir('0.2.0'));
  assert.ok(fs.existsSync(path.join(p.versionDir, 'version.json')), 'the version is installed');
  assert.strictEqual(p.versionJson.id, '0.2.0');
  assert.strictEqual(JSON.parse(fs.readFileSync(p.modsManifest, 'utf8')).mods.length, 3);
  assert.strictEqual(p.profile.id, profile.id);
  assert.deepStrictEqual(l.runningGames(), []);
  assert.ok(!l.profiles.get(profile.id).lastPlayed, 'nothing was played');
  // The launched version is recorded only when asked (a game or a server did start).
  const { readModState } = require('../src/core/mod-match');
  assert.strictEqual(readModState(gameDir).lastLaunchedVersion, null);
  l.recordLaunched(gameDir, p.versionId);
  assert.strictEqual(readModState(gameDir).lastLaunchedVersion, '0.2.0');
  // Mod problems stop it as they stop a launch.
  writeMod(path.join(gameDir, 'mods'), { id: 'future', gameVersions: '>=9.0.0' });
  await assert.rejects(l.prepare(profile.id), (err) => err.code === 'MOD_ERRORS');
});
