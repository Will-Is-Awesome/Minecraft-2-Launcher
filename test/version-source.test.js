'use strict';
// The version source on the web: the default setting, what a source may point at,
// and installing from GitHub-Releases-style links (absolute URLs that redirect).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { Launcher } = require('../src/core/launcher');
const { DEFAULT_SETTINGS } = require('../src/core/settings');
const { build } = require('../tools/build-dev-repo');
const { tmpDir } = require('./helpers');

const repo = path.dirname(build(tmpDir('bh-repo-')));

// Serves the dev repo like GitHub does: the version list from "raw" paths, and each
// package from /releases/download/<tag>/<file>, which redirects to the real file.
async function serve() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const dl = /^\/releases\/download\/[^/]+\/([^/]+)$/.exec(url.pathname);
    if (dl) { res.writeHead(302, { Location: `/assets/${dl[1]}` }); res.end(); return; }
    let file = null;
    if (url.pathname.startsWith('/assets/')) file = path.join(repo, 'packages', path.basename(url.pathname));
    else if (url.pathname === '/main/releases/version_manifest.json') file = path.join(repo, 'version_manifest.json');
    else if (url.pathname.startsWith('/main/releases/versions/')) file = path.join(repo, 'versions', path.basename(url.pathname));
    if (!file || !fs.existsSync(file)) { res.writeHead(404); res.end('404: Not Found'); return; }
    let body = fs.readFileSync(file);
    if (file.endsWith('.json') && file.includes(`${path.sep}versions${path.sep}`)) {
      // Rewrite package links to absolute release-download URLs.
      const vj = JSON.parse(body);
      for (const pkg of Object.values(vj.packages)) pkg.url = pkg.url.startsWith('/') ? pkg.url : `${origin}/releases/download/v${vj.id}/${path.basename(pkg.url)}`;
      if (vj.id === '0.0.5-alpha') for (const pkg of Object.values(vj.packages)) pkg.url = path.join(repo, 'packages', path.basename(pkg.url));
      body = Buffer.from(JSON.stringify(vj));
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin };
}

test('the default version source is the game repository\'s published version list', () => {
  assert.strictEqual(DEFAULT_SETTINGS.manifestUrl, 'https://raw.githubusercontent.com/Will-Is-Awesome/Minecraft-2/main/releases/version_manifest.json');
  assert.strictEqual(new Launcher({ home: tmpDir() }).settings.get().manifestUrl, DEFAULT_SETTINGS.manifestUrl);
});

test('the version source must be https, this computer over http, or a local file', () => {
  const l = new Launcher({ home: tmpDir() });
  assert.throws(() => l.settings.update({ manifestUrl: 'http://example.com/version_manifest.json' }), /https/);
  assert.throws(() => l.settings.update({ manifestUrl: 'ftp://example.com/version_manifest.json' }), /Unsupported/);
  for (const ok of ['https://example.com/v.json', 'http://localhost:8080/v.json', path.join(repo, 'version_manifest.json'), '']) {
    assert.strictEqual(l.settings.update({ manifestUrl: ` ${ok} ` }).manifestUrl, ok);
  }
});

test('installs from absolute release links that redirect, and refuses local paths from a web source', async () => {
  const { server, origin } = await serve();
  try {
    const l = new Launcher({ home: tmpDir(), launcherVersion: '0.4.0' });
    l.settings.update({ manifestUrl: `${origin}/main/releases/version_manifest.json` });
    const r = await l.listVersions();
    assert.strictEqual(r.error, null);
    assert.strictEqual(r.latest.release, '0.2.0');
    await l.installVersion('0.2.0');
    assert.deepStrictEqual(l.versions.installedIds(), ['0.2.0']);
    // A web source pointing at a file on this computer is refused.
    await assert.rejects(l.installVersion('0.0.5-alpha'), /must be an http\(s\) link/);
    assert.deepStrictEqual(l.versions.installedIds(), ['0.2.0']);
  } finally {
    server.close();
  }
});

test('a source with no version list yet says so instead of claiming to be offline', async () => {
  const { server, origin } = await serve();
  try {
    const l = new Launcher({ home: tmpDir() });
    l.settings.update({ manifestUrl: `${origin}/main/releases/missing.json` });
    const r = await l.listVersions();
    assert.match(r.error, /no version list yet/);
    assert.strictEqual(r.offline, false);
  } finally {
    server.close();
  }
});
