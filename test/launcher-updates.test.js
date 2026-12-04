'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { checkLauncherRelease, updateMode } = require('../src/core/launcher-updates');

const fakeFetch = (status, body) => async (url) => {
  assert.strictEqual(url, 'https://api.github.com/repos/owner/launcher/releases/latest');
  return { ok: status >= 200 && status < 300, status, json: async () => body };
};
const release = (tag, extra = {}) => ({ tag_name: tag, name: `Block Haven Launcher ${tag}`, body: 'Notes', html_url: `https://github.com/owner/launcher/releases/tag/${tag}`, published_at: '2026-12-05T00:00:00Z', ...extra });

test('a newer release is reported', async () => {
  const r = await checkLauncherRelease({ currentVersion: '0.5.1', repo: 'owner/launcher', fetchImpl: fakeFetch(200, release('v0.6.0')) });
  assert.deepStrictEqual(r, { version: '0.6.0', name: 'Block Haven Launcher v0.6.0', notes: 'Notes', url: 'https://github.com/owner/launcher/releases/tag/v0.6.0', publishedAt: '2026-12-05T00:00:00Z' });
});

test('the same, an older, a prerelease or no release is not', async () => {
  for (const [status, body] of [[200, release('v0.5.1')], [200, release('v0.4.0')], [200, release('v0.7.0', { prerelease: true })], [200, release('nightly')], [404, {}]]) {
    assert.strictEqual(await checkLauncherRelease({ currentVersion: '0.5.1', repo: 'owner/launcher', fetchImpl: fakeFetch(status, body) }), null);
  }
});

test('API errors and bad repositories throw', async () => {
  await assert.rejects(checkLauncherRelease({ currentVersion: '0.5.1', repo: 'owner/launcher', fetchImpl: fakeFetch(403, {}) }), /HTTP 403/);
  await assert.rejects(checkLauncherRelease({ currentVersion: '0.5.1', repo: '../x', fetchImpl: fakeFetch(200, {}) }), /Invalid repository/);
});

test('a release page link that is not on GitHub is not used', async () => {
  const r = await checkLauncherRelease({ currentVersion: '0.5.1', repo: 'owner/launcher', fetchImpl: fakeFetch(200, release('v0.6.0', { html_url: 'https://evil.example/' })) });
  assert.strictEqual(r.url, 'https://github.com/owner/launcher/releases/tag/v0.6.0');
});

test('update modes', () => {
  assert.strictEqual(updateMode({ packaged: false, platform: 'win32', hasUninstaller: true }), 'none');
  assert.strictEqual(updateMode({ packaged: true, platform: 'win32', hasUninstaller: true }), 'auto');
  assert.strictEqual(updateMode({ packaged: true, platform: 'win32', hasUninstaller: false }), 'manual');
  assert.strictEqual(updateMode({ packaged: true, platform: 'linux', env: { APPIMAGE: '/x.AppImage' } }), 'auto');
  assert.strictEqual(updateMode({ packaged: true, platform: 'linux', packageType: 'deb' }), 'auto');
  assert.strictEqual(updateMode({ packaged: true, platform: 'linux' }), 'manual');
  assert.strictEqual(updateMode({ packaged: true, platform: 'darwin' }), 'manual');
});
