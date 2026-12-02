import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseRoleQualifiers, resolveReviewSelection } from './model-select.mjs';

const select = (family, argv = [], env = {}) => resolveReviewSelection({ family, argv, env });

test('selection resolves fields independently and preserves current defaults', () => {
  assert.equal(select('codex').model, 'gpt-6.1-sol');
  assert.equal(select('claude').model, 'claude-opus-5-5');
  for (const family of ['codex', 'claude']) assert.equal(select(family).effort, 'high');
  const r = select('codex', ['--model', 'astra'], { CODEX_REVIEW_REASONING: 'medium' });
  assert.equal(r.model, 'gpt-6-astra');
  assert.equal(r.effort, 'medium');
  assert.deepEqual(r.sources, { model: 'flag', effort: 'env' });
});

test('explicit aliases expand while environment aliases remain refused', () => {
  for (const [family, alias, model] of [
    ['codex', 'terra', 'gpt-5.6-terra'], ['codex', 'sol', 'gpt-6.1-sol'],
    ['codex', 'astra', 'gpt-6-astra'], ['claude', 'fable', 'claude-fable-5'],
    ['claude', 'opus', 'claude-opus-5-5'], ['claude', 'sonnet', 'claude-sonnet-5'],
    ['claude', 'haiku', 'claude-haiku-4-5-20251001'],
  ]) assert.equal(select(family, [`--model=${alias}`]).model, model);
  assert.throws(() => select('claude', [], { CLAUDE_REVIEW_MODEL: 'opus' }), /pinned model ID/);
  assert.equal(select('claude', ['--model=fable'], { CLAUDE_REVIEW_MODEL: 'bad' }).model, 'claude-fable-5');
});

test('selection flags are removed without consuming targets or unrelated options', () => {
  const r = select('codex', ['--base', 'main', '--model=astra', '--effort', 'max', '--print-args']);
  assert.deepEqual(r.argv, ['--base', 'main', '--print-args']);
  assert.equal(r.effort, 'max');
});

test('malformed, duplicated, and unknown explicit selections are errors', () => {
  for (const args of [
    ['--model'], ['--model='], ['--model', '--base', 'main'],
    ['--model=sol', '--model', 'astra'], ['--effort=high', '--effort=max'],
    ['--model=asrta'], ['--model=claude-opus-5'], ['--effort=extreme'],
    ['--model=astra', '--effort=minimal'], ['--effort=ultra'],
  ]) assert.throws(() => select('codex', args), /model|effort/);
  assert.equal(select('codex', ['--model=gpt-5.1', '--effort=minimal']).effort, 'minimal');
});

test('raw Codex config overrides preserve last-wins behavior and honest diagnostics', () => {
  const r = select('codex', ['--model=sol', '--effort=high', '-c', 'model="gpt-6-astra"', '-c', 'model_reasoning_effort="max"']);
  assert.equal(r.model, 'gpt-6-astra');
  assert.equal(r.effort, 'max');
  assert.deepEqual(r.sources, { model: 'config-flag', effort: 'config-flag' });
  assert.throws(() => select('codex', ['-c', 'model_reasoning_effort="wrong"']), /effort/);
});

test('Codex inheritance remains opt-in for every existing spelling', () => {
  for (const value of ['inherit', 'default', 'config', '', '  ', 'INHERIT']) {
    assert.equal(select('codex', [], { CODEX_REVIEW_MODEL: value }).model, null);
  }
  assert.equal(select('codex', ['--model=inherit']).model, null);
});

test('handoff qualifiers consume known adjacent tokens in either order', () => {
  for (const tokens of [['astra', 'high', 'fix', 'parser'], ['high', 'astra', 'fix', 'parser']]) {
    const r = parseRoleQualifiers('codex', tokens);
    assert.deepEqual(r.argv, ['--model', 'gpt-6-astra', '--effort', 'high']);
    assert.deepEqual(r.remaining, ['fix', 'parser']);
  }
  assert.deepEqual(parseRoleQualifiers('codex', ['fix', 'the', 'parser']).argv, []);
  assert.deepEqual(parseRoleQualifiers('codex', ['high', '-kimi']).remaining, ['-kimi']);
  assert.throws(() => parseRoleQualifiers('codex', ['sol', 'astra']), /model/);
  assert.throws(() => parseRoleQualifiers('codex', ['high', 'max']), /effort/);
});

test('the driver CLI returns executable helper flags and preserves following prose', () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./model-select.mjs', import.meta.url)),
    '--family', 'codex', '--qualifiers', 'astra', 'high', 'fix', 'parser'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(r.stdout);
  assert.deepEqual(result.argv, ['--model', 'gpt-6-astra', '--effort', 'high']);
  assert.deepEqual(result.remaining, ['fix', 'parser']);
});

test('Gemini composes the wire ID from a base model and an effort tier', () => {
  const g = (argv = [], env = {}) => select('gemini', argv, env);
  assert.deepEqual([g().model, g().effort], ['gemini-4-neon-high', 'high']);
  assert.deepEqual(g().sources, { model: 'default', effort: 'default' });
  for (const [alias, base] of [['neon', 'gemini-4-neon'], ['carbon', 'gemini-4-carbon'], ['hydrogen', 'gemini-4-hydrogen']]) {
    assert.equal(g([`--model=${alias}`]).model, `${base}-high`);
    assert.equal(g(['--model', alias, '--effort', 'low']).model, `${base}-low`);
    assert.equal(g(['--model', alias], { GEMINI_REVIEW_EFFORT: 'medium' }).model, `${base}-medium`);
  }
  assert.equal(g(['--effort=xhigh']).model, 'gemini-4-neon-xhigh');
  assert.equal(g([], { GEMINI_REVIEW_MODEL: 'gemini-4-carbon' }).model, 'gemini-4-carbon-high');
  assert.equal(g(['--model', 'gemini-4-carbon-medium']).effort, 'medium');
  const r = g(['--model=carbon', '--effort=max', '--base', 'main']);
  assert.deepEqual([r.model, r.effort, r.configModel, r.configEffort], ['gemini-4-carbon-max', 'max', 'gemini-4-carbon-max', 'max']);
  assert.deepEqual(r.argv, ['--base', 'main']);
});

test('a Gemini effort suffix counts as an effort from the model\'s own source', () => {
  const g = (argv = [], env = {}) => select('gemini', argv, env);
  const full = g([], { GEMINI_REVIEW_MODEL: 'gemini-4-neon-xhigh' });
  assert.deepEqual([full.model, full.effort], ['gemini-4-neon-xhigh', 'xhigh']);
  assert.deepEqual(full.sources, { model: 'env', effort: 'env' });
  // The more specific source wins in either direction.
  assert.equal(g(['--effort', 'low'], { GEMINI_REVIEW_MODEL: 'gemini-4-neon-xhigh' }).model, 'gemini-4-neon-low');
  assert.equal(g(['--model', 'gemini-4-carbon-low'], { GEMINI_REVIEW_EFFORT: 'high' }).model, 'gemini-4-carbon-low');
  // One source saying two things is refused; saying the same thing twice is not.
  assert.throws(() => g(['--model', 'gemini-4-neon-high', '--effort', 'low']), /conflicts with effort low/);
  assert.throws(() => g([], { GEMINI_REVIEW_MODEL: 'gemini-4-neon-high', GEMINI_REVIEW_EFFORT: 'low' }), /conflicts with effort low/);
  assert.equal(g(['--model', 'gemini-4-neon-high', '--effort', 'high']).model, 'gemini-4-neon-high');
});

test('Gemini refuses other families, unversioned and Orchestrator IDs, and environment aliases', () => {
  for (const bad of ['claude-opus-5-5-high', 'gpt-oss-120b-medium', 'gemini-neon', 'gemini-4 neon',
    'models/gemini-4-neon-high', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator']) {
    assert.throws(() => select('gemini', [], { GEMINI_REVIEW_MODEL: bad }), /pinned model ID.*Orchestrator/, bad);
  }
  assert.throws(() => select('gemini', [], { GEMINI_REVIEW_MODEL: 'neon' }), /pinned model ID/);
  assert.throws(() => select('gemini', ['--effort=minimal']), /effort must be one of/);
});

test('Gemini handoff qualifiers return helper flags that resolve to the wire ID', () => {
  for (const tokens of [['carbon', 'high', 'fix', 'parser'], ['high', 'carbon', 'fix', 'parser']]) {
    const r = parseRoleQualifiers('gemini', tokens);
    assert.deepEqual(r.argv, ['--model', 'gemini-4-carbon', '--effort', 'high']);
    assert.deepEqual(r.remaining, ['fix', 'parser']);
    assert.equal(select('gemini', r.argv).model, 'gemini-4-carbon-high');
  }
  assert.deepEqual(parseRoleQualifiers('gemini', ['gemini-4-neon-xhigh', '-kimi']).argv, ['--model', 'gemini-4-neon-xhigh']);
  assert.deepEqual(parseRoleQualifiers('gemini', ['opus', 'high']).argv, []);
  assert.throws(() => parseRoleQualifiers('gemini', ['neon', 'carbon']), /model/);
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./model-select.mjs', import.meta.url)),
    '--family', 'gemini', '--qualifiers', 'neon', 'xhigh', 'review', 'it'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  const out = JSON.parse(cli.stdout);
  assert.deepEqual([out.model, out.effort, out.remaining], ['gemini-4-neon-xhigh', 'xhigh', ['review', 'it']]);
  assert.deepEqual(out.argv, ['--model', 'gemini-4-neon', '--effort', 'xhigh']);
});

test('Claude on agy composes the wire ID, uses agy-aligned aliases, and refuses non-Claude models', () => {
  const c = (argv = [], env = {}) => resolveReviewSelection({ family: 'claude', backend: 'agy', argv, env });
  assert.deepEqual([c().model, c().effort], ['claude-opus-5-5-high', 'high']);
  assert.deepEqual(c().sources, { model: 'default', effort: 'default' });
  assert.equal(c(['--model', 'opus', '--effort', 'low']).model, 'claude-opus-5-5-low');
  assert.equal(c(['--model', 'sonnet']).model, 'claude-sonnet-5-5-high');
  assert.equal(c([], { CLAUDE_REVIEW_MODEL: 'claude-opus-5-5-medium' }).model, 'claude-opus-5-5-medium');
  assert.equal(c(['--effort', 'low'], { CLAUDE_REVIEW_MODEL: 'claude-opus-5-5-high' }).model, 'claude-opus-5-5-low');
  assert.throws(() => c(['--model', 'claude-opus-5-5-high', '--effort', 'low']), /conflicts with effort low/);
  for (const bad of ['gemini-4-neon-high', 'gpt-6.1-sol', 'gemini-pro-orchestrator', 'opus']) {
    assert.throws(() => c([], { CLAUDE_REVIEW_MODEL: bad }), /pinned model ID.*claude-\*/, bad);
  }
  assert.throws(() => resolveReviewSelection({ family: 'codex', backend: 'agy' }), /only supported for the claude family/);
  assert.throws(() => resolveReviewSelection({ family: 'claude', backend: 'unknown' }), /must be "claude" or "agy"/);

  const cliPath = fileURLToPath(new URL('./model-select.mjs', import.meta.url));
  const ok = spawnSync(process.execPath, [cliPath, '--family', 'claude', '--backend', 'agy', '--qualifiers', 'sonnet', 'medium', 'check'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const out = JSON.parse(ok.stdout);
  assert.deepEqual([out.model, out.effort, out.remaining], ['claude-sonnet-5-5-medium', 'medium', ['check']]);
  assert.deepEqual(out.argv, ['--model', 'claude-sonnet-5-5', '--effort', 'medium']);

  const badCli = spawnSync(process.execPath, [cliPath, '--family', 'codex', '--backend', 'agy'], { encoding: 'utf8' });
  assert.notEqual(badCli.status, 0);
  assert.match(badCli.stderr, /only supported for the claude family/);
});
