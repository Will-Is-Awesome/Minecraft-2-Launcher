'use strict';
// Zip helpers that refuse entries escaping the destination ("zip slip").
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');

function safeEntryPath(destDir, entryName) {
  const normalized = entryName.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').includes('..')) {
    throw new Error(`Unsafe path in archive: ${entryName}`);
  }
  const root = path.resolve(destDir);
  const target = path.resolve(root, normalized);
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Unsafe path in archive: ${entryName}`);
  return target;
}

// Electron's fs treats *.asar files as folders, which breaks copying or deleting
// a packaged Electron game (Block Haven ships resources/app.asar). Run game-folder
// file work with that turned off. No effect in plain Node.
function withoutAsar(fn) {
  const before = process.noAsar;
  process.noAsar = true;
  try {
    return fn();
  } finally {
    process.noAsar = before;
  }
}

function extractZip(zipFile, destDir) {
  return withoutAsar(() => extractZipRaw(zipFile, destDir));
}

function extractZipRaw(zipFile, destDir) {
  const zip = new AdmZip(zipFile);
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of zip.getEntries()) {
    const target = safeEntryPath(destDir, entry.entryName);
    if (entry.isDirectory) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const unixMode = entry.header.attr >>> 16;
    if ((unixMode & 0o170000) === 0o120000) {
      // Symlink (macOS .app bundles rely on these). The link must stay inside destDir.
      const linkTarget = entry.getData().toString('utf8');
      const resolved = path.resolve(path.dirname(target), linkTarget);
      const rel = path.relative(path.resolve(destDir), resolved);
      if (path.isAbsolute(linkTarget) || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Unsafe symlink in archive: ${entry.entryName}`);
      if (process.platform === 'win32') continue; // Windows packages have no symlinks
      fs.rmSync(target, { force: true });
      fs.symlinkSync(linkTarget, target);
      continue;
    }
    fs.writeFileSync(target, entry.getData());
    // Preserve the unix executable bit when the archive records one.
    const mode = (entry.header.attr >>> 16) & 0o777;
    if (process.platform !== 'win32' && mode & 0o111) fs.chmodSync(target, mode | 0o600);
  }
}

// Read a single file from a zip, or null if it is not there.
function readZipEntry(zipFile, name) {
  const zip = new AdmZip(zipFile);
  const entry = zip.getEntry(name);
  return entry ? entry.getData() : null;
}

module.exports = { extractZip, readZipEntry, safeEntryPath, withoutAsar };
