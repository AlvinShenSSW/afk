#!/usr/bin/env node
// machine-prefs.mjs — per-machine AFK preferences stored outside the plugin
// root and outside any consuming repository.
//
// Schema: { "version": 1, "claudeBackend"?: "claude" | "agy" }
// Fail-closed on corrupt JSON, symlinks, non-files, oversized files, unknown
// top-level keys, or unsupported values so a damaged file never silently routes
// a review to the wrong billing channel.

import { randomUUID } from 'node:crypto';
import {
  closeSync, constants as fsConstants, fstatSync, mkdirSync, openSync,
  readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MACHINE_PREFS_VERSION = 1;
export const MAX_MACHINE_PREFS_BYTES = 16 * 1024;
export const VALID_CLAUDE_BACKENDS = new Set(['claude', 'agy']);
const ALLOWED_KEYS = new Set(['version', 'claudeBackend']);

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isDisabledFlag(value) {
  return ['1', 'true', 'yes', 'on'].includes(trimmed(value).toLowerCase());
}

export function resolveMachinePrefsPath({
  env = process.env,
  platform = process.platform,
  homeDir = homedir,
} = {}) {
  const explicit = trimmed(env.AFK_MACHINE_PREFS_PATH);
  if (explicit) return explicit;
  if (isDisabledFlag(env.AFK_GATE_NO_MACHINE_PREFS)) return null;

  // Per the XDG Base Directory Specification, relative XDG_CONFIG_HOME values
  // are invalid and ignored so machine state never lands inside a repository.
  const xdg = trimmed(env.XDG_CONFIG_HOME);
  if (xdg && isAbsolute(xdg)) return join(xdg, 'afk', 'preferences.json');

  if (platform === 'win32') {
    const appdata = trimmed(env.APPDATA);
    if (appdata && isAbsolute(appdata)) return join(appdata, 'afk', 'preferences.json');
  }

  let home = '';
  try {
    home = trimmed(typeof homeDir === 'function' ? homeDir() : homeDir);
  } catch {
    home = '';
  }
  if (home && isAbsolute(home)) return join(home, '.config', 'afk', 'preferences.json');
  return null;
}

function validatePrefsObject(parsed, path) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, path, error: `machine preferences at "${path}" must be a JSON object` };
  }
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_KEYS.has(key)) {
      return { ok: false, path, error: `machine preferences at "${path}" contain unsupported key "${key}"` };
    }
  }
  if (parsed.version !== MACHINE_PREFS_VERSION) {
    return { ok: false, path, error: `machine preferences at "${path}" must declare version ${MACHINE_PREFS_VERSION}` };
  }
  const prefs = {};
  if (Object.hasOwn(parsed, 'claudeBackend') && parsed.claudeBackend !== undefined) {
    if (typeof parsed.claudeBackend !== 'string' || !VALID_CLAUDE_BACKENDS.has(parsed.claudeBackend)) {
      return {
        ok: false,
        path,
        error: `machine preferences at "${path}" have invalid claudeBackend ${JSON.stringify(parsed.claudeBackend)}; expected "claude" or "agy"`,
      };
    }
    prefs.claudeBackend = parsed.claudeBackend;
  }
  return { ok: true, exists: true, path, prefs };
}

function readBoundedRegularFile(path) {
  // O_NONBLOCK prevents hanging indefinitely on a POSIX FIFO with no writer
  // before fstatSync().isFile() can reject it.
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = openSync(path, flags);
  } catch (error) {
    if (error.code === 'ENOENT') return { missing: true };
    if (error.code === 'ELOOP') {
      return { error: `machine preferences at "${path}" must not be a symbolic link` };
    }
    return { error: `cannot read machine preferences at "${path}": ${error.code || error.message}` };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { error: `machine preferences at "${path}" must be a regular file` };
    }
    if (stat.size > MAX_MACHINE_PREFS_BYTES) {
      return { error: `machine preferences at "${path}" exceed ${MAX_MACHINE_PREFS_BYTES} bytes` };
    }
    // Read one byte past the cap in case the file grew between fstat and read.
    const buf = Buffer.alloc(MAX_MACHINE_PREFS_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > MAX_MACHINE_PREFS_BYTES) {
      return { error: `machine preferences at "${path}" exceed ${MAX_MACHINE_PREFS_BYTES} bytes` };
    }
    return { text: buf.subarray(0, total).toString('utf8') };
  } finally {
    closeSync(fd);
  }
}

export function readMachinePrefs(options = {}) {
  const path = resolveMachinePrefsPath(options);
  if (!path) return { ok: true, exists: false, path: null, prefs: {} };

  const file = readBoundedRegularFile(path);
  if (file.missing) return { ok: true, exists: false, path, prefs: {} };
  if (file.error) return { ok: false, path, error: file.error };

  let parsed;
  try {
    parsed = JSON.parse(file.text);
  } catch (error) {
    return { ok: false, path, error: `machine preferences at "${path}" are not valid JSON: ${error.message}` };
  }
  return validatePrefsObject(parsed, path);
}

function writeAtomic(path, content) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.preferences.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* best-effort temp cleanup */ }
    throw error;
  }
}

export function writeClaudeBackendPref(backend, options = {}) {
  const normalized = trimmed(backend).toLowerCase();
  if (!VALID_CLAUDE_BACKENDS.has(normalized)) {
    throw new Error(`invalid claude backend "${backend}"; expected "claude" or "agy"`);
  }
  const path = resolveMachinePrefsPath(options);
  if (!path) {
    throw new Error('cannot determine machine preferences path (home directory unavailable and AFK_MACHINE_PREFS_PATH is unset)');
  }
  const current = readMachinePrefs(options);
  if (!current.ok) throw new Error(current.error);
  const next = { version: MACHINE_PREFS_VERSION, ...current.prefs, claudeBackend: normalized };
  writeAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
  return { path, claudeBackend: normalized, saved: true };
}

export function clearClaudeBackendPref(options = {}) {
  const path = resolveMachinePrefsPath(options);
  if (!path) {
    throw new Error('cannot determine machine preferences path (home directory unavailable and AFK_MACHINE_PREFS_PATH is unset)');
  }
  const current = readMachinePrefs(options);
  if (!current.ok) throw new Error(current.error);
  if (!current.exists) return { path, claudeBackend: null, cleared: true, removed: false };

  const rest = { ...current.prefs };
  delete rest.claudeBackend;
  if (Object.keys(rest).length === 0) {
    try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { path, claudeBackend: null, cleared: true, removed: true };
  }
  writeAtomic(path, `${JSON.stringify({ version: MACHINE_PREFS_VERSION, ...rest }, null, 2)}\n`);
  return { path, claudeBackend: null, cleared: true, removed: false };
}

function runCli(argv) {
  const [action, key, value, ...extra] = argv;
  if (extra.length || key !== 'claude-backend' || !['--get', '--set', '--clear'].includes(action)) {
    throw new Error('usage: machine-prefs.mjs (--get claude-backend | --set claude-backend <claude|agy> | --clear claude-backend)');
  }
  if (action === '--get') {
    if (value !== undefined) throw new Error('--get takes no value');
    const result = readMachinePrefs();
    if (!result.ok) throw new Error(result.error);
    return { path: result.path, exists: result.exists, claudeBackend: result.prefs.claudeBackend ?? null };
  }
  if (action === '--set') {
    if (value === undefined) throw new Error('--set claude-backend requires <claude|agy>');
    return writeClaudeBackendPref(value);
  }
  if (value !== undefined) throw new Error('--clear takes no value');
  return clearClaudeBackendPref();
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  try {
    const out = runCli(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`ERROR: ${error.message}\n`);
    process.exitCode = 1;
  }
}
