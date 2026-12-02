#!/usr/bin/env node
// claude-backend.mjs — resolves whether afk-claude-review runs via the native
// Claude Code CLI (`claude`) or the Antigravity CLI (`agy`).
//
// Resolution is strictly local: it inspects explicit flags, environment
// variables, machine-level preferences, and executable presence on PATH. It
// never reads credential files and never makes network calls.

import { accessSync, constants as fsConstants, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  readMachinePrefs, resolveMachinePrefsPath, VALID_CLAUDE_BACKENDS,
} from './machine-prefs.mjs';
import { normalizePathEntry, resolveCliBin } from './spawn.mjs';
import { readOption } from './target.mjs';

const WIN_EXTS = ['.com', '.exe', '.cmd', '.bat'];

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isRegularFile(path) {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

function isPosixExecutable(path) {
  if (!isRegularFile(path)) return false;
  try {
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function hasKnownWinExt(name) {
  const lower = name.toLowerCase();
  return WIN_EXTS.some((ext) => lower.endsWith(ext));
}

/**
 * Pure local executable resolution (zero credential reads, zero spawns).
 * Returns the concrete executable path when present, or null when absent.
 * - Windows explicit path: checks isFile() directly (plus .com/.exe/.cmd/.bat
 *   when extensionless) and returns the concrete file so direct/shell dispatch
 *   launches `.cmd`/`.bat` shims instead of hitting ENOENT.
 * - Windows bare name: delegates to resolveCliBin (absolute PATH entries only).
 * - POSIX explicit path: symlink-following statSync().isFile() + X_OK.
 * - POSIX bare name: searches absolute PATH entries for isFile() + X_OK
 *   (rejecting directories, which carry X_OK on POSIX).
 */
export function resolveCliExecutable(name, {
  env = process.env,
  isWin = process.platform === 'win32',
  exists,
} = {}) {
  const candidate = trimmed(name);
  if (!candidate) return null;

  if (isWin) {
    const fileExists = exists || isRegularFile;
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (hasKnownWinExt(candidate)) return fileExists(candidate) ? candidate : null;
      if (fileExists(candidate)) return candidate;
      for (const ext of WIN_EXTS) {
        const withExt = `${candidate}${ext}`;
        if (fileExists(withExt)) return withExt;
      }
      return null;
    }
    return resolveCliBin(candidate, { env, isWin: true, exists: fileExists });
  }

  const execExists = exists || isPosixExecutable;
  if (candidate.includes('/')) return execExists(candidate) ? candidate : null;

  const rawPath = env.PATH || '';
  for (const entry of rawPath.split(delimiter)) {
    const dir = normalizePathEntry(entry);
    if (!dir || !isAbsolute(dir)) continue;
    const resolved = join(dir, candidate);
    if (execExists(resolved)) return resolved;
  }
  return null;
}

export function hasCliExecutable(name, options = {}) {
  return resolveCliExecutable(name, options) !== null;
}

export function stripBackendOption(argv) {
  const remaining = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--backend') { i++; continue; }
    if (argv[i].startsWith('--backend=')) continue;
    remaining.push(argv[i]);
  }
  return remaining;
}

/**
 * Stage A validation: parse and validate explicit `--backend` flag and
 * `CLAUDE_REVIEW_BACKEND` env before any skip can mask caller typos.
 */
export function parseExplicitClaudeBackend({ argv = [], env = process.env } = {}) {
  const flag = readOption(argv, '--backend');
  if (flag.duplicate || (flag.supplied && (!trimmed(flag.value) || flag.value.startsWith('-')))) {
    throw new Error('--backend requires exactly one value: claude or agy');
  }
  const remaining = stripBackendOption(argv);
  if (flag.supplied) {
    const value = trimmed(flag.value).toLowerCase();
    if (!VALID_CLAUDE_BACKENDS.has(value)) {
      throw new Error(`--backend must be "claude" or "agy", got ${JSON.stringify(flag.value)}`);
    }
    return { backend: value, source: 'flag', argv: remaining };
  }

  const envValue = trimmed(env.CLAUDE_REVIEW_BACKEND);
  if (envValue) {
    const lower = envValue.toLowerCase();
    if (!VALID_CLAUDE_BACKENDS.has(lower)) {
      throw new Error(`CLAUDE_REVIEW_BACKEND must be "claude" or "agy", got ${JSON.stringify(env.CLAUDE_REVIEW_BACKEND)}`);
    }
    return { backend: lower, source: 'env', argv: remaining };
  }

  return { backend: null, source: null, argv: remaining };
}

export function resolveClaudeBackend({
  argv = [],
  env = process.env,
  platform = process.platform,
  homeDir,
  exists,
} = {}) {
  const isWin = platform === 'win32';
  const explicit = parseExplicitClaudeBackend({ argv, env });

  const claudeBinName = trimmed(env.CLAUDE_GATE_BIN) || 'claude';
  const agyBinName = trimmed(env.CLAUDE_AGY_BIN) || 'agy';
  const hasClaudeBinEnv = Boolean(trimmed(env.CLAUDE_GATE_BIN));
  const hasAgyBinEnv = Boolean(trimmed(env.CLAUDE_AGY_BIN));

  const probe = (name) => resolveCliExecutable(name, { env, isWin, exists });
  const resolvedClaudeBin = probe(claudeBinName);
  const resolvedAgyBin = probe(agyBinName);
  const claudePresent = resolvedClaudeBin !== null;
  const agyPresent = resolvedAgyBin !== null;
  const prefsPath = resolveMachinePrefsPath({ env, platform, homeDir });

  // Preserve the concrete executable resolved from absolute PATH entries (or
  // explicit Windows extensionless shims) so spawning never re-searches
  // relative/empty PATH entries where a checkout could shadow the binary.
  // Explicit caller-supplied `*_BIN` overrides (`source === 'env-bin'`) keep
  // their caller-selected POSIX identity unless Windows needs shim resolution.
  const dispatchBin = (rawName, resolvedPath, source) => {
    if (!resolvedPath) return rawName;
    if (isWin && (rawName.includes('/') || rawName.includes('\\'))) return resolvedPath;
    if (source !== 'env-bin') return resolvedPath;
    return rawName;
  };

  const build = (backend, source, extra = {}) => {
    const selectedPresent = backend === 'agy' ? agyPresent : claudePresent;
    return {
      status: 'resolved',
      backend,
      source,
      binName: backend === 'agy'
        ? dispatchBin(agyBinName, resolvedAgyBin, source)
        : dispatchBin(claudeBinName, resolvedClaudeBin, source),
      claudePresent,
      agyPresent,
      alternativeBackend: backend === 'agy'
        ? (claudePresent ? 'claude' : null)
        : (agyPresent ? 'agy' : null),
      prefsPath,
      argv: explicit.argv,
      // Any non-`env-bin` selection whose executable was not found in absolute
      // PATH entries is unavailable and must skip before spawning so a relative
      // or empty PATH entry in the checkout can never shadow it.
      unavailable: source !== 'env-bin' && !selectedPresent,
      neitherInstalled: !claudePresent && !agyPresent,
      ...extra,
    };
  };

  // 1-2. Explicit per-run flag or env override.
  if (explicit.backend) return build(explicit.backend, explicit.source);

  // 3. Explicit single-backend binary override (preserves CLAUDE_GATE_BIN tests
  // and explicit single-CLI setups without triggering both-present ambiguity).
  if (hasClaudeBinEnv && !hasAgyBinEnv) return build('claude', 'env-bin');
  if (hasAgyBinEnv && !hasClaudeBinEnv) return build('agy', 'env-bin');

  // 4. Persisted machine-level preference.
  const prefs = readMachinePrefs({ env, platform, homeDir });
  if (!prefs.ok) {
    return {
      status: 'error',
      error: prefs.error,
      prefsPath: prefs.path,
      argv: explicit.argv,
    };
  }
  if (prefs.prefs.claudeBackend) {
    return build(prefs.prefs.claudeBackend, 'machine-pref', { prefsPath: prefs.path });
  }

  // 5. Local executable presence probe.
  if (claudePresent && agyPresent) {
    return {
      status: 'choice_required',
      claudeBin: claudeBinName,
      agyBin: agyBinName,
      claudePresent: true,
      agyPresent: true,
      prefsPath: prefs.path,
      argv: explicit.argv,
      message: [
        `multiple Claude review backends are installed on this machine (${claudeBinName} and ${agyBinName}) and no machine default is recorded.`,
        'Ask the operator once which backend should be the default on this machine, persist it with',
        '`node "<plugin-root>/lib/gate/machine-prefs.mjs" --set claude-backend <claude|agy>`',
        '(or pass `--backend <claude|agy>` for a single run without changing the default).',
      ].join(' '),
    };
  }
  if (claudePresent) return build('claude', 'auto');
  if (agyPresent) return build('agy', 'auto');

  return build('claude', 'auto', { unavailable: true });
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  try {
    const result = resolveClaudeBackend({ argv: process.argv.slice(2) });
    const { argv: _unused, ...summary } = result;
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (result.status !== 'resolved') process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`ERROR: ${error.message}\n`);
    process.exitCode = 1;
  }
}
