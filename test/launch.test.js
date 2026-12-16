'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { splitArgs, expandArguments, buildLaunchPlan, resolveExecutable } = require('../src/core/launch');
const { safeEntryPath } = require('../src/core/zip');
const { resolveRef } = require('../src/core/download');

test('splitArgs handles quotes', () => {
  assert.deepStrictEqual(splitArgs(`--a 1 --name "Big World" --e ''`), ['--a', '1', '--name', 'Big World', '--e', '']);
  assert.deepStrictEqual(splitArgs('   '), []);
  assert.throws(() => splitArgs('"open'), /Unclosed/);
});

test('expandArguments substitutes vars and honours conditions', () => {
  const t = ['--dir', '${game_dir}', { when: 'fullscreen', value: ['--fullscreen'] }, { when: 'mods', value: '--mods=${mods_manifest}' }];
  assert.deepStrictEqual(expandArguments(t, { game_dir: '/g', mods_manifest: '/m' }, { fullscreen: false, mods: true }), ['--dir', '/g', '--mods=/m']);
});

test('executables cannot escape the version folder', () => {
  assert.throws(() => resolveExecutable({ executable: '../../bin/sh' }, '/v/1'), /escapes/);
  assert.strictEqual(resolveExecutable({ executable: { linux: 'bh', default: 'x' } }, '/v/1', 'linux').command, path.resolve('/v/1/bh'));
  const exe = { executable: { 'darwin-arm64': 'arm/B', 'darwin-x64': 'intel/B' } };
  assert.strictEqual(resolveExecutable(exe, '/v', 'darwin', 'x64').command, path.resolve('/v/intel/B'));
});

test('buildLaunchPlan produces the default contract', () => {
  const plan = buildLaunchPlan({
    versionJson: { id: '0.1.0', modApi: '1.0.0', launch: { executable: 'bin/game' } },
    versionDir: '/v/0.1.0',
    profile: { resolution: { width: 800, height: 600, fullscreen: true }, memoryMb: 2048, extraArgs: '--x-debug "a b"', env: { FOO: 'bar' } },
    gameDir: '/g',
    settings: { playerName: 'Steve' },
    modsManifest: '/g/.launcher/mods.json',
    launcherVersion: '0.1.0',
  });
  assert.strictEqual(plan.command, path.resolve('/v/0.1.0/bin/game'));
  assert.deepStrictEqual(plan.args, ['--game-version', '0.1.0', '--game-dir', '/g', '--player-name', 'Steve', '--width', '800', '--height', '600', '--max-memory', '2048', '--fullscreen', '--mods-manifest', '/g/.launcher/mods.json', '--x-debug', 'a b']);
  assert.strictEqual(plan.env.FOO, 'bar');
  assert.strictEqual(plan.env.BLOCKHAVEN_MODS_MANIFEST, '/g/.launcher/mods.json');
});

test('safe mode drops the mods manifest', () => {
  const plan = buildLaunchPlan({
    versionJson: { id: '0.1.0', launch: { executable: 'game' } }, versionDir: '/v', gameDir: '/g',
    profile: { resolution: { width: 1, height: 1, fullscreen: false }, memoryMb: 1, extraArgs: '' },
    settings: { playerName: 'P' }, modsManifest: '/m', safeMode: true, launcherVersion: '0',
  });
  assert.ok(plan.args.includes('--safe-mode'));
  assert.ok(!plan.args.includes('--mods-manifest'));
});

test('zip entries cannot escape the destination', () => {
  assert.throws(() => safeEntryPath('/d', '../evil'), /Unsafe/);
  assert.throws(() => safeEntryPath('/d', '/etc/passwd'), /Unsafe/);
  assert.throws(() => safeEntryPath('/d', 'a\\..\\..\\b'), /Unsafe/);
  assert.strictEqual(safeEntryPath('/d', 'a/b.txt'), path.resolve('/d/a/b.txt'));
});

test('resolveRef handles URLs and paths', () => {
  assert.strictEqual(resolveRef('https://h.example/a/version_manifest.json', 'versions/1.json'), 'https://h.example/a/versions/1.json');
  assert.strictEqual(resolveRef('https://h.example/a/versions/1.json', '../packages/p.zip'), 'https://h.example/a/packages/p.zip');
  // Local paths come back absolute (on Windows that adds the drive letter, e.g. D:\repo\...).
  assert.strictEqual(resolveRef('/repo/versions/1.json', '../packages/p.zip'), path.resolve('/repo/packages/p.zip'));
});

test('extractZip restores safe symlinks and rejects escaping ones', { skip: process.platform === 'win32' }, () => {
  const fs = require('fs');
  const { execFileSync } = require('child_process');
  const { extractZip } = require('../src/core/zip');
  const { tmpDir } = require('./helpers');
  const src = tmpDir();
  fs.mkdirSync(path.join(src, 'Versions', 'A'), { recursive: true });
  fs.writeFileSync(path.join(src, 'Versions', 'A', 'lib'), 'x');
  fs.symlinkSync('A', path.join(src, 'Versions', 'Current'));
  const zip = path.join(tmpDir(), 'a.zip');
  execFileSync('zip', ['-qry', zip, '.'], { cwd: src });
  const out = tmpDir();
  extractZip(zip, out);
  assert.strictEqual(fs.readlinkSync(path.join(out, 'Versions', 'Current')), 'A');
  assert.strictEqual(fs.readFileSync(path.join(out, 'Versions', 'Current', 'lib'), 'utf8'), 'x');

  const bad = tmpDir();
  fs.symlinkSync('../../../etc', path.join(bad, 'evil'));
  const badZip = path.join(tmpDir(), 'b.zip');
  execFileSync('zip', ['-qry', badZip, '.'], { cwd: bad });
  assert.throws(() => extractZip(badZip, tmpDir()), /Unsafe symlink/);
});

const planFor = (id, extra = {}) => buildLaunchPlan({
  versionJson: { id, launch: { executable: 'game' } }, versionDir: '/v', gameDir: '/g',
  profile: { resolution: { width: 1, height: 1, fullscreen: false }, memoryMb: 1, extraArgs: '--mine' },
  settings: { playerName: 'P' }, launcherVersion: '0', ...extra,
});

test('a 2.6 game is told where the launcher keeps its data; older games get nothing new', () => {
  for (const id of ['2.6.0', '2.6.0-snapshot.1', '3.0.0']) assert.ok(planFor(id, { launcherDir: '/home/l' }).args.includes('--launcher-dir=/home/l'), id);
  for (const id of ['2.5.3', '2.4.0', '0.1.0', 'dev-build']) assert.ok(!planFor(id, { launcherDir: '/home/l' }).args.some((a) => a.startsWith('--launcher-dir')), id);
  assert.ok(!planFor('2.6.0').args.some((a) => a.startsWith('--launcher-dir')), 'no folder given, nothing passed');
  // A version's own template can name it too.
  const own = buildLaunchPlan({
    versionJson: { id: '2.6.0', launch: { executable: 'game', arguments: ['--where', '${launcher_dir}'] } }, versionDir: '/v', gameDir: '/g',
    profile: { resolution: { width: 1, height: 1, fullscreen: false }, memoryMb: 1, extraArgs: '' }, settings: { playerName: 'P' }, launcherVersion: '0', launcherDir: '/home/l',
  });
  assert.deepStrictEqual(own.args.slice(0, 2), ['--where', '/home/l']);
});

test('a game started for a server is told which one, before the installation\'s own arguments', () => {
  const server = { address: 'sam.example:47474', fingerprint: 'bh-' + 'a'.repeat(26), invite: 'bh-invite:abc' };
  const args = planFor('2.6.0', { launcherDir: '/l', server }).args;
  assert.deepStrictEqual(args.slice(-5), ['--launcher-dir=/l', '--server-address=sam.example:47474', `--server-fingerprint=${server.fingerprint}`, '--server-invite=bh-invite:abc', '--mine']);
  assert.ok(!planFor('2.6.0', { launcherDir: '/l', server: { ...server, invite: null } }).args.some((a) => a.startsWith('--server-invite')));
  assert.throws(() => planFor('2.5.3', { server }), /cannot join servers/);
});
