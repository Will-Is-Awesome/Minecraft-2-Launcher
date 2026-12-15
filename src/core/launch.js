'use strict';
// Building the game command line and starting the game process.
//
// A version's launch section looks like:
//   "launch": {
//     "executable": { "win32": "Blockhaven-win32-x64/Blockhaven.exe", "linux": "Blockhaven-linux-x64/blockhaven" },
//     "arguments": ["--game-dir", "${game_dir}", { "when": "fullscreen", "value": ["--fullscreen"] }],
//     "env": { "BLOCKHAVEN_SOMETHING": "${game_dir}" }
//   }
// When "arguments" is missing, DEFAULT_ARGUMENTS is used. See docs/launch-contract.md.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const semver = require('semver');

// Game 2.6 is the first that plays on servers: it reads --launcher-dir (where the player's key and
// server list are) and --server-address/-fingerprint/-invite. Older games are not sent them.
const knowsServers = (id) => Boolean(semver.valid(id)) && semver.gte(id, '2.6.0-0');

const DEFAULT_ARGUMENTS = [
  '--game-version', '${version_id}',
  '--game-dir', '${game_dir}',
  '--player-name', '${player_name}',
  '--width', '${width}',
  '--height', '${height}',
  '--max-memory', '${max_memory_mb}',
  { when: 'fullscreen', value: ['--fullscreen'] },
  { when: 'mods', value: ['--mods-manifest', '${mods_manifest}'] },
  { when: 'safe_mode', value: ['--safe-mode'] },
];

// Split a user-entered argument string, honouring single and double quotes.
function splitArgs(str) {
  const out = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (const ch of String(str || '')) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) throw new Error('Unclosed quote in extra arguments');
  if (has || cur) out.push(cur);
  return out;
}

function substitute(str, vars) {
  return String(str).replace(/\$\{([a-z_]+)\}/g, (m, key) => (key in vars ? String(vars[key]) : m));
}

function expandArguments(template, vars, flags) {
  const out = [];
  for (const item of template) {
    if (typeof item === 'string') out.push(substitute(item, vars));
    else if (item && typeof item === 'object' && flags[item.when]) {
      for (const v of [].concat(item.value || [])) out.push(substitute(v, vars));
    }
  }
  return out;
}

function resolveExecutable(launch, versionDir, platform = process.platform, arch = process.arch) {
  const exe = launch.executable;
  const rel = typeof exe === 'string' ? exe : exe[`${platform}-${arch}`] || exe[platform] || exe.default;
  if (!rel) throw new Error(`No executable for ${platform}`);
  // Development builds can ask to run a JS file with the launcher's own runtime.
  if (rel === '${launcher_node}') return { command: process.execPath, viaLauncherNode: true };
  const full = path.resolve(versionDir, rel);
  const relCheck = path.relative(versionDir, full);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new Error('Executable path escapes the version folder');
  return { command: full, viaLauncherNode: false };
}

// A path that must stay inside `dir`.
function inside(dir, rel, what) {
  const full = path.resolve(dir, rel);
  const relCheck = path.relative(dir, full);
  if (!rel || relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new Error(`${what} escapes its folder`);
  return full;
}

/**
 * Build the full launch plan without starting anything (also used by tests and
 * the "show command" button). `runtimeDir` is the shared runtime's folder for
 * versions installed on one (versionJson.localInstall.mode === 'runtime'); the
 * game is then started as `<runtime executable> <version folder>/<app> <arguments>`.
 */
function buildLaunchPlan({ versionJson, versionDir, runtimeDir, profile, gameDir, settings, modsManifest, safeMode, launcherVersion, launcherDir = null, server = null }) {
  const launch = versionJson.launch;
  const vars = {
    version_id: versionJson.id,
    version_type: versionJson.type || 'release',
    version_dir: versionDir,
    game_dir: gameDir,
    mods_dir: path.join(gameDir, 'mods'),
    mods_manifest: modsManifest || '',
    player_name: settings.playerName,
    width: profile.resolution.width,
    height: profile.resolution.height,
    max_memory_mb: profile.memoryMb,
    launcher_name: 'blockhaven-launcher',
    launcher_version: launcherVersion,
    mod_api: versionJson.modApi || '',
    launcher_dir: launcherDir || '',
  };
  const flags = {
    fullscreen: profile.resolution.fullscreen,
    mods: Boolean(modsManifest) && !safeMode,
    safe_mode: Boolean(safeMode),
  };
  const local = versionJson.localInstall;
  const onRuntime = Boolean(local && local.mode === 'runtime');
  if (onRuntime && !runtimeDir) throw new Error(`Version ${versionJson.id} needs its runtime folder to start`);
  const exe = onRuntime
    ? { command: inside(runtimeDir, local.runtimeExecutable, 'The runtime executable'), viaLauncherNode: false }
    : resolveExecutable(launch, versionDir);
  const args = [];
  if (onRuntime) args.push(inside(versionDir, local.app, 'The game files path'));
  if (exe.viaLauncherNode) {
    if (!launch.script) throw new Error('launch.script is required with ${launcher_node}');
    args.push(path.resolve(versionDir, launch.script));
  }
  args.push(...expandArguments(launch.arguments || DEFAULT_ARGUMENTS, vars, flags));
  // server: { address: 'host:port', fingerprint, invite | null } starts the game straight into it.
  if (server && !knowsServers(versionJson.id)) throw new Error(`Blockhaven ${versionJson.id} cannot join servers. It needs 2.6 or newer.`);
  if (knowsServers(versionJson.id)) {
    if (launcherDir) args.push(`--launcher-dir=${launcherDir}`);
    if (server) {
      args.push(`--server-address=${server.address}`, `--server-fingerprint=${server.fingerprint}`);
      if (server.invite) args.push(`--server-invite=${server.invite}`);
    }
  }
  args.push(...splitArgs(profile.extraArgs));

  const env = { ...process.env };
  if (exe.viaLauncherNode) env.ELECTRON_RUN_AS_NODE = '1';
  for (const [k, v] of Object.entries(launch.env || {})) env[k] = substitute(v, vars);
  Object.assign(env, {
    BLOCKHAVEN_GAME_DIR: gameDir,
    BLOCKHAVEN_VERSION: versionJson.id,
    BLOCKHAVEN_LAUNCHER_VERSION: launcherVersion,
  });
  if (flags.mods) env.BLOCKHAVEN_MODS_MANIFEST = modsManifest;
  Object.assign(env, profile.env || {});

  return { command: exe.command, args, cwd: gameDir, env };
}

/** Start the game. Returns the child process; output is appended to logFile. */
function startGame(plan, { logFile, detached = false, onOutput } = {}) {
  fs.mkdirSync(plan.cwd, { recursive: true });
  if (!fs.existsSync(plan.command)) throw new Error(`Game executable not found: ${plan.command}`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const log = fs.openSync(logFile, 'a');
  const child = spawn(plan.command, plan.args, {
    cwd: plan.cwd,
    env: plan.env,
    detached,
    stdio: detached ? ['ignore', log, log] : ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  });
  if (!detached) {
    const handle = (stream) => (chunk) => {
      fs.appendFileSync(logFile, chunk);
      if (onOutput) onOutput(stream, chunk.toString());
    };
    child.stdout.on('data', handle('stdout'));
    child.stderr.on('data', handle('stderr'));
    child.on('close', () => fs.closeSync(log));
  } else {
    child.unref();
    fs.closeSync(log);
  }
  return child;
}

module.exports = { knowsServers, buildLaunchPlan, startGame, splitArgs, expandArguments, substitute, resolveExecutable, DEFAULT_ARGUMENTS };
