#!/usr/bin/env node
// claude-gate.mjs — cross-platform external review wrapper for Claude models,
// supporting the native Claude Code CLI (`claude`, default when installed) and
// the Antigravity CLI (`agy`) backend.
//
// Native `claude` backend: read-only by construction (`--tools Read,Grep,Glob`,
// no shell, pre-injected diff on stdin, JSON result envelope).
// Antigravity `agy` backend: shared stream-json runner (`../../lib/gate/agy.mjs`)
// with `--mode plan --sandbox` and prompt prohibition (not enforced by tool
// allowlist construction).
//
// Usage:
//   node claude-gate.mjs                      # current branch vs default base
//   node claude-gate.mjs --base master        # vs an explicit base
//   node claude-gate.mjs --commit <sha>       # one commit
//   node claude-gate.mjs --uncommitted        # staged/unstaged/untracked
//   node claude-gate.mjs --design <path>      # review a design doc
//   node claude-gate.mjs --implementer codex  # declare who wrote the change
//   node claude-gate.mjs --backend claude|agy # single-run backend override
//   node claude-gate.mjs --print-args         # resolve and print argv; no model call
//
// Opt out with CLAUDE_REVIEW_GATE=off. Skips cleanly (exit 0) when the active
// CLI is missing, unauthenticated, the model is unavailable, rate-limited, or
// the implementer is Claude. Never silently switches between `claude` and `agy`.

import { spawnSync } from 'node:child_process';
import { closeSync, openSync, writeSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import {
  AGY_READONLY_BOUNDARY, AGY_TOOLS_CLAUSE, buildAgyArgs, runAgyReview,
} from '../../lib/gate/agy.mjs';
import { classifyChildOutcome, describeChildOutcome } from '../../lib/gate/child-outcome.mjs';
import {
  parseExplicitClaudeBackend, resolveClaudeBackend,
} from '../../lib/gate/claude-backend.mjs';
import { workingTreeNotes } from '../../lib/gate/diff-context.mjs';
import { isGateDisabled, isSpawnTimeout, reviewTimeoutMs } from '../../lib/gate/env.mjs';
import { failureDirection, httpFailureCode } from '../../lib/gate/failure.mjs';
import { guardFor } from '../../lib/gate/implementer.mjs';
import { isPinnedModelId, verifyReviewerIdentity } from '../../lib/gate/model-identity.mjs';
import { resolveReviewSelection } from '../../lib/gate/model-select.mjs';
import { buildDesignReviewPrompt, buildReviewPrompt } from '../../lib/gate/prompt.mjs';
import { loadReviewContext } from '../../lib/gate/review-context.mjs';
import { createReceiptProtocol } from '../../lib/gate/review-receipt.mjs';
import { resolveCliBin, spawnViaShell, UNSAFE_SHELL_ARG } from '../../lib/gate/spawn.mjs';
import { collectDiff, parseTarget, readDesign, validateTarget } from '../../lib/gate/target.mjs';
import { gateWorkDir } from '../../lib/gate/workdir.mjs';

const isWin = process.platform === 'win32';
const { receipt, protocol, argv: receiptArgs } = createReceiptProtocol({
  label: 'CLAUDE', slug: 'claude-gate', family: 'claude', argv: process.argv.slice(2),
});
const { emitSkip, emitError, emitVerifiedReview, emitPreview } = protocol;

// ── Stage A: validate explicit flags/targets before any skip can mask typos ──
let explicitBackend;
try {
  explicitBackend = parseExplicitClaudeBackend({ argv: receiptArgs });
} catch (error) {
  emitError(`cannot review — ${error.message}`, 1);
}
const argsAfterBackend = explicitBackend.argv;

let selection;
try {
  selection = resolveReviewSelection({
    family: 'claude',
    backend: explicitBackend.backend || 'claude',
    argv: argsAfterBackend,
  });
} catch (error) {
  emitError(`cannot review — ${error.message}`, 1);
}

// A target that could not be parsed is a caller error, and it must surface even
// when the gate is switched off — placed after that exit, this check would be
// unreachable in exactly the configuration that most needs to say why.
{
  const early = parseTarget(receiptArgs);
  if (early.kind === 'error' || early.kind === 'design') {
    const valid = validateTarget(early);
    if (!valid.ok) emitError(`cannot review — ${valid.reason}`, 1);
  }
}

const reviewContext = loadReviewContext({
  argv: argsAfterBackend, target: parseTarget(argsAfterBackend),
});
if (reviewContext.error) emitError(`cannot review — ${reviewContext.error}`, 1);
receipt.capture({ context: reviewContext });

// ── Stage B: opt-out, independence guard, target, backend, final selection ──
if (isGateDisabled('CLAUDE_REVIEW_GATE')) {
  emitSkip('Claude gate disabled via CLAUDE_REVIEW_GATE.');
}

const userArgs = selection.argv;
const printArgsOnly = userArgs.includes('--print-args');
const printPromptOnly = userArgs.includes('--print-prompt');

const target = parseTarget(userArgs);
const isDesign = target.kind === 'design';

if (isDesign || target.kind === 'error') {
  const valid = validateTarget(target);
  if (!valid.ok) emitError(`cannot review — ${valid.reason}`, 1);
}

// A gate whose model wrote the code under review provides no independence.
const guard = guardFor('claude', userArgs);
if (!guard.run) {
  emitSkip(`independence check — ${guard.reason}`);
}

if (!isDesign) {
  const valid = validateTarget(target);
  if (!valid.ok) emitError(`cannot review — ${valid.reason}`, 1);
}

receipt.capture({ target });

const backendResolution = resolveClaudeBackend({ argv: receiptArgs });
if (backendResolution.status === 'error') {
  emitError(`cannot review — ${backendResolution.error}`, 1);
}
if (backendResolution.status === 'choice_required') {
  emitError(`cannot review — ${backendResolution.message}`, 1);
}

const { backend, source: backendSource, binName, alternativeBackend } = backendResolution;

// Re-run model selection under `agy` when auto-detect / env-bin / machine-pref
// selected `agy` after Stage A validated against the default `claude` backend.
if (backend === 'agy' && explicitBackend.backend !== 'agy') {
  try {
    selection = resolveReviewSelection({
      family: 'claude',
      backend: 'agy',
      argv: argsAfterBackend,
    });
  } catch (error) {
    emitError(`cannot review — ${error.message}`, 1);
  }
}
receipt.capture({ selection });

const { model, effort } = selection;
const timeoutMs = reviewTimeoutMs('claude');

if (backend === 'claude' && !isPinnedModelId(model)) {
  emitError(
    `cannot review — CLAUDE_REVIEW_MODEL "${model}" is an alias, not a pinned model ID. An alias is resolved by the host and can select an older generation with no visible symptom, which this gate cannot allow. Set a full ID, e.g. claude-opus-5-5.`,
    1,
  );
}

// ── Prompt ──────────────────────────────────────────────────────────────────
let prompt;
let changedFiles = [];
let hasChanges = true;
let reviewCwd;

if (isDesign) {
  const doc = readDesign(target);
  if (doc.error) emitError(`cannot review — ${doc.error}`, 1);
  const { text } = doc;
  const intro = backend === 'agy'
    ? `The design document under review is included below. ${AGY_TOOLS_CLAUSE} Read any file you need to check a claim the design makes about the code. ${AGY_READONLY_BOUNDARY}`
    : 'The design document under review is included below. You have Read, Grep and Glob over the working tree and no other tools: read any file you need to check a claim the design makes about the code, and do not claim to have run any command.';
  prompt = buildDesignReviewPrompt({
    scope: target.label,
    context: [
      intro,
      '',
      `## Design document (${target.path})`,
      text,
    ].join('\n'),
  });
} else {
  const { diff, stat, changedFiles: cf, untracked = [], worktreeRoot, error: diffError } = collectDiff(target);
  if (diffError) emitError(`cannot review — ${diffError}`, 1);
  reviewCwd = worktreeRoot;
  changedFiles = cf;
  hasChanges = Boolean(diff.trim() || changedFiles.length);

  const maxCtx = Number.parseInt(process.env.CLAUDE_REVIEW_MAX_CTX_BYTES || '400000', 10) || 400000;
  // Bytes, not String#length: a CJK diff is ~3 UTF-8 bytes per code unit.
  const diffBytes = Buffer.byteLength(diff, 'utf8');
  if (diffBytes > maxCtx) {
    emitError(
      `diff is ${diffBytes} bytes, over the ${maxCtx}-byte budget. A truncated diff cannot be reviewed honestly — the old side of a modification and any deletion would simply be missing. Scope the review (--commit <sha>) or raise CLAUDE_REVIEW_MAX_CTX_BYTES.`,
      1,
    );
  }
  const diffText = diff;

  const intro = backend === 'agy'
    ? `The diff is included below (${target.command}). ${AGY_TOOLS_CLAUSE} The diff and any file list below are authoritative for what changed. ${AGY_READONLY_BOUNDARY}`
    : `The diff is included below (${target.command}). You have Read, Grep and Glob over the working tree and no other tools: read any file you need for context, and do not claim to have run any command.`;

  prompt = buildReviewPrompt({
    scope: target.label,
    context: [
      intro,
      ...workingTreeNotes({ target, untracked }),
      '',
      `## Diff stat\n${stat}`,
      '',
      `## Full diff\n${diffText}`,
    ].filter(Boolean).join('\n'),
  });
}

prompt += `\n${reviewContext.section}`;

// Absolute Windows resolution prevents a checkout executable from shadowing PATH.
const selectedBin = resolveCliBin(binName);
// Changing the review cwd must not change an explicit caller-selected executable.
const bin = reviewCwd && selectedBin && !isAbsolute(selectedBin) && /[\\/]/.test(selectedBin)
  ? resolve(selectedBin) : selectedBin;

const agyInvocation = backend === 'agy' ? buildAgyArgs({ model, timeoutMs }) : null;
const args = backend === 'agy'
  ? agyInvocation.args
  : [
      '-p',
      '--model', model,
      '--effort', effort,
      '--output-format', 'json',
      '--tools', 'Read,Grep,Glob',
      '--setting-sources', '',
      '--safe-mode',
      '--no-session-persistence',
    ];

if (printPromptOnly) {
  emitPreview(`${prompt}\n`);
  process.exit(0);
}

if (printArgsOnly) {
  emitPreview(`${JSON.stringify({
    backend,
    backendSource,
    bin,
    reviewCwd,
    model,
    effort,
    selectionSources: selection.sources,
    kind: target.kind,
    base: target.base ?? null,
    commit: target.commit ?? null,
    label: target.label,
    command: target.command ?? null,
    hasChanges,
    changedFiles,
    promptBytes: backend === 'agy' ? Buffer.byteLength(prompt, 'utf8') : prompt.length,
    promptOnStdin: true,
    reviewPhase: reviewContext.phase,
    reviewContextDigest: reviewContext.digest,
    timeoutMs,
    args,
  }, null, 2)}\n`);
  process.exit(0);
}

if (!hasChanges) {
  emitSkip(`No changes found for ${target.label}.`);
}

const altBackendNote = alternativeBackend
  ? `${alternativeBackend === 'agy' ? 'Antigravity CLI (agy)' : 'Claude Code CLI (claude)'} is also installed on this machine; this gate does not switch billing channels automatically. Pass --backend ${alternativeBackend} for a single run or update the machine default if you want to use it.`
  : '';
const withAlt = (message) => (altBackendNote ? `${message} ${altBackendNote}` : message);

// ── Dispatch: Antigravity CLI (`agy`) backend ───────────────────────────────
const notInstalledAgy = 'Antigravity CLI (agy) not found — install `agy` and put it on PATH, or set CLAUDE_AGY_BIN to its path; set CLAUDE_REVIEW_GATE=off to disable this gate.';
if (backend === 'agy') {
  if (backendResolution.unavailable) emitSkip(withAlt(notInstalledAgy));
  runAgyReview({
    bin,
    args,
    prompt,
    reviewCwd,
    changedFiles,
    model,
    displayName: 'Claude',
    logTag: 'claude-gate',
    workDirPrefix: 'claude-gate-',
    isDesign,
    timeoutMs,
    printTimeoutSeconds: agyInvocation.printTimeoutSeconds,
    notInstalledMessage: notInstalledAgy,
    disableEnvVar: 'CLAUDE_REVIEW_GATE',
    timeoutEnvVar: 'CLAUDE_REVIEW_TIMEOUT_MS',
    modelPatternHint: 'claude-*',
    modelEnvHint: 'CLAUDE_REVIEW_MODEL/CLAUDE_REVIEW_EFFORT',
    altBackendNote,
    receipt,
    emitSkip,
    emitError,
    emitVerifiedReview,
  });
}

// ── Dispatch: native Claude Code CLI (`claude`) backend ─────────────────────
const notInstalledClaude = backendResolution.neitherInstalled
  ? 'Claude CLI not installed (see https://claude.com/claude-code) and Antigravity CLI (agy) not found on PATH, or set CLAUDE_REVIEW_GATE=off to disable this gate.'
  : withAlt('Claude CLI not installed (see https://claude.com/claude-code), or set CLAUDE_REVIEW_GATE=off to disable this gate.');

if (backendResolution.unavailable || bin === null) {
  emitSkip(backendResolution.unavailable ? notInstalledClaude : withAlt('Claude CLI not found in an absolute PATH directory.'));
}

const workDir = gateWorkDir('claude-gate-');
if (workDir.error) emitError(workDir.error, 1);
const work = workDir.path;
const logFile = join(work, 'claude.log');

process.stderr.write(`[claude-gate] ${bin} -p --model ${model} --effort ${effort} (${changedFiles.length} files, ${prompt.length}B prompt via stdin)\n`);
process.stderr.write(`[claude-gate] transcript -> ${logFile}\n`);

// Drop a flag whose value is the empty string before Windows shell fallback.
function dropEmptyValued(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] === '' ? [...argv.slice(0, i), ...argv.slice(i + 2)] : argv;
}

// POSIX resolves relative and empty PATH entries after chdir; retain the caller's
// executable search identity when repository-wide review changes that directory.
const reviewEnv = reviewCwd && !isWin && process.env.PATH !== undefined
  ? { ...process.env, PATH: process.env.PATH.split(':').map((entry) => resolve(entry || '.')).join(':') }
  : process.env;

const spawnOpts = {
  cwd: reviewCwd,
  env: reviewEnv,
  input: prompt,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
  timeout: timeoutMs,
  killSignal: 'SIGKILL',
};

let res = spawnSync(bin, args, spawnOpts);

// Windows npm installs a `claude.cmd` shim, which cannot be launched without a
// shell (EINVAL). Retry there, minus the flag that cannot survive a shell.
if (isWin && res.error && res.error.code === 'EINVAL') {
  process.stderr.write('[claude-gate] script shim detected; retrying via shell without --setting-sources (the read-only boundary is --tools and is unaffected)\n');
  res = spawnViaShell(bin, dropEmptyValued(args, '--setting-sources'), spawnOpts);
}

receipt.capture({ execution: { exitCode: res.status ?? null, signal: res.signal ?? null, completion: null } });

const out = res.stdout || '';
const errOut = res.stderr || '';
try {
  const fd = openSync(logFile, 'w');
  writeSync(fd, `${out}\n----- stderr -----\n${errOut}`);
  closeSync(fd);
} catch {
  // The transcript is a convenience; losing it must not fail the review.
}

if (isSpawnTimeout(res)) {
  emitError(
    `Claude review timed out after ${Math.round(timeoutMs / 1000)}s with no verdict. `
    + 'Raise CLAUDE_REVIEW_TIMEOUT_MS or AFK_REVIEW_TIMEOUT_MS, or narrow the target. '
    + 'Local transcript retained.',
    1,
  );
}

if (res.error && res.error.code === UNSAFE_SHELL_ARG) {
  emitError(
    'cannot review this target: an argument cannot be represented safely by the required '
    + 'shell. Rename the ref or path, or install the CLI as a native binary.',
    1,
  );
}

if (res.error && res.error.code === 'ENOENT') emitSkip(notInstalledClaude);
if (!out.trim() && /is not recognized as|command not found|no such file/i.test(errOut)) emitSkip(notInstalledClaude);

const childOutcome = classifyChildOutcome(res);
if (childOutcome && childOutcome.kind !== 'nonzero') {
  emitError(`${describeChildOutcome('Claude', childOutcome)}; no review was accepted.`, 1);
}

// `claude -p --output-format json` exits 0 on an API error and reports it in
// the envelope, so the envelope status decides rather than the exit code alone.
let envelope;
try {
  envelope = JSON.parse(out);
} catch {
  if (childOutcome?.kind === 'nonzero') {
    emitError(`${describeChildOutcome('Claude', childOutcome)}; no review was accepted.`, 1);
  }
  emitError(`Claude produced no parseable result (exit ${res.status}). Transcript: ${logFile}`, res.status || 1);
}

const isErrorEnvelope = envelope?.is_error === true;
if (childOutcome?.kind === 'nonzero' && !isErrorEnvelope) {
  emitError(`${describeChildOutcome('Claude', childOutcome)}; no review was accepted.`, 1);
}
if (typeof envelope?.is_error !== 'boolean') {
  emitError('Claude result envelope has no Boolean is_error status; no review was accepted.', 1);
}

if (isErrorEnvelope) {
  const status = envelope.api_error_status;
  const detail = String(envelope.result || '').slice(0, 300);
  const code = status ? httpFailureCode(status) : 'http_error';
  if (failureDirection(code) === 'skip') {
    if (code === 'auth') {
      emitSkip(withAlt(`Claude not authenticated (HTTP ${status}) — log in with the Claude Code CLI, or set CLAUDE_REVIEW_GATE=off.${childOutcome ? '' : ` ${detail}`}`));
    }
    if (code === 'model_unavailable') {
      const configured = childOutcome ? 'Configured Claude model' : `Configured model "${model}"`;
      emitSkip(withAlt(`${configured} is unavailable (HTTP 404) — set CLAUDE_REVIEW_MODEL to a model this account can use.${childOutcome ? '' : ` ${detail}`}`));
    }
    if (code === 'rate_limit') {
      emitSkip(withAlt(`Claude is rate-limited or out of quota (HTTP 429) — this gate cannot run right now; the next gate in priority should take its place.${childOutcome ? '' : ` ${detail}`}`));
    }
    emitSkip(withAlt(`Claude is unavailable (HTTP ${status}).${childOutcome ? '' : ` ${detail}`}`));
  }
  if (childOutcome?.kind === 'nonzero') {
    emitError(`${describeChildOutcome('Claude', childOutcome)}; no review was accepted.`, 1);
  }
  emitError(`Claude review failed${status ? ` (HTTP ${status})` : ''}: ${detail} Transcript: ${logFile}`, res.status || 1);
}

const identity = verifyReviewerIdentity(envelope?.modelUsage, model);
receipt.capture({
  model: {
    observed: identity.observed ?? null,
    verification: identity.ok ? 'verified' : identity.reason === 'mismatch' ? 'mismatch' : 'unavailable',
    reason: identity.ok ? null : identity.reason,
  },
});
if (!identity.ok) {
  const detail = identity.reason === 'mismatch'
    ? `the result envelope reports ${identity.observed.map((m) => `"${m}"`).join(', ')} instead`
    : 'the result envelope carries no modelUsage, so which model answered cannot be established — update the Claude Code CLI to one that reports it';
  emitError(
    `reviewer identity unverified — requested "${model}" but ${detail}. This review is not a clean round; it is discarded rather than attributed to a model that may not have run. Transcript: ${logFile}`,
    res.status || 1,
  );
}

const denials = Array.isArray(envelope?.permission_denials) ? envelope.permission_denials : [];
if (denials.length) {
  process.stderr.write(`[claude-gate] reviewer was denied ${denials.length} tool call(s); see ${logFile}\n`);
}

emitVerifiedReview(String(envelope?.result || ''), {
  requireVerdict: true,
  mode: target.kind === 'design' ? 'design' : 'diff',
  emptyMessage: `Claude returned an empty review (exit ${res.status}). Transcript: ${logFile}`,
  missingVerdictMessage: `Claude answered without the mandated verdict line; the review is discarded rather than presented as a verdict. Transcript: ${logFile}`,
  exitCode: res.status || 1,
});
process.exit(0);
