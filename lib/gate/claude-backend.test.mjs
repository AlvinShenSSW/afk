import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  hasCliExecutable,
  parseExplicitClaudeBackend,
  resolveClaudeBackend,
} from './claude-backend.mjs';
import { writeClaudeBackendPref } from './machine-prefs.mjs';

const CLI = fileURLToPath(new URL('./claude-backend.mjs', import.meta.url));

function withTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'afk-claude-backend-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeExec(dir, name) {
  const file = join(dir, name);
  writeFileSync(file, '#!/bin/sh\nexit 0\n');
  if (process.platform !== 'win32') chmodSync(file, 0o755);
  return file;
}

test('parseExplicitClaudeBackend enforces flag > env precedence and rejects bad values', () => {
  assert.deepEqual(
    parseExplicitClaudeBackend({ argv: ['--backend', 'agy', '--base', 'main'], env: { CLAUDE_REVIEW_BACKEND: 'claude' } }),
    { backend: 'agy', source: 'flag', argv: ['--base', 'main'] },
  );
  assert.deepEqual(
    parseExplicitClaudeBackend({ argv: ['--backend=CLAUDE'], env: {} }),
    { backend: 'claude', source: 'flag', argv: [] },
  );
  assert.deepEqual(
    parseExplicitClaudeBackend({ argv: ['--base', 'main'], env: { CLAUDE_REVIEW_BACKEND: '  agy  ' } }),
    { backend: 'agy', source: 'env', argv: ['--base', 'main'] },
  );
  assert.throws(() => parseExplicitClaudeBackend({ argv: ['--backend'] }), /requires exactly one value/);
  assert.throws(() => parseExplicitClaudeBackend({ argv: ['--backend', 'codex'] }), /must be "claude" or "agy"/);
  assert.throws(() => parseExplicitClaudeBackend({ argv: ['--backend=claude', '--backend=agy'] }), /requires exactly one value/);
  assert.throws(() => parseExplicitClaudeBackend({ argv: [], env: { CLAUDE_REVIEW_BACKEND: 'codex' } }), /CLAUDE_REVIEW_BACKEND/);
});

test('hasCliExecutable validates explicit Windows paths and POSIX X_OK / directories / symlinks', (t) => {
  const dir = withTempDir(t);
  const sub = join(dir, 'subdir');
  mkdirSync(sub);

  // Windows explicit paths must actually exist as files (not missing or directories)
  // and extensionless shim paths must preserve their resolved `.cmd` path for dispatch.
  const winFile = join(dir, 'agy.exe');
  writeFileSync(winFile, '');
  assert.equal(hasCliExecutable(winFile, { isWin: true }), true);
  assert.equal(hasCliExecutable(join(dir, 'agy'), { isWin: true }), true);
  assert.equal(hasCliExecutable(join(dir, 'missing.exe'), { isWin: true }), false);
  assert.equal(hasCliExecutable(sub, { isWin: true }), false);

  const shimDir = join(dir, 'win-shim');
  mkdirSync(shimDir);
  const agyCmd = join(shimDir, 'agy.cmd');
  writeFileSync(agyCmd, '@echo off\r\n');
  const resolvedWin = resolveClaudeBackend({
    platform: 'win32',
    env: { PATH: '', CLAUDE_AGY_BIN: join(shimDir, 'agy'), AFK_GATE_NO_MACHINE_PREFS: '1' },
  });
  assert.equal(resolvedWin.status, 'resolved');
  assert.equal(resolvedWin.backend, 'agy');
  assert.equal(resolvedWin.binName, agyCmd);

  if (process.platform !== 'win32') {
    // Directories carry X_OK on POSIX and must be rejected.
    const dirNamedClaude = join(dir, 'claude');
    mkdirSync(dirNamedClaude);
    assert.equal(hasCliExecutable('claude', { isWin: false, env: { PATH: dir } }), false);
    assert.equal(hasCliExecutable(dirNamedClaude, { isWin: false }), false);

    // Non-executable file rejected.
    const nonExec = join(dir, 'agy');
    writeFileSync(nonExec, '#!/bin/sh\n');
    chmodSync(nonExec, 0o644);
    assert.equal(hasCliExecutable('agy', { isWin: false, env: { PATH: dir } }), false);

    // Executable symlink accepted.
    const target = makeExec(sub, 'real-agy');
    const linkDir = join(dir, 'bin');
    mkdirSync(linkDir);
    symlinkSync(target, join(linkDir, 'agy'));
    assert.equal(hasCliExecutable('agy', { isWin: false, env: { PATH: linkDir } }), true);

    // Relative PATH entry ignored.
    assert.equal(hasCliExecutable('agy', { isWin: false, env: { PATH: '.' } }), false);
  }
});

test('local presence matrix: claude-only, agy-only, both -> choice_required, neither -> unavailable', (t) => {
  const dir = withTempDir(t);
  const prefsPath = join(dir, 'prefs.json');
  const onlyClaude = join(dir, 'only-claude');
  const onlyAgy = join(dir, 'only-agy');
  const both = join(dir, 'both');
  const empty = join(dir, 'empty');
  for (const d of [onlyClaude, onlyAgy, both, empty]) mkdirSync(d);

  const ext = process.platform === 'win32' ? '.cmd' : '';
  makeExec(onlyClaude, `claude${ext}`);
  makeExec(onlyAgy, `agy${ext}`);
  makeExec(both, `claude${ext}`);
  makeExec(both, `agy${ext}`);

  const baseEnv = (pathDir) => ({ PATH: pathDir, AFK_MACHINE_PREFS_PATH: prefsPath });

  const c = resolveClaudeBackend({ env: baseEnv(onlyClaude) });
  assert.equal(c.status, 'resolved');
  assert.equal(c.backend, 'claude');
  assert.equal(c.source, 'auto');
  assert.equal(c.alternativeBackend, null);

  const a = resolveClaudeBackend({ env: baseEnv(onlyAgy) });
  assert.equal(a.status, 'resolved');
  assert.equal(a.backend, 'agy');
  assert.equal(a.source, 'auto');
  assert.equal(a.alternativeBackend, null);

  // GEMINI_GATE_BIN must NEVER couple into claude backend resolution.
  const withGeminiBin = resolveClaudeBackend({
    env: { ...baseEnv(onlyClaude), GEMINI_GATE_BIN: join(onlyAgy, `agy${ext}`) },
  });
  assert.equal(withGeminiBin.status, 'resolved');
  assert.equal(withGeminiBin.backend, 'claude');
  assert.equal(withGeminiBin.alternativeBackend, null);

  const b = resolveClaudeBackend({ env: baseEnv(both) });
  assert.equal(b.status, 'choice_required');
  assert.match(b.message, /multiple Claude review backends/);
  assert.match(b.message, /--set claude-backend/);

  const n = resolveClaudeBackend({ env: baseEnv(empty) });
  assert.equal(n.status, 'resolved');
  assert.equal(n.backend, 'claude');
  assert.equal(n.unavailable, true);
});

test('machine preference resolves both-installed ambiguity and --backend / env override without mutation', (t) => {
  const dir = withTempDir(t);
  const prefsPath = join(dir, 'prefs.json');
  const both = join(dir, 'both');
  mkdirSync(both);
  const ext = process.platform === 'win32' ? '.cmd' : '';
  makeExec(both, `claude${ext}`);
  makeExec(both, `agy${ext}`);

  const env = { PATH: both, AFK_MACHINE_PREFS_PATH: prefsPath };
  writeClaudeBackendPref('agy', { env });

  const fromPref = resolveClaudeBackend({ env });
  assert.equal(fromPref.status, 'resolved');
  assert.equal(fromPref.backend, 'agy');
  assert.equal(fromPref.source, 'machine-pref');
  assert.equal(fromPref.alternativeBackend, 'claude');

  const flagOverride = resolveClaudeBackend({ argv: ['--backend', 'claude'], env });
  assert.equal(flagOverride.backend, 'claude');
  assert.equal(flagOverride.source, 'flag');
  assert.equal(flagOverride.alternativeBackend, 'agy');

  const envOverride = resolveClaudeBackend({ env: { ...env, CLAUDE_REVIEW_BACKEND: 'claude' } });
  assert.equal(envOverride.backend, 'claude');
  assert.equal(envOverride.source, 'env');

  // Machine preference was NOT mutated by overrides.
  assert.equal(resolveClaudeBackend({ env }).backend, 'agy');
});

test('single *_BIN env override selects that backend; both set falls through to prefs/choice_required', (t) => {
  const dir = withTempDir(t);
  const prefsPath = join(dir, 'prefs.json');
  const ext = process.platform === 'win32' ? '.cmd' : '';
  const claudeBin = makeExec(dir, `claude-custom${ext}`);
  const agyBin = makeExec(dir, `agy-custom${ext}`);

  const claudeOnly = resolveClaudeBackend({
    env: { PATH: dir, CLAUDE_GATE_BIN: claudeBin, AFK_MACHINE_PREFS_PATH: prefsPath },
  });
  assert.equal(claudeOnly.backend, 'claude');
  assert.equal(claudeOnly.source, 'env-bin');

  const agyOnly = resolveClaudeBackend({
    env: { PATH: dir, CLAUDE_AGY_BIN: agyBin, AFK_MACHINE_PREFS_PATH: prefsPath },
  });
  assert.equal(agyOnly.backend, 'agy');
  assert.equal(agyOnly.source, 'env-bin');

  // Whitespace-only *_BIN counts as unset.
  const wsOnly = resolveClaudeBackend({
    env: { PATH: '', CLAUDE_GATE_BIN: '   ', CLAUDE_AGY_BIN: agyBin, AFK_MACHINE_PREFS_PATH: prefsPath },
  });
  assert.equal(wsOnly.backend, 'agy');
  assert.equal(wsOnly.source, 'env-bin');

  // Both set with no saved preference -> choice_required.
  const bothBins = resolveClaudeBackend({
    env: { PATH: '', CLAUDE_GATE_BIN: claudeBin, CLAUDE_AGY_BIN: agyBin, AFK_MACHINE_PREFS_PATH: prefsPath },
  });
  assert.equal(bothBins.status, 'choice_required');
});

test('read-only kickoff CLI outputs resolved backend JSON and exits non-zero on choice_required', (t) => {
  const dir = withTempDir(t);
  const prefsPath = join(dir, 'prefs.json');
  const both = join(dir, 'both');
  mkdirSync(both);
  const ext = process.platform === 'win32' ? '.cmd' : '';
  makeExec(both, `claude${ext}`);
  makeExec(both, `agy${ext}`);

  const env = { PATH: [both, '/usr/bin', '/bin'].join(delimiter), AFK_MACHINE_PREFS_PATH: prefsPath };
  const ambiguous = spawnSync(process.execPath, [CLI], { encoding: 'utf8', env });
  assert.notEqual(ambiguous.status, 0);
  assert.equal(JSON.parse(ambiguous.stdout).status, 'choice_required');

  const explicit = spawnSync(process.execPath, [CLI, '--backend', 'agy'], { encoding: 'utf8', env });
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(JSON.parse(explicit.stdout).backend, 'agy');
});
