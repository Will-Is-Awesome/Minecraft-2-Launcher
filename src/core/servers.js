'use strict';
// The servers a player knows: <home>/servers.json, a list shared with the game (its Multiplayer
// screen reads and writes the same file when started with --launcher-dir). An entry is
// { fingerprint, name, address, last, ... }: the game keeps those four; the launcher adds
// addresses, invite (until the game has used it), added, profileId (the hidden installation) and
// allowedMods. Each side keeps the fields it does not know.
const fs = require('fs');
const path = require('path');

const PREFIX = 'bh-invite:';
const FINGERPRINT = /^bh-[a-z2-7]{26}$/;
const MAX_SERVERS = 50;
// host:port and nothing else (the game's rule, desktop/launch-args.js there): it becomes part of a URL.
const ADDRESS = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):\d{1,5}$/;

/** The invite in a piece of text (the game's rules, src/net/invite.js there), or null. */
function readInvite(text) {
  if (typeof text !== 'string') return null;
  text = text.trim();
  if (!text.startsWith(PREFIX)) return null;
  const code = text.slice(PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(code)) return null;
  let o;
  try { o = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(code, 'base64url'))); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const { server, addresses, fingerprint, secret, expires } = o;
  if (typeof server !== 'string' || server.length > 100) return null;
  if (!Array.isArray(addresses) || !addresses.length || addresses.length > 8
    || !addresses.every((a) => typeof a === 'string' && a.length < 200 && ADDRESS.test(a))) return null;
  if (typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) return null;
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(secret)) return null;
  if (typeof expires !== 'number' || !Number.isFinite(expires)) return null;
  return { server, addresses, fingerprint, secret, expires };
}

const okEntry = (s) => s && typeof s === 'object' && !Array.isArray(s) && typeof s.fingerprint === 'string' && FINGERPRINT.test(s.fingerprint) && typeof s.address === 'string';

class Servers {
  constructor(paths, { now = () => Date.now() } = {}) {
    this.file = paths.serversFile;
    this.requestFile = paths.joinRequest;
    this.now = now;
  }

  read() {
    try {
      const list = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      // The game writes the address it connected to as a ws:// URL; here it is always host:port.
      return Array.isArray(list) ? list.filter(okEntry).map((s) => ({ ...s, address: s.address.replace(/^wss?:\/\//, '') })) : [];
    } catch { return []; }
  }

  write(list) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    // Only for this user: an invite not yet used is in here.
    fs.writeFileSync(tmp, JSON.stringify(list.slice(0, MAX_SERVERS)), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** Latest played first; never played ones by when they were added. */
  list() {
    const at = (s) => s.last || s.added || 0;
    return this.read().sort((a, b) => at(b) - at(a));
  }

  get(fingerprint) { return this.read().find((s) => s.fingerprint === fingerprint) || null; }

  /** Add the server an invite is for (or refresh the one already known). Returns its entry. */
  addInvite(text) {
    const inv = readInvite(text);
    if (!inv) throw new Error('That is not an invite. Copy the whole text your host sent, starting with bh-invite:');
    if (inv.expires && this.now() > inv.expires) throw new Error('That invite has run out. Ask your host for a new one.');
    const list = this.read();
    const known = list.find((s) => s.fingerprint === inv.fingerprint);
    const entry = known
      ? { ...known, addresses: inv.addresses, address: inv.addresses[0], invite: text.trim() }
      : { fingerprint: inv.fingerprint, name: inv.server || 'Server', address: inv.addresses[0], addresses: inv.addresses, invite: text.trim(), last: null, added: this.now() };
    this.write([entry, ...list.filter((s) => s.fingerprint !== inv.fingerprint)]);
    return entry;
  }

  /**
   * A game asked to be started again in a server's setup (takeJoinRequest): make sure that server
   * is in the list. Its invite adds it as pasting it would; without one (a server found on the
   * wifi, or one the game knew) it is listed by its address. Returns the fingerprint, or null
   * when the request cannot be trusted or says no address.
   */
  accept(request) {
    if (!request || !FINGERPRINT.test(String(request.fingerprint))) return null;
    if (this.get(request.fingerprint)) return request.fingerprint;
    const inv = request.invite ? readInvite(request.invite) : null;
    if (inv) {
      if (inv.fingerprint !== request.fingerprint) return null;
      try { this.addInvite(request.invite); return request.fingerprint; } catch { /* run out: by its address, below */ }
    }
    if (!request.address || !ADDRESS.test(request.address)) return null;
    this.write([{ fingerprint: request.fingerprint, name: 'Server', address: request.address, addresses: [request.address], last: null, added: this.now() }, ...this.read()]);
    return request.fingerprint;
  }

  /** Change some fields of a known server (the file is read again first: the game may have written it). */
  update(fingerprint, patch) {
    const list = this.read();
    const i = list.findIndex((s) => s.fingerprint === fingerprint);
    if (i < 0) throw new Error('That server is not in the list any more.');
    list[i] = { ...list[i], ...patch, fingerprint };
    this.write(list);
    return list[i];
  }

  remove(fingerprint) { this.write(this.read().filter((s) => s.fingerprint !== fingerprint)); }

  /**
   * The request a game left on its way out (join-request.json: it wants to be started again in a
   * server's setup): { fingerprint, address, invite }, or null. Taken once; an old one is dropped.
   */
  takeJoinRequest({ maxAgeMs = 120000 } = {}) {
    let r;
    try { r = JSON.parse(fs.readFileSync(this.requestFile, 'utf8')); } catch { return null; }
    fs.rmSync(this.requestFile, { force: true });
    if (!r || typeof r !== 'object' || typeof r.fingerprint !== 'string' || !FINGERPRINT.test(r.fingerprint)) return null;
    if (!(typeof r.at === 'number' && this.now() - r.at <= maxAgeMs)) return null;
    return {
      fingerprint: r.fingerprint,
      address: typeof r.address === 'string' && r.address.length < 200 ? r.address : null,
      invite: typeof r.invite === 'string' && readInvite(r.invite) ? r.invite : null,
    };
  }
}

module.exports = { Servers, readInvite, FINGERPRINT, ADDRESS };
