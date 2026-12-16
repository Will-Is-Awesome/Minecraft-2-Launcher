'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { createPaths } = require('../src/core/paths');
const { Servers, readInvite } = require('../src/core/servers');
const { fetchAbout, fingerprintOfKey } = require('../src/core/server-about');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bh-servers-'));
const b64url = (s) => Buffer.from(s).toString('base64url');
const FP = 'bh-' + 'a'.repeat(26);
const invite = (o = {}) => 'bh-invite:' + b64url(JSON.stringify({ server: 'Saturday Crew', addresses: ['192.168.1.5:47474', 'sam.example:47474'], fingerprint: FP, secret: 'abcdefgh1234', expires: 0, ...o }));

test('an invite is read as the game reads it, and anything else is not an invite', () => {
  assert.deepStrictEqual(readInvite(`  ${invite()}\n`), { server: 'Saturday Crew', addresses: ['192.168.1.5:47474', 'sam.example:47474'], fingerprint: FP, secret: 'abcdefgh1234', expires: 0 });
  for (const bad of [null, '', 'hello', 'bh-invite:', 'bh-invite:!!!', 'bh-invite:' + b64url('[]'), invite({ addresses: [] }), invite({ addresses: Array(9).fill('a:1') }),
    invite({ fingerprint: 'bh-short' }), invite({ secret: 'no spaces!' }), invite({ server: 'x'.repeat(101) }), invite({ expires: 'soon' }), invite({ expires: null })]) {
    assert.strictEqual(readInvite(bad), null, String(bad).slice(0, 40));
  }
});

test('servers are kept latest first in the file the game shares, and neither side loses the other\'s fields', () => {
  const paths = createPaths(tmp());
  const s = new Servers(paths, { now: () => 1000 });
  assert.deepStrictEqual(s.list(), []);
  const a = s.addInvite(invite());
  assert.deepStrictEqual(a, { fingerprint: FP, name: 'Saturday Crew', address: '192.168.1.5:47474', addresses: ['192.168.1.5:47474', 'sam.example:47474'], invite: invite(), last: null, added: 1000 });
  assert.throws(() => s.addInvite('nonsense'), /That is not an invite/);
  assert.throws(() => s.addInvite(invite({ expires: 500 })), /That invite has run out/);
  // The game wrote the file since: it remembered the server (its own fields) and used the invite up.
  fs.writeFileSync(paths.serversFile, JSON.stringify([{ fingerprint: FP, name: 'Saturday Crew!', address: 'sam.example:47474', addresses: a.addresses, last: 2000, added: 1000, somethingNew: 1 },
    { fingerprint: 'bh-' + 'b'.repeat(26), name: 'Wifi one', address: '10.0.0.2:47474', last: 1500 }, { nonsense: true }, 'x']));
  assert.deepStrictEqual(s.list().map((x) => [x.name, x.last]), [['Saturday Crew!', 2000], ['Wifi one', 1500]]);
  s.update(FP, { profileId: 'p1', allowedMods: ['h1'] });
  assert.deepStrictEqual(s.get(FP), { fingerprint: FP, name: 'Saturday Crew!', address: 'sam.example:47474', addresses: a.addresses, last: 2000, added: 1000, somethingNew: 1, profileId: 'p1', allowedMods: ['h1'] });
  // A new invite for a server already known: its addresses and invite are refreshed, the rest stays.
  const again = s.addInvite(invite({ addresses: ['203.0.113.9:47474'], secret: 'zzzzzzzz9999' }));
  assert.deepStrictEqual([again.addresses, again.profileId, again.last, again.address], [['203.0.113.9:47474'], 'p1', 2000, '203.0.113.9:47474']);
  assert.match(again.invite, /^bh-invite:/);
  s.remove(FP);
  assert.deepStrictEqual(s.list().map((x) => x.name), ['Wifi one']);
  // A file that is not a list is an empty list, not a crash.
  fs.writeFileSync(paths.serversFile, '{broken');
  assert.deepStrictEqual(s.list(), []);
});

test('a request the game left to join a server is taken once, and an old one is ignored', () => {
  const paths = createPaths(tmp());
  let now = 10_000_000;
  const s = new Servers(paths, { now: () => now });
  assert.strictEqual(s.takeJoinRequest(), null);
  fs.writeFileSync(paths.joinRequest, JSON.stringify({ fingerprint: FP, address: 'a:1', invite: null, at: now - 5000 }));
  assert.deepStrictEqual(s.takeJoinRequest(), { fingerprint: FP, address: 'a:1', invite: null });
  assert.strictEqual(s.takeJoinRequest(), null);
  fs.writeFileSync(paths.joinRequest, JSON.stringify({ fingerprint: FP, address: 'a:1', at: now - 10 * 60 * 1000 }));
  assert.strictEqual(s.takeJoinRequest(), null);
  assert.strictEqual(fs.existsSync(paths.joinRequest), false);
  fs.writeFileSync(paths.joinRequest, JSON.stringify({ fingerprint: '../x', at: now }));
  assert.strictEqual(s.takeJoinRequest(), null);
});

// A stand-in for a game server's /about: signs with an Ed25519 key as the game does.
async function fakeServer({ lie = null } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const rawKey = publicKey.export({ format: 'jwk' }).x;
  const pub = Buffer.from(rawKey, 'base64url').toString('base64');
  const about = { name: 'Saturday Crew', version: '2.6.0', protocol: 1, online: 1, max: 10, allowClientMods: false, mods: [{ id: 'mm', name: 'M', version: '1.0.0', environment: 'both', sha256: 'ab'.repeat(32), size: 2 }, { id: 'folder_mod', name: 'F', version: '0.1.0', environment: 'both', sha256: null, size: null }] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = JSON.stringify({ about, nonce: lie === 'nonce' ? 'ffffffffffffffff' : url.searchParams.get('nonce') });
    const signature = crypto.sign(null, Buffer.from(body), privateKey).toString('base64');
    if (lie === 'body') body = body.replace('2.6.0', '9.9.9');
    res.setHeader('content-type', 'application/json');
    res.end(lie === 'junk' ? 'not json' : JSON.stringify({ body, publicKey: pub, signature }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { address: `127.0.0.1:${server.address().port}`, fingerprint: fingerprintOfKey(pub), about, close: () => server.close() };
}

test('a server is asked what it runs; the first address that answers is used', async () => {
  const srv = await fakeServer();
  try {
    const r = await fetchAbout({ addresses: ['127.0.0.1:1', srv.address], fingerprint: srv.fingerprint, timeoutMs: 1500 });
    assert.deepStrictEqual(r, { about: srv.about, address: srv.address });
    assert.match(srv.fingerprint, /^bh-[a-z2-7]{26}$/);
    await assert.rejects(fetchAbout({ addresses: ['127.0.0.1:1'], fingerprint: srv.fingerprint, name: 'Saturday Crew', timeoutMs: 500 }), /Could not reach Saturday Crew/);
    await assert.rejects(fetchAbout({ addresses: [], fingerprint: srv.fingerprint }), /Could not reach/);
  } finally { srv.close(); }
});

test('a server that is not the one the invite was for, or whose answer was changed, is not believed', async () => {
  const srv = await fakeServer();
  try {
    await assert.rejects(fetchAbout({ addresses: [srv.address], fingerprint: FP }), /This is not the server the invite was for/);
  } finally { srv.close(); }
  for (const lie of ['body', 'nonce', 'junk']) {
    const bad = await fakeServer({ lie });
    try {
      await assert.rejects(fetchAbout({ addresses: [bad.address], fingerprint: bad.fingerprint }), /did not answer as a Blockhaven server|This is not the server/, lie);
    } finally { bad.close(); }
  }
});

test('an address the game wrote as a ws:// URL is read as host:port', () => {
  const paths = createPaths(tmp());
  fs.writeFileSync(paths.serversFile, JSON.stringify([{ fingerprint: FP, name: 'S', address: 'ws://10.0.0.2:47474', last: 5 }]));
  assert.strictEqual(new Servers(paths).get(FP).address, '10.0.0.2:47474');
});

test('a game\'s request to join puts the server in the list if it is not there', () => {
  const paths = createPaths(tmp());
  const s = new Servers(paths, { now: () => 1000 });
  // With the invite the game was given: as if the player had pasted it.
  assert.strictEqual(s.accept({ fingerprint: FP, address: '192.168.1.5:47474', invite: invite() }), FP);
  assert.strictEqual(s.get(FP).name, 'Saturday Crew');
  assert.ok(s.get(FP).invite);
  // Known already: nothing changes (the invite it holds is not replaced by none).
  assert.strictEqual(s.accept({ fingerprint: FP, address: '9.9.9.9:1', invite: null }), FP);
  assert.strictEqual(s.get(FP).address, '192.168.1.5:47474');
  // Not known and no invite (found on the wifi): listed by its address.
  const other = 'bh-' + 'c'.repeat(26);
  assert.strictEqual(s.accept({ fingerprint: other, address: '192.168.1.9:47474', invite: null }), other);
  assert.deepStrictEqual(s.get(other), { fingerprint: other, name: 'Server', address: '192.168.1.9:47474', addresses: ['192.168.1.9:47474'], last: null, added: 1000 });
  // An invite for another server than the one named is not trusted, and nothing without an address.
  const third = 'bh-' + 'd'.repeat(26);
  assert.strictEqual(s.accept({ fingerprint: third, address: null, invite: invite() }), null);
  assert.strictEqual(s.get(third), null);
});

test('another server at an earlier address does not hide the right one at a later address', async () => {
  const other = await fakeServer(), right = await fakeServer(), junk = await fakeServer({ lie: 'junk' });
  try {
    const r = await fetchAbout({ addresses: [other.address, junk.address, right.address], fingerprint: right.fingerprint });
    assert.strictEqual(r.address, right.address);
    // With no right one anywhere, the reason is the wrong server's, not "could not reach".
    await assert.rejects(fetchAbout({ addresses: ['127.0.0.1:1', other.address], fingerprint: right.fingerprint, timeoutMs: 500 }), /This is not the server the invite was for/);
  } finally { other.close(); right.close(); junk.close(); }
});

test('an invite whose addresses are anything but host:port is not an invite', () => {
  for (const a of ['192.168.1.1/cgi-bin/reboot?x=#', 'user@host:80', 'host', 'http://host:80', 'host:80/x', 'host:999999', ' host:80']) {
    assert.strictEqual(readInvite(invite({ addresses: ['192.168.1.5:47474', a] })), null, a);
  }
  assert.ok(readInvite(invite({ addresses: ['[fd7a:115c::1]:47474', 'sam-pc.tail1234.ts.net:47474'] })));
  // A request from a game is held to the same rule.
  const s = new Servers(createPaths(tmp()));
  assert.strictEqual(s.accept({ fingerprint: FP, address: '10.0.0.1/admin?x=', invite: null }), null);
});

test('the servers file, which holds unused invites, is readable only by this user', { skip: process.platform === 'win32' }, () => {
  const paths = createPaths(tmp());
  new Servers(paths).addInvite(invite());
  assert.strictEqual(fs.statSync(paths.serversFile).mode & 0o077, 0);
});
