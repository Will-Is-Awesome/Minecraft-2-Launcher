'use strict';
// Fetching resources from http(s) URLs or local files, with sha256 verification and progress.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL, fileURLToPath } = require('url');

function isRemote(ref) {
  return /^https?:\/\//i.test(ref);
}

// Resolve `ref` relative to `base` (a URL or a local path/file URL).
function resolveRef(base, ref) {
  if (isRemote(ref) || /^file:/i.test(ref)) return ref;
  if (path.isAbsolute(ref)) return ref;
  if (isRemote(base)) return new URL(ref, base).toString();
  const baseFile = /^file:/i.test(base) ? fileURLToPath(base) : path.resolve(base);
  return path.join(path.dirname(baseFile), ref);
}

function toLocalPath(ref) {
  return /^file:/i.test(ref) ? fileURLToPath(ref) : ref;
}

async function fetchText(ref, { timeoutMs = 20000 } = {}) {
  if (!isRemote(ref)) return fs.promises.readFile(toLocalPath(ref), 'utf8');
  const res = await fetch(ref, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'BlockHavenLauncher' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${ref}`);
  return res.text();
}

async function fetchJson(ref, opts) {
  const text = await fetchText(ref, opts);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON at ${ref}`);
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * Download `ref` to `dest`, verifying sha256 when given. Reuses an existing
 * file at `dest` if its hash already matches.
 * onProgress({ received, total })
 */
async function downloadFile(ref, dest, { sha256, size, onProgress, signal } = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (sha256 && fs.existsSync(dest) && (await sha256File(dest)) === sha256.toLowerCase()) {
    const total = fs.statSync(dest).size;
    if (onProgress) onProgress({ received: total, total });
    return dest;
  }
  const tmp = `${dest}.part`;
  const hash = crypto.createHash('sha256');
  let received = 0;
  let total = size || 0;
  const out = fs.createWriteStream(tmp);
  const write = (chunk) => new Promise((resolve, reject) => {
    hash.update(chunk);
    received += chunk.length;
    if (onProgress) onProgress({ received, total });
    out.write(chunk, (err) => (err ? reject(err) : resolve()));
  });
  try {
    if (isRemote(ref)) {
      const res = await fetch(ref, { signal, headers: { 'User-Agent': 'BlockHavenLauncher' } });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} downloading ${ref}`);
      total = Number(res.headers.get('content-length')) || total;
      for await (const chunk of res.body) await write(Buffer.from(chunk));
    } else {
      const src = toLocalPath(ref);
      total = fs.statSync(src).size;
      for await (const chunk of fs.createReadStream(src)) {
        if (signal && signal.aborted) throw new Error('Download cancelled');
        await write(chunk);
      }
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  } catch (err) {
    out.destroy();
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  const digest = hash.digest('hex');
  if (sha256 && digest !== sha256.toLowerCase()) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`Checksum mismatch for ${path.basename(dest)} (expected ${sha256}, got ${digest})`);
  }
  fs.renameSync(tmp, dest);
  return dest;
}

module.exports = { isRemote, resolveRef, toLocalPath, fetchText, fetchJson, downloadFile, sha256File, pathToFileURL };
