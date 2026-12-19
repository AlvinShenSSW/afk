// agy.mjs — shared Antigravity CLI (`agy`) review runner for CLI-backed gates.
//
// Used by afk-gemini-review and afk-claude-review (`agy` backend) so stream-json
// transport, init.model verification, delegation rejection, and skip/error
// classification stay defined once.

import { closeSync, openSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyChildOutcome, describeChildOutcome } from './child-outcome.mjs';
import { isSpawnTimeout } from './env.mjs';
import { spawnCli, UNSAFE_SHELL_ARG } from './spawn.mjs';
import { gateWorkDir } from './workdir.mjs';

// Headless plan mode asks (and aborts the turn) when a tool hits an `ask`
// rule, and user settings may allow commands or writes. Explicit session
// deny rules (`Deny > Ask > Allow`) keep the review read-only and turn any
// stray shell/write/network/MCP call into a recoverable tool error.
export const AGY_READONLY_SETTINGS_PATH = fileURLToPath(new URL('./agy-readonly-settings.json', import.meta.url));
export const AGY_TOOLS_CLAUSE = 'You may ONLY call read_file (or view_file) with explicit file paths in the working tree. Do NOT call run_command, write/edit, web/browser, MCP, or search/listing tools — shell, write, network, and MCP actions are denied by session policy and will fail with permission errors.';
export const AGY_READONLY_BOUNDARY = 'Do NOT modify, create, stage, commit or delete any file, do not start subagents or swarms, and do not create plans or artifacts: answer with the review itself as your final message.';

// The step types a clean agy review produces. Delegation surfaces as `subagent`;
// anything unobserved fails visible rather than passing as the session model.
const ALLOWED_STEPS = new Set(['user_input', 'agent_response', 'tool']);
const DELEGATING_TOOL = /agent|swarm|team/i;
const SPAWN_BACKSTOP_MS = 60 * 1000;

export function buildAgyArgs({ model, timeoutMs }) {
  // Rounded UP with a 1 s floor: agy reads `0s` as "no bound at all".
  const printTimeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  return {
    printTimeoutSeconds,
    args: [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', model,
      '--settings', AGY_READONLY_SETTINGS_PATH,
      '--mode', 'plan',
      '--sandbox',
      '--print-timeout', `${printTimeoutSeconds}s`,
    ],
  };
}

export function runAgyReview({
  bin,
  args,
  prompt,
  reviewCwd,
  changedFiles = [],
  model,
  displayName,
  logTag,
  workDirPrefix,
  isDesign,
  timeoutMs,
  printTimeoutSeconds,
  notInstalledMessage,
  disableEnvVar,
  timeoutEnvVar,
  modelPatternHint,
  modelEnvHint,
  altBackendNote = '',
  receipt,
  emitSkip,
  emitError,
  emitVerifiedReview,
  env = process.env,
}) {
  const withAlt = (message) => (altBackendNote ? `${message} ${altBackendNote}` : message);

  if (bin === null) emitSkip(withAlt(notInstalledMessage));

  const workDir = gateWorkDir(workDirPrefix);
  if (workDir.error) emitError(workDir.error, 1);
  const logFile = join(workDir.path, 'agy.log');

  process.stderr.write(`[${logTag}] ${bin} --model ${model} --mode plan --sandbox (${changedFiles.length} files, ${Buffer.byteLength(prompt, 'utf8')}B prompt via stdin)\n`);
  process.stderr.write(`[${logTag}] transcript -> ${logFile}\n`);

  // POSIX resolves relative and empty PATH entries after chdir; keep the caller's
  // executable search identity when the review runs from the worktree root.
  const reviewEnv = reviewCwd && process.platform !== 'win32' && env.PATH !== undefined
    ? { ...env, PATH: env.PATH.split(':').map((entry) => resolve(entry || '.')).join(':') }
    : env;

  const res = spawnCli(bin, args, {
    cwd: reviewCwd,
    env: reviewEnv,
    input: `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs + SPAWN_BACKSTOP_MS,
    killSignal: 'SIGKILL',
  });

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

  const timedOut = () => emitError(
    `${displayName} review timed out after ${printTimeoutSeconds}s with no verdict. Raise ${timeoutEnvVar} or AFK_REVIEW_TIMEOUT_MS, or narrow the target. Transcript: ${logFile}`,
    1,
  );

  // (0) A missing executable is unavailability; an argument no shell can carry
  // is operator input to fix, never a reason to hand the review elsewhere.
  if (res.error && res.error.code === UNSAFE_SHELL_ARG) {
    emitError('cannot review this target: an argument cannot be represented safely by the required shell. Rename the ref or path, or install agy as a native binary.', 1);
  }
  if (res.error && res.error.code === 'ENOENT') emitSkip(withAlt(notInstalledMessage));
  if (!out.trim() && /is not recognized as|command not found|no such file/i.test(errOut)) emitSkip(withAlt(notInstalledMessage));

  // (a) The process did not end on its own terms. EPIPE is the one exception: agy
  // exited before reading a large prompt, and only its own result may say why.
  if (isSpawnTimeout(res)) timedOut();
  const epipe = res.error?.code === 'EPIPE';
  const outcome = classifyChildOutcome(res);
  if (outcome && !epipe && outcome.kind !== 'nonzero') {
    emitError(`${describeChildOutcome('agy', outcome)}; no review was accepted. Transcript: ${logFile}`, 1);
  }

  const events = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event === 'object') events.push(event);
    } catch {
      // A non-JSON line carries no result; the result event alone decides.
    }
  }
  const init = events.find((event) => event.event === 'init')?.init;
  const result = events.filter((event) => event.event === 'result').pop()?.result;

  // (b) agy's own report of unavailability, read before the exit code (sign-in
  // and unknown-model failures exit 1 with a result).
  if (result && typeof result === 'object' && result.status !== 'SUCCESS') {
    const detail = String(result.error || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (/authenticat|not signed in|sign in|log in/i.test(detail)) {
      emitSkip(withAlt(`agy is not signed in — run \`agy\` once to sign in, or set ${disableEnvVar}=off. ${detail}`));
    }
    if (/not recognized as a known model|model .*not (?:available|found|supported)/i.test(detail)) {
      emitSkip(withAlt(`Configured model "${model}" is not offered to this agy account — run \`agy models\` and select a listed ${modelPatternHint} model and effort tier (--model/--effort, or ${modelEnvHint}). ${detail}`));
    }
    if (/\b429\b|rate.?limit|quota|resource.?exhausted/i.test(detail)) {
      emitSkip(withAlt(`${displayName} is rate-limited or out of quota — this gate cannot run right now; the next gate in priority should take its place. ${detail}`));
    }
  }

  // (c) Anything short of a complete, successful turn is an error.
  if (epipe) {
    emitError(`agy exited before reading the review prompt; no review was accepted. Transcript: ${logFile}`, 1);
  }
  if (result?.finished_reason === 'print_timeout' || res.status === 3) timedOut();
  if (!result || typeof result !== 'object') {
    const why = outcome ? describeChildOutcome('agy', outcome) : 'agy ended';
    emitError(`${why} without a result event; no review was accepted. Transcript: ${logFile}`, 1);
  }
  if (result.status !== 'SUCCESS') {
    emitError(`${displayName} review failed (status ${JSON.stringify(result.status ?? null)}): ${String(result.error || '').slice(0, 300)} Transcript: ${logFile}`, 1);
  }
  if (result.finished_reason) {
    emitError(`${displayName} ended the turn early (finished_reason ${JSON.stringify(String(result.finished_reason))}); the verdict was discarded. Transcript: ${logFile}`, 1);
  }
  if (outcome) {
    emitError(`${describeChildOutcome('agy', outcome)} after a successful result; no review was accepted. Transcript: ${logFile}`, 1);
  }

  // argv states what was requested; the init event states what answered.
  const observed = typeof init?.model === 'string' && init.model.trim() ? init.model.trim() : null;
  const verified = observed !== null && observed.toLowerCase() === model.toLowerCase();
  receipt.capture({
    model: {
      observed: observed === null ? null : [observed],
      verification: verified ? 'verified' : observed ? 'mismatch' : 'unavailable',
      reason: verified ? null : 'session model is not verified',
    },
  });
  if (!verified) {
    const detail = observed
      ? `the init event reports "${observed}" instead`
      : 'the stream carries no init event naming the session model';
    emitError(`reviewer identity unverified — requested "${model}" but ${detail}. This review is discarded rather than attributed to a model that may not have run. Transcript: ${logFile}`, 1);
  }

  for (const event of events) {
    if (event.event !== 'step_update') continue;
    const step = event.step_update || {};
    if (!ALLOWED_STEPS.has(step.step_type) || (step.step_type === 'tool' && DELEGATING_TOOL.test(String(step.tool_name || '')))) {
      emitError(`the reviewer delegated work (step ${JSON.stringify(step.step_type ?? null)}${step.tool_name ? `, tool ${JSON.stringify(String(step.tool_name))}` : ''}); a delegated worker's model is not verified, so the review is discarded. Transcript: ${logFile}`, 1);
    }
  }

  emitVerifiedReview(String(result.response || ''), {
    requireVerdict: true,
    mode: isDesign ? 'design' : 'diff',
    emptyMessage: `${displayName} returned an empty review (a tool it needed may have been denied in headless mode). Transcript: ${logFile}`,
    missingVerdictMessage: `${displayName} answered without the mandated verdict line; the review is discarded rather than presented as a verdict. Transcript: ${logFile}`,
    exitCode: 1,
  });
  process.exit(0);
}
