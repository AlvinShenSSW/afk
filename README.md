# afk-skills

[![validate](https://github.com/AlvinShenSSW/afk/actions/workflows/validate.yml/badge.svg)](https://github.com/AlvinShenSSW/afk/actions/workflows/validate.yml)
[![plugin version](https://img.shields.io/github/package-json/v/AlvinShenSSW/afk?label=plugin)](plugin.json)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

**Away-From-Keyboard autonomous execution for AI coding agents.** Hand your
agent a scoped set of issues, walk away, and come back to PR-ready work that a
*different* model has already reviewed.

`afk-skills` packages a stack-agnostic waterfall — design, plan, tests,
implementation, self-review, internal review, ordered independent external
review, full test suite, handoff — as a cross-agent plugin. It works with Claude
Code, Codex, Copilot, and any host that reads a `skills/` directory.

The plugin stays generic. Project-specific commands, merge preferences,
invariants, reports, and run ledgers live in the consuming repository's
gitignored `.afk/` directory — nothing about your project is ever written back
into the plugin.

## Audit hardening in 1.3.2–1.3.6

Five audit fixes strengthen the boundaries used by review and direction helpers:

1. **Credentials and execution.** Redaction handles supported quoted values
   under known credential labels, including spaces and JSON escapes. Windows
   bare-name CLI lookup uses absolute PATH entries to prevent implicit
   current-directory executable shadowing. Shared HTTP transport rejects
   redirects to avoid forwarding credentials or review content to another origin.
2. **Review and contributor authorization.** This repository accepts independent
   review by a different model without requiring native GitHub human approval.
   Contributor authorization remains separate: admin authors satisfy it directly;
   other authors need a current-head admin approval. The check uses complete
   history and each reviewer's latest decisive state, so a later request for
   changes or dismissal supersedes an earlier approval. See
   [branch protection](docs/branch-protection.md) for the distinction.
3. **Complete review inputs and consistent upgrades.** Uncommitted reviews
   started from a subdirectory include repository-wide untracked files. Inventory
   and tracker configuration read failures surface as errors. Claude reads from
   the repository root while preserving the caller's executable selection. The
   environment instructions direct the driver to reconcile an upgraded
   installation with the recorded plugin root before invoking helpers.
4. **Reliable direction completion.** Result writers, readers and terminal state
   checks share the same size limit. Terminal records retain the observed
   started/not-started dispatch state. Retained audits can be finalized after a
   runtime upgrade without another provider request or a refunded attempt.
5. **Clearer review routing and dependable documentation checks.** Review
   instructions tell the driver to run only the requested gate for a standalone
   review and follow the selected role sequence in AFK. This sequencing and the
   upgrade reconciliation above remain driver instructions, not runtime controls.
   Internal link checks use tracked Markdown and current working content,
   ignoring local run artifacts while reporting unreadable or unsafe source files
   explicitly.

No new consuming configuration keys or state migration are required. Link checks
require a full checkout of tracked Markdown. Direction auditing remains opt-in
and off by default; the changed runtime invalidates prior transport qualification,
so enabling it requires qualification for the current profile. Finalizing an old
audit does not qualify a new dispatch. See the
[rollout guide](docs/direction-rollout.md) for adoption and rollback conditions.

## What's new since 1.0

Versions 1.0.1 to 1.2.2 changed the pipeline in five ways:

- **Cheaper CI.** Draft PRs skip the full validation job; marking a PR ready
  starts CI. `remote-ci: off` completes implementation, local checks, internal
  review and the configured external roles locally without CI polling or
  automatic publication.
- **Stage-specific instruction routing.** Each stage reads only its own
  reference; task authority, findings and budgets survive handoffs and resumed
  sessions. Project `AGENTS.md` routes detailed guidance to the relevant stage.
- **Six review-driven fix cycles per issue** instead of two, adjustable through
  `## review` → `max-fix-cycles`. Savings-only default caps on tokens, calls or
  whole-task time are gone; explicit operator limits still apply.
- **Proportionality rules.** Project `AGENTS.md` states completion quality as
  four rules: finish the accepted behavior with the checks it needs, build a
  mechanism only when it prevents a defect someone actually hits, scale depth
  with risk rather than counts, reuse the existing root-cause checkpoint.
- **Direction auditing, opt-in and off by default.** An independent model
  (DeepSeek Flash) checks the work against the original task intent with exact
  citations into retained history. Version 1.2.2 hardened the audit profile
  (verbatim excerpts of long lines, a finding behind every CORRECT-COURSE,
  temperature 0, history prepared under earlier settings still loads) and
  stopped the credential scanner from refusing slash-separated prose, file
  paths and labelled digests as secrets.

Direction auditing's behavioral evidence is bounded: eighteen observed Codex
Astra cases passed independent adjudication, while Sol and the contested
repeated-finding flow were not observed. Read the
[core-case report](docs/evaluations/issue-113-core-cases.md) and the
[rollout and rollback guide](docs/direction-rollout.md) before enabling
auditing. Existing review evidence, independent reviewers, repair allowances
and repository gates continue to apply.

## Why

Left alone, an agent grades its own homework. The three failure modes this
plugin is built around:

- **Self-review is not review.** Every external role runs as a *different*
  model from the one that wrote the code, read-only, on the real diff. A role
  that matches the implementer steps aside for an independent fallback.
- **Bounded review limits churn.** Six review-driven fix cycles per issue are
  the default; verified closure is still required. Exhaustion leaves unresolved
  work outstanding without an automatic permission loop.
- **A draft PR is not a finish line.** The waterfall has one end state: green
  checks, a clean internal review, clean external roles, and the full test suite
  passing on the final commit.

## Quick start

1. Install this repository through your agent host's plugin flow (see
   [Installation](#installation)).
2. Open a repository you want to work in. The first afk skill you run
   bootstraps `.afk/` for you; to do it explicitly, run `/afk-init`.
3. Hand over a scope:

   ```text
   /afk issue 123
   ```

`afk` only runs against an explicit operator-provided scope. It does not browse
a tracker and choose work by itself.

**Requirements:** git, Node 20+ for the bundled helpers (dependency-free ESM, no
`npm install`), and the CLI or API credential for whichever external review
roles you enable. Reading a tracked issue also needs that forge's CLI — `gh` for
GitHub, `az` with the `azure-devops` extension for Azure DevOps. Everything else
in the pipeline is plain git.

## What it provides

| Skill | Purpose |
|-------|---------|
| `afk` | Runs the full autonomous waterfall for an operator-provided scope. |
| `afk-init` | Bootstraps `.afk/` for a repository — auto-run when it is missing; detects commands and records the plugin root. |
| `afk-spec-planner` | Turns an issue into a reviewable implementation plan. |
| `afk-implementation-pilot` | Implements an approved plan and self-reviews it. |
| `afk-internal-review` | Performs the internal production-readiness review. |
| `afk-codex-review` | Runs the default Codex outer role. |
| `afk-claude-review` | Runs a Claude fallback role; declines to review Claude's own work. |
| `afk-kimi-review` | Runs Kimi as the final role when selected. |
| `afk-glm-review` | Runs a GLM fallback role with bounded diff context. |
| `afk-deepseek-review` | Runs an optional DeepSeek Flash (default) or V4 Pro snapshot-backed role. |
| `afk-mimo-review` | Runs an optional MiMo V2.5 Pro Token Plan snapshot-backed role. |
| `afk-gemini-review` | Runs an optional Gemini 4 role (Neon by default; Carbon or Hydrogen on request) through the signed-in Antigravity CLI (`agy`). |
| `afk-agent-relay` | Offloads large reads or scoping work to an external model. |

## Pipeline

```text
scope
-> design doc with a frozen issue contract
-> adversarial debate
-> design-stage external gate (opt-in pilot, default off)
-> targeted tests
-> implementation
-> self-review
-> pull request (draft; omitted in local mode)
-> internal review
-> Codex external role (or independent fallback; single by default)
-> Kimi final external role (only when a double profile is selected)
-> full final test suite on the final commit
-> local completion if CI is off; otherwise Ready for review to trigger CI
-> actual current-revision validation success and required checks resolved
-> owner approval or configured merge policy
```

The plugin never deploys.

## External review roles

Each role is an independent model reading the diff and bounded by a timeout.
Claude is constrained to read-only tools, while GLM, DeepSeek, and MiMo receive
a bounded snapshot through a tool-less API call. Codex uses its read-only
sandbox on macOS and Linux; on Windows the CLI cannot launch that sandbox under
a normal user token, so the helper uses Codex's built-in review workflow without
OS sandbox enforcement. Kimi drives git itself, so its read-only behaviour is
requested in the prompt rather than constrained by the helper. Gemini runs
through the Antigravity CLI in plan mode with its sandbox; that restricts the
agent, but its read-only behaviour is likewise not enforced by construction.

| Role | Default model | Runs via | Credential | Timeout |
|------|---------------|----------|------------|---------|
| `codex` | `gpt-6.1-sol` | Codex CLI | the CLI's own auth | 15 min |
| `claude` | `claude-opus-5-5` (or `claude-opus-5-5-high` via `agy`) | Claude Code CLI (`Read,Grep,Glob` only) or Antigravity CLI (`agy`, plan mode + sandbox) | the CLI's own auth | 15 min |
| `kimi` | CLI-selected | Kimi Code CLI or Kimi CLI | the CLI's own auth | 45 min |
| `glm` | `glm-5.3` | Z.ai REST API (OpenAI protocol by default) | `ZAI_API_KEY` or `GLM_API_KEY` | 15 min |
| `deepseek` | `deepseek-flash` (or `deepseek-v4-pro`) | DeepSeek REST API | `DEEPSEEK_REVIEW_API_KEY`, else `DEV_DEEPSEEK_API_KEY` | 15 min |
| `mimo` | `mimo-v2.5-pro` | Xiaomi MiMo REST API | `MIMO_REVIEW_API_KEY`, else `DEV_MIMO_API_KEY` | 15 min |
| `gemini` | `gemini-4-neon-high` | Antigravity CLI (`agy`), plan mode + sandbox | the CLI's own sign-in | 15 min |

A REST reviewer model must be a pinned ID that contains a version digit,
because a name without a version can move to another model without notice.
DeepSeek is the one exception: it names its current model `deepseek-flash`
with no version, so `DEEPSEEK_REVIEW_MODEL` also accepts an exact unversioned
DeepSeek name. The DeepSeek role defaults to `deepseek-flash`; set
`DEEPSEEK_REVIEW_MODEL=deepseek-v4-pro` to use V4 Pro. The bare `deepseek` and any name ending in `latest`, `default`
or `auto` are still refused before the call. Every REST gate still requires
the response to report the requested model, and records the provider's
`system_fingerprint`, when one is returned, in the review receipt.

The Kimi helper supports both CLIs named `kimi`. It derives the installed CLI's
headless argument group from `--help` and constrains legacy Windows console
encoding only when the probe says it is needed, so the same gate works across
the current npm and Python CLI families.

The Codex reviewer defaults to `gpt-6.1-sol` at `high` effort independently of
the interactive session model. The Claude reviewer defaults to `claude-opus-5-5`
at `high` effort (composed as `claude-opus-5-5-high` when running through the
Antigravity CLI `agy`). When only `claude` is installed, `afk-claude-review`
uses the native Claude Code CLI; when only `agy` is installed, it uses `agy`;
when both are installed on a machine with no saved default, it stops and asks
the operator once before persisting the choice outside the plugin and repository
(`~/.config/afk/preferences.json`), while allowing `--backend claude|agy` for
single-run overrides without silent cross-backend switching on rate limits. The
`sol` and `opus` aliases select these respective model IDs.
`CODEX_REVIEW_MODEL=gpt-6-astra` selects Astra for an explicitly assigned review; `--print-args` shows the resolved choice before a paid call.

The Gemini reviewer defaults to Gemini 4 Neon at `high` effort. The `neon`,
`carbon` and `hydrogen` aliases select a model, and `low`, `medium`, `high`,
`xhigh` or `max` selects its effort — on the gate (`--model carbon --effort
high`) or as role qualifiers (`-gemini carbon high`). `agy` runs the effort as
part of the model ID, so the gate sends one composed ID such as
`gemini-4-carbon-high`; a tier the model does not have is reported as an
unavailable model.

Kimi gets longer because it drives git itself rather than receiving a
pre-injected diff. CLI availability and authentication probes are capped at 30
seconds. A timed-out review produces no verdict and follows the existing
transient-error retry and fallback rule; an abnormal child exit is never read as
a verdict.

Set `AFK_REVIEW_TIMEOUT_MS` to change the shared limit, or override one provider
with `CODEX_REVIEW_TIMEOUT_MS`, `CLAUDE_REVIEW_TIMEOUT_MS`,
`KIMI_REVIEW_TIMEOUT_MS`, `GLM_REVIEW_TIMEOUT_MS`,
`DEEPSEEK_REVIEW_TIMEOUT_MS`, `MIMO_REVIEW_TIMEOUT_MS`, or
`GEMINI_REVIEW_TIMEOUT_MS`. Values must be
positive integer milliseconds; an unusable value retains a bounded limit and
emits a warning.

CLI timeouts use a hard kill so a process that ignores graceful termination
cannot wedge the gate. On Windows, npm command shims run through a shell; the
gate returns on time, but a surviving shim grandchild may require manual cleanup.

## Evidence-driven convergence

AFK does not ask for operator permission because a review counter was reached.
The issue contract is frozen before implementation, every reported finding starts
untriaged, and P1 is admitted only with a scope anchor, reachable trigger,
demonstrated wrong consequence, stage-blocking impact, and minimal causal fix.
P2, minor, and out-of-scope observations are recorded without expanding the PR.
A structural P2 does not block a review stamp, but it leaves auto-merge for the
operator to authorize; minor and out-of-scope notes remain non-blocking.
Only corrections inseparable from the minimal P1 fix may accompany it, with
recorded causal necessity. Sharing a file does not authorize extra work.

The default allowance is six review-driven fix/re-review cycles per issue;
initial implementation and initial reviews are separate. An explicit kickoff
instruction or `## review` → `max-fix-cycles` configuration may change it.
Only explicitly authorized resource-budget increases scale existing finite
model-call and cost ceilings; extra repair cycles alone leave those caps unchanged.
An unset cap creates no ceiling or budget-reconstruction prerequisite. The recorded ratio
applies once to original totals and includes consumed and reserved amounts;
it does not expand task scope or silently amend an active run on upgrade.
Phases, roles and resumes share the recorded allowance. Initial review is
comprehensive; re-review covers accepted finding closure, the repair diff and
affected regressions. Evidence can reopen a finding; reviewer identity cannot.
Each cycle accounts for closed and introduced blockers, acceptance coverage and
causal-boundary expansion. Exhaustion finishes current validation, leaves any
remaining repair outstanding and continues independent queued work.

## Review evidence

### Carry findings into re-review

To avoid asking each reviewer to reconstruct prior decisions, supported gate
helpers accept `--review-context <packet.json>` and
`--review-phase initial|re-review`. A re-review packet binds the original scope,
prior revision, stable finding IDs, dispositions, and proof to the current target.
The complete review target stays intact; the repair range is additional context.
Missing, stale, inaccessible, recognized sensitive, or oversized evidence is an
error before the provider call, rather than silently shortened history.

Claude, Kimi, GLM, DeepSeek, MiMo, Gemini, and Codex **design** review accept this channel.
Native Codex **diff** review does not: the driver retains history and applies
triage without claiming that custom context reached that reviewer. Packets are
claims for a reviewer to verify, not proof that the stated checks ran.

Keep packets and sanitized proof in the run's ignored `.afk/` directory. The
[context guide](skills/afk/references/review-evidence.md#supported-review-context) explains target
binding, previews, provider limits, and the linked JSON schema.

### Check receipts before reuse

Opt-in `--review-receipt <request.json>` records preserve canonical inputs,
context digests, requested and available observed identity, sanitized review
text, and terminal outcomes. Each attempt has its own directory under
`.afk/runs/<run-id>/receipts/`; retries use new IDs so helper publication does not
overwrite earlier records. Without the flag, no receipts are created.

To check saved evidence against a proposed revision and role profile, use
`check-review-receipts.mjs` with `--candidate <candidate.json>` and one
`--receipt <attempt-directory>` per required role. Changes to the target,
selection, or expected context invalidate affected evidence. Missing terminals,
damaged artifacts, skips, errors, and previews cannot supply approval evidence.

An exit code of zero means complete, consistent evidence, which can include a
negative review. Inspect `allRequiredApproved` separately; false or unknown is
not approval. Requested identity never substitutes for an unobserved model, and
legacy runs without receipts stay unknown. These are local, unsigned records,
not provider attestation or permission to merge.

The [receipt guide](skills/afk/references/review-evidence.md#canonical-review-receipts) provides the
request/candidate schemas, artifact layout, checker invocation, and native Codex
verdict and Codex/Kimi identity limitations. Existing run ledgers still carry
finding dispositions, repair allowances, and merge decisions.

## Behavior evaluations

The manual evaluator makes convergence claims testable without adding paid
trials to ordinary CI. Eight fixtures cover repeated refuted findings,
minor-only reviews, new blockers during closure, repair regressions, exhausted
budget resumes, missing/stale review context, obsolete approvals, and unavailable
reviewers. Deterministic outcome checks and human semantic adjudication remain
separate; synthetic reviewer observations are not external-model reviews.

Run `node "<plugin-root>/scripts/evaluate-agent-behavior.mjs" --help` to inspect
the interface without a provider call. Resolve `<plugin-root>` to the installed
plugin directory or repository checkout. Actual prerequisite and trial commands
require `--execute`; the operator must verify the host's isolation and tool
surface before qualifying a run. The frozen pilot limits host launches, elapsed
time, and output; these are not hard dollar, token, or internal model-call caps.
Cleanup observations cover the owned process group, not proof that escaped
descendants are absent.

The [initial pilot report](docs/evaluations/issue-98-pilot.md) records **29 passing
deterministic evaluator tests, three real prerequisite invocations, and 0 of 14
behavior trials covered**. Tool-surface isolation could not be qualified, and
the alternate-model prerequisite timed out. Behavioral completion, defect
recognition, and excess-repair rates therefore remain unobserved.
[Issue #98](https://github.com/AlvinShenSSW/afk/issues/98) tracks the outstanding
empirical acceptance; merging the evaluator did not close that gap. The
[design](docs/designs/specs/issue-98-behavior-evaluations.md) defines the scenarios,
comparison matrix, limits, and distinction between tested implementation and
later report-only commits.

The observed-host campaign for issue #113 later produced bounded evidence on the
shipped skills: eighteen Codex Astra core cases (clean work, scope expansion,
omitted acceptance, supporting changes, reviewer preference, exhausted and
changed-baseline resumes, standalone and nested planning, unavailable auditor,
repeated non-progress) were adjudicated PASS by independent reviewers, with the
Sol and contested-flow gaps stated in the
[core-case report](docs/evaluations/issue-113-core-cases.md). The auditor
profile's own qualification is in the
[history qualification report](docs/evaluations/issue-113-history-qualification.md).

Version 1.2.3 changed three files that this qualification fingerprints
(`lib/gate/model-identity.mjs`, `lib/gate/review-receipt.mjs`,
`lib/http/openai-provider.mjs`). Opt-in direction audits therefore report
`qualification_stale` and send no request until the profile is qualified again
with `scripts/qualify-direction-transport.mjs`. Nothing changes while direction
auditing stays off, which is the default.

## What this can and cannot enforce

These skills are markdown read by a host agent. **There is no afk runtime.**
Nothing executes the waterfall; an agent reads prose and chooses to comply, and
the agent being governed is also the orchestrator.

- **Prose only.** How hard a critic tries, which lenses it picks — evaluation,
  not mechanism.
- **Enforced when invoked.** A bundled helper's output shape, marker block, exit
  code, and skip reason are mechanically checked *within that helper's own
  execution*. Review bodies that contain a lookalike marker line are neutralized
  so a review cannot forge a verdict.
- **Not enforceable here.** "The gate must run", "an unresolved P1 blocks the
  merge" — a driver may skip a helper or ignore its exit code. These are
  doctrine the driver follows.

Claude, Kimi, Gemini and the snapshot-backed GLM/DeepSeek/MiMo helpers validate an
explicit final nonempty verdict line when invoked. Diff verdicts are `APPROVE`,
`APPROVE WITH COMMENTS` or `REQUEST CHANGES`; design verdicts are `SOUND`,
`SOUND WITH CONCERNS` or `RETHINK`. Supported forms are `TOKEN`, `**TOKEN**`,
`Verdict: TOKEN`, `Verdict: **TOKEN**` and `**Verdict: TOKEN**`; up to three
leading spaces, trailing whitespace and Kimi's transport bullet are ignored. Quoted, fenced or indented-code examples,
trailing prose, wrong-mode words and conflicting standalone decisions produce
nonzero `ERROR` without an accepted review body. Codex retains its native
nonempty review-output contract. This checks output format, not review quality
or permission to merge.

Real non-bypassability needs a control point outside the agent's authority.
This repository supplies a `require-owner-approval` workflow; its presence alone
does not configure branch protection or make it required. Configure the host's
required checks and branch rules using the
[branch-protection guide](docs/branch-protection.md).

## Installation

Install this repository through the host agent's plugin flow. The repository
ships manifests for the supported host layouts:

- `.codex-plugin/plugin.json`
- `.claude-plugin/marketplace.json`
- `.agents/plugins/marketplace.json`
- `.github/plugin/marketplace.json`
- `plugin.json`

No manual setup step is required: the first time an afk skill runs in a
repository it bootstraps `.afk/` automatically — creating the config, adding the
ignore entry, detecting commands, and recording the plugin root. To set it
up explicitly or re-detect commands, run:

```text
/afk-init
```

It never overwrites developer-authored values.

Hosts address these skills as `afk-skills:<name>` (Claude Code) or by their
unique `afk-`prefixed name on flat-namespace hosts. A personal skill with the
same name overrides a plugin skill — invoke the qualified form, or rename the
local one.

## Project configuration

The consuming repository may contain a local, gitignored `.afk/` directory:

```text
.afk/
  config.md
  runs/
    <run-id>/
      ledger.md
      PR#<n>-<title>.md
```

Each run owns one `runs/<run-id>/` directory — its ledger and its final reports
together. Runs never share a path, so concurrent runs in one repository cannot
overwrite each other. `.afk/` lives in the main working tree, so a run spanning
several linked worktrees keeps one ledger and stays visible to other runs.

All fields in `.afk/config.md` are optional. Blank or absent values resolve to
safe defaults or auto-detected commands.

```markdown
# afk config

## commands
test:  <cmd>
lint:  <cmd>
build: <cmd>

## external gate
gates:    codex
# gates:  codex > kimi   # opt-in: ordered double review (Codex outer → Kimi final)
priority: codex > claude > kimi > glm
# implementer:   # who writes the code, if not the driver; may only block a gate

## forge
# forge:                 # github · azure-devops
# azure-organization:    # https://dev.azure.com/<org>, for a cross-host setup
# github-repository:     # [HOST/]OWNER/REPO, likewise

## checks
# remote-ci:             # detect (default) · expected · absent · off

## merge
policy: leave-open

## resume
auto-resume: notify   # off · notify (default) · auto

## invariants
```

`gates` defines ordered required roles and their count; `priority` is only the
fallback pool. The built-in default is a single Codex review; per handoff,
explicit role flags (`-codex -kimi`) select that run's ordered roles and
override `gates`. Existing configs with legacy `priority`/`min-pass`/`mode`
and no `gates` keep their prior behavior until the operator opts in. A config
bootstrapped before 0.4.0 carries a template-written `gates: codex > kimi`;
delete the line (or set `gates: codex`) to adopt the single-gate default.

Explicit `gates:` and `priority:` profiles may also name `deepseek`, `mimo`, or
`gemini`.
They remain opt-in and do not alter the built-in sequence or fallback pool.

An optional `design-gate:` key runs one external role over the *design doc*
before any code is written — `off` (default), `risky` (design-heavy or
high-blast-radius issues only), or `on` (every issue).

## Credentials

Secrets never belong in `.afk/config.md`; use environment variables or a
gitignored `.env`. The API-backed gates call the provider directly and do not
import credentials from any editor or extension.

The Gemini gate needs no key: it drives the Antigravity CLI, which uses its own
sign-in (run `agy` once). The installer puts the binary at `~/.gemini/bin/agy`;
run `~/.gemini/bin/agy install` to add it to `PATH`, or set `GEMINI_GATE_BIN`.
`GEMINI_REVIEW_MODEL` (default `gemini-4-neon`) accepts only a versioned
`gemini-*` ID, with or without its effort suffix, because `agy` also serves
other model families and Orchestrator IDs that do not name the model that
answers. `GEMINI_REVIEW_EFFORT` (default `high`) selects the tier.

GLM defaults to the OpenAI Chat Completion protocol at the Coding Plan endpoint
`https://api.z.ai/api/coding/paas/v4`. Set `GLM_REVIEW_PROTOCOL=anthropic` to
use the Anthropic Messages endpoint at `https://api.z.ai/api/anthropic`.
`GLM_REVIEW_BASE_URL` overrides the selected default; the protocol is never
inferred from the URL, so the two settings must agree.

For the current shell, export only the provider you intend to use:

```bash
export ZAI_API_KEY="<your-zai-key>" # GLM; GLM_API_KEY is also accepted
export DEEPSEEK_REVIEW_API_KEY="<your-deepseek-key>"
export MIMO_REVIEW_API_KEY="<your-mimo-token-plan-key>"
```

For a persistent per-repository setup, put the same assignment without
`export` in the local `.env`. Before adding a real value, verify the ignore rule:

```bash
git check-ignore -v .env
```

If that command prints no matching rule, do not put a credential in the file;
run `/afk-init` or add `.env` to a local Git exclude first.

The snapshot-backed API gates (GLM, DeepSeek, MiMo) and the agent relay filter
their payload before it leaves the machine: secret-bearing paths (`.env`, keys,
credential and secret files) are dropped from the snapshot, and known token
shapes are redacted from what is sent.

GLM and DeepSeek default to a 160000-byte input snapshot and 65536 output
tokens; MiMo retains the shared 400000-byte / 8192-token defaults. Code-review
snapshots place exact referenced tracked files ahead of full changed-file
contents and report references omitted by the byte budget. Each family keeps
environment overrides for both limits.

### Which forge

`forge` decides which tracker an issue id is read from. Left unset it is detected
from the `origin` remote, and falls back to GitHub when nothing matches. Set it
explicitly when the code host and the tracker are not the same service: the id
reaches whichever CLI the forge selects, and the CLI of a different forge can
answer for that id and succeed, putting another tracker's issue into the plan.
That cross-host case also needs the key naming the tracker itself —
`azure-organization` or `github-repository` — because there is no remote to read
it from and each CLI would otherwise take one from the checkout or its own
environment. A forge that cannot be served is named where it is needed rather
than attempted.

### Remote CI and local mode

By default, finish local tests and reviews while the PR is Draft, then mark it
Ready for review to start CI. That forge transition is not AFK merge readiness:
wait for actual validation success on the current revision. A Draft-stage skipped
job is not test evidence, even if the forge displays a successful check. This
repository filters its validation job for Draft PRs and still validates later
non-Draft updates, main pushes, and manual runs. Consuming repositories need
compatible workflow triggers and Draft filtering to get the same CI savings.

To finish AFK locally, set this in the consuming project's `.afk/config.md`:

```markdown
## checks
remote-ci: off
```

`off` retains local test/lint/build checks, internal review, and every configured
external review role. AFK completes the local branch, reports `LOCAL-COMPLETE`,
and ends the queue without remote CI polling or automatic push, PR creation,
Ready transition, or merge. Existing PRs remain as found. This takes precedence
over automatic merge policy and does not close issues. It does not disable
repository workflows, cancel existing runs, or make external models offline;
explicitly publishing work can still trigger CI. Changing back to an enabled
mode continues publication and CI from the retained revision and review evidence.

### What an empty check reading means

For enabled modes, `remote-ci` says what to do when the forge names no required check for a
revision, or cannot be asked at all. `detect` (the default) settles it once the
run's re-read window closes; `absent` settles it at once, for a repository the
operator knows runs none; `expected` never settles it, for one that must always
report. It adds no required check of its own; what counts as required is the
forge's answer — a forge that draws no required/advisory line has every check it
reports read as required. A known validation workflow deferred during Draft
must actually run even if advisory; waiting for it is not an empty reading.

Where no required check constrained a revision, the ordered roles and the local
suite are the whole of what the run applied, and both are evaluation the driver
performs on itself. A required check is one of the few control points outside
that authority, so every such revision is named in the end-of-run report.

## Merge policies

Configured in `.afk/config.md`:

With `remote-ci: off`, all three policies stop at local completion. Otherwise:

- `leave-open` prepares the PR and leaves it for operator approval.
- `merge-to-unblock` merges only when needed to unblock the scoped queue.
- `merge-when-green` merges when checks and required gates pass.

## Resuming a paused run

An overnight run's wake-up tick is in-session and not durable: a rate limit,
window restart, or the host sleeping ends it silently, leaving the run
`state: active` with a going-stale heartbeat. A bundled `SessionStart` hook
(`hooks/afk-resume-detect.mjs`) closes the common recovery path — when you reopen
a window on the repo, it detects a paused, resumable run and surfaces its
run-id, ledger path, and scope so you do not have to hunt for it. It is a pure
no-op outside an afk repo, never blocks a session, and only ever surfaces a run
whose heartbeat is stale (a fresh heartbeat means a live tick still owns it).

The `auto-resume` knob in `.afk/config.md` sets the behaviour:

- `off` — no resume detection (the stale-install notice below is separate).
- `notify` (default) — surface the paused run; you decide whether to resume.
- `auto` — for a single unambiguous run, also direct an autonomous resume unless
  your first message redirects. Two or more paused runs are only ever listed,
  never auto-driven (each needs its own session).

The hook is not a scheduler — it cannot start a turn on its own, so it does not
replace a durable external scheduler.

## Staying up to date

The install cache is keyed by the plugin version, so an outdated install
silently keeps serving old skills — and invoking a satellite skill directly runs
no kickoff check that would say so. The `afk` driver checks at kickoff, and the
same `SessionStart` hook checks too. The answer is cached in
`.afk/update-check.json` (checked at most once a day), is read-only and bounded,
degrades silently offline, and never blocks. Silence it with
`AFK_UPDATE_CHECK=off`.

Installing the update stays yours to do from your agent host; no skill updates
itself.

## Common invocations

```text
/afk-init
/afk-spec-planner issue 123
/afk-implementation-pilot
/afk issue 123
/afk-internal-review PR 456
/afk-codex-review
/afk-claude-review
/afk-kimi-review
/afk-glm-review
/afk-deepseek-review
/afk-mimo-review
/afk-gemini-review
```

## Instruction routing

The [driver](skills/afk/SKILL.md) routes each stage to its relevant references.
Standalone skills explicitly load the same common rules before acting. This is
workflow doctrine: link and compatibility tests establish structural coverage,
not actual host loading or natural-language selection. Those behavior outcomes
remain OUTSTANDING pending qualified trials under Epic #106.

## Repository layout

```text
skills/       Source skills shipped by the plugin.
scripts/      Validation, manifest sync, receipt checking, and manual behavior evaluation.
lib/          Shared runtime imported by bundled scripts and hooks.
hooks/        Plugin-level hooks (SessionStart auto-resume, update notice).
templates/    Starter `.afk/` files for consuming repositories.
docs/         Design and operating notes.
```

## Developing this plugin

Run the local checks before opening a PR:

```bash
npm run sync:check
npm run lint:skills
npm run lint:links
npm run scan:provenance
npm test
```

Refresh generated manifests after changing the skill set:

```bash
npm run sync
```

Bump the plugin version in any PR that changes `skills/`, `scripts/`, `lib/`,
`hooks/`, `templates/`, or the manifests. Host install caches use the version as
the update key.

## Contributing

Read [AGENTS.md](AGENTS.md) before changing this repository. It is the canonical
guide for agents and humans; [CONTRIBUTING.md](CONTRIBUTING.md) is the short
human version.

## License

Apache-2.0. See [LICENSE](LICENSE).
