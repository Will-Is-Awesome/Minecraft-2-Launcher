'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Mods, validateModManifest } = require('../src/core/mods');
const { tmpDir, writeMod } = require('./helpers');

test('validateModManifest accepts a minimal manifest', () => {
  assert.deepStrictEqual(validateModManifest({ schemaVersion: 1, id: 'cool_mod', name: 'Cool', version: '1.0.0' }), []);
});

test('validateModManifest reports bad fields', () => {
  const errors = validateModManifest({ schemaVersion: 2, id: 'Bad-Id', version: 'one', dependencies: { x: 'not a range!!' } });
  assert.ok(errors.length >= 4, errors.join('\n'));
  assert.ok(validateModManifest({ schemaVersion: 1, id: 'core', name: 'x', version: '1.0.0' }).some((e) => e.includes('reserved')));
});

test('list finds archives and folders, enabled and disabled', () => {
  const gameDir = tmpDir();
  const mods = new Mods();
  writeMod(path.join(gameDir, 'mods'), { id: 'alpha' });
  writeMod(path.join(gameDir, 'mods'), { id: 'beta' }, { asFolder: true });
  writeMod(path.join(gameDir, 'mods', '.disabled'), { id: 'gamma' });
  fs.writeFileSync(path.join(gameDir, 'mods', 'readme.txt'), 'not a mod');
  const list = mods.list(gameDir);
  assert.deepStrictEqual(list.map((m) => [m.manifest.id, m.enabled, m.kind]), [
    ['alpha', true, 'archive'], ['beta', true, 'folder'], ['gamma', false, 'archive'],
  ]);
});

test('broken archives are listed with an error instead of throwing', () => {
  const gameDir = tmpDir();
  fs.mkdirSync(path.join(gameDir, 'mods'));
  fs.writeFileSync(path.join(gameDir, 'mods', 'broken.bhmod'), 'garbage');
  const [m] = new Mods().list(gameDir);
  assert.strictEqual(m.manifest, null);
  assert.ok(m.errors.length);
});

test('setEnabled moves mods in and out of .disabled', () => {
  const gameDir = tmpDir();
  const mods = new Mods();
  writeMod(path.join(gameDir, 'mods'), { id: 'alpha' });
  mods.setEnabled(gameDir, 'alpha-1.0.0.bhmod', false);
  assert.strictEqual(mods.list(gameDir)[0].enabled, false);
  mods.setEnabled(gameDir, 'alpha-1.0.0.bhmod', true);
  assert.strictEqual(mods.list(gameDir)[0].enabled, true);
});

test('install validates and replaces older copies of the same mod', () => {
  const gameDir = tmpDir();
  const src = tmpDir();
  const mods = new Mods();
  mods.install(gameDir, writeMod(src, { id: 'alpha', version: '1.0.0' }));
  mods.install(gameDir, writeMod(src, { id: 'alpha', version: '1.1.0' }));
  const list = mods.list(gameDir);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].manifest.version, '1.1.0');
  assert.throws(() => mods.install(gameDir, writeMod(src, { id: 'Bad Id' })), /Invalid mod/);
});

test('resolve orders dependencies first and reports problems', () => {
  const gameDir = tmpDir();
  const dir = path.join(gameDir, 'mods');
  writeMod(dir, { id: 'addon', dependencies: { library: '^1.0.0' } });
  writeMod(dir, { id: 'library', version: '1.2.0' });
  writeMod(dir, { id: 'zzz', optionalDependencies: { addon: '*' } });
  const mods = new Mods();
  const { order, issues } = mods.resolve(mods.list(gameDir), { gameVersion: '0.1.0', modApi: '1.0.0' });
  assert.deepStrictEqual(issues, []);
  assert.deepStrictEqual(order.map((m) => m.manifest.id), ['library', 'addon', 'zzz']);
});

test('resolve reports missing deps, version, mod API, incompatibility and cycles', () => {
  const gameDir = tmpDir();
  const dir = path.join(gameDir, 'mods');
  writeMod(dir, { id: 'needs_missing', dependencies: { nope: '*' } });
  writeMod(dir, { id: 'new_game_only', gameVersions: '>=0.5.0' });
  writeMod(dir, { id: 'api_two', modApi: '^2.0.0' });
  writeMod(dir, { id: 'hates_a', incompatibilities: { cyc_a: '*' } });
  writeMod(dir, { id: 'cyc_a', dependencies: { cyc_b: '*' } });
  writeMod(dir, { id: 'cyc_b', dependencies: { cyc_a: '*' } });
  const mods = new Mods();
  const { issues } = mods.resolve(mods.list(gameDir), { gameVersion: '0.2.0', modApi: '1.1.0' });
  const text = issues.map((i) => `${i.modId}: ${i.message}`).join('\n');
  for (const needle of ['needs_missing: Requires mod "nope"', 'new_game_only: Needs game version', 'api_two: Needs mod API', 'hates_a: Incompatible', 'Circular dependency']) {
    assert.ok(text.includes(needle), `missing "${needle}" in:\n${text}`);
  }
});

test('snapshot game versions are compared with prereleases included', () => {
  const gameDir = tmpDir();
  writeMod(path.join(gameDir, 'mods'), { id: 'newish', gameVersions: '>=0.2.0' });
  const mods = new Mods();
  const { issues } = mods.resolve(mods.list(gameDir), { gameVersion: '0.3.0-snap.1', modApi: '1.1.0' });
  assert.deepStrictEqual(issues, []);
});

test('launch manifest points at folders, unpacking archives into a cache', () => {
  const gameDir = tmpDir();
  writeMod(path.join(gameDir, 'mods'), { id: 'packed', entrypoints: { content: 'content.json' } });
  writeMod(path.join(gameDir, 'mods'), { id: 'loose' }, { asFolder: true });
  const mods = new Mods();
  const { order } = mods.resolve(mods.list(gameDir), {});
  const file = mods.writeLaunchManifest(gameDir, order, { gameVersion: '1.0.0', modApi: '1.0.0' });
  const out = JSON.parse(fs.readFileSync(file, 'utf8')).mods;
  for (const m of out) assert.ok(fs.existsSync(path.join(m.path, 'blockhaven.mod.json')), m.path);
  assert.ok(out.find((m) => m.id === 'packed').path.includes('mod-cache'));
  assert.deepStrictEqual(out.find((m) => m.id === 'packed').entrypoints, { content: 'content.json' });
  // Removing a mod clears its cache folder on the next launch.
  fs.rmSync(path.join(gameDir, 'mods', 'packed-1.0.0.bhmod'));
  mods.writeLaunchManifest(gameDir, mods.resolve(mods.list(gameDir), {}).order, {});
  assert.deepStrictEqual(fs.readdirSync(path.join(gameDir, '.launcher', 'mod-cache')), []);
});

test('entrypoints must stay inside the mod', () => {
  assert.ok(validateModManifest({ schemaVersion: 1, id: 'x_mod', name: 'x', version: '1.0.0', entrypoints: { main: '../../evil.js' } }).length);
});
