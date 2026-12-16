'use strict';
/* global bhIpc */
// Renderer: talks to the backend only through window.bhIpc (see src/main/preload.js),
// wrapped as `bh`: a failed call throws an Error that keeps the backend's code, issues and
// plan (an Error thrown across Electron's contextBridge would keep only its message).
const bh = {};
for (const [name, call] of Object.entries(bhIpc)) {
  bh[name] = name === 'on' ? call : async (...args) => {
    const r = await call(...args);
    if (r.ok) return r.value;
    throw Object.assign(new Error(r.error.message), r.error);
  };
}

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
  browse: { tab: 'mods', profile: null, data: null, busy: new Set() },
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
    // Closed with Esc, the dialog's returnValue is '' (not the 'cancel' set below): either means cancel.
    dlg.addEventListener('close', () => resolve(dlg.returnValue || 'cancel'), { once: true });
    dlg.returnValue = 'cancel';
    dlg.showModal();
  });
}

// The lines of a mod-match plan (from the backend), the warning about major versions marked.
function matchLines(plan, cls = 'match-lines') {
  return el('ul', { class: cls }, plan.lines.map((line, i) =>
    el('li', { class: plan.majorChange && i === plan.lines.length - 1 ? 'major' : '' }, line)));
}

// The one dialog for matching mods to a game version: title, the plan's lines, Cancel and `action`.
async function confirmModMatch(plan, action) {
  const pick = await choice(`Mods for game ${plan.versionId}`, [matchLines(plan)], [
    { label: 'Cancel', value: 'cancel' },
    { label: action, value: 'ok', kind: 'primary' },
  ]);
  return pick === 'ok';
}

// ---------- navigation ----------
function showPage(name) {
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.page === name));
  $$('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${name}`));
  if (name === 'console') { state.unreadLogs = 0; updateConsoleBadge(); }
  if (name === 'mods') renderMods();
  if (name === 'browse') renderBrowse();
  if (name === 'versions') renderVersions();
  if (name === 'installations') renderInstallations();
  if (name === 'servers') renderServers();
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
    // The shared game runtime is fetched once, before the first version that needs it.
    const what = inst.part === 'runtime' ? `the game runtime for ${vid}` : vid;
    status.textContent = inst.phase === 'downloading'
      ? `Downloading ${what}… ${pct !== null ? `${pct}% (${fmtBytes(inst.received)} / ${fmtBytes(inst.total)})` : fmtBytes(inst.received)}`
      : `${inst.phase[0].toUpperCase()}${inst.phase.slice(1)} ${what}…`;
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
    const p = state.profiles.find((x) => x.id === r.profileId) || (state.servers || []).find((s) => s.profileId === r.profileId);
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
    const run = await bh.launch(profileId, opts);
    if (run && run.modsUpdated && run.modsUpdated.length) toast(`Updated mods: ${run.modsUpdated.join('; ')}`);
    if (state.settings.openConsoleOnLaunch) showPage('console');
    else toast('Game starting…');
  } catch (err) {
    if (err.code === 'MOD_MATCH' && err.plan) {
      const go = await confirmModMatch(err.plan, 'Continue');
      state.launching = false;
      // The lines shown go along: if the plan changed meanwhile, the player is asked again.
      if (go) return launchProfile(profileId, { ...opts, matchMods: 'apply', shownLines: err.plan.lines });
    } else if (err.code === 'MOD_UPDATE' && err.offer) {
      // Automatic mod updates: one that needs care is asked about, then the game starts either way.
      state.launching = false;
      await askModUpdates([err.offer]);
      return launchProfile(profileId, { ...opts, modUpdates: 'asked' });
    } else if (err.code === 'MOD_ERRORS') {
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
      // A matchMods choice made for this launch carries over.
      if (pick === 'force') return launchProfile(profileId, { ignoreModErrors: true, modUpdates: 'asked', ...(opts.matchMods ? { matchMods: opts.matchMods, shownLines: opts.shownLines } : {}) });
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

// ---------- servers ----------
// The servers the player knows (the game's Multiplayer screen shows the same list). Play asks the
// server what it runs, readies an installation of its own with exactly that, and starts the game on it.
async function renderServers() {
  const list = $('#server-list');
  state.servers = await safe(() => bh.listServers()) || [];
  if (!state.servers.length) {
    list.replaceChildren(el('div', { class: 'empty' }, 'No servers yet. Paste the invite your host sent you above.'));
    return;
  }
  list.replaceChildren(...state.servers.map((s) => {
    const busy = state.serverBusy === s.fingerprint;
    return el('div', { class: `row-item${state.serverBusy && !busy ? ' disabled' : ''}` },
      blockEl('stone'),
      el('div', { class: 'row-main' },
        el('div', { class: 'row-title' }, s.name, s.hasInvite ? el('span', { class: 'tag', title: 'Your invite is used the first time you join' }, 'invited') : null),
        el('div', { class: 'row-sub' }, busy ? (state.serverStatus || 'Asking the server what it runs…') : `${s.address} · ${s.last ? `last played ${timeAgo(new Date(s.last).toISOString())}` : 'not played yet'}`)),
      el('div', { class: 'row-actions' },
        el('button', { class: 'btn primary small', disabled: Boolean(state.serverBusy), onclick: () => playServer(s.fingerprint) }, busy ? 'Starting…' : 'Play'),
        el('button', { class: 'btn small danger', disabled: Boolean(state.serverBusy), onclick: () => removeServer(s) }, 'Remove')));
  }));
}

async function addServer() {
  const box = $('#server-invite');
  const text = box.value.trim();
  if (!text) { toast('Paste the invite your host sent you.', 'error'); return; }
  const fingerprint = await safe(() => bh.addServer(text));
  if (!fingerprint) return;
  box.value = '';
  await renderServers();
  toast('Server added. Press Play to join it.');
}
$('#server-add').addEventListener('click', addServer);
$('#server-invite').addEventListener('keydown', (e) => { if (e.key === 'Enter') addServer(); });

async function removeServer(s) {
  const pick = await choice(`Remove ${s.name}?`, [
    'It leaves this list and the game\'s Multiplayer screen.',
    s.installed ? 'The installation the launcher kept for it (its mods and your settings for it) is deleted. Nothing changes on the server: your things there stay, and you can join again without a new invite.' : 'Nothing changes on the server.',
  ], [{ label: 'Cancel', value: 'cancel' }, { label: 'Remove', value: 'ok', kind: 'danger' }]);
  if (pick !== 'ok') return;
  await safe(() => bh.removeServer(s.fingerprint));
  renderServers();
}

async function playServer(fingerprint, opts = {}) {
  if (state.serverBusy) { toast('Another server is being made ready. Try again in a moment.'); return; }
  state.serverBusy = fingerprint;
  state.serverStatus = null;
  renderServers();
  try {
    const r = await bh.playServer(fingerprint, opts);
    toast(`Starting Blockhaven ${r.versionId} on ${r.serverName}…`);
  } catch (err) {
    if (err.code === 'SERVER_MODS' && err.fileMods) {
      // Mods the host added from files of their own: the player says yes once per file.
      const pick = await choice(`Mods from ${err.serverName}`, [
        `${err.serverName} runs mods that are not from the Blockhaven catalog. They come from the host's computer, and a mod can do anything the game can. Only allow them if you trust the host.`,
        el('ul', {}, err.fileMods.map((m) => el('li', {}, `${m.name} ${m.version}`))),
      ], [{ label: 'Cancel', value: 'cancel' }, { label: 'Allow and play', value: 'ok', kind: 'primary' }]);
      // The yes is for the files shown here, by their hashes.
      if (pick === 'ok') { state.serverBusy = null; return playServer(fingerprint, { ...opts, allowFileMods: [...(opts.allowFileMods || []), ...err.fileMods.map((m) => m.sha256)] }); }
    } else toast(err.message, 'error');
  } finally {
    state.serverBusy = null;
    state.serverStatus = null;
    await loadVersions(false).catch(() => {});
    if ($('#page-servers').classList.contains('active')) renderServers();
  }
}

// A game asked to be started again in a server's setup.
function joinRequested(fingerprint) {
  if (!fingerprint) return;
  showPage('servers');
  toast('Starting the game again with what this server runs…');
  playServer(fingerprint);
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
      el('div', { class: 'row-title' }, p.name,
        p.modpack ? el('span', { class: 'tag pack', title: 'Made from a modpack' }, `${p.modpack.name} ${p.modpack.version}`) : null,
        p.modsEnabled ? null : el('span', { class: 'tag' }, 'mods off')),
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
$('#inst-import').addEventListener('click', () => importModpack());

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
  if (editing && input.version !== editing.version) {
    await saveWithNewVersion(editing, input);
  } else {
    const saved = await safe(() => (editing ? bh.updateProfile(editing.id, input) : bh.createProfile(input)));
    if (saved) toast(editing ? 'Installation saved' : `Created "${saved.name}"`);
  }
  await refreshProfiles();
});

// The game version changed in the edit dialog: show what happens to the mods first.
// Cancel keeps the old version (the other changes are saved).
async function saveWithNewVersion(profile, input) {
  // The other fields first (the game folder among them), so the plan is made for the folder it is applied to.
  const saved = await safe(() => bh.updateProfile(profile.id, { ...input, version: profile.version }));
  if (!saved) return;
  const checking = el('div', { class: 'toast' }, `Checking the mods for ${versionLabel(input.version)}…`);
  $('#toasts').append(checking);
  let plan;
  try {
    plan = await bh.planModMatch(profile.id, { version: input.version });
  } catch (err) {
    plan = { offline: true, error: err.message };
  } finally {
    checking.remove();
  }
  if (plan.offline || plan.empty) {
    // Nothing to match, or the mods can't be checked now (the launch checks again).
    if (await safe(() => bh.updateProfile(profile.id, { version: input.version }))) {
      toast(plan.offline ? `Installation saved. The mods could not be checked${plan.error ? ` (${plan.error})` : ''}; they are checked again when you play.` : 'Installation saved');
    }
    return;
  }
  const go = await confirmModMatch(plan, 'Save and match mods');
  if (!go) { toast(`Installation saved; it stays on ${versionLabel(profile.version)}`); return; }
  // The plan that was shown is the one carried out.
  const r = await safe(() => bh.updateProfileVersion(profile.id, input.version, { plan }));
  if (r) toast(r.match ? `Installation saved; its mods now match game ${plan.versionId}` : 'Installation saved');
}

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
    el('button', { class: 'btn small', id: 'mods-match', onclick: matchModsOnPage }, 'Match mods to this version'),
    el('span', { class: 'grow' }),
    el('span', { class: 'muted small' }, info.modsDir));

  const packBox = $('#mods-pack');
  const pack = info.modpack;
  packBox.classList.toggle('hidden', !pack);
  if (pack) {
    packBox.replaceChildren(
      el('span', {}, 'Modpack: ', el('span', { class: 'pack-name' }, `${pack.name} ${pack.version}`)),
      el('span', { class: 'muted small' }, `${pack.mods.length} mods · installed ${timeAgo(pack.installedAt)}`),
      el('span', { class: 'grow' }),
      el('button', { class: 'btn small', onclick: () => importModpack({ profileId: profile.id }) }, 'Update pack…'),
      el('button', { class: 'btn small danger', onclick: async () => {
        const pick = await choice(`Remove ${pack.name}?`, [
          `This deletes the ${pack.mods.length} mods that came with the pack. Mods you added yourself, and your worlds, are kept.`,
        ], [{ label: 'Cancel', value: 'cancel' }, { label: 'Remove pack', value: 'remove', kind: 'danger' }]);
        if (pick !== 'remove') return;
        const removed = await safe(() => bh.removeModpack(profile.id));
        if (removed) toast(`Removed ${pack.name} (${removed.length} mods)`);
        await loadProfiles();
        renderMods();
      } }, 'Remove pack'));
  }
  const fromPack = new Set(pack ? pack.mods.map((m) => m.id) : []);
  renderModUpdates(profile, pack);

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
          fromPack.has(man.id) ? el('span', { class: 'tag pack', title: `Installed by ${pack.name}` }, 'pack') : null,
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
// "Match mods to this version" on the Mods page.
async function matchModsOnPage(e) {
  const profileId = state.modsProfile;
  if (!profileId) return;
  const button = e.currentTarget;
  button.disabled = true;
  try {
    const plan = await safe(() => bh.planModMatch(profileId));
    if (!plan) return;
    if (plan.offline) { toast('Could not reach the mod catalog.', 'error'); return; }
    if (plan.empty) { toast('All mods already fit this version.'); return; }
    if (!(await confirmModMatch(plan, 'Match mods'))) return;
    if (await safe(() => bh.applyModMatch(plan))) toast(`Mods now match game ${plan.versionId}`);
    await loadProfiles();
    if (state.modsProfile === profileId) renderMods();
  } finally {
    button.disabled = false;
  }
}
$('#mods-open').addEventListener('click', () => safe(() => bh.openPath('mods', state.modsProfile)));
$('#mods-add').addEventListener('click', async () => {
  const r = await safe(() => bh.addModFiles(state.modsProfile));
  if (!r) return;
  if (r.added.length) toast(`Added ${r.added.join(', ')}`);
  if (r.failed.length) toast(`Could not add:\n${r.failed.join('\n')}`, 'error');
  renderMods();
});

$('#mods-export').addEventListener('click', () => exportModpack(state.modsProfile));

// Updates from the mod sources, shown above the mod list (checked quietly in the background).
async function renderModUpdates(profile, pack) {
  const box = $('#mods-updates');
  const b = await safe(() => bh.browseCatalog(profile.id), { quiet: true });
  if (!b || state.modsProfile !== profile.id) return;
  const mods = b.mods.filter((m) => m.update && !m.installed.fromPack);
  const packEntry = pack && b.modpacks.find((p) => p.id === pack.id);
  const packUpdate = packEntry && packEntry.installedIn.find((i) => i.profileId === profile.id && i.update);
  box.classList.toggle('hidden', !mods.length && !packUpdate);
  box.classList.add('updates');
  const parts = [];
  if (packUpdate) {
    parts.push(el('span', {}, `${packEntry.name} ${packUpdate.best} is available`),
      el('button', { class: 'btn small primary', onclick: (e) => installPackFromCatalog(packEntry, profile.id, e.currentTarget) }, 'Update pack'));
  }
  if (mods.length) {
    parts.push(el('span', {}, `${mods.length} mod update${mods.length === 1 ? '' : 's'}: ${mods.map((m) => `${m.name} ${m.best.version}`).join(', ')}`),
      el('button', { class: 'btn small primary', onclick: async (e) => {
        e.currentTarget.disabled = true;
        const r = await safe(() => bh.updateCatalogMods(profile.id));
        if (r) toast(`Updated ${r.updated.map((m) => `${m.name} ${m.version}`).join(', ')}`);
        renderMods();
      } }, 'Update all'));
  }
  box.replaceChildren(...parts);
}

// ---------- browse ----------
async function renderBrowse({ refresh = false } = {}) {
  const sel = $('#browse-profile');
  if (!state.profiles.some((p) => p.id === state.browse.profile)) state.browse.profile = state.modsProfile || state.selected;
  sel.replaceChildren(...state.profiles.map((p) => el('option', { value: p.id, selected: p.id === state.browse.profile }, p.name)));
  $('#browse-target-label').textContent = state.browse.tab === 'mods' ? 'Install into' : 'Versions for';
  if (refresh || !state.browse.data || state.browse.data.profileId !== state.browse.profile) {
    if (!state.browse.data) $('#browse-list').replaceChildren(el('div', { class: 'empty' }, 'Loading…'));
    const data = await safe(() => bh.browseCatalog(state.browse.profile, { refresh }));
    if (!data) return;
    state.browse.data = { ...data, profileId: state.browse.profile };
  }
  const d = state.browse.data;
  const banner = $('#browse-banner');
  const bad = d.sources.filter((s) => !s.ok);
  banner.classList.toggle('hidden', !bad.length);
  banner.classList.toggle('error', bad.some((s) => !s.offline));
  banner.replaceChildren(...bad.map((s) => el('div', {}, s.offline
    ? `${s.name}: offline, showing the last copy (${s.error})`
    : `Could not load ${s.url}: ${s.error}`)));
  $('#browse-sources').textContent = d.sources.length
    ? `Sources: ${d.sources.map((s) => `${s.name} (${s.mods} mods, ${s.modpacks} modpacks)`).join(' · ')}. Change them in Settings.`
    : 'No sources configured. Add one in Settings.';
  const q = $('#browse-search').value.trim().toLowerCase();
  const match = (e) => !q || `${e.name} ${e.id} ${e.description} ${(e.authors || []).join(' ')}`.toLowerCase().includes(q);
  const list = $('#browse-list');
  const rows = state.browse.tab === 'mods' ? d.mods.filter(match).map(browseModRow) : d.modpacks.filter(match).map(browsePackRow);
  list.replaceChildren(...(rows.length ? rows : [el('div', { class: 'empty' }, q ? 'Nothing matches your search.' : `No ${state.browse.tab} in your sources.`)]));
}

function needsText(n) {
  return [n.gameVersions && `game ${n.gameVersions}`, n.modApi && `mod API ${n.modApi}`].filter(Boolean).join(', ');
}

function browseModRow(m) {
  const d = state.browse.data;
  const installedIds = new Set(d.mods.filter((x) => x.installed).map((x) => x.id));
  const deps = m.best ? Object.keys(m.best.dependencies || {}) : [];
  const missing = deps.filter((id) => !installedIds.has(id));
  const busy = state.browse.busy.has(`mod:${m.id}`);
  let actions;
  if (busy) actions = [el('span', { class: 'muted small' }, 'Installing…')];
  else if (m.installed && m.update) {
    actions = [el('span', { class: 'muted small' }, `${m.installed.version} installed`),
      el('button', { class: 'btn small primary', onclick: () => installModFromCatalog(m) }, `Update to ${m.best.version}`)];
  } else if (m.installed && m.installed.fromPack) {
    // A pack's mod updates with its pack, never on its own.
    const packName = d.modpack ? d.modpack.name : 'its pack';
    actions = [el('span', { class: 'tag ok', title: `Updates with ${packName}` }, `in pack · ${m.installed.version}`)];
    if (m.best && m.best.version !== m.installed.version) actions.unshift(el('span', { class: 'muted small' }, `changes with ${packName}`));
    if (!m.installed.enabled) actions.push(el('span', { class: 'tag' }, 'disabled'));
  } else if (m.installed) {
    actions = [el('span', { class: 'tag ok' }, `installed · ${m.installed.version}`)];
    if (!m.installed.enabled) actions.push(el('span', { class: 'tag' }, 'disabled'));
  } else if (m.best) {
    actions = [el('button', { class: 'btn small primary', title: missing.length ? `Also installs ${missing.join(', ')}` : '', onclick: () => installModFromCatalog(m) },
      missing.length ? `Install (+${missing.length})` : 'Install')];
  } else {
    actions = [el('span', { class: 'tag warn', title: d.context ? `This installation runs game ${d.context.versionId} (mod API ${d.context.modApi || 'none'})` : '' }, `needs ${needsText(m.needs) || 'a newer game'}`)];
  }
  return el('div', { class: 'row-item' },
    el('div', { class: 'mod-icon', style: `background:${modColor(m.id)}` }, m.name[0].toUpperCase()),
    el('div', { class: 'row-main' },
      el('div', { class: 'row-title' }, m.name, el('span', { class: 'muted small' }, m.latest), el('span', { class: 'tag source', title: m.source.url }, m.source.name)),
      el('div', { class: 'row-sub wrap' }, [m.description,
        m.authors.length ? `by ${m.authors.join(', ')}` : null,
        deps.length ? `requires ${deps.join(', ')}` : null].filter(Boolean).join(' · '))),
    el('div', { class: 'row-actions' }, actions));
}

// A pack row shows the pack version that fits the selected installation (p.best);
// "Install" makes a new installation, which gets p.forNew.
function browsePackRow(p) {
  const d = state.browse.data;
  const busy = state.browse.busy.has(`pack:${p.id}`);
  const actions = [];
  if (busy) actions.push(el('span', { class: 'muted small' }, 'Installing…'));
  else {
    for (const i of p.installedIn) {
      actions.push(i.update
        ? el('button', { class: 'btn small', onclick: (e) => installPackFromCatalog(p, i.profileId, e.currentTarget) }, `Update "${i.name}" to ${i.best}`)
        : el('span', { class: 'tag ok', title: `Installed in "${i.name}"` }, `in ${i.name}`));
    }
    if (!p.best) {
      actions.push(el('span', { class: 'tag warn', title: d.context ? `This installation runs game ${d.context.versionId} (mod API ${d.context.modApi || 'none'})` : '' },
        `needs ${needsText(p.needs) || 'a newer game'}`));
    }
    if (p.forNew) {
      actions.push(el('button', { class: 'btn small primary', title: `Creates a new installation on game ${p.forNew.gameVersion} with ${p.name} ${p.forNew.version}`,
        onclick: (e) => installPackFromCatalog(p, null, e.currentTarget) }, p.installedIn.length ? 'Install again' : 'Install'));
    }
  }
  return el('div', { class: 'row-item' },
    el('div', { class: 'mod-icon', style: `background:${modColor(p.id)}` }, p.name[0].toUpperCase()),
    el('div', { class: 'row-main' },
      el('div', { class: 'row-title' }, p.name, el('span', { class: 'muted small' }, p.best ? p.best.version : p.latest), el('span', { class: 'tag source', title: p.source.url }, p.source.name)),
      el('div', { class: 'row-sub wrap' }, [p.description,
        p.best ? `${p.best.mods} mods · plays on game ${p.best.gameVersion}` : null,
        p.best && p.best.size ? fmtBytes(p.best.size) : null,
        p.authors.length ? `by ${p.authors.join(', ')}` : null].filter(Boolean).join(' · '))),
    el('div', { class: 'row-actions' }, actions));
}

async function installModFromCatalog(m) {
  const profileId = state.browse.profile;
  state.browse.busy.add(`mod:${m.id}`);
  renderBrowse();
  const r = await safe(() => bh.installCatalogMod(profileId, m.id));
  state.browse.busy.delete(`mod:${m.id}`);
  if (r) {
    const others = r.installed.filter((x) => x.id !== m.id);
    toast(`Installed ${m.name}${others.length ? `, with ${others.map((x) => x.name).join(', ')}` : ''}${r.enabled.length ? ` (turned ${r.enabled.join(', ')} back on)` : ''}`);
  }
  state.browse.data = null; // re-read installed state
  renderBrowse();
}

async function installPackFromCatalog(p, profileId, button) {
  if (button) button.disabled = true;
  state.browse.busy.add(`pack:${p.id}`);
  if ($('#page-browse').classList.contains('active')) renderBrowse();
  toast(`Downloading ${p.name}…`);
  const r = await safe(() => bh.installCatalogModpack(p.id, { profileId }));
  state.browse.busy.delete(`pack:${p.id}`);
  state.browse.data = null;
  if (!r) { if ($('#page-browse').classList.contains('active')) renderBrowse(); if (button) button.disabled = false; return; }
  const { added, updated, removed } = r.result;
  const parts = [added.length && `${added.length} added`, updated.length && `${updated.length} updated`, removed.length && `${removed.length} removed`].filter(Boolean);
  toast(`${p.name} is ready in "${r.profile.name}"${parts.length ? ` (${parts.join(', ')})` : ''}`);
  await refreshProfiles();
  state.modsProfile = r.profile.id;
  if (!profileId) { state.selected = r.profile.id; await safe(() => bh.selectProfile(r.profile.id), { quiet: true }); renderPlay(); }
  showPage('mods');
}

$$('#browse-tabs .chip').forEach((c) => c.addEventListener('click', () => {
  state.browse.tab = c.dataset.tab;
  $$('#browse-tabs .chip').forEach((x) => x.classList.toggle('active', x === c));
  renderBrowse();
}));
$('#browse-search').addEventListener('input', () => renderBrowse());
$('#browse-profile').addEventListener('change', (e) => { state.browse.profile = e.target.value; renderBrowse(); });
$('#browse-refresh').addEventListener('click', () => renderBrowse({ refresh: true }));

// ---------- modpacks ----------
// Import a pack: as a new installation, or (opts.profileId) as an update to one.
async function importModpack(opts = {}) {
  const info = await safe(() => bh.chooseModpack());
  if (!info) return;
  const target = opts.profileId ? state.profiles.find((p) => p.id === opts.profileId) : null;
  const ok = !info.errors.length;
  const body = el('div', { class: 'pack-details' },
    info.description ? el('p', { class: 'muted' }, info.description) : null,
    el('p', { class: 'muted small' }, [
      info.authors.length ? `By ${info.authors.join(', ')}` : null,
      info.gameVersions ? `Needs game ${info.gameVersions}` : null,
      info.modApi ? `mod API ${info.modApi}` : null,
      info.file,
    ].filter(Boolean).join(' · ')),
    info.mods.length ? el('ul', { class: 'pack-mods' }, info.mods.map((m) => el('li', {}, el('b', {}, m.name), ` ${m.version}`))) : null,
    info.errors.length ? el('div', { class: 'pack-errors' }, el('b', {}, 'This pack cannot be installed:'), el('ul', {}, info.errors.map((e) => el('li', {}, e)))) : null,
    info.warnings.length ? el('div', { class: 'pack-warnings' }, el('ul', {}, info.warnings.map((w) => el('li', {}, w)))) : null);
  const buttons = [{ label: 'Cancel', value: 'cancel' }];
  if (ok && target) {
    if (target.modpack && target.modpack.id !== info.id) {
      body.append(el('p', { class: 'pack-errors' }, `"${target.name}" has a different modpack (${target.modpack.name}). Remove it first, or import this pack as a new installation.`));
    } else {
      body.append(el('p', { class: 'muted' }, target.modpack
        ? `Updates "${target.name}" from ${target.modpack.version} to ${info.version}. Mods you added yourself stay, and pack mods you turned off stay off.`
        : `Adds the pack's mods to "${target.name}".`));
      buttons.push({ label: target.modpack ? 'Update' : 'Install here', value: `into:${target.id}`, kind: 'primary' });
    }
  } else if (ok) {
    for (const where of info.installedIn) buttons.push({ label: `Update "${where.name}" (${where.version})`, value: `into:${where.profileId}` });
    if (info.compatibleVersion) {
      body.append(el('p', { class: 'muted' }, `Creates a new installation on game ${info.compatibleVersion.versionId} (mod API ${info.compatibleVersion.modApi}).`));
      buttons.push({ label: 'Install as new installation', value: 'new', kind: 'primary' });
    } else {
      body.append(el('p', { class: 'pack-errors' }, 'None of the game versions from your version source can run this pack. Check the version source in Settings.'));
    }
  }
  const pick = await choice(`${info.name || 'Modpack'} ${info.version || ''}`, [body], buttons);
  if (!pick || pick === 'cancel') return;
  const profileId = pick.startsWith('into:') ? pick.slice(5) : null;
  toast(`Installing ${info.name}…`);
  const r = await safe(() => bh.installModpack(info.token, { profileId }));
  if (!r) return;
  const { added, updated, removed } = r.result;
  const parts = [added.length && `${added.length} added`, updated.length && `${updated.length} updated`, removed.length && `${removed.length} removed`].filter(Boolean);
  toast(`${info.name} ${info.version} is ready in "${r.profile.name}"${parts.length ? ` (${parts.join(', ')})` : ''}`);
  await refreshProfiles();
  state.modsProfile = r.profile.id;
  if (!profileId) { state.selected = r.profile.id; await safe(() => bh.selectProfile(r.profile.id), { quiet: true }); renderPlay(); }
  showPage('mods');
}

async function exportModpack(profileId) {
  const profile = state.profiles.find((p) => p.id === profileId);
  if (!profile) return;
  const form = el('div', { class: 'pack-form' },
    el('label', {}, 'Pack name', el('input', { id: 'export-name', value: profile.modpack ? profile.modpack.name : profile.name, maxlength: '48' })),
    el('label', {}, 'Version', el('input', { id: 'export-version', value: '1.0.0', maxlength: '32' })),
    el('label', { style: 'grid-column: span 2' }, 'Description', el('input', { id: 'export-desc', placeholder: 'Optional' })));
  const pick = await choice('Export as modpack', [
    'Saves every enabled mod in this installation, with its version, into one modpack file that others can import.',
    form,
  ], [{ label: 'Cancel', value: 'cancel' }, { label: 'Export…', value: 'export', kind: 'primary' }]);
  if (pick !== 'export') return;
  const meta = { name: $('#export-name').value.trim() || profile.name, version: $('#export-version').value.trim() || '1.0.0', description: $('#export-desc').value.trim() };
  const r = await safe(() => bh.exportModpack(profile.id, meta));
  if (r) toast(`Exported ${r.mods} mods to ${r.file}`);
}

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
  f.contentSources.value = (s.contentSources || []).join('\n');
  f.gameUpdates.value = s.gameUpdates;
  f.modUpdates.value = s.modUpdates || 'ask';
  f.checkLauncherUpdates.checked = s.checkLauncherUpdates;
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
    contentSources: f.contentSources.value.split('\n').map((x) => x.trim()).filter(Boolean),
    gameUpdates: f.gameUpdates.value,
    modUpdates: f.modUpdates.value,
    checkLauncherUpdates: f.checkLauncherUpdates.checked,
  }));
  if (!saved) return;
  state.settings = saved;
  toast('Settings saved');
  if (saved.manifestUrl !== before) await safe(() => loadVersions(true));
  state.browse.data = null;
  renderSettings();
  renderPlay();
});
$('#settings-browse-manifest').addEventListener('click', async () => {
  const file = await safe(() => bh.pickManifestFile());
  if (file) $('#settings-form').manifestUrl.value = file;
});
$('#settings-open-home').addEventListener('click', () => safe(() => bh.openPath('home')));
$('#settings-reset-sources').addEventListener('click', () => {
  $('#settings-form').contentSources.value = [
    'https://raw.githubusercontent.com/Will-Is-Awesome/Blockhaven-Mods/main/repository/index.json',
    'https://raw.githubusercontent.com/Will-Is-Awesome/Blockhaven-Modpacks/main/repository/index.json',
  ].join('\n');
});

// ---------- updates ----------

// The launcher's own update, shown as a bar above every page.
const launcherUpdate = { state: null, dismissed: false };
function renderLauncherUpdate() {
  const u = launcherUpdate.state;
  const bar = $('#launcher-update');
  const show = u && !launcherUpdate.dismissed && ['available', 'downloading', 'ready', 'error'].includes(u.status) && u.version;
  bar.classList.toggle('hidden', !show);
  renderUpdateStatus();
  if (!show) return;
  const action = $('#launcher-update-action');
  const progress = $('#launcher-update-progress');
  bar.classList.toggle('error', u.status === 'error');
  progress.classList.toggle('hidden', u.status !== 'downloading');
  progress.querySelector('.progress-fill').style.width = `${u.percent || 0}%`;
  action.disabled = u.status === 'downloading';
  $('#launcher-update-later').classList.toggle('hidden', u.status === 'downloading');
  const text = {
    available: `Block Haven Launcher ${u.version} is available (you have ${u.current}).`,
    downloading: `Downloading launcher ${u.version}… ${u.percent || 0}%`,
    ready: `Launcher ${u.version} is ready. Restart the launcher to finish updating.`,
    error: u.error,
  }[u.status];
  $('#launcher-update-text').textContent = text;
  action.textContent = {
    available: u.mode === 'auto' ? 'Update now' : 'Download',
    downloading: 'Downloading…',
    ready: 'Restart and update',
    error: 'Download from the release page',
  }[u.status];
  action.title = u.mode === 'auto' || u.status === 'ready' ? '' : 'Opens the release page, where you can download the new version for your computer';
}
function renderUpdateStatus() {
  const u = launcherUpdate.state;
  const line = $('#settings-update-status');
  if (!line || !u) return;
  line.textContent = {
    checking: 'Checking…',
    none: `The launcher is up to date (${u.current}).`,
    available: `Launcher ${u.version} is available.`,
    downloading: `Downloading launcher ${u.version}…`,
    ready: `Launcher ${u.version} is ready to install.`,
    error: u.error || '',
  }[u.status] || '';
}
bh.on('launcherUpdate', (u) => {
  // A newly found version shows the bar again, even if an earlier one was dismissed.
  if (u.status === 'available' && launcherUpdate.state && launcherUpdate.state.version !== u.version) launcherUpdate.dismissed = false;
  launcherUpdate.state = u;
  renderLauncherUpdate();
});
$('#launcher-update-later').addEventListener('click', () => { launcherUpdate.dismissed = true; renderLauncherUpdate(); });
$('#launcher-update-notes').addEventListener('click', () => {
  const u = launcherUpdate.state;
  if (u && u.url) safe(() => bh.openExternal(u.url));
});
$('#launcher-update-action').addEventListener('click', async () => {
  const u = launcherUpdate.state;
  if (!u) return;
  if (u.status === 'ready') {
    await safe(() => bh.installLauncherUpdate());
  } else if (u.status === 'error') {
    if (u.url) await safe(() => bh.openExternal(u.url));
  } else {
    await safe(() => bh.downloadLauncherUpdate());
  }
});

// New game versions: ask the player, or do what Settings says.
let gameUpdateBusy = false;
function planList(plan) {
  const items = [];
  if (plan.remove.length) items.push(`Uninstalls ${plan.remove.join(', ')}.`);
  for (const m of plan.move) {
    // Under each installation that moves, what happens to its mods.
    const lines = m.match && m.match.offline ? [el('ul', { class: 'update-plan' }, el('li', {}, 'Could not reach the mod catalog.'))]
      : m.match && m.match.lines && m.match.lines.length ? [matchLines(m.match, 'update-plan')] : [];
    items.push([`"${m.name}" moves from ${m.from} to the new version.`, ...lines]);
  }
  for (const k of plan.keep) {
    items.push(k.reason === 'running'
      ? `Keeps ${k.id}: it is running.`
      : `Keeps ${k.id} for ${k.profiles.map((n) => `"${n}"`).join(', ')}: ${k.mods && k.mods.length ? `${k.mods.join(', ')} would be turned off on the new version` : "its mods don't work on the new version"}.`);
  }
  if (!items.length) items.push('There are no older releases to remove.');
  return el('ul', { class: 'update-plan' }, items.map((t) => el('li', {}, t)));
}

async function askGameUpdate(u) {
  const remember = el('input', { type: 'checkbox' });
  const body = [
    el('p', {}, `Block Haven ${u.versionId} is out. Do you want to install it?`),
    u.changelog ? el('div', { class: 'update-changelog' }, u.changelog) : null,
    el('p', { class: 'small muted' }, 'Install and replace:'),
    planList(u.replace),
    el('p', { class: 'small muted' }, 'Worlds, settings and mods are always kept. Installations set to "Latest release" use the new version either way.'),
    el('label', { class: 'check update-remember' }, remember, ' Remember my choice (change it in Settings → Updates)'),
  ].filter(Boolean);
  const pick = await choice('New game version', body, [
    { label: "Don't install", value: 'skip' },
    { label: 'Install, keep old versions', value: 'keep' },
    { label: 'Install and replace', value: 'replace', kind: 'primary' },
  ]);
  if (pick === 'cancel') return; // closed with Esc: ask again next time
  if (remember.checked) {
    const saved = await safe(() => bh.updateSettings({ gameUpdates: pick === 'skip' ? 'off' : pick }));
    if (saved) state.settings = saved;
  }
  if (pick === 'skip') {
    await safe(() => bh.skipGameVersion(u.versionId));
    toast(`You won't be asked about ${u.versionId} again. You can still install it from Versions.`);
    return;
  }
  await installGameUpdate(u.versionId, pick);
}

// unattended: installed because of the game-updates setting, without asking. Mods are then
// not changed; installations whose mods should change ask about them when next played.
async function installGameUpdate(id, mode, { unattended = false } = {}) {
  state.installing.set(id, { phase: 'resolving' });
  renderPlayButton();
  try {
    const r = await bh.applyGameUpdate(id, mode, { matchMods: unattended ? 'defer' : 'apply' });
    const parts = [`Installed Block Haven ${id}`];
    if (r.removed.length) parts.push(`removed ${r.removed.join(', ')}`);
    if (r.moved.length) parts.push(`moved ${r.moved.length} installation${r.moved.length === 1 ? '' : 's'} to it`);
    toast(`${parts.join('; ')}.`);
    const asking = r.moved.filter((m) => m.modsDeferred).length;
    if (asking) toast(asking === 1 ? '1 installation will ask about its mods the next time you play it.' : `${asking} installations will ask about their mods the next time you play them.`);
    for (const k of r.kept) toast(k.reason === 'mods' ? `Kept ${k.id} for ${k.profiles.join(', ')}: their mods need it.` : `Kept ${k.id}: ${k.reason === 'running' ? 'it is running' : k.reason}.`);
  } catch (err) {
    toast(`Installing ${id} failed: ${err.message}`, 'error');
  } finally {
    state.installing.delete(id);
    await loadProfiles().catch(() => {});
    await loadVersions(false).catch(() => {});
    renderPlay();
    if ($('#page-versions').classList.contains('active')) renderVersions();
    if ($('#page-installations').classList.contains('active')) renderInstallations();
  }
}

/** Check for a new game version; force also checks when checks are off or it was skipped. */
async function checkGameUpdate({ force = false } = {}) {
  if (gameUpdateBusy) return null;
  // Don't interrupt the player in another dialog; the next check asks.
  if (!force && [...document.querySelectorAll('dialog')].some((d) => d.open)) return null;
  gameUpdateBusy = true;
  try {
    const u = await bh.checkGameUpdate({ force });
    if (!u) return null;
    const mode = state.settings.gameUpdates;
    if (!force && (mode === 'keep' || mode === 'replace')) await installGameUpdate(u.versionId, mode, { unattended: true });
    else await askGameUpdate(u);
    return u;
  } catch (err) {
    if (force) toast(`Couldn't check for game updates: ${err.message}`, 'error');
    return null;
  } finally {
    gameUpdateBusy = false;
  }
}

// Newer mod and pack versions for the game version an installation already runs.
let modUpdateBusy = false;
// "Not now": the same updates are not offered again until the launcher is next opened.
let modUpdatesDismissed = null;
const offerKey = (offers) => JSON.stringify(offers.map((o) => [o.profileId, o.lines]));
async function askModUpdates(offers) {
  const always = el('input', { type: 'checkbox' });
  const body = [
    el('p', {}, offers.length === 1 ? 'There are mod updates for this installation:' : 'There are mod updates for these installations:'),
    ...offers.map((o) => el('div', { class: 'mod-update' },
      el('p', { class: 'mod-update-name' }, el('b', {}, o.name), el('span', { class: 'muted small' }, ` · game ${o.versionId}`)),
      el('ul', { class: 'match-lines' }, o.lines.map((line) =>
        el('li', { class: /no longer has will be missing/.test(line) ? 'major' : '' }, line))))),
    el('p', { class: 'small muted' }, 'Mods you added from a file are not changed.'),
  ];
  if (state.settings.modUpdates !== 'auto' && offers.some((o) => !o.risky)) {
    body.push(el('label', { class: 'check update-remember' }, always, " Don't ask again, update automatically when I play (change it in Settings → Updates)"));
  }
  const pick = await choice('Mod updates', body, [
    { label: 'Not now', value: 'cancel' },
    { label: 'Skip these versions', value: 'skip' },
    { label: 'Update', value: 'update', kind: 'primary' },
  ]);
  if (pick === 'cancel') { modUpdatesDismissed = offerKey(offers); return; }
  if (pick === 'skip') {
    await safe(() => bh.skipModUpdates(offers.map((o) => ({ profileId: o.profileId, versions: o.versions }))));
    toast("You won't be asked about these versions again. Newer ones will be offered.");
    return;
  }
  if (always.checked) {
    const saved = await safe(() => bh.updateSettings({ modUpdates: 'auto' }));
    if (saved) state.settings = saved;
  }
  const r = await safe(() => bh.applyModUpdates(offers.map((o) => ({ profileId: o.profileId, lines: o.lines }))));
  if (!r) return;
  for (const u of r.updated) toast(`Updated mods in "${u.name}".`);
  for (const f of r.failed) toast(`Couldn't update mods in "${f.name}": ${f.error}`, 'error');
  await loadProfiles().catch(() => {});
  renderPlay();
  if ($('#page-mods').classList.contains('active')) renderMods();
  // The catalog changed since the pop-up was made: show what it would do now.
  if (r.changed.length) await askModUpdates(r.changed);
}

/** Check for mod updates; force also checks when checks are off and shows skipped versions. Returns the offers. */
async function checkModUpdates({ force = false } = {}) {
  if (modUpdateBusy) return [];
  if (!force && [...document.querySelectorAll('dialog')].some((d) => d.open)) return [];
  modUpdateBusy = true;
  try {
    const offers = await bh.checkModUpdates({ force });
    if (!offers.length) return offers;
    if (!force && offerKey(offers) === modUpdatesDismissed) return [];
    // The check can take a while (it fetches the catalog): don't take over a dialog that opened meanwhile.
    if ([...document.querySelectorAll('dialog')].some((d) => d.open)) return force ? offers : [];
    await askModUpdates(offers);
    return offers;
  } catch (err) {
    if (force) toast(`Couldn't check for mod updates: ${err.message}`, 'error');
    return [];
  } finally {
    modUpdateBusy = false;
  }
}

// Game updates first, then mods, so two pop-ups never open at once.
async function checkAllUpdates() {
  await checkGameUpdate();
  await checkModUpdates();
}

$('#settings-check-updates').addEventListener('click', async () => {
  const button = $('#settings-check-updates');
  button.disabled = true;
  try {
    launcherUpdate.dismissed = false;
    const [u, game] = await Promise.all([safe(() => bh.checkLauncherUpdate()), checkGameUpdate({ force: true })]);
    const mods = await checkModUpdates({ force: true });
    if (u && u.status === 'none' && !game && !mods.length) toast('Everything is up to date.');
    if (u && u.status === 'available') showPage('play');
  } finally {
    button.disabled = false;
  }
});

// ---------- events from the backend ----------
bh.on('progress', (p) => {
  if (p.phase === 'done') state.installing.delete(p.versionId);
  else state.installing.set(p.versionId, p);
  renderPlayButton();
  if ($('#page-versions').classList.contains('active')) renderVersions();
  if (state.serverBusy && p.phase !== 'done') {
    const pct = p.total ? ` ${Math.round(100 * (p.done || p.received || 0) / p.total)}%` : '';
    state.serverStatus = `Getting Blockhaven ${p.versionId} ready…${pct}`;
    if ($('#page-servers').classList.contains('active')) renderServers();
  }
});
bh.on('joinRequest', ({ fingerprint }) => joinRequested(fingerprint));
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
  launcherUpdate.state = await safe(() => bh.launcherUpdateState(), { quiet: true }) || null;
  renderLauncherUpdate();
  joinRequested(await safe(() => bh.pendingJoinRequest(), { quiet: true }));
  // Ask about a new game version and mod updates shortly after start, then every few hours.
  setTimeout(() => checkAllUpdates(), 1500);
  setInterval(() => checkAllUpdates(), 6 * 60 * 60 * 1000);
})();
