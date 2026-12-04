'use strict';
// Game versions on a shared runtime: the runtime is downloaded once and shared,
// each version holds only its own files, and unused runtimes are removed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const { Launcher } = require('../src/core/launcher');
const { runtimePlan } = require('../src/core/installer');
const { buildLaunchPlan } = require('../src/core/launch');
const { tmpDir } = require('./helpers');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const KEY = `${process.platform}-${process.arch}`;

function zip(files) {
  const z = new AdmZip();
  for (const [name, data] of Object.entries(files)) z.addFile(name, Buffer.from(data));
  return z.toBuffer();
}

// A version repository served over http, counting requests per file.
async function serveRepo({ runtimeKey = KEY, tamperRuntime = false } = {}) {
  const files = new Map();
  const hits = new Map();
  const runtime = zip({ 'bin/game-runtime': 'runtime', 'resources/default.txt': 'x' });
  files.set('/runtime/rt-1.0.0.zip', runtime);
  const versions = [];
  for (const id of ['1.0.0', '1.1.0', '1.2.0']) {
    const app = zip({ 'app.asar': `game ${id}` });
    const full = zip({ [`Game-${id}/game`]: `full ${id}` });
    files.set(`/packages/app-${id}.zip`, app);
    files.set(`/packages/full-${id}.zip`, full);
    const vj = {
      schemaVersion: 1, id, type: 'release', releaseTime: `2026-0${versions.length + 1}-01T00:00:00Z`, modApi: '1.1.0',
      packages: { [KEY]: { url: `../packages/full-${id}.zip`, sha256: sha(full), size: full.length } },
      launch: { executable: { [KEY]: `Game-${id}/game` } },
    };
    if (id !== '1.2.0') { // 1.2.0 is an old-style version with no runtime
      vj.runtime = {
        name: 'testrt', version: '1.0.0',
        packages: { [runtimeKey]: { url: '../runtime/rt-1.0.0.zip', sha256: tamperRuntime ? 'f'.repeat(64) : sha(runtime), size: runtime.length } },
        executable: { [runtimeKey]: 'bin/game-runtime' },
      };
      vj.app = { url: `../packages/app-${id}.zip`, sha256: sha(app), size: app.length, path: 'app.asar' };
    }
    files.set(`/versions/${id}.json`, Buffer.from(JSON.stringify(vj)));
    versions.push({ id, type: 'release', releaseTime: vj.releaseTime, url: `versions/${id}.json` });
  }
  files.set('/version_manifest.json', Buffer.from(JSON.stringify({ schemaVersion: 1, latest: { release: '1.2.0' }, versions })));
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    hits.set(p, (hits.get(p) || 0) + 1);
    if (!files.has(p)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200); res.end(files.get(p));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/version_manifest.json`;
  return { server, url, hits };
}

async function newLauncher(repo) {
  const l = new Launcher({ home: tmpDir(), launcherVersion: '0.5.0' });
  l.settings.update({ manifestUrl: repo.url });
  await l.listVersions();
  return l;
}

const runtimeId = `testrt-1.0.0-${KEY}`;

test('versions with a runtime share one download of it and hold only their own files', async () => {
  const repo = await serveRepo();
  try {
    const l = await newLauncher(repo);
    const phases = [];
    l.on('progress', (p) => phases.push(`${p.part || 'game'}:${p.phase}`));
    const a = await l.installVersion('1.0.0');
    const b = await l.installVersion('1.1.0');
    assert.strictEqual(repo.hits.get('/runtime/rt-1.0.0.zip'), 1, 'runtime downloaded once');
    assert.ok(phases.includes('runtime:downloading') && phases.includes('game:done'));
    assert.deepStrictEqual(a.localInstall, { mode: 'runtime', runtime: runtimeId, runtimeExecutable: 'bin/game-runtime', app: 'app.asar' });
    assert.strictEqual(b.localInstall.runtime, runtimeId);
    assert.ok(fs.existsSync(path.join(l.paths.runtimeDir(runtimeId), 'bin', 'game-runtime')));
    assert.ok(fs.existsSync(path.join(l.paths.versionDir('1.0.0'), 'app.asar')));
    assert.ok(!repo.hits.has('/packages/full-1.0.0.zip'), 'the full package is not downloaded');
    // The installed version.json keeps the runtime record.
    assert.strictEqual(l.versions.installedVersionJson('1.1.0').localInstall.mode, 'runtime');
  } finally {
    repo.server.close();
  }
});

test('the game starts as <runtime executable> <app> <arguments>', async () => {
  const repo = await serveRepo();
  try {
    const l = await newLauncher(repo);
    const vj = await l.installVersion('1.0.0');
    const profile = l.profiles.list()[0];
    const plan = buildLaunchPlan({
      versionJson: vj, versionDir: l.paths.versionDir('1.0.0'), runtimeDir: l.paths.runtimeDir(runtimeId),
      profile, gameDir: tmpDir(), settings: l.settings.get(), launcherVersion: '0.5.0',
    });
    assert.strictEqual(plan.command, path.join(l.paths.runtimeDir(runtimeId), 'bin', 'game-runtime'));
    assert.strictEqual(plan.args[0], path.join(l.paths.versionDir('1.0.0'), 'app.asar'));
    assert.deepStrictEqual(plan.args.slice(1, 3), ['--game-version', '1.0.0']);
    assert.throws(() => buildLaunchPlan({ versionJson: vj, versionDir: l.paths.versionDir('1.0.0'), profile, gameDir: tmpDir(), settings: l.settings.get() }), /runtime folder/);
  } finally {
    repo.server.close();
  }
});

test('versions without a runtime for this computer install the full package', async () => {
  const repo = await serveRepo({ runtimeKey: 'plan9-mips' });
  try {
    const l = await newLauncher(repo);
    const vj = await l.installVersion('1.0.0');
    assert.deepStrictEqual(vj.localInstall, { mode: 'package' });
    assert.ok(fs.existsSync(path.join(l.paths.versionDir('1.0.0'), 'Game-1.0.0', 'game')));
    assert.ok(!fs.existsSync(l.paths.runtimes) || fs.readdirSync(l.paths.runtimes).length === 0);
    // A version with no runtime at all also installs the old way.
    assert.strictEqual((await l.installVersion('1.2.0')).localInstall.mode, 'package');
  } finally {
    repo.server.close();
  }
});

test('a runtime is removed with the last version that uses it, and fetched again if it goes missing', async () => {
  const repo = await serveRepo();
  try {
    const l = await newLauncher(repo);
    await l.installVersion('1.0.0');
    await l.installVersion('1.1.0');
    l.uninstallVersion('1.0.0');
    assert.ok(l.installer.isRuntimeInstalled(runtimeId), 'still used by 1.1.0');
    // Someone deletes the runtime folder: starting 1.1.0 fetches it again.
    fs.rmSync(l.paths.runtimeDir(runtimeId), { recursive: true, force: true });
    await l.installer.ensureRuntimeFor(l.versions.installedVersionJson('1.1.0'));
    assert.ok(l.installer.isRuntimeInstalled(runtimeId));
    assert.strictEqual(repo.hits.get('/runtime/rt-1.0.0.zip'), 2);
    l.uninstallVersion('1.1.0');
    assert.ok(!l.installer.isRuntimeInstalled(runtimeId), 'removed with the last version using it');
  } finally {
    repo.server.close();
  }
});

test('a runtime that fails its checksum installs nothing', async () => {
  const repo = await serveRepo({ tamperRuntime: true });
  try {
    const l = await newLauncher(repo);
    await assert.rejects(l.installVersion('1.0.0'), /Checksum mismatch/);
    assert.deepStrictEqual(l.versions.installedIds(), []);
    assert.ok(!l.installer.isRuntimeInstalled(runtimeId));
  } finally {
    repo.server.close();
  }
});

test('runtime paths must stay inside their folders', () => {
  const base = { id: '1.0.0', app: { url: 'a.zip', sha256: 'a'.repeat(64) },
    runtime: { name: 'electron', version: '45.6.1', packages: { any: { url: 'r.zip', sha256: 'b'.repeat(64) } }, executable: { any: 'electron' } } };
  assert.strictEqual(runtimePlan(base).id, 'electron-45.6.1-any');
  assert.throws(() => runtimePlan({ ...base, runtime: { ...base.runtime, executable: { any: '../../bin/sh' } } }), /inside its folder/);
  assert.throws(() => runtimePlan({ ...base, app: { ...base.app, path: '/etc/passwd' } }), /inside its folder/);
  assert.throws(() => runtimePlan({ ...base, runtime: { ...base.runtime, name: 'Bad Name' } }), /invalid runtime/);
  assert.strictEqual(runtimePlan({ ...base, app: undefined }), null);
});
