import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  clearClaudeBackendPref,
  MAX_MACHINE_PREFS_BYTES,
  readMachinePrefs,
  resolveMachinePrefsPath,
  writeClaudeBackendPref,
} from './machine-prefs.mjs';

const CLI = fileURLToPath(new URL('./machine-prefs.mjs', import.meta.url));

function withTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'afk-machine-prefs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('resolveMachinePrefsPath obeys precedence and ignores relative XDG_CONFIG_HOME', () => {
  const explicit = resolveMachinePrefsPath({
    env: { AFK_MACHINE_PREFS_PATH: '/custom/prefs.json', XDG_CONFIG_HOME: '/xdg', AFK_GATE_NO_MACHINE_PREFS: '1' },
    platform: 'linux',
    homeDir: () => '/fixture-home',
  });
  assert.equal(explicit, '/custom/prefs.json');

  assert.equal(
    resolveMachinePrefsPath({ env: { AFK_GATE_NO_MACHINE_PREFS: '1' }, platform: 'linux', homeDir: () => '/fixture-home' }),
    null,
  );

  // Relative XDG_CONFIG_HOME must be ignored per XDG spec so prefs never land in a repo.
  assert.equal(
    resolveMachinePrefsPath({ env: { XDG_CONFIG_HOME: './rel' }, platform: 'linux', homeDir: () => '/fixture-home' }),
    join('/fixture-home', '.config', 'afk', 'preferences.json'),
  );
  assert.equal(
    resolveMachinePrefsPath({ env: { XDG_CONFIG_HOME: '/abs/xdg' }, platform: 'linux', homeDir: () => '/fixture-home' }),
    join('/abs/xdg', 'afk', 'preferences.json'),
  );
  assert.equal(
    resolveMachinePrefsPath({ env: { APPDATA: '/abs/appdata' }, platform: 'win32', homeDir: () => '/fixture-home' }),
    join('/abs/appdata', 'afk', 'preferences.json'),
  );
  // Unavailable homedir returns null (unset on read, error on write).
  assert.equal(
    resolveMachinePrefsPath({ env: {}, platform: 'linux', homeDir: () => '' }),
    null,
  );
});

test('missing file and empty version-1 object both read as unset', (t) => {
  const dir = withTempDir(t);
  const path = join(dir, 'prefs.json');
  const absent = readMachinePrefs({ env: { AFK_MACHINE_PREFS_PATH: path } });
  assert.deepEqual(absent, { ok: true, exists: false, path, prefs: {} });

  writeFileSync(path, JSON.stringify({ version: 1 }));
  const empty = readMachinePrefs({ env: { AFK_MACHINE_PREFS_PATH: path } });
  assert.deepEqual(empty, { ok: true, exists: true, path, prefs: {} });
});

test('writeClaudeBackendPref writes atomically with restrictive mode and clear removes empty file', (t) => {
  const dir = withTempDir(t);
  const path = join(dir, 'nested', 'preferences.json');
  const env = { AFK_MACHINE_PREFS_PATH: path };

  const saved = writeClaudeBackendPref('agy', { env });
  assert.deepEqual(saved, { path, claudeBackend: 'agy', saved: true });
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  assert.deepEqual(readMachinePrefs({ env }), { ok: true, exists: true, path, prefs: { claudeBackend: 'agy' } });

  writeClaudeBackendPref('claude', { env });
  assert.equal(readMachinePrefs({ env }).prefs.claudeBackend, 'claude');

  const cleared = clearClaudeBackendPref({ env });
  assert.deepEqual(cleared, { path, claudeBackend: null, cleared: true, removed: true });
  assert.equal(existsSync(path), false);

  // Idempotent when already absent.
  const again = clearClaudeBackendPref({ env });
  assert.deepEqual(again, { path, claudeBackend: null, cleared: true, removed: false });
});

test('corrupt JSON, unknown keys, wrong version, invalid backend, directory, oversized file, and symlinks fail closed', (t) => {
  const dir = withTempDir(t);
  const cases = [
    ['not json {', /not valid JSON/],
    ['[]', /JSON object/],
    [JSON.stringify({ version: 2, claudeBackend: 'agy' }), /version 1/],
    [JSON.stringify({ version: 1, 'claude-backend': 'agy' }), /unsupported key/],
    [JSON.stringify({ version: 1, claudeBackend: 'codex' }), /invalid claudeBackend/],
  ];
  for (let i = 0; i < cases.length; i++) {
    const [raw, pattern] = cases[i];
    const path = join(dir, `bad-${i}.json`);
    writeFileSync(path, raw);
    const res = readMachinePrefs({ env: { AFK_MACHINE_PREFS_PATH: path } });
    assert.equal(res.ok, false, raw);
    assert.match(res.error, pattern);
  }

  const sub = join(dir, 'as-dir');
  mkdirSync(sub);
  assert.equal(readMachinePrefs({ env: { AFK_MACHINE_PREFS_PATH: sub } }).ok, false);

  const big = join(dir, 'big.json');
  writeFileSync(big, ' '.repeat(MAX_MACHINE_PREFS_BYTES + 10));
  const bigRes = readMachinePrefs({ env: { AFK_MACHINE_PREFS_PATH: big } });
  assert.equal(bigRes.ok, false);
  assert.match(bigRes.error, /exceed/);

  if (process.platform !== 'win32') {
    const target = join(dir, 'real.json');
    const link = join(dir, 'link.json');
    writeFileSync(target, JSON.stringify({ version: 1, claudeBackend: 'agy' }));
    symlinkSync(target, link);
    const linkRes = readMachinePrefs({ env: { AFK_MACHINE_PREFS_PATH: link } });
    assert.equal(linkRes.ok, false);
    assert.match(linkRes.error, /symbolic link/);

    // A POSIX FIFO with no writer must fail immediately instead of blocking openSync.
    const fifo = join(dir, 'prefs.fifo');
    const mk = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
    if (mk.status === 0) {
      const fifoRes = readMachinePrefs({ env: { AFK_MACHINE_PREFS_PATH: fifo } });
      assert.equal(fifoRes.ok, false);
      assert.match(fifoRes.error, /regular file/);
    }
  }
});

test('writing with unavailable homedir and no override throws', () => {
  assert.throws(
    () => writeClaudeBackendPref('agy', { env: {}, platform: 'linux', homeDir: () => '' }),
    /cannot determine machine preferences path/,
  );
  assert.throws(() => writeClaudeBackendPref('gemini', { env: {} }), /invalid claude backend/);
});

test('CLI supports --get, --set, --clear and fails closed on bad args', (t) => {
  const dir = withTempDir(t);
  const path = join(dir, 'cli-prefs.json');
  const env = { ...process.env, AFK_MACHINE_PREFS_PATH: path };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });

  const initial = run('--get', 'claude-backend');
  assert.equal(initial.status, 0, initial.stderr);
  assert.deepEqual(JSON.parse(initial.stdout), { path, exists: false, claudeBackend: null });

  const set = run('--set', 'claude-backend', 'agy');
  assert.equal(set.status, 0, set.stderr);
  assert.equal(JSON.parse(set.stdout).claudeBackend, 'agy');
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).claudeBackend, 'agy');

  const got = run('--get', 'claude-backend');
  assert.equal(got.status, 0, got.stderr);
  assert.equal(JSON.parse(got.stdout).claudeBackend, 'agy');

  const cleared = run('--clear', 'claude-backend');
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(existsSync(path), false);

  const bad = run('--set', 'claude-backend', 'codex');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /ERROR:/);
});
