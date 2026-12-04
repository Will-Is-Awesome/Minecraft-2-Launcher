'use strict';
/* global bh */
// Renderer: talks to the backend only through window.bh (see src/main/preload.js).

const ICONS = ['grass', 'stone', 'dirt', 'sand', 'wood', 'leaves', 'brick', 'gold', 'diamond', 'tnt'];
const state = {
  info: null,
  settings: null,
  profiles: [],
  selected: null,
  versions: { versions: [], latest: {}, offline: false, error: null },
  installing: new Map(), // versionId -> progress
  running: [],
  versionFilter: 'release',
  modsProfile: null,
  unreadLogs: 0,
};

// ---------- helpers ----------
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

// Build DOM without innerHTML so user/mod-provided text is always inert.
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'style') node.style.cssText = v; // CSSOM, allowed by the CSP
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'value') node[k] = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

function blockEl(icon, size) {
  const b = el('div', { class: `block block-${ICONS.includes(icon) ? icon : 'grass'}` });
  if (size) { b.style.width = `${size}px`; b.style.height = `${size}px`; }
  return b;
}

function toast(message, kind = 'info') {
  const t = el('div', { class: `toast ${kind}` }, message);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'error' ? 8000 : 4000);
}

async function safe(fn, { quiet = false } = {}) {
  try {
    return await fn();
  } catch (err) {
    if (!quiet) toast(err.message, 'error');
    return undefined;
  }
}

function timeAgo(iso) {
  if (!iso) return 'never';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} days ago`;
  return new Date(iso).toLocaleDateString();
}

function fmtBytes(n) {
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function versionLabel(sel) {
  if (sel === 'latest-release') return `Latest release${state.versions.latest.release ? ` (${state.versions.latest.release})` : ''}`;
  if (sel === 'latest-snapshot') return `Latest snapshot${state.versions.latest.snapshot ? ` (${state.versions.latest.snapshot})` : ''}`;
  return sel;
}

function resolveVersion(sel) {
  if (sel === 'latest-release') return state.versions.latest.release || null;
  if (sel === 'latest-snapshot') return state.versions.latest.snapshot || null;
  return sel;
}

function visibleProfiles() {
  return state.profiles.filter((p) => state.settings.showSnapshots || p.version !== 'latest-snapshot' || !p.builtin);
}

function choice(title, body, buttons) {
  const dlg = $('#choice-dialog');
  $('#choice-title').textContent = title;
  const bodyEl = $('#choice-body');
  bodyEl.replaceChildren(...[].concat(body).map((b) => (typeof b === 'string' ? el('p', {}, b) : b)));
  $('#choice-actions').replaceChildren(...buttons.map((b) => el('button', { class: `btn ${b.kind || ''}`, value: b.value }, b.label)));
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue), { once: true });
    dlg.returnValue = 'cancel';
    dlg.showModal();
  });
}

// ---------- navigation ----------
function showPage(name) {
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.page === name));
  $$('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${name}`));
  if (name === 'console') { state.unreadLogs = 0; updateConsoleBadge(); }
  if (name === 'mods') renderMods();
  if (name === 'versions') renderVersions();
  if (name === 'installations') renderInstallations();
  if (name === 'settings') renderSettings();
}
$$('.nav-item').forEach((b) => b.addEventListener('click', () => showPage(b.dataset.page)));
$('#player-chip').addEventListener('click', () => showPage('settings'));

// ---------- data loading ----------
async function loadProfiles() {
  const r = await bh.listProfiles();
  state.profiles = r.profiles;
  state.selected = r.selected;
}

async function loadVersions(refresh = true) {
  state.versions = await bh.listVersions({ refresh });
}

// ---------- play page ----------
function renderPlay() {
  const sel = $('#play-profile');
  const profiles = visibleProfiles();
  if (!profiles.some((p) => p.id === state.selected) && profiles[0]) state.selected = profiles[0].id;
  sel.replaceChildren(...profiles.map((p) => el('option', { value: p.id, selected: p.id === state.selected }, p.name)));
  const profile = state.profiles.find((p) => p.id === state.selected);
  $('#play-profile-icon').className = `block block-${profile ? profile.icon : 'grass'}`;
  $('#play-profile-version').textContent = profile ? versionLabel(profile.version) : 'No installations';
  $('#player-name').textContent = state.settings.playerName;

  const latest = state.versions.latest.release;
  $('#hero-version').textContent = latest ? `Latest release: ${latest}` : (state.versions.error || ' ');
  renderNews(profile);
  renderPlayButton();
  renderRunning();
}

async function renderNews(profile) {
  const body = $('#news-body');
  const id = profile && resolveVersion(profile.version);
  const entries = state.versions.versions.slice(0, 4);
  if (!entries.length) {
    body.replaceChildren(el('p', { class: 'muted' }, state.versions.error || 'No versions found.'),
      el('button', { class: 'btn small', onclick: () => showPage('settings') }, 'Open settings'));
    return;
  }
  const items = await Promise.all(entries.map(async (v) => {
    const details = await safe(() => bh.versionDetails(v.id), { quiet: true });
    return el('div', { class: 'news-item' },
      el('p', {},
        el('span', { class: 'ver' }, v.id), ' ', el('span', { class: `tag ${v.type}` }, v.type),
        v.id === id ? el('span', { class: 'muted small' }, '  ← this installation') : null),
      el('p', { class: 'muted' }, (details && details.changelog) || 'No changelog.'));
  }));
  body.replaceChildren(...items);
}

function renderPlayButton() {
  const btn = $('#play-button');
  const prog = $('#play-progress');
  const status = $('#play-status');
  const profile = state.profiles.find((p) => p.id === state.selected);
  const vid = profile && resolveVersion(profile.version);
  const inst = vid && state.installing.get(vid);
  btn.disabled = !profile || Boolean(inst) || state.launching;
  if (inst) {
    prog.classList.remove('hidden');
    const pct = inst.total ? Math.round((inst.received / inst.total) * 100) : null;
    prog.classList.toggle('indeterminate', pct === null);
    prog.querySelector('.progress-fill').style.width = pct === null ? '' : `${pct}%`;
    status.textContent = inst.phase === 'downloading'
      ? `Downloading ${vid}… ${pct !== null ? `${pct}% (${fmtBytes(inst.received)} / ${fmtBytes(inst.total)})` : fmtBytes(inst.received)}`
      : `${inst.phase[0].toUpperCase()}${inst.phase.slice(1)} ${vid}…`;
    btn.textContent = 'INSTALLING';
  } else {
    prog.classList.add('hidden');
    btn.textContent = state.launching ? 'STARTING…' : 'PLAY';
    const installed = state.versions.versions.find((v) => v.id === vid && v.installed);
    status.textContent = !profile ? '' : !vid ? 'Version unknown (offline?)' : installed ? `Ready — ${vid}` : `${vid} will be downloaded`;
  }
}

function renderRunning() {
  const card = $('#running-card');
  card.classList.toggle('hidden', state.running.length === 0);
  $('#running-list').replaceChildren(...state.running.map((r) => {
    const p = state.profiles.find((x) => x.id === r.profileId);
    return el('div', { class: 'running-row' },
      el('span', { class: 'tag ok' }, 'running'),
      el('span', { class: 'grow' }, `${p ? p.name : r.profileId} · ${r.versionId}`),
      el('button', { class: 'btn small danger', onclick: () => safe(() => bh.stopGame(r.runId)) }, 'Stop'));
  }));
}

$('#play-profile').addEventListener('change', async (e) => {
  state.selected = e.target.value;
  await safe(() => bh.selectProfile(state.selected));
  renderPlay();
});

$('#play-button').addEventListener('click', () => launchProfile(state.selected, { safeMode: $('#play-safe-mode').checked }));

async function launchProfile(profileId, opts = {}) {
  state.launching = true;
  state.selected = profileId;
  renderPlay();
  try {
    await bh.selectProfile(profileId);
    await bh.launch(profileId, opts);
    if (state.settings.openConsoleOnLaunch) showPage('console');
    else toast('Game starting…');
  } catch (err) {
    if (err.code === 'MOD_ERRORS') {
      const pick = await choice('Mod problems', [
        'Some mods in this installation have problems:',
        el('ul', {}, (err.issues || []).map((i) => el('li', {}, el('b', {}, i.modId), `: ${i.message}`))),
        'You can fix them on the Mods page, start without mods, or start with only the mods that have no problems.',
      ], [
        { label: 'Cancel', value: 'cancel' },
        { label: 'Open Mods', value: 'mods' },
        { label: 'Play without mods', value: 'safe' },
        { label: 'Play anyway', value: 'force', kind: 'primary' },
      ]);
      state.launching = false;
      if (pick === 'mods') { state.modsProfile = profileId; showPage('mods'); }
      if (pick === 'safe') return launchProfile(profileId, { safeMode: true });
      if (pick === 'force') return launchProfile(profileId, { ignoreModErrors: true });
    } else {
      toast(err.message, 'error');
    }
  } finally {
    state.launching = false;
    await loadVersions(false).catch(() => {});
    await loadProfiles().catch(() => {});
    renderPlay();
  }
}

// ---------- installations ----------
function renderInstallations() {
  const q = $('#inst-search').value.trim().toLowerCase();
  const list = $('#inst-list');
  const profiles = state.profiles
    .filter((p) => !q || p.name.toLowerCase().includes(q) || p.version.toLowerCase().includes(q))
    .sort((a, b) => (Date.parse(b.lastPlayed || 0) || 0) - (Date.parse(a.lastPlayed || 0) || 0));
  if (!profiles.length) {
    list.replaceChildren(el('div', { class: 'empty' }, q ? 'No installations match your search.' : 'No installations yet.'));
    return;
  }
  list.replaceChildren(...profiles.map((p) => el('div', { class: 'row-item' },
    blockEl(p.icon),
    el('div', { class: 'row-main' },
      el('div', { class: 'row-title' }, p.name, p.modsEnabled ? null : el('span', { class: 'tag' }, 'mods off')),
      el('div', { class: 'row-sub' }, `${versionLabel(p.version)} · last played ${timeAgo(p.lastPlayed)}${p.gameDir ? ` · ${p.gameDir}` : ''}`)),
    el('div', { class: 'row-actions' },
      el('button', { class: 'btn primary small', onclick: () => { showPage('play'); launchProfile(p.id); } }, 'Play'),
      el('button', { class: 'btn small', onclick: () => editProfile(p) }, 'Edit'),
      el('button', { class: 'btn small', onclick: () => { state.modsProfile = p.id; showPage('mods'); } }, 'Mods'),
      el('button', { class: 'btn small', onclick: () => safe(() => bh.openPath('gameDir', p.id)), title: 'Open game folder' }, 'Folder'),
      el('button', { class: 'btn small', onclick: async () => { await safe(() => bh.duplicateProfile(p.id)); await refreshProfiles(); } }, 'Duplicate'),
      el('button', { class: 'btn small danger', onclick: () => deleteProfile(p) }, 'Delete')))));
}
$('#inst-search').addEventListener('input', renderInstallations);
$('#inst-new').addEventListener('click', () => editProfile(null));

async function refreshProfiles() {
  await loadProfiles();
  renderInstallations();
  renderPlay();
}

async function deleteProfile(p) {
  const buttons = [{ label: 'Cancel', value: 'cancel' }, { label: 'Delete installation', value: 'keep', kind: 'danger' }];
  if (!p.gameDir) buttons.push({ label: 'Delete with worlds & mods', value: 'files', kind: 'danger' });
  const pick = await choice(`Delete "${p.name}"?`, [
    p.gameDir
      ? `Its game folder (${p.gameDir}) will be kept.`
      : 'You can keep its game folder (worlds, mods, settings) or delete it too.',
  ], buttons);
  if (pick === 'cancel' || !pick) return;
  await safe(() => bh.deleteProfile(p.id, { deleteFiles: pick === 'files' }));
  await refreshProfiles();
}

let editing = null;
function editProfile(p) {
  editing = p;
  const f = $('#inst-form');
  $('#inst-dialog-title').textContent = p ? `Edit "${p.name}"` : 'New installation';
  const v = p || { name: '', icon: 'grass', version: 'latest-release', gameDir: '', resolution: { width: 1280, height: 720, fullscreen: false }, memoryMb: 4096, extraArgs: '', env: {}, modsEnabled: true };
  f.name.value = v.name;
  f.gameDir.value = v.gameDir;
  f.width.value = v.resolution.width;
  f.height.value = v.resolution.height;
  f.fullscreen.checked = v.resolution.fullscreen;
  f.memoryMb.value = v.memoryMb;
  f.extraArgs.value = v.extraArgs;
  f.env.value = Object.entries(v.env || {}).map(([k, val]) => `${k}=${val}`).join('\n');
  f.modsEnabled.checked = v.modsEnabled;
  updateMemLabel();

  // Version options: latest selectors plus every known version.
  const opts = [el('option', { value: 'latest-release' }, versionLabel('latest-release'))];
  if (state.settings.showSnapshots || v.version === 'latest-snapshot') opts.push(el('option', { value: 'latest-snapshot' }, versionLabel('latest-snapshot')));
  for (const ver of state.versions.versions) {
    const show = ver.type === 'release' || (ver.type === 'snapshot' && state.settings.showSnapshots) ||
      ((ver.type === 'beta' || ver.type === 'alpha') && state.settings.showOldVersions) || ver.id === v.version;
    if (show) opts.push(el('option', { value: ver.id }, `${ver.id} (${ver.type}${ver.installed ? ', installed' : ''})`));
  }
  if (!opts.some((o) => o.value === v.version)) opts.push(el('option', { value: v.version }, v.version));
  $('#inst-version').replaceChildren(...opts);
  $('#inst-version').value = v.version;

  const picker = $('#icon-picker');
  picker.replaceChildren(...ICONS.map((icon) => el('button', {
    type: 'button', class: icon === v.icon ? 'selected' : '', 'data-icon': icon, title: icon,
    onclick: (e) => { picker.querySelectorAll('button').forEach((b) => b.classList.remove('selected')); e.currentTarget.classList.add('selected'); },
  }, blockEl(icon))));
  $('#inst-dialog').showModal();
}

function updateMemLabel() {
  const mb = Number($('#inst-form').memoryMb.value);
  $('#mem-label').textContent = mb >= 1024 ? `${(mb / 1024).toFixed(1).replace(/\.0$/, '')} GB` : `${mb} MB`;
}
$('#inst-form').memoryMb.addEventListener('input', updateMemLabel);
$('#inst-browse').addEventListener('click', async () => {
  const dir = await safe(() => bh.pickFolder());
  if (dir) $('#inst-form').gameDir.value = dir;
});

$('#inst-dialog').addEventListener('close', async () => {
  if ($('#inst-dialog').returnValue !== 'save') return;
  const f = $('#inst-form');
  const env = {};
  for (const line of f.env.value.split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (m) env[m[1]] = m[2];
  }
  const selectedIcon = $('#icon-picker button.selected');
  const input = {
    name: f.name.value,
    icon: selectedIcon ? selectedIcon.dataset.icon : 'grass',
    version: f.version.value,
    gameDir: f.gameDir.value,
    resolution: { width: f.width.value, height: f.height.value, fullscreen: f.fullscreen.checked },
    memoryMb: f.memoryMb.value,
    extraArgs: f.extraArgs.value,
    env,
    modsEnabled: f.modsEnabled.checked,
  };
  const saved = await safe(() => (editing ? bh.updateProfile(editing.id, input) : bh.createProfile(input)));
  if (saved) toast(editing ? 'Installation saved' : `Created "${saved.name}"`);
  await refreshProfiles();
});

// ---------- mods ----------
function modColor(id) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 45% 40%)`;
}

async function renderMods() {
  const sel = $('#mods-profile');
  if (!state.profiles.some((p) => p.id === state.modsProfile)) state.modsProfile = state.selected;
  sel.replaceChildren(...state.profiles.map((p) => el('option', { value: p.id, selected: p.id === state.modsProfile }, p.name)));
  if (!state.modsProfile) return;
  const info = await safe(() => bh.listMods(state.modsProfile));
  if (!info) return;
  const profile = state.profiles.find((p) => p.id === state.modsProfile);

  const status = $('#mods-status');
  const toggle = el('label', { class: 'check' },
    el('span', { class: 'switch' },
      el('input', { type: 'checkbox', checked: info.modsEnabled, onchange: async (e) => {
        await safe(() => bh.updateProfile(profile.id, { modsEnabled: e.target.checked }));
        await loadProfiles();
        renderMods();
      } }),
      el('span')),
    'Load mods');
  status.replaceChildren(
    toggle,
    el('span', { class: 'muted' }, `Game version: ${info.versionId || 'unknown'}`),
    info.modsSupported
      ? el('span', { class: 'tag ok' }, `Mod API ${info.modApi}`)
      : el('span', { class: 'tag warn' }, info.versionId ? 'This version does not support mods' : 'Version unknown'),
    el('span', { class: 'grow' }),
    el('span', { class: 'muted small' }, info.modsDir));

  const issuesBox = $('#mods-issues');
  if (info.issues.length) {
    const errors = info.issues.filter((i) => i.severity === 'error');
    issuesBox.classList.remove('hidden');
    issuesBox.classList.toggle('warn-only', errors.length === 0);
    issuesBox.replaceChildren(
      el('b', {}, errors.length ? `${errors.length} problem(s) will stop this installation from starting with mods` : 'Warnings'),
      el('ul', {}, info.issues.map((i) => el('li', {}, el('b', {}, i.modId), `: ${i.message}`))));
  } else {
    issuesBox.classList.add('hidden');
  }

  const list = $('#mods-list');
  if (!info.mods.length) {
    list.replaceChildren(el('div', { class: 'empty' },
      el('p', {}, 'No mods installed in this installation.'),
      el('p', { class: 'small' }, 'Add .bhmod files with “+ Add mods”, or drop mod files or folders into the mods folder.')));
    return;
  }
  const issuesFor = (m) => info.issues.filter((i) => i.modId === (m.manifest ? m.manifest.id : m.file));
  list.replaceChildren(...info.mods.map((m) => {
    const man = m.manifest || {};
    const issues = issuesFor(m);
    const hasError = issues.some((i) => i.severity === 'error') || (m.errors && m.errors.length);
    const name = man.name || m.file;
    return el('div', { class: `row-item ${m.enabled ? '' : 'disabled'}` },
      el('div', { class: 'load-index', title: 'Load order' }, m.enabled && m.loadIndex >= 0 ? m.loadIndex + 1 : '–'),
      el('div', { class: 'mod-icon', style: `background:${modColor(man.id || m.file)}` }, name[0].toUpperCase()),
      el('div', { class: 'row-main' },
        el('div', { class: 'row-title' }, name,
          man.version ? el('span', { class: 'muted small' }, man.version) : null,
          m.kind === 'folder' ? el('span', { class: 'tag' }, 'dev folder') : null,
          hasError ? el('span', { class: 'tag error' }, 'problem') : issues.length ? el('span', { class: 'tag warn' }, 'warning') : null),
        el('div', { class: 'row-sub' },
          [man.description, man.authors && man.authors.length ? `by ${man.authors.join(', ')}` : null,
            man.dependencies && Object.keys(man.dependencies).length ? `requires ${Object.keys(man.dependencies).join(', ')}` : null,
            m.errors && m.errors.length ? m.errors.join('; ') : null].filter(Boolean).join(' · ') || m.file)),
      el('div', { class: 'row-actions' },
        el('label', { class: 'switch', title: m.enabled ? 'Disable' : 'Enable' },
          el('input', { type: 'checkbox', checked: m.enabled, onchange: async (e) => {
            await safe(() => bh.setModEnabled(profile.id, m.file, e.target.checked));
            renderMods();
          } }),
          el('span')),
        el('button', { class: 'btn small danger', onclick: async () => {
          const pick = await choice(`Remove ${name}?`, [`This deletes ${m.file} from the mods folder.`], [
            { label: 'Cancel', value: 'cancel' }, { label: 'Remove', value: 'remove', kind: 'danger' }]);
          if (pick === 'remove') { await safe(() => bh.removeMod(profile.id, m.file, m.enabled)); renderMods(); }
        } }, 'Remove')));
  }));
}
$('#mods-profile').addEventListener('change', (e) => { state.modsProfile = e.target.value; renderMods(); });
$('#mods-refresh').addEventListener('click', renderMods);
$('#mods-open').addEventListener('click', () => safe(() => bh.openPath('mods', state.modsProfile)));
$('#mods-add').addEventListener('click', async () => {
  const r = await safe(() => bh.addModFiles(state.modsProfile));
  if (!r) return;
  if (r.added.length) toast(`Added ${r.added.join(', ')}`);
  if (r.failed.length) toast(`Could not add:\n${r.failed.join('\n')}`, 'error');
  renderMods();
});

// ---------- versions ----------
function renderVersions() {
  const banner = $('#versions-banner');
  const { versions, error, offline } = state.versions;
  banner.classList.toggle('hidden', !error);
  banner.classList.toggle('error', Boolean(error) && !offline);
  banner.textContent = error ? (offline ? `Offline — showing cached versions. (${error})` : error) : '';

  const f = state.versionFilter;
  const shown = versions.filter((v) =>
    f === 'installed' ? v.installed : f === 'old' ? v.type === 'beta' || v.type === 'alpha' : v.type === f);
  const list = $('#versions-list');
  if (!shown.length) {
    list.replaceChildren(el('div', { class: 'empty' }, 'No versions to show.'));
    return;
  }
  list.replaceChildren(...shown.map((v) => {
    const inst = state.installing.get(v.id);
    let actions;
    if (inst) {
      const pct = inst.total ? Math.round((inst.received / inst.total) * 100) : 0;
      actions = [el('span', { class: 'muted small' }, `${inst.phase} ${inst.phase === 'downloading' ? `${pct}%` : ''}`),
        el('button', { class: 'btn small', onclick: () => bh.cancelInstall(v.id) }, 'Cancel')];
    } else if (v.installed) {
      actions = [el('span', { class: 'tag ok' }, 'installed'),
        el('button', { class: 'btn small', onclick: () => createProfileFor(v.id) }, 'New installation'),
        el('button', { class: 'btn small danger', onclick: () => uninstall(v.id) }, 'Uninstall')];
    } else {
      actions = [el('button', { class: 'btn small primary', disabled: !v.available, onclick: () => install(v.id) }, 'Install')];
    }
    const isLatest = state.versions.latest.release === v.id || state.versions.latest.snapshot === v.id;
    return el('div', { class: 'row-item' },
      el('div', { class: 'row-main' },
        el('div', { class: 'row-title' }, v.id, el('span', { class: `tag ${v.type}` }, v.type), isLatest ? el('span', { class: 'tag ok' }, 'latest') : null,
          v.available ? null : el('span', { class: 'tag' }, 'no longer listed')),
        el('div', { class: 'row-sub' }, v.releaseTime ? `Released ${new Date(v.releaseTime).toLocaleDateString()}` : '')),
      el('div', { class: 'row-actions' }, actions));
  }));
}

$$('#version-filters .chip').forEach((c) => c.addEventListener('click', () => {
  state.versionFilter = c.dataset.type;
  $$('#version-filters .chip').forEach((x) => x.classList.toggle('active', x === c));
  renderVersions();
}));
$('#versions-refresh').addEventListener('click', async () => {
  await safe(() => loadVersions(true));
  renderVersions();
  renderPlay();
});

async function install(id) {
  state.installing.set(id, { phase: 'resolving' });
  renderVersions();
  try {
    await bh.installVersion(id);
    toast(`Installed ${id}`);
  } catch (err) {
    toast(`Install of ${id} failed: ${err.message}`, 'error');
  } finally {
    state.installing.delete(id);
    await loadVersions(false).catch(() => {});
    renderVersions();
    renderPlay();
  }
}

async function uninstall(id) {
  const users = state.profiles.filter((p) => resolveVersion(p.version) === id).map((p) => p.name);
  const pick = await choice(`Uninstall ${id}?`, [
    'Worlds and mods are kept; only the game files are removed.',
    users.length ? `Used by: ${users.join(', ')}. It will be downloaded again the next time they are played.` : '',
  ].filter(Boolean), [{ label: 'Cancel', value: 'cancel' }, { label: 'Uninstall', value: 'yes', kind: 'danger' }]);
  if (pick !== 'yes') return;
  await safe(() => bh.uninstallVersion(id));
  await loadVersions(false).catch(() => {});
  renderVersions();
  renderPlay();
}

async function createProfileFor(id) {
  const p = await safe(() => bh.createProfile({ name: `Block Haven ${id}`, version: id }));
  if (!p) return;
  await loadProfiles();
  editProfile(state.profiles.find((x) => x.id === p.id));
}

// ---------- console ----------
const MAX_CONSOLE_CHARS = 400000;
function appendLog({ stream, text }) {
  const out = $('#console-out');
  const atBottom = out.scrollTop + out.clientHeight >= out.scrollHeight - 20;
  out.append(el('span', { class: stream }, text));
  while (out.textContent.length > MAX_CONSOLE_CHARS && out.firstChild) out.firstChild.remove();
  if (atBottom) out.scrollTop = out.scrollHeight;
  if (!$('#page-console').classList.contains('active')) { state.unreadLogs++; updateConsoleBadge(); }
}
function updateConsoleBadge() {
  const b = $('#console-badge');
  b.classList.toggle('hidden', state.unreadLogs === 0);
  b.textContent = state.unreadLogs > 99 ? '99+' : String(state.unreadLogs);
}
$('#console-clear').addEventListener('click', () => $('#console-out').replaceChildren());
$('#console-logs').addEventListener('click', () => safe(() => bh.openPath('logs')));

// ---------- settings ----------
function renderSettings() {
  const f = $('#settings-form');
  const s = state.settings;
  f.playerName.value = s.playerName;
  f.manifestUrl.value = s.manifestUrl;
  f.showSnapshots.checked = s.showSnapshots;
  f.showOldVersions.checked = s.showOldVersions;
  f.afterLaunch.value = s.afterLaunch;
  f.openConsoleOnLaunch.checked = s.openConsoleOnLaunch;
  const i = state.info;
  $('#about-text').textContent = `Block Haven Launcher ${i.launcherVersion}${i.dev ? ' (development mode)' : ''} · ${i.platform}-${i.arch} · Data folder: ${i.home}`;
}
$('#settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const before = state.settings.manifestUrl;
  const saved = await safe(() => bh.updateSettings({
    playerName: f.playerName.value,
    manifestUrl: f.manifestUrl.value.trim(),
    showSnapshots: f.showSnapshots.checked,
    showOldVersions: f.showOldVersions.checked,
    afterLaunch: f.afterLaunch.value,
    openConsoleOnLaunch: f.openConsoleOnLaunch.checked,
  }));
  if (!saved) return;
  state.settings = saved;
  toast('Settings saved');
  if (saved.manifestUrl !== before) await safe(() => loadVersions(true));
  renderSettings();
  renderPlay();
});
$('#settings-browse-manifest').addEventListener('click', async () => {
  const file = await safe(() => bh.pickManifestFile());
  if (file) $('#settings-form').manifestUrl.value = file;
});
$('#settings-open-home').addEventListener('click', () => safe(() => bh.openPath('home')));

// ---------- events from the backend ----------
bh.on('progress', (p) => {
  if (p.phase === 'done') state.installing.delete(p.versionId);
  else state.installing.set(p.versionId, p);
  renderPlayButton();
  if ($('#page-versions').classList.contains('active')) renderVersions();
});
bh.on('log', appendLog);
bh.on('game', async () => {
  state.running = await safe(() => bh.runningGames(), { quiet: true }) || [];
  renderRunning();
});

// ---------- start ----------
(async function init() {
  state.info = await bh.getInfo();
  state.settings = await bh.getSettings();
  await loadProfiles();
  renderPlay();
  await safe(() => loadVersions(true));
  state.running = await safe(() => bh.runningGames(), { quiet: true }) || [];
  renderPlay();
})();
