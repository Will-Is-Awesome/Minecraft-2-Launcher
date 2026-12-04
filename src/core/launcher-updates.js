'use strict';
// Is there a newer launcher? Asks GitHub for the repository's latest release (drafts
// and prereleases are never "latest"). Electron-free; the download and install part is
// in src/main/self-update.js.
const semver = require('semver');

/**
 * Returns { version, name, notes, url, publishedAt } for a release newer than
 * currentVersion, or null. Throws on network or API errors.
 *   repo: 'owner/name'
 *   fetchImpl: fetch-compatible function (tests pass their own)
 */
async function checkLauncherRelease({ currentVersion, repo, fetchImpl = fetch, timeoutMs = 15000 }) {
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo || '')) throw new Error(`Invalid repository: ${repo}`);
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'BlockHavenLauncher' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404) return null; // no releases yet
  if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`);
  const release = await res.json();
  const version = semver.valid(semver.clean(String(release.tag_name || '')));
  if (!version || release.draft || release.prerelease) return null;
  if (!semver.gt(version, currentVersion)) return null;
  return {
    version,
    name: release.name || `Block Haven Launcher ${version}`,
    notes: String(release.body || ''),
    url: /^https:\/\/github\.com\//.test(release.html_url || '') ? release.html_url : `https://github.com/${repo}/releases/tag/${release.tag_name}`,
    publishedAt: release.published_at || null,
  };
}

/**
 * How this copy of the launcher can update itself:
 *   'auto'   download and install the new version (Windows installer, AppImage, .deb)
 *   'manual' open the download page (macOS builds aren't signed, which macOS requires
 *            for self-updates; the Windows zip and unpacked copies have no installer)
 *   'none'   development copy
 */
function updateMode({ packaged, platform, env = {}, hasUninstaller = false, packageType = null }) {
  if (!packaged) return 'none';
  if (platform === 'win32') return hasUninstaller ? 'auto' : 'manual';
  if (platform === 'linux') return env.APPIMAGE || packageType === 'deb' ? 'auto' : 'manual';
  return 'manual';
}

module.exports = { checkLauncherRelease, updateMode };
