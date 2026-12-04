#!/usr/bin/env node
'use strict';
// Build a local version repository full of sample "game" versions so the
// launcher can be developed and tested before real Block Haven builds exist.
//
//   npm run dev:repo   -> ./dev-repo/version_manifest.json
//
// `npm run dev` builds this and starts the launcher pointed at it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');
const { packVersion } = require('./pack-version');

const root = path.join(__dirname, '..');
const DEFAULT_REPO = path.join(root, 'dev-repo');
const gameSrc = path.join(root, 'dev', 'sample-game', 'game.js');

const SAMPLE_VERSIONS = [
  { id: '0.0.5-alpha', type: 'alpha', modApi: null, date: '2026-06-01', changelog: 'First playable alpha. No mod support.' },
  { id: '0.1.0', type: 'release', modApi: '1.0.0', date: '2026-08-01', changelog: 'First release. Adds mod support (mod API 1.0): data-driven blocks, items and recipes.' },
  { id: '0.2.0', type: 'release', modApi: '1.1.0', date: '2026-10-15', changelog: 'Caves update. Mod API 1.1 adds custom biomes.' },
  { id: '0.3.0-snap.1', type: 'snapshot', modApi: '1.1.0', date: '2026-11-20', changelog: 'Snapshot: early sky islands.' },
];

// `repo` defaults to ./dev-repo; tests pass their own folder so they can run in parallel.
function build(repo = DEFAULT_REPO) {
  fs.rmSync(repo, { recursive: true, force: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-dev-'));
  for (const v of SAMPLE_VERSIONS) {
    const src = path.join(tmp, v.id);
    fs.mkdirSync(src, { recursive: true });
    fs.copyFileSync(gameSrc, path.join(src, 'game.js'));
    fs.writeFileSync(path.join(src, 'build-info.json'), JSON.stringify({ version: v.id, modApi: v.modApi }, null, 2));
    packVersion({
      src, repo, id: v.id, type: v.type, modApi: v.modApi,
      executable: '${launcher_node}', script: 'game.js',
      changelog: v.changelog, releaseTime: new Date(v.date).toISOString(),
    });
  }
  fs.rmSync(tmp, { recursive: true, force: true });

  // Sample mods to try the Mods tab with.
  const modsOut = path.join(repo, 'sample-mods');
  fs.mkdirSync(modsOut, { recursive: true });
  const mods = [
    { id: 'more_ores', name: 'More Ores', version: '1.2.0', gameVersions: '>=0.1.0', modApi: '^1.0.0', description: 'Adds ruby ore and rubies.',
      content: { blocks: { ruby_ore: { name: 'Ruby Ore', texture: '#9b3b4a', hardness: 3, tool: 'pickaxe', tier: 2, drops: 'more_ores:ruby' } }, items: { ruby: { name: 'Ruby', texture: '#d23c50' } }, ores: [{ block: 'more_ores:ruby_ore', veinsPerChunk: 3, minY: 4, maxY: 40, size: 4 }] } },
    { id: 'ore_tools', name: 'Ore Tools', version: '0.4.1', gameVersions: '>=0.1.0', modApi: '^1.0.0', dependencies: { more_ores: '^1.0.0' }, description: 'Tools made from More Ores materials. Requires More Ores.',
      content: { items: { ruby_pickaxe: { name: 'Ruby Pickaxe', texture: '#d23c50', tool: { type: 'pickaxe', tier: 3, speed: 10, durability: 900 } } }, recipes: [{ output: ['ore_tools:ruby_pickaxe', 1], inputs: [['more_ores:ruby', 3], ['STICK', 2]] }] } },
    { id: 'sky_biomes', name: 'Sky Biomes', version: '2.0.0', gameVersions: '>=0.2.0', modApi: '^1.1.0', description: 'Floating biomes. Needs mod API 1.1 (game 0.2.0+).',
      content: { blocks: { cloud: { name: 'Cloud', texture: '#f4f7fb', hardness: 0.2, transparent: true } } } },
  ];
  for (const m of mods) {
    const zip = new AdmZip();
    const { content, ...fields } = m;
    zip.addFile('blockhaven.mod.json', Buffer.from(JSON.stringify({ schemaVersion: 1, ...fields, authors: ['Block Haven Team'], license: 'MIT', entrypoints: { content: 'content.json' } }, null, 2)));
    zip.addFile('content.json', Buffer.from(JSON.stringify(content, null, 2)));
    zip.writeZip(path.join(modsOut, `${m.id}-${m.version}.bhmod`));
  }
  // A sample modpack (More Ores + Ore Tools) to try "Import modpack" with.
  const packsOut = path.join(repo, 'sample-modpacks');
  fs.mkdirSync(packsOut, { recursive: true });
  const pack = new AdmZip();
  pack.addFile('modpack.json', Buffer.from(JSON.stringify({
    schemaVersion: 1, id: 'ruby_starter', name: 'Ruby Starter', version: '1.0.0',
    description: 'Ruby ore and ruby tools, ready to play.', authors: ['Block Haven Team'],
    gameVersions: '>=0.1.0', modApi: '^1.0.0',
    mods: [{ id: 'more_ores', version: '^1.2.0' }, { id: 'ore_tools', version: '^0.4.0' }],
    profile: { name: 'Ruby Starter', version: 'latest-release', icon: 'diamond' },
  }, null, 2)));
  for (const f of ['more_ores-1.2.0.bhmod', 'ore_tools-0.4.1.bhmod']) pack.addLocalFile(path.join(modsOut, f), 'mods');
  pack.writeZip(path.join(packsOut, 'ruby_starter-1.0.0.zip'));

  // A content index over the sample mods and pack, for the Browse page.
  writeContentIndex(repo, modsOut, packsOut);

  if (repo === DEFAULT_REPO) {
    console.log(`Dev version repository written to ${repo}`);
    console.log(`Version source: ${path.join(repo, 'version_manifest.json')}`);
  }
  return path.join(repo, 'version_manifest.json');
}

function writeContentIndex(repo, modsOut, packsOut) {
  const crypto = require('crypto');
  const entry = (file, manifest, extra) => {
    const data = fs.readFileSync(file);
    return {
      version: manifest.version, gameVersions: manifest.gameVersions, modApi: manifest.modApi, ...extra,
      url: path.relative(repo, file).split(path.sep).join('/'),
      sha256: crypto.createHash('sha256').update(data).digest('hex'), size: data.length,
    };
  };
  const index = { schemaVersion: 1, name: 'Dev samples', description: 'Sample mods and a modpack from tools/build-dev-repo.js', mods: [], modpacks: [] };
  for (const f of fs.readdirSync(modsOut).sort()) {
    const file = path.join(modsOut, f);
    const m = JSON.parse(new AdmZip(file).getEntry('blockhaven.mod.json').getData().toString('utf8'));
    index.mods.push({ id: m.id, name: m.name, description: m.description, authors: m.authors, license: m.license,
      versions: [entry(file, m, { dependencies: m.dependencies || {} })] });
  }
  for (const f of fs.readdirSync(packsOut).sort()) {
    const file = path.join(packsOut, f);
    const p = JSON.parse(new AdmZip(file).getEntry('modpack.json').getData().toString('utf8'));
    index.modpacks.push({ id: p.id, name: p.name, description: p.description, authors: p.authors, versions: [entry(file, p, { mods: p.mods })] });
  }
  fs.writeFileSync(path.join(repo, 'content-index.json'), JSON.stringify(index, null, 2));
}

if (require.main === module) build();
module.exports = { build, SAMPLE_VERSIONS };
