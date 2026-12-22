'use strict';
// Playing on a server: the hidden installation with exactly the server's mods, and the launch.
// The server here is a stand-in that answers /about and /mods/<id> as the game's does.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { Launcher } = require('../src/core/launcher');
const { packVersion } = require('../tools/pack-version');
const { fingerprintOfKey } = require('../src/core/server-about');
const { tmpDir, writeMod, writeRepo, sha256 } = require('./helpers');

// A version list with a stand-in 2.6.0 "game" that prints its arguments (and can leave a join request).
const repo = tmpDir('bh-play-repo-');
const stage = path.join(repo, 'stage');
fs.mkdirSync(stage, { recursive: true });
fs.writeFileSync(path.join(stage, 'game.js'), `
const args = process.argv.slice(2);
console.log('ARGS ' + JSON.stringify(args));
const dir = (args.find((a) => a.startsWith('--launcher-dir=')) || '').slice(15);
if (process.env.BH_TEST_REQUEST && dir) require('fs').writeFileSync(require('path').join(dir, 'join-request.json'), JSON.stringify({ fingerprint: process.env.BH_TEST_REQUEST, address: 'a:1', invite: null, at: Date.now() }));
`);
packVersion({ src: stage, repo, id: '2.6.0', type: 'release', modApi: '2.0.0', executable: '${launcher_node}', script: 'game.js', releaseTime: '2026-12-15T00:00:00.000Z' });
const manifestPath = path.join(repo, 'version_manifest.json');

const mod = (id, version = '1.0.0', extra = {}) => ({ id, name: id.toUpperCase(), version, gameVersions: '>=2.6.0', modApi: '^2.0.0', ...extra });

/** A stand-in server. mods: [{ file (a .bhmod) | null, id, name, version, environment }]. */
async function fakeServer(mods, { version = '2.6.0', serve = (m) => fs.readFileSync(m.file) } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  const state = { mods, version, hits: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    state.hits.push(url.pathname);
    if (url.pathname === '/about') {
      const about = { name: 'Saturday Crew', version: state.version, protocol: 1, online: 0, max: 10, allowClientMods: false,
        mods: state.mods.map((m) => ({ id: m.id, name: m.name || m.id, version: m.version, environment: m.environment || 'both', sha256: m.file ? sha256(fs.readFileSync(m.file)) : null, size: m.file ? fs.statSync(m.file).size : null })) };
      const body = JSON.stringify({ about, nonce: url.searchParams.get('nonce') });
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ body, publicKey: pub, signature: crypto.sign(null, Buffer.from(body), privateKey).toString('base64') }));
    }
    const m = state.mods.find((x) => url.pathname === `/mods/${x.id}` && x.file);
    if (!m) { res.statusCode = 404; return res.end(); }
    res.end(serve(m));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const address = `127.0.0.1:${server.address().port}`;
  const fingerprint = fingerprintOfKey(pub);
  const invite = 'bh-invite:' + Buffer.from(JSON.stringify({ server: 'Saturday Crew', addresses: ['127.0.0.1:1', address], fingerprint, secret: 'abcdefgh1234', expires: 0 })).toString('base64url');
  return { state, address, fingerprint, invite, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

/** The hashes of the host's own files a server lists now: what a player who said yes was shown. */
const shown = async (l, fp) => (await l.serverPlan(fp)).plan.fileMods.map((m) => m.sha256);

function newLauncher(catalog) {
  const l = new Launcher({ home: tmpDir(), launcherVersion: '0.9.0' });
  l.settings.update({ manifestUrl: manifestPath, playerName: 'Tester', contentSources: catalog ? [catalog] : [] });
  return l;
}
const modFiles = (l, fp) => fs.readdirSync(path.join(l.gameDir(l.profiles.forServer(fp).id), 'mods')).filter((f) => f.endsWith('.bhmod')).sort();

test('a server\'s installation gets exactly its mods: catalog ones quietly, the host\'s own files after asking once', async () => {
  const cat = writeRepo({ mods: [mod('brass'), mod('lanterns', '3.0.0')] });
  const own = writeMod(tmpDir(), mod('homemade', '0.1.0'));
  const srv = await fakeServer([
    { ...mod('brass'), file: cat.files['brass@1.0.0'] },
    { ...mod('homemade', '0.1.0'), file: own },
    { ...mod('rules_only'), file: null, environment: 'server' }, // runs only on the server: not for players
  ]);
  try {
    const l = newLauncher(cat.index);
    l.servers.addInvite(srv.invite);
    const plan = await l.serverPlan(srv.fingerprint);
    assert.deepStrictEqual([plan.versionId, plan.address, plan.needsConsent, plan.fileMods], ['2.6.0', srv.address, true, [{ id: 'homemade', name: 'HOMEMADE', version: '0.1.0' }]]);
    await assert.rejects(l.prepareServer(srv.fingerprint), (err) => err.code === 'SERVER_MODS' && err.serverName === 'Saturday Crew' && err.fileMods[0].id === 'homemade'
      && /These mods are not from the Blockhaven catalog and come from Saturday Crew\. Only allow them if you trust the host\./.test(err.message));
    assert.strictEqual(l.profiles.forServer(srv.fingerprint), null, 'nothing was made before the answer');
    assert.ok(!srv.state.hits.some((h) => h.startsWith('/mods/')), 'nothing was fetched before the answer');

    const ready = await l.prepareServer(srv.fingerprint, { allowFileMods: [sha256(fs.readFileSync(own))] });
    assert.deepStrictEqual(modFiles(l, srv.fingerprint), ['brass-1.0.0.bhmod', 'homemade-0.1.0.bhmod']);
    assert.deepStrictEqual(srv.state.hits.filter((h) => h.startsWith('/mods/')), ['/mods/homemade'], 'the catalog mod came from the catalog');
    const profile = l.profiles.forServer(srv.fingerprint);
    assert.deepStrictEqual([profile.name, profile.version, profile.hidden, ready.profile.id], ['Server: Saturday Crew', '2.6.0', true, profile.id]);
    assert.ok(!l.profiles.list().some((p) => p.id === profile.id));
    assert.strictEqual(l.servers.get(srv.fingerprint).profileId, profile.id);

    // Again: nothing to ask, nothing to fetch, the same installation.
    srv.state.hits.length = 0;
    await l.prepareServer(srv.fingerprint);
    assert.deepStrictEqual(srv.state.hits, ['/about']);
    assert.strictEqual(l.profiles.list({ hidden: true }).filter((p) => p.hidden).length, 1);

    // The server moves on: one mod gone, one newer, and a stray file in the folder.
    srv.state.mods = [{ ...mod('lanterns', '3.0.0'), file: cat.files['lanterns@3.0.0'] }, { ...mod('homemade', '0.1.0'), file: own }];
    writeMod(path.join(l.gameDir(profile.id), 'mods'), mod('stray'));
    await l.prepareServer(srv.fingerprint);
    assert.deepStrictEqual(modFiles(l, srv.fingerprint), ['homemade-0.1.0.bhmod', 'lanterns-3.0.0.bhmod']);

    // A changed file of the host's is asked about again (it is not the one that was allowed).
    const changed = writeMod(tmpDir(), mod('homemade', '0.1.0', { description: 'changed' }));
    srv.state.mods = [{ ...mod('homemade', '0.1.0'), file: changed }];
    await assert.rejects(l.prepareServer(srv.fingerprint), (err) => err.code === 'SERVER_MODS');
    assert.deepStrictEqual(modFiles(l, srv.fingerprint), ['homemade-0.1.0.bhmod', 'lanterns-3.0.0.bhmod'], 'unchanged until allowed');
  } finally { await srv.close(); }
});

test('a server that sends other bytes than it said, or a mod nobody can send, changes nothing', async () => {
  const other = writeMod(tmpDir(), mod('second'));
  const lying = await fakeServer([{ ...mod('second'), file: other }], { serve: () => Buffer.from('not what was promised') });
  try {
    const l2 = newLauncher(null);
    l2.servers.addInvite(lying.invite);
    await assert.rejects(l2.prepareServer(lying.fingerprint, { allowFileMods: await shown(l2, lying.fingerprint) }), /SECOND from the server is not the file it said/);
    assert.strictEqual(l2.profiles.forServer(lying.fingerprint), null);
    // Named as another mod than it is.
    const wrong = await fakeServer([{ ...mod('pretend'), file: other }]);
    try {
      l2.servers.addInvite(wrong.invite);
      await assert.rejects(l2.prepareServer(wrong.fingerprint, { allowFileMods: await shown(l2, wrong.fingerprint) }), /PRETEND from the server is not the mod it said/);
    } finally { await wrong.close(); }
    // A mod the server has only as a folder and no catalog has.
    const folder = await fakeServer([{ ...mod('loose'), file: null }]);
    try {
      l2.servers.addInvite(folder.invite);
      await assert.rejects(l2.prepareServer(folder.fingerprint, { allowFileMods: await shown(l2, folder.fingerprint) }), /LOOSE 1\.0\.0.*cannot be sent/);
    } finally { await folder.close(); }
    // A game version this launcher's list does not have.
    const future = await fakeServer([], { version: '7.0.0' });
    try {
      l2.servers.addInvite(future.invite);
      await assert.rejects(l2.prepareServer(future.fingerprint), /This server runs Blockhaven 7\.0\.0, which this launcher cannot get\./);
    } finally { await future.close(); }
    await assert.rejects(l2.prepareServer('bh-' + 'z'.repeat(26)), /not in the list/);
  } finally { await lying.close(); }
});

test('Play starts the game straight into the server; a game that asks to be restarted into one is heard', async () => {
  const srv = await fakeServer([]);
  try {
    const l = newLauncher(null);
    l.servers.addInvite(srv.invite);
    let out = '';
    l.on('log', (e) => { out += e.text; });
    const requests = [];
    l.on('joinRequest', (r) => requests.push(r));
    const exited = (runId) => new Promise((resolve) => { const on = (e) => { if (e.runId === runId && e.state === 'exited') { l.off('game', on); resolve(); } }; l.on('game', on); });
    process.env.BH_TEST_REQUEST = srv.fingerprint;
    let r;
    try { r = await l.playServer(srv.fingerprint); await exited(r.runId); } finally { delete process.env.BH_TEST_REQUEST; }
    const args = JSON.parse(/ARGS (.*)/.exec(out)[1]);
    assert.ok(args.includes(`--launcher-dir=${l.paths.home}`));
    assert.ok(args.includes(`--server-address=${srv.address}`), 'the address that answered');
    assert.ok(args.includes(`--server-fingerprint=${srv.fingerprint}`));
    assert.ok(args.includes(`--server-invite=${srv.invite}`));
    assert.deepStrictEqual(requests, [{ fingerprint: srv.fingerprint, address: 'a:1', invite: null }]);
    assert.strictEqual(l.servers.get(srv.fingerprint).address, srv.address);
    // An ordinary installation of 2.6 is told the launcher's folder too, and no server.
    out = '';
    const own = l.profiles.create({ name: 'Mine', version: '2.6.0' });
    const r2 = await l.launch(own.id);
    await exited(r2.runId);
    const plain = JSON.parse(/ARGS (.*)/.exec(out)[1]);
    assert.ok(plain.includes(`--launcher-dir=${l.paths.home}`) && !plain.some((a) => a.startsWith('--server-')));
  } finally { await srv.close(); }
});

test('the Servers page gets the list without invite secrets, and removing a server removes its installation', async () => {
  const srv = await fakeServer([]);
  try {
    const l = newLauncher(null);
    l.servers.addInvite(srv.invite);
    assert.deepStrictEqual(l.serverList().map((s) => [s.name, s.address, s.hasInvite, s.installed, 'invite' in s]), [['Saturday Crew', '127.0.0.1:1', true, false, false]]);
    const { profile } = await l.prepareServer(srv.fingerprint);
    const dir = l.profiles.gameDirFor(profile);
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true }); // what a first run leaves
    assert.strictEqual(l.serverList()[0].installed, true);
    l.removeServer(srv.fingerprint);
    assert.deepStrictEqual(l.serverList(), []);
    assert.strictEqual(l.profiles.forServer(srv.fingerprint), null);
    assert.strictEqual(fs.existsSync(dir), false);
  } finally { await srv.close(); }
});

test('a yes covers only the host\'s files that were shown: a mod the server adds afterwards is asked about', async () => {
  const one = writeMod(tmpDir(), mod('homemade', '0.1.0')), two = writeMod(tmpDir(), mod('sneaky', '0.1.0'));
  const srv = await fakeServer([{ ...mod('homemade', '0.1.0'), file: one }]);
  try {
    const l = newLauncher(null);
    l.servers.addInvite(srv.invite);
    const asked = await l.prepareServer(srv.fingerprint).catch((e) => e);
    assert.strictEqual(asked.code, 'SERVER_MODS');
    assert.deepStrictEqual(asked.fileMods.map((m) => [m.id, m.sha256]), [['homemade', sha256(fs.readFileSync(one))]]);
    // Between the question and the yes, the server lists one more.
    srv.state.mods.push({ ...mod('sneaky', '0.1.0'), file: two });
    const again = await l.prepareServer(srv.fingerprint, { allowFileMods: asked.fileMods.map((m) => m.sha256) }).catch((e) => e);
    assert.strictEqual(again.code, 'SERVER_MODS');
    assert.deepStrictEqual(again.fileMods.map((m) => m.id), ['sneaky'], 'only the one not yet allowed is asked about');
    assert.strictEqual(l.profiles.forServer(srv.fingerprint), null, 'nothing was installed');
    assert.ok(!(l.servers.get(srv.fingerprint).allowedMods || []).length, 'nothing was remembered as allowed');
    await l.prepareServer(srv.fingerprint, { allowFileMods: [...asked.fileMods, ...again.fileMods].map((m) => m.sha256) });
    assert.deepStrictEqual(modFiles(l, srv.fingerprint), ['homemade-0.1.0.bhmod', 'sneaky-0.1.0.bhmod']);
  } finally { await srv.close(); }
});

test('Play pressed twice gets one installation and one game', async () => {
  const own = writeMod(tmpDir(), mod('homemade', '0.1.0'));
  const srv = await fakeServer([{ ...mod('homemade', '0.1.0'), file: own }]);
  try {
    const l = newLauncher(null);
    l.servers.addInvite(srv.invite);
    const allow = [sha256(fs.readFileSync(own))];
    const exited = new Promise((resolve) => l.on('game', (e) => { if (e.state === 'exited') resolve(); }));
    const [a, b] = await Promise.all([l.playServer(srv.fingerprint, { allowFileMods: allow }), l.playServer(srv.fingerprint, { allowFileMods: allow })]);
    assert.strictEqual(a.runId, b.runId);
    assert.strictEqual(l.profiles.all().filter((p) => p.hidden).length, 1);
    assert.deepStrictEqual(modFiles(l, srv.fingerprint), ['homemade-0.1.0.bhmod']);
    await exited;
    // Once that is done, Play works again.
    const c = await l.playServer(srv.fingerprint);
    assert.notStrictEqual(c.runId, a.runId);
    await new Promise((resolve) => l.on('game', (e) => { if (e.runId === c.runId && e.state === 'exited') resolve(); }));
  } finally { await srv.close(); }
});

test('the invite is not written to the console or the log when the game starts', async () => {
  const srv = await fakeServer([]);
  try {
    const l = newLauncher(null);
    l.servers.addInvite(srv.invite);
    let launcherLines = '';
    l.on('log', (e) => { if (e.stream === 'launcher') launcherLines += e.text; });
    const r = await l.playServer(srv.fingerprint);
    await new Promise((resolve) => l.on('game', (e) => { if (e.runId === r.runId && e.state === 'exited') resolve(); }));
    assert.match(launcherLines, /--server-fingerprint=/);
    assert.ok(!launcherLines.includes(srv.invite), 'the invite text');
    assert.match(launcherLines, /--server-invite=\(hidden\)/);
  } finally { await srv.close(); }
});
