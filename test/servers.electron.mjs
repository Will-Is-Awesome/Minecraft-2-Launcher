// Drives the real launcher against a real game server (run by hand; `npm test` does not run it):
//   xvfb-run -a node test/servers.electron.mjs [folder for screenshots]
// Needs a game checkout (2.6) beside this repository (or BLOCKHAVEN_GAME) with its npm install done,
// and Playwright. A server runs a mod the host added from a file; the launcher's Servers page takes
// its invite, asks before taking the host's mod, makes the server's own installation and starts
// the game, which joins the server by itself.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { _electron } = require('playwright');
const { Launcher } = require('../src/core/launcher');
const { packVersion } = require('../tools/pack-version');
const { writeMod } = require('./helpers');

const GAME = process.env.BLOCKHAVEN_GAME || path.join(root, '..', 'Minecraft-2');
const ELECTRON = process.env.ELECTRON || path.join(GAME, 'node_modules/electron/dist/electron');
if (!fs.existsSync(path.join(GAME, 'src/server/main.mjs')) || !fs.existsSync(ELECTRON)) { console.log('SKIP: needs a game checkout with Electron beside this repository'); process.exit(0); }

const ID = '2.6.0-snapshot.1';
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const shots = process.argv[2] || tmp('bh-launcher-shots-');
fs.mkdirSync(shots, { recursive: true });
let passed = 0, failed = 0;
const check = (name, ok, extra = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`); ok ? passed++ : failed++; };
const until = async (fn, ms = 60000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await new Promise((r) => setTimeout(r, 300)); } };
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

// The game checkout as a version the launcher can install. It is started through a small script,
// since a checkout has no program of its own: Electron from the checkout's node_modules.
const repoDir = tmp('bh-launcher-repo-');
const stage = path.join(repoDir, 'stage');
for (const part of ['src', 'desktop', 'assets']) fs.cpSync(path.join(GAME, part), path.join(stage, part), { recursive: true });
for (const file of ['index.html', 'style.css']) fs.copyFileSync(path.join(GAME, file), path.join(stage, file));
fs.cpSync(path.join(GAME, 'node_modules/ws'), path.join(stage, 'node_modules/ws'), { recursive: true });
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(GAME, 'package.json'), 'utf8')), version: ID }));
fs.writeFileSync(path.join(stage, 'run.js'), `
const { spawn } = require('child_process');
// The launcher ran this script on its own Electron as Node; the game is a real Electron app.
const child = spawn(${JSON.stringify(ELECTRON)}, [__dirname, '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } });
process.on('SIGTERM', () => child.kill());
child.on('exit', (code) => process.exit(code || 0));
`);
const repo = path.join(repoDir, 'repo');
packVersion({ src: stage, repo, id: ID, type: 'snapshot', modApi: '2.0.0', executable: '${launcher_node}', script: 'run.js', releaseTime: '2026-12-15T00:00:00.000Z' });
const manifestUrl = path.join(repo, 'version_manifest.json');

// The host: an installation with one mod added from a file, and the game's server run from it.
const host = new Launcher({ home: tmp('bh-launcher-host-'), launcherVersion: '9.9.9' });
host.settings.update({ manifestUrl, contentSources: [], showSnapshots: true });
const hostProfile = host.profiles.create({ name: 'Host', version: ID, modsEnabled: true });
const modFile = writeMod(tmp('bh-launcher-mod-'), { id: 'hostmod', name: 'Host Mod', version: '1.2.0', gameVersions: '>=2.6.0-0', modApi: '^2.0.0', environment: 'both' });
host.installModFile(hostProfile.id, modFile);
const prep = await host.prepare(hostProfile.id);
const port = await freePort();
const server = fork(path.join(prep.versionDir, 'src/server/main.mjs'),
  ['--world', path.join(tmp('bh-launcher-world-'), 'world'), '--port', String(port), '--type', 'flat', '--no-upnp', '--no-announce', '--mods', prep.modsManifest, '--game-version', ID],
  { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
const said = [];
server.on('message', (m) => said.push(m));
const ask = async (msg, type) => { const n = said.length; server.send(msg); return until(() => said.slice(n).find((m) => m.type === type), 10000); };

const home = tmp('bh-launcher-home-');
new Launcher({ home, launcherVersion: '9.9.9' }).settings.update({ manifestUrl, contentSources: [], playerName: 'Tester', checkLauncherUpdates: false });
let app = null;
try {
  check('the server started with the host\'s mod', Boolean(await until(() => said.find((m) => m.type === 'ready' || m.type === 'failed'))) && !said.some((m) => m.type === 'failed'), JSON.stringify(said.find((m) => m.type === 'failed') || ''));
  const invite = (await ask({ type: 'invite', name: null, days: 1 }, 'invite'))?.text;
  check('the server made an invite', /^bh-invite:/.test(invite || ''));

  app = await _electron.launch({ executablePath: ELECTRON, args: [root, '--no-sandbox'], env: { ...process.env, BLOCKHAVEN_HOME: home } });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.waitForSelector('.nav-item[data-page="servers"]');
  await page.click('.nav-item[data-page="servers"]');
  await page.waitForSelector('#server-list .empty');
  check('the Servers page starts empty and says what to do', (await page.textContent('#server-list')).includes('Paste the invite'));
  await page.screenshot({ path: path.join(shots, 'servers-1-empty.png') });

  await page.fill('#server-invite', 'not an invite');
  await page.click('#server-add');
  check('something that is not an invite is refused in words', Boolean(await until(async () => (await page.textContent('#toasts')).includes('not an invite'), 5000)));
  await page.fill('#server-invite', invite);
  await page.click('#server-add');
  await page.waitForSelector('#server-list .row-item');
  const row = await page.textContent('#server-list .row-item');
  check('the invite adds the server by its name', row.includes('invited') && row.includes('not played yet'), row);
  await page.screenshot({ path: path.join(shots, 'servers-2-added.png') });

  await page.click('#server-list .row-item .btn.primary');
  await page.waitForSelector('#choice-dialog[open]', { timeout: 30000 }).catch(async (err) => { throw new Error(`no question; the window said: ${await page.textContent('#toasts')} (${err.message.split('\n')[0]})`); });
  const asked = await page.textContent('#choice-dialog');
  check('before taking a mod from the host\'s own file the launcher asks, naming it', asked.includes('Host Mod 1.2.0') && asked.includes('trust the host'), asked.slice(0, 120));
  await page.screenshot({ path: path.join(shots, 'servers-3-asked.png') });
  await page.click('#choice-dialog button[value="ok"]');

  const joined = await until(async () => { const st = await ask({ type: 'status' }, 'status'); return st && st.online && st.online.find((p) => p.name === 'Tester'); }, 150000);
  check('the game started and joined the server by itself, as the launcher\'s player', Boolean(joined));
  const me = new Launcher({ home, launcherVersion: '9.9.9' });
  const entry = await until(() => { const s = me.servers.list()[0]; return s && s.last ? s : null; }, 20000);
  check('the game marked the server as played in the launcher\'s list, kept the launcher\'s notes and used up the invite', Boolean(entry && entry.profileId && !entry.invite && Array.isArray(entry.allowedMods)), JSON.stringify(entry && Object.keys(entry)));
  const kept = me.profiles.forServer(entry?.fingerprint);
  const mods = kept ? me.mods.list(me.profiles.gameDirFor(kept)).map((m) => `${m.manifest.id} ${m.manifest.version}`) : [];
  check('the server\'s installation is hidden and holds exactly the server\'s mod', Boolean(kept && kept.hidden) && mods.join() === 'hostmod 1.2.0' && !me.profiles.list().some((p) => p.id === kept.id), mods.join());
  await page.evaluate(() => document.querySelector('.nav-item[data-page="servers"]').click());
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(shots, 'servers-4-playing.png') });

  const running = await page.evaluate(() => window.bhIpc.runningGames());
  for (const r of running.value || []) await page.evaluate((id) => window.bhIpc.stopGame(id), r.runId);
  check('the game was stopped from the launcher', Boolean(await until(async () => ((await page.evaluate(() => window.bhIpc.runningGames())).value || []).length === 0, 20000)));
  check('the page reported no errors', errors.length === 0, errors.join(' | '));
} catch (err) {
  check('the run finished', false, err.message);
} finally {
  if (app) await app.close().catch(() => {});
  server.send({ type: 'stop' });
  await new Promise((r) => { server.on('exit', r); setTimeout(() => { server.kill(); r(); }, 5000); });
}
console.log(`${passed} passed, ${failed} failed; screenshots in ${shots}`);
process.exit(failed ? 1 : 0);
