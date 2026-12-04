'use strict';
// End-to-end: build the dev repo, install versions, set up mods, launch the sample game.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Launcher } = require('../src/core/launcher');
const { build } = require('../tools/build-dev-repo');
const { tmpDir, writeMod } = require('./helpers');

const manifestPath = build(tmpDir('bh-repo-'));

function newLauncher() {
  const l = new Launcher({ home: tmpDir(), launcherVersion: '0.1.0' });
  l.settings.update({ manifestUrl: manifestPath, playerName: 'Tester' });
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
