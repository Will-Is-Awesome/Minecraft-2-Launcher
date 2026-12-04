'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');

function tmpDir(prefix = 'bh-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMod(dir, manifest, { asFolder = false, fileName } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const full = { schemaVersion: 1, name: manifest.id, version: '1.0.0', ...manifest };
  if (asFolder) {
    const p = path.join(dir, fileName || full.id);
    fs.mkdirSync(path.join(p, 'data'), { recursive: true });
    fs.writeFileSync(path.join(p, 'blockhaven.mod.json'), JSON.stringify(full));
    return p;
  }
  const zip = new AdmZip();
  zip.addFile('blockhaven.mod.json', Buffer.from(JSON.stringify(full)));
  const p = path.join(dir, fileName || `${full.id}-${full.version}.bhmod`);
  zip.writeZip(p);
  return p;
}

module.exports = { tmpDir, writeMod };
