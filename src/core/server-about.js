'use strict';
// Asking a server what it runs before joining it: GET http://<address>/about?nonce=<hex> answers
// { body, publicKey, signature }, where body is the text of { about, nonce } signed with the
// server's identity key (Ed25519). The key must be the one the invite named (its fingerprint), so
// an impostor at the same address is not believed. See the game's src/server/about.js.
const crypto = require('crypto');
const { ADDRESS } = require('./servers');

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** The fingerprint text of a server's public key (base64 of the raw key): 'bh-' and 26 letters, as the game makes it. */
function fingerprintOfKey(publicKeyB64) {
  const hash = crypto.createHash('sha256').update(Buffer.from(publicKeyB64, 'base64')).digest();
  let out = '', bits = 0, value = 0;
  for (const byte of hash) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5 && out.length < 26) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
    value &= (1 << bits) - 1;
    if (out.length === 26) break;
  }
  return `bh-${out}`;
}

const NOT_A_SERVER = 'It did not answer as a Blockhaven server';
const str = (v, max) => typeof v === 'string' && v.length <= max;

/** The about of an answer, checked against the fingerprint and nonce; throws with the reason. */
function verifyAbout(answer, { fingerprint, nonce }) {
  if (!answer || typeof answer !== 'object' || !str(answer.body, 1 << 20) || !str(answer.publicKey, 200) || !str(answer.signature, 200)) throw new Error(NOT_A_SERVER);
  if (fingerprintOfKey(answer.publicKey) !== fingerprint) throw new Error('This is not the server the invite was for');
  let ok = false;
  try {
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(answer.publicKey, 'base64').toString('base64url') }, format: 'jwk' });
    ok = crypto.verify(null, Buffer.from(answer.body), key, Buffer.from(answer.signature, 'base64'));
  } catch { ok = false; }
  if (!ok) throw new Error('This is not the server the invite was for');
  let parsed;
  try { parsed = JSON.parse(answer.body); } catch { throw new Error(NOT_A_SERVER); }
  if (!parsed || parsed.nonce !== nonce) throw new Error(NOT_A_SERVER);
  const a = parsed.about;
  if (!a || typeof a !== 'object' || !str(a.version, 64) || !Array.isArray(a.mods) || a.mods.length > 500) throw new Error(NOT_A_SERVER);
  for (const m of a.mods) {
    if (!m || typeof m !== 'object' || !/^[a-z][a-z0-9_]{1,63}$/.test(m.id) || !str(m.version, 64)) throw new Error(NOT_A_SERVER);
    if (m.sha256 !== null && !(typeof m.sha256 === 'string' && /^[0-9a-f]{64}$/.test(m.sha256))) throw new Error(NOT_A_SERVER);
  }
  return a;
}

/**
 * Ask the server at the first of `addresses` ('host:port') that answers. Returns { about, address }.
 * Throws "Could not reach <name>" when none answers. Something that answers wrongly (not this
 * server's key, not a server) is passed over for the next address; its reason is thrown only when
 * no address has the server.
 */
async function fetchAbout({ addresses, fingerprint, name = 'the server', fetchImpl = fetch, timeoutMs = 4000 } = {}) {
  let wrong = null;
  for (const address of addresses || []) {
    if (!ADDRESS.test(address)) continue;
    const nonce = crypto.randomBytes(16).toString('hex');
    let answer;
    try {
      const res = await fetchImpl(`http://${address}/about?nonce=${nonce}`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      answer = await res.text();
    } catch { continue; }
    // Something else answers there (another server on this network, a router's page): the invite's
    // other addresses are still tried, and nothing it said is believed.
    try { return { about: verifyAbout(JSON.parse(answer), { fingerprint, nonce }), address }; } catch (err) {
      wrong = wrong || new Error(`${err instanceof SyntaxError ? NOT_A_SERVER : err.message}.`, { cause: err });
    }
  }
  if (wrong) throw wrong;
  throw new Error(`Could not reach ${name}. Check that it is running and that you are on the same network, Tailscale, or its port is open.`);
}

module.exports = { fetchAbout, verifyAbout, fingerprintOfKey };
