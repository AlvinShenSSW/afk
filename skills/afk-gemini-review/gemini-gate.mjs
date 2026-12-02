#!/usr/bin/env node
// gemini-gate.mjs — external review through the Antigravity CLI (`agy`).
//
// Runs a structural review of a branch/commit/uncommitted diff (or a design
// document) with a Gemini model through the operator's signed-in `agy`, and
// prints ONLY the final review between markers (transcript -> log file).
//
// Shared agy transport, identity verification, delegation refusal, and skip/
// error classification live in ../../lib/gate/agy.mjs.
//
// Usage:
//   node gemini-gate.mjs                      # current branch vs default base
//   node gemini-gate.mjs --base main          # vs an explicit base
//   node gemini-gate.mjs --commit <sha>       # one commit
//   node gemini-gate.mjs --uncommitted        # staged/unstaged/untracked
//   node gemini-gate.mjs --design <path>      # review a design doc
//   node gemini-gate.mjs --implementer claude # declare who wrote the change
//   node gemini-gate.mjs --model carbon --effort high  # neon | carbon | hydrogen, or a gemini-* ID
//   node gemini-gate.mjs --print-args         # resolve and print argv; no model call
//
// Opt out with GEMINI_REVIEW_GATE=off. Skips cleanly (exit 0) when agy is
// missing or signed out, the model is not offered, the account is rate
// limited, or the implementer is Gemini.

import { isAbsolute, resolve } from 'node:path';

import {
  AGY_READONLY_BOUNDARY, AGY_TOOLS_CLAUSE, buildAgyArgs, runAgyReview,
} from '../../lib/gate/agy.mjs';
import { workingTreeNotes } from '../../lib/gate/diff-context.mjs';
import { isGateDisabled, positiveIntEnv, reviewTimeoutMs } from '../../lib/gate/env.mjs';
import { guardFor } from '../../lib/gate/implementer.mjs';
import { resolveReviewSelection } from '../../lib/gate/model-select.mjs';
import { buildDesignReviewPrompt, buildReviewPrompt } from '../../lib/gate/prompt.mjs';
import { createReceiptProtocol } from '../../lib/gate/review-receipt.mjs';
import { loadReviewContext } from '../../lib/gate/review-context.mjs';
import { resolveCliBin } from '../../lib/gate/spawn.mjs';
import { collectDiff, parseTarget, readDesign, validateTarget } from '../../lib/gate/target.mjs';

const NOT_INSTALLED = 'Antigravity CLI (agy) not found — run `~/.gemini/bin/agy install` to put it on PATH, or set GEMINI_GATE_BIN to its path; set GEMINI_REVIEW_GATE=off to disable this gate.';

const { receipt, protocol, argv: receiptArgs } = createReceiptProtocol({
  label: 'GEMINI', slug: 'gemini-gate', family: 'gemini', argv: process.argv.slice(2),
});
const { emitSkip, emitError, emitVerifiedReview, emitPreview } = protocol;

let selection;
try {
  selection = resolveReviewSelection({ family: 'gemini', argv: receiptArgs });
} catch (error) {
  emitError(`cannot review — ${error.message}`, 1);
}
const { model, effort } = selection;
receipt.capture({ selection });

// A target that could not be parsed, or a design target naming a missing
// document, is a caller error that must surface even when the gate is off.
{
  const early = parseTarget(receiptArgs);
  if (early.kind === 'error' || early.kind === 'design') {
    const valid = validateTarget(early);
    if (!valid.ok) emitError(`cannot review — ${valid.reason}`, 1);
  }
}

const reviewContext = loadReviewContext({ argv: receiptArgs, target: parseTarget(receiptArgs) });
if (reviewContext.error) emitError(`cannot review — ${reviewContext.error}`, 1);
receipt.capture({ context: reviewContext });

if (isGateDisabled('GEMINI_REVIEW_GATE')) {
  emitSkip('Gemini gate disabled via GEMINI_REVIEW_GATE.');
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

const guard = guardFor('gemini', userArgs);
if (!guard.run) {
  emitSkip(`independence check — ${guard.reason}`);
}

if (!isDesign) {
  const valid = validateTarget(target);
  if (!valid.ok) emitError(`cannot review — ${valid.reason}`, 1);
}

receipt.capture({ target });

let prompt;
let changedFiles = [];
let hasChanges = true;
let reviewCwd;

if (isDesign) {
  const doc = readDesign(target);
  if (doc.error) emitError(`cannot review — ${doc.error}`, 1);
  prompt = buildDesignReviewPrompt({
    scope: target.label,
    context: [
      `The design document under review is included below. ${AGY_TOOLS_CLAUSE} Read any file you need to check a claim the design makes about the code. ${AGY_READONLY_BOUNDARY}`,
      '',
      `## Design document (${target.path})`,
      doc.text,
    ].join('\n'),
  });
} else {
  const { diff, stat, changedFiles: cf, untracked = [], worktreeRoot, error: diffError } = collectDiff(target);
  if (diffError) emitError(`cannot review — ${diffError}`, 1);
  reviewCwd = worktreeRoot;
  changedFiles = cf;
  hasChanges = Boolean(diff.trim() || changedFiles.length);

  // Bytes, not String#length: a CJK diff is ~3 bytes per UTF-16 unit. A
  // truncated diff would let part of a change be approved unseen.
  const maxCtx = positiveIntEnv('GEMINI_REVIEW_MAX_CTX_BYTES', 400000);
  const diffBytes = Buffer.byteLength(diff, 'utf8');
  if (diffBytes > maxCtx) {
    emitError(
      `diff is ${diffBytes} bytes, over the ${maxCtx}-byte budget. A truncated diff cannot be reviewed honestly — the old side of a modification and any deletion would simply be missing. Scope the review (--commit <sha>) or raise GEMINI_REVIEW_MAX_CTX_BYTES.`,
      1,
    );
  }
  prompt = buildReviewPrompt({
    scope: target.label,
    context: [
      `The diff is included below (${target.command}). ${AGY_TOOLS_CLAUSE} The diff and any file list below are authoritative for what changed. ${AGY_READONLY_BOUNDARY}`,
      ...workingTreeNotes({ target, untracked }),
      '',
      `## Diff stat\n${stat}`,
      '',
      `## Full diff\n${diff}`,
    ].filter(Boolean).join('\n'),
  });
}

prompt += `\n${reviewContext.section}`;

const timeoutMs = reviewTimeoutMs('gemini');
const { printTimeoutSeconds, args } = buildAgyArgs({ model, timeoutMs });

const selectedBin = resolveCliBin((process.env.GEMINI_GATE_BIN || '').trim() || 'agy');
// Changing the review cwd must not change an explicit caller-selected executable.
const bin = reviewCwd && selectedBin && !isAbsolute(selectedBin) && /[\\/]/.test(selectedBin)
  ? resolve(selectedBin) : selectedBin;

if (printPromptOnly) {
  emitPreview(`${prompt}\n`);
  process.exit(0);
}

if (printArgsOnly) {
  emitPreview(`${JSON.stringify({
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
    promptBytes: Buffer.byteLength(prompt, 'utf8'),
    promptOnStdin: true,
    reviewPhase: reviewContext.phase,
    reviewContextDigest: reviewContext.digest,
    timeoutMs,
    args,
  }, null, 2)}\n`);
  process.exit(0);
}

if (!hasChanges) emitSkip(`No changes found for ${target.label}.`);

runAgyReview({
  bin,
  args,
  prompt,
  reviewCwd,
  changedFiles,
  model,
  displayName: 'Gemini',
  logTag: 'gemini-gate',
  workDirPrefix: 'gemini-gate-',
  isDesign,
  timeoutMs,
  printTimeoutSeconds,
  notInstalledMessage: NOT_INSTALLED,
  disableEnvVar: 'GEMINI_REVIEW_GATE',
  timeoutEnvVar: 'GEMINI_REVIEW_TIMEOUT_MS',
  modelPatternHint: 'gemini-*',
  modelEnvHint: 'GEMINI_REVIEW_MODEL/GEMINI_REVIEW_EFFORT',
  receipt,
  emitSkip,
  emitError,
  emitVerifiedReview,
});
