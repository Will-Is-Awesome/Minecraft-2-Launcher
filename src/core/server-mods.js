'use strict';
// Making a server's installation hold exactly the server's mods. What the server runs comes from
// its signed about (server-about.js): each mod's id, version and the sha256 of its .bhmod file.
// A mod is taken from a Blockhaven catalog when the catalog has that very file; otherwise from the
// server itself (GET /mods/<id>), which the player must have allowed. Nothing in the installation
// changes until every file is here and is the file the server said.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sha256File } = require('./download');

const MAX_MOD_BYTES = 200 * 1024 * 1024;

/**
 * What it takes. about: the server's; installed: [{ file, path, enabled, kind, manifest, sha256 }]
 * (the installation's mods, archives hashed); inCatalog(id, version, sha256): that catalog version
 * or null; allowed: hashes of the host's own files the player said yes to for this server.
 * Returns { keep, enable, remove, fetch: [{ id, name, version, sha256, size, catalog }], fileMods,
 * needsConsent, unsendable }.
 */
function planServerMods({ about, installed, inCatalog, allowed = new Set() }) {
  const wanted = about.mods.filter((m) => m.environment !== 'server');
  const keep = [], enable = [], fetch = [], unsendable = [];
  const used = new Set();
  for (const m of wanted) {
    const name = String(m.name || m.id);
    const have = m.sha256 && installed.find((i) => i.kind === 'archive' && i.manifest && i.manifest.id === m.id && i.sha256 === m.sha256);
    if (have) {
      used.add(have);
      (have.enabled ? keep : enable).push(have);
      continue;
    }
    if (!m.sha256) { unsendable.push({ id: m.id, name, version: m.version }); continue; }
    fetch.push({ id: m.id, name, version: m.version, sha256: m.sha256, size: m.size || null, catalog: inCatalog(m.id, m.version, m.sha256) });
  }
  const fromCatalog = (m) => Boolean(inCatalog(m.id, m.version, m.sha256));
  // The host's own files: every wanted mod no catalog has as that file, fetched now or kept from before.
  const fileMods = wanted.filter((m) => m.sha256 && !fromCatalog(m)).map((m) => ({ id: m.id, name: String(m.name || m.id), version: m.version, sha256: m.sha256 }));
  return {
    keep, enable, fetch, unsendable, fileMods,
    remove: installed.filter((i) => !used.has(i)),
    needsConsent: fileMods.some((m) => !allowed.has(m.sha256)),
    unallowed: fileMods.filter((m) => !allowed.has(m.sha256)),
  };
}

/** Download a mod file from the server into `dest`, refusing more bytes than it said or a different file. */
async function fetchFromServer(address, mod, dest, { fetchImpl = fetch, timeoutMs = 60000 } = {}) {
  const wrong = () => new Error(`${mod.name} from the server is not the file it said it was. Nothing was changed.`);
  const limit = Math.min(MAX_MOD_BYTES, mod.size || MAX_MOD_BYTES);
  let res;
  try {
    res = await fetchImpl(`http://${address}/mods/${encodeURIComponent(mod.id)}`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  } catch (err) { throw new Error(`${mod.name} could not be fetched from the server: ${err.message}`, { cause: err }); }
  if (!res.ok || !res.body) throw new Error(`The server did not send ${mod.name} (HTTP ${res.status}).`);
  const hash = crypto.createHash('sha256');
  const chunks = [];
  let got = 0;
  for await (const chunk of res.body) {
    got += chunk.length;
    if (got > limit) { try { await res.body.cancel(); } catch { /* gone */ } throw wrong(); }
    hash.update(chunk);
    chunks.push(Buffer.from(chunk));
  }
  if (hash.digest('hex') !== mod.sha256) throw wrong();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, Buffer.concat(chunks));
  return dest;
}

/** The installation's mods as planServerMods wants them (archives hashed). mods: the launcher's Mods. */
async function installedWithHashes(mods, gameDir) {
  const list = mods.list(gameDir);
  for (const m of list) m.sha256 = m.kind === 'archive' ? await sha256File(m.path) : null;
  return list;
}

module.exports = { planServerMods, fetchFromServer, installedWithHashes, MAX_MOD_BYTES };
