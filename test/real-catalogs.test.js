'use strict';
// Mod matching against the real, built Blockhaven-Mods and Blockhaven-Modpacks catalogs.
// Skipped unless BLOCKHAVEN_MODS_REPO and BLOCKHAVEN_MODPACKS_REPO name their repository
// folders (index.json plus files), e.g. ../blockhaven-mods/repository.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { Launcher } = require('../src/core/launcher');
const { tmpDir } = require('./helpers');

const MODS_REPO = process.env.BLOCKHAVEN_MODS_REPO;
const PACKS_REPO = process.env.BLOCKHAVEN_MODPACKS_REPO;
const skip = !(MODS_REPO && PACKS_REPO) && 'set BLOCKHAVEN_MODS_REPO and BLOCKHAVEN_MODPACKS_REPO to run';

// Game 2.4.0's mod API as published (releases/versions/2.4.0.json of the game repository).
const GAME_VERSIONS = [
  { id: '2.4.0', modApi: '1.2.0', date: '2026-12-05' },
  { id: '2.5.0-snapshot.7', modApi: '1.3.0', date: '2026-12-08', type: 'snapshot' },
  { id: '2.5.3', modApi: '1.4.0', date: '2026-12-09' },
  { id: '2.6.0', modApi: '2.0.0', date: '2026-12-22' },
];

function writeVersionSource() {
  const dir = tmpDir('bh-versions-');
  const manifest = { schemaVersion: 1, latest: { release: '2.6.0', snapshot: '2.5.0-snapshot.7' }, versions: [] };
  for (const v of GAME_VERSIONS) {
    const type = v.type || 'release';
    const releaseTime = new Date(v.date).toISOString();
    manifest.versions.push({ id: v.id, type, url: `${v.id}.json`, releaseTime });
    fs.writeFileSync(path.join(dir, `${v.id}.json`), JSON.stringify({
      schemaVersion: 1, id: v.id, type, releaseTime, packages: {}, launch: { executable: 'game' }, modApi: v.modApi,
    }));
  }
  fs.writeFileSync(path.join(dir, 'version_manifest.json'), JSON.stringify(manifest));
  return path.join(dir, 'version_manifest.json');
}

// Both repository folders over http: /mods/... and /modpacks/...
async function serve() {
  const roots = { mods: path.resolve(MODS_REPO), modpacks: path.resolve(PACKS_REPO) };
  const server = http.createServer((req, res) => {
    const [, top, ...rest] = decodeURIComponent(new URL(req.url, 'http://x').pathname).split('/');
    const root = roots[top];
    const file = root && path.join(root, ...rest);
    if (!file || !file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404); res.end(); return;
    }
    res.writeHead(200); res.end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, sources: [`${base}/mods/index.json`, `${base}/modpacks/index.json`] };
}

let served;
let versionSource;
test.before(async () => { if (!skip) { served = await serve(); versionSource = writeVersionSource(); } });
test.after(() => { if (served) served.server.close(); });

function newLauncher() {
  const l = new Launcher({ home: tmpDir(), launcherVersion: '0.7.0' });
  l.settings.update({ manifestUrl: versionSource, playerName: 'Tester', contentSources: served.sources });
  return l;
}

// Every mod in the installation: id, version and whether it is on.
function modsIn(l, profileId) {
  return l.mods.list(l.gameDir(profileId)).map((m) => ({ id: m.manifest.id, version: m.manifest.version, enabled: m.enabled }));
}

async function errorsFor(l, profileId) {
  const { issues } = await l.modsFor(profileId);
  return issues.filter((i) => i.severity === 'error');
}

const PACK_MOD_COUNT = 16;

function assertAllAt(mods, version) {
  assert.strictEqual(mods.length, PACK_MOD_COUNT);
  assert.deepStrictEqual(mods.filter((m) => m.version !== version || !m.enabled), []);
  assert.strictEqual(new Set(mods.map((m) => m.id)).size, PACK_MOD_COUNT);
}

test('haven_unbound follows the game version up to snapshot 7 and back to 2.4.0', { skip }, async () => {
  const l = newLauncher();
  const { id } = l.profiles.create({ name: 'Haven', version: '2.4.0' });
  await l.installCatalogModpack('haven_unbound', { profileId: id });
  assert.strictEqual(l.modpacks.installed(l.gameDir(id)).version, '1.0.0');
  assertAllAt(modsIn(l, id), '1.0.0');
  assert.deepStrictEqual(await errorsFor(l, id), []);

  const up = await l.updateProfileVersion(id, '2.5.0-snapshot.7');
  assert.strictEqual(up.profile.version, '2.5.0-snapshot.7');
  assert.deepStrictEqual(up.match.changed, [{ id: 'haven_unbound', name: 'Haven Unbound', kind: 'pack', from: '1.0.0', to: '2.0.0' }]);
  assert.deepStrictEqual([up.match.disabled, up.match.enabled], [[], []]);
  const upPlan = await l.planModMatch(id); // nothing left to change
  assert.deepStrictEqual([upPlan.changes, upPlan.disable, upPlan.enable, upPlan.untouched], [[], [], [], []]);
  assert.strictEqual(l.modpacks.installed(l.gameDir(id)).version, '2.0.0');
  assert.strictEqual(l.profiles.get(id).modpack.version, '2.0.0');
  assertAllAt(modsIn(l, id), '2.0.0');
  assert.deepStrictEqual(await errorsFor(l, id), []);

  const down = await l.updateProfileVersion(id, '2.4.0');
  assert.deepStrictEqual(down.match.changed, [{ id: 'haven_unbound', name: 'Haven Unbound', kind: 'pack', from: '2.0.0', to: '1.0.0' }]);
  assert.deepStrictEqual([down.match.disabled, down.match.enabled], [[], []]);
  assert.strictEqual(l.modpacks.installed(l.gameDir(id)).version, '1.0.0');
  assert.strictEqual(l.profiles.get(id).modpack.version, '1.0.0');
  assertAllAt(modsIn(l, id), '1.0.0');
  assert.deepStrictEqual(await errorsFor(l, id), []);
});

test('the pack swap is a major change, as the edit dialog shows it', { skip }, async () => {
  const l = newLauncher();
  const { id } = l.profiles.create({ name: 'Haven', version: '2.4.0' });
  await l.installCatalogModpack('haven_unbound', { profileId: id });
  const plan = await l.previewModMatch(id, { version: '2.5.0-snapshot.7' });
  assert.deepStrictEqual([plan.offline, plan.changes, plan.disable, plan.enable, plan.untouched, plan.majorChange],
    [false, [{ id: 'haven_unbound', name: 'Haven Unbound', kind: 'pack', from: '1.0.0', to: '2.0.0' }], [], [], [], true]);
  const r = await l.updateProfileVersion(id, '2.5.0-snapshot.7', { plan });
  assert.deepStrictEqual(r.match.changed, plan.changes);
  assertAllAt(modsIn(l, id), '2.0.0');
  const back = await l.previewModMatch(id, { version: '2.4.0' });
  assert.deepStrictEqual([back.changes.map((c) => [c.from, c.to]), back.majorChange], [[['2.0.0', '1.0.0']], true]);
});

test('a single catalog mod (lift_blocks) follows the game version on its own installation', { skip }, async () => {
  const l = newLauncher();
  const { id } = l.profiles.create({ name: 'Lifts', version: '2.4.0' });
  await l.installCatalogMod(id, 'lift_blocks');
  const name = l.catalog.mod('lift_blocks').name;
  assert.deepStrictEqual(modsIn(l, id), [{ id: 'lift_blocks', version: '1.0.0', enabled: true }]);
  assert.deepStrictEqual(await errorsFor(l, id), []);

  const plan = await l.previewModMatch(id, { version: '2.5.0-snapshot.7' });
  assert.deepStrictEqual([plan.changes, plan.disable, plan.enable, plan.untouched, plan.majorChange],
    [[{ id: 'lift_blocks', name, kind: 'mod', from: '1.0.0', to: '2.0.0' }], [], [], [], true]);
  const up = await l.updateProfileVersion(id, '2.5.0-snapshot.7', { plan });
  assert.deepStrictEqual(up.match, { changed: plan.changes, disabled: [], enabled: [] });
  assert.deepStrictEqual(modsIn(l, id), [{ id: 'lift_blocks', version: '2.0.0', enabled: true }]);
  assert.deepStrictEqual(await errorsFor(l, id), []);

  const down = await l.updateProfileVersion(id, '2.4.0');
  assert.deepStrictEqual(down.match, { changed: [{ id: 'lift_blocks', name, kind: 'mod', from: '2.0.0', to: '1.0.0' }], disabled: [], enabled: [] });
  assert.deepStrictEqual(modsIn(l, id), [{ id: 'lift_blocks', version: '1.0.0', enabled: true }]);
  assert.deepStrictEqual(await errorsFor(l, id), []);
});

test('haven_unbound on game 2.5.3 keeps its 2.1 mods, and moves to 3.0.0 with game 2.6.0', { skip }, async () => {
  const l = newLauncher();
  const { id } = l.profiles.create({ name: 'Haven', version: '2.5.3' });
  await l.installCatalogModpack('haven_unbound', { profileId: id });
  assert.strictEqual(l.modpacks.installed(l.gameDir(id)).version, '2.1.1');
  assert.ok(modsIn(l, id).every((m) => m.version.startsWith('2.')), 'nothing made for 2.6 on 2.5.3');
  assert.deepStrictEqual((await l.planModMatch(id)).changes, [], 'and no update to it is offered there');

  const up = await l.updateProfileVersion(id, '2.6.0');
  assert.deepStrictEqual(up.match.changed, [{ id: 'haven_unbound', name: 'Haven Unbound', kind: 'pack', from: '2.1.1', to: '3.0.0' }]);
  assertAllAt(modsIn(l, id), '3.0.0');
  assert.deepStrictEqual(await errorsFor(l, id), []);

  const { id: single } = l.profiles.create({ name: 'Rig', version: '2.5.3' });
  await l.installCatalogMod(single, 'brassworks'); // needs Deepvein Ores
  await l.updateProfileVersion(single, '2.6.0');
  assert.deepStrictEqual(modsIn(l, single).map((m) => [m.id, m.version, m.enabled]).sort(),
    [['brassworks', '3.0.0', true], ['deepvein_ores', '3.0.0', true]]);
  assert.deepStrictEqual(await errorsFor(l, single), []);
});
