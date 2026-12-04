'use strict';
// A stand-in "game" used for developing and testing the launcher before real
// Block Haven builds exist. It follows the launch contract: it parses the
// arguments the launcher passes, reads the mods manifest and "loads" each mod's
// data, then idles for a few seconds and exits.
const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const out = { flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out.flags.add(key);
    else { out[key] = next; i++; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const info = JSON.parse(fs.readFileSync(path.join(__dirname, 'build-info.json'), 'utf8'));
const log = (msg) => console.log(`[BlockHaven ${info.version}] ${msg}`);

log(`Starting (sample build, mod API ${info.modApi || 'none'})`);
log(`Player: ${args['player-name']}  Window: ${args.width}x${args.height}${args.flags.has('fullscreen') ? ' fullscreen' : ''}  Memory: ${args['max-memory']} MB`);
log(`Game directory: ${args['game-dir']}`);
fs.mkdirSync(path.join(args['game-dir'], 'saves'), { recursive: true });

if (args.flags.has('safe-mode')) log('Safe mode: mods disabled');
const modsFile = args['mods-manifest'];
if (modsFile) {
  const manifest = JSON.parse(fs.readFileSync(modsFile, 'utf8'));
  log(`Loading ${manifest.mods.length} mod(s)`);
  for (const mod of manifest.mods) {
    let content = '';
    const ep = mod.entrypoints || {};
    if (ep.content) {
      const c = JSON.parse(fs.readFileSync(path.join(mod.path, ep.content), 'utf8'));
      content = ` - adds ${Object.keys(c.blocks || {}).length} block(s), ${Object.keys(c.items || {}).length} item(s)`;
    }
    log(`  + ${mod.id} ${mod.version} (${mod.name})${content}`);
  }
} else {
  log('No mods');
}

const extra = process.argv.slice(2).filter((a) => a.startsWith('--x-'));
if (extra.length) log(`Extra arguments: ${extra.join(' ')}`);

const seconds = Number(process.env.SAMPLE_GAME_SECONDS || 5);
log(`Running for ${seconds}s (set SAMPLE_GAME_SECONDS in the installation's environment to change)`);
setTimeout(() => { log('Goodbye!'); process.exit(0); }, seconds * 1000);
