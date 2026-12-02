# Claude review gate over Antigravity CLI (`agy`) with machine-level default preference (issue #148)

## Spec review

`afk-claude-review` currently invokes only the Claude Code CLI (`claude`).
Operators who access Claude Opus/Sonnet through their signed-in Antigravity CLI
(`agy`) have no Claude Code subscription, so the `claude` role always skips on
those machines. Conversely, operators who have both `claude` and `agy`
installed have two distinct billing/quota channels and must never be silently
routed to the wrong one.

This change adds `agy` as a second backend transport for `afk-claude-review`
with deterministic local-presence selection, a persisted machine-level default
when both CLIs are present, single-run overrides that never mutate that default,
and explicit no-silent-fallback behavior on unavailability.

## Acceptance criteria

- [ ] `afk-claude-review` runs through `claude` CLI when only `claude` is
  installed, preserving existing argv, prompt, and `--tools Read,Grep,Glob`
  read-only construction.
- [ ] `afk-claude-review` runs through `agy` when `claude` CLI is absent and
  `agy` is installed (or when selected via `--backend agy`,
  `CLAUDE_REVIEW_BACKEND=agy`, `CLAUDE_AGY_BIN`, or saved machine preference),
  composing `claude-<model>-<effort>` (default `claude-opus-5-5-high`) and
  verifying `init.model` and non-delegation.
- [ ] When both `claude` and `agy` are locally present and no preference or
  explicit override is supplied, `claude-gate.mjs` fails closed (non-zero
  `ERROR`) with a distinct choice-required message naming both detected
  binaries and how to persist a machine default or pass `--backend`.
- [ ] Saving a machine preference persists outside the plugin root and outside
  any consuming repository, is reused automatically on subsequent runs, and is
  overridden without mutation by `--backend` or `CLAUDE_REVIEW_BACKEND`.
- [ ] Unavailability (rate limit / quota, auth failure, unknown model, missing
  binary) on one backend emits `SKIPPED` without silently invoking the other
  backend, and notes the alternative backend when locally present.
- [ ] Non-`claude-*` model IDs on `agy` are refused as `ERROR` before spawn;
  identity mismatch, delegation, incomplete turn, or timeout is `ERROR`.
- [ ] Shared `agy` runner (`lib/gate/agy.mjs`) is imported by both
  `gemini-gate.mjs` and `claude-gate.mjs` with no duplicated stream-json,
  identity, or delegation logic.
- [ ] `lib/gate/model-select.mjs` CLI accepts `--backend <claude|agy>` for
  `--family claude` so driver-managed review receipts and candidates match
  composed `agy` wire IDs.
- [ ] Unit tests with stub `claude` and `agy` binaries cover all resolution
  paths, preference persistence and corruption, single-run overrides,
  no-silent-fallback, model refusal, identity mismatch, delegation, and
  `gemini-gate.mjs` regression.
- [ ] One live smoke review using `agy` (`claude-opus-5-5-high`) against this
  repo runs locally before readiness and is recorded in the PR.
- [ ] All local checks (`sync-marketplace.mjs --check`, `lint-skills.mjs`,
  `check-links.mjs`, `scan-provenance.mjs`, `node --test`) and CI pass.

## Frozen issue contract

1. **Backend resolution precedence** (`lib/gate/claude-backend.mjs`), evaluated
   from local state and executable presence only (never reads credential files,
   never spawns a probe or makes network calls; whitespace-only env values are
   treated as unset):
   1. Per-run `--backend <claude|agy>` (or `--backend=<claude|agy>`); invalid,
      empty, or duplicated values fail closed as `ERROR` before any skip or
      spawn. Never mutates machine preferences.
   2. Env `CLAUDE_REVIEW_BACKEND` (`claude` | `agy`, case-insensitive trimmed);
      non-empty invalid values fail closed as `ERROR`. Never mutates machine
      preferences.
   3. Explicit single-backend binary override in env (trimmed non-empty) when
      neither (1) nor (2) is supplied:
      - `CLAUDE_GATE_BIN` set and `CLAUDE_AGY_BIN` unset -> `claude` (`source: 'env-bin'`).
      - `CLAUDE_AGY_BIN` set and `CLAUDE_GATE_BIN` unset -> `agy` (`source: 'env-bin'`).
      - Both set -> falls through to (4) and (5) so both-present ambiguity is
        not masked.
      - `GEMINI_GATE_BIN` is never consulted by `claude-gate.mjs` or
        `claude-backend.mjs`, so Gemini-only configuration never couples into
        Claude backend resolution or spawns.
   4. Persisted machine preference (`lib/gate/machine-prefs.mjs`):
      - Default path resolution:
        1. `AFK_MACHINE_PREFS_PATH` if trimmed non-empty.
        2. `join(XDG_CONFIG_HOME, 'afk', 'preferences.json')` if trimmed
           non-empty AND `isAbsolute(XDG_CONFIG_HOME)` (per XDG spec, relative
           values are ignored so preferences never land inside a repository).
        3. On Windows, `join(APPDATA, 'afk', 'preferences.json')` if trimmed
           non-empty AND `isAbsolute(APPDATA)`.
        4. `join(homedir(), '.config', 'afk', 'preferences.json')` when
           `homedir()` returns a non-empty absolute path; if unavailable (bare
           container with no override), reads return unset and writes fail
           closed with `ERROR`.
      - When `AFK_GATE_NO_MACHINE_PREFS` is `'1'`/`'true'` and
        `AFK_MACHINE_PREFS_PATH` is unset, machine preferences are skipped (for
        hermetic tests, paralleling `AFK_GATE_NO_DOTENV`).
      - Strict schema: plain JSON object with only allowed top-level keys
        `version` (must equal `1`) and optional `claudeBackend` (`'claude'` or
        `'agy'`). `{ "version": 1 }` with no `claudeBackend` is valid and means
        unset. Unknown keys, non-objects, wrong version, or invalid values fail
        closed as `ERROR` naming the file path.
      - Safe read: open with `O_RDONLY | (constants.O_NOFOLLOW || 0)` (rejecting
        symlinks where supported), verify `fstatSync(fd).isFile()` (rejecting
        directories/FIFOs/devices), and enforce a 16 KiB byte cap before
        parsing. Missing file (`ENOENT`) means unset; any other error (`ELOOP`,
        `EACCES`, non-file, oversized, invalid JSON/schema) fails closed.
      - Safe atomic write: `mkdirSync(parent, { recursive: true, mode: 0o700 })`,
        create a sibling temp file with `randomUUID()` using `{ flag: 'wx',
        mode: 0o600 }`, then `renameSync` over the target path. `--clear
        claude-backend` removes the preference key and unlinks the file when no
        keys remain (idempotent when already absent).
   5. Local executable presence probe (`hasCliExecutable` in
      `lib/gate/claude-backend.mjs`):
      - Probes `claude` (`CLAUDE_GATE_BIN` if trimmed non-empty, else bare
        `'claude'`) and `agy` (`CLAUDE_AGY_BIN` if trimmed non-empty, else bare
        `'agy'`).
      - Windows: when the candidate contains `/` or `\`, check directly on disk
        with `statSync(candidate).isFile()` (testing `.com`, `.exe`, `.cmd`,
        `.bat` when no known extension is present, matching `resolveCliBin`);
        when bare, delegate to `resolveCliBin(name, { env, isWin: true }) !== null`.
      - POSIX: when the candidate contains `/`, check symlink-following
        `statSync(candidate).isFile()` AND `accessSync(candidate, X_OK)`; when
        bare, search absolute non-empty `PATH` entries for a regular file with
        `X_OK` (rejecting directories, which carry `X_OK` on POSIX).
      - Only `claude` present -> `claude` (`source: 'auto'`).
      - Only `agy` present -> `agy` (`source: 'auto'`).
      - Both present -> `status: 'choice_required'` -> `claude-gate.mjs` exits
        non-zero with `ERROR: multiple Claude review backends are installed ...`
        naming both binaries, the `--backend <claude|agy>` single-run flag, and
        the `machine-prefs.mjs --set claude-backend <claude|agy>` command.
      - Neither present -> `backend: 'claude'`, `source: 'auto'`,
        `unavailable: true` (`--print-args` still works in bare CI; execution
        emits `SKIPPED` naming both `claude` and `agy` install options).
   - **Spawn binary selection**: once backend is resolved, `claude` backend
     spawns `resolveCliBin(trimmed(CLAUDE_GATE_BIN) || 'claude')`, and `agy`
     backend spawns `resolveCliBin(trimmed(CLAUDE_AGY_BIN) || 'agy')`.
   - **Read-only CLI**: `node lib/gate/claude-backend.mjs` prints the resolved
     backend JSON (for kickoff step 7 restatement without needing a diff target
     or non-Claude `--implementer`).
2. **Two-stage validation ordering in `claude-gate.mjs`**:
   - **Stage A (before skips)**:
     1. Parse, validate, and strip `--backend` / `CLAUDE_REVIEW_BACKEND` (fail
        closed on invalid/duplicate values).
     2. Validate `--model`/`--effort` syntax and pinning via
        `resolveReviewSelection({ family: 'claude', backend: explicitBackend || 'claude', argv, env })`,
        deferring `receipt.capture({ selection })`.
     3. Validate malformed or `--design` targets and load `--review-context`
        (fail closed before any skip).
   - **Stage B (skips, target, backend, final selection)**:
     4. Check `CLAUDE_REVIEW_GATE=off` -> `SKIPPED`.
     5. Check `guardFor('claude', ...)` -> `SKIPPED`.
     6. Validate non-design target.
     7. Resolve final backend via `resolveClaudeBackend`. If `choice_required`
        or corrupt machine prefs -> `ERROR` (non-zero).
     8. If final `backend === 'agy'` and Stage A did not already validate with
        `backend: 'agy'`, run `resolveReviewSelection({ family: 'claude',
        backend: 'agy', argv, env })` now (enforcing `claude-*` family check
        and effort composition).
     9. Call `receipt.capture({ selection })` ONCE with the final selection
        (keeping `selection.sources` strictly `{ model, effort }` for
        `lib/gate/review-receipt.mjs:431`).
     10. Build prompt (backend-appropriate clause), handle `--print-prompt` and
         `--print-args`, check `!hasChanges` -> `SKIPPED`, then dispatch.
3. **Model selection on `agy` (`lib/gate/model-select.mjs`)**:
   - `resolveReviewSelection({ family: 'claude', backend: 'agy', argv, env })`
     requires a pinned `claude-*` ID matching
     `/^claude-[A-Za-z0-9._-]*\d[A-Za-z0-9._-]*$/` (refusing `gemini-*`,
     `gpt-*`, orchestrator IDs, or aliases in env before any spawn) and
     composes the effort tier into the wire ID via `composeEffortInModelId`
     (default `claude-opus-5-5` + `high` -> `claude-opus-5-5-high`).
   - `claude` + `backend: 'agy'` uses `agy`-aligned `--model` aliases:
     `opus: 'claude-opus-5-5'`, `sonnet: 'claude-sonnet-5-5'` (matching
     observed `agy models`; `fable`/`haiku` are omitted on `agy` unless passed
     as pinned IDs, and `backend: 'claude'` aliases remain unchanged).
   - `lib/gate/model-select.mjs` CLI accepts optional `--backend <claude|agy>`
     (valid only with `--family claude`; invalid values or non-`claude`
     families fail closed with exit 1), forwarding it to
     `resolveReviewSelection` and `parseRoleQualifiers`.
   - `resolveReviewSelection({ family: 'claude', argv, env })` (default
     `backend: 'claude'`) preserves exact existing behavior, defaults, aliases,
     and error phrasing (including `is an alias` / `aliases:` for existing
     tests).
4. **Shared `agy` transport (`lib/gate/agy.mjs`)**:
   - Extracted from `skills/afk-gemini-review/gemini-gate.mjs` and imported by
     both `gemini-gate.mjs` and `claude-gate.mjs` (`agy` backend).
   - Enforces `--input-format stream-json --output-format stream-json --model
     <wire-id> --mode plan --sandbox --print-timeout <ceil(ms/1000)>s` (min
     `1s`), single NDJSON user turn on stdin, `init.model` exact
     case-insensitive match, `step_update` allowlist (`user_input`,
     `agent_response`, `tool`) + `DELEGATING_TOOL` refusal, `status: "SUCCESS"`
     with no `finished_reason` and exit 0, and identical classification order
     (0) missing bin / unsafe shell -> (a) launch error / spawn timeout -> (b)
     unavailability skip classes (`auth`, `model_unavailable`, `rate_limit`) ->
     (c) incomplete/error.
   - On `claude` backend, `claude-gate.mjs` keeps its exact existing prompt
     (byte-for-byte unchanged) and `--tools Read,Grep,Glob` argv. On `agy`
     backend, `claude-gate.mjs` uses `agy`'s honest read-only prompt clause
     forbidding workspace writes, plans/artifacts, subagents, and swarms.
5. **No silent cross-backend fallback and `choice_required` disposition**:
   - When the active backend skips due to unavailability (rate limit / quota,
     auth, unknown model, missing binary), `claude-gate.mjs` emits `SKIPPED`
     naming the active backend (`claude` CLI or `agy`) and, if the alternative
     backend binary is locally present, appends a note that no automatic switch
     was performed and `--backend <other>` may be passed explicitly.
   - `choice_required` is a **non-transient configuration error** (never
     retried): in interactive sessions, the driver asks the operator which
     backend to make the machine default, persists it via `machine-prefs.mjs
     --set claude-backend <claude|agy>`, and reruns; in unattended AFK runs,
     the driver never guesses a billing channel and stops that role as a
     configuration error (`OUTSTANDING`) rather than retrying or silently
     picking a channel.
   - On unavailability `SKIPPED` (e.g. rate limit / quota) after a default is
     saved: never silently switch to the other Claude backend. In interactive
     sessions, the driver may ask the operator whether to pass `--backend
     <other>` for this run, change the machine default, or fall back to the
     next family in `priority`; in unattended AFK runs, follow the normal
     `priority` fallback to another independent family without switching Claude
     backends.
6. **Independence & family unity**:
   - Both backends belong to the single `claude` family (`guardFor('claude')`,
     receipt family `claude`, `CLAUDE REVIEW` markers). Neither can review
     Claude-authored code, and the two backends can never fill two distinct
     roles in one run.
7. **Preview & receipt transparency**:
   - `--print-args` JSON adds `backend` (`'claude'` | `'agy'`) and
     `backendSource` (`'flag'` | `'env'` | `'env-bin'` | `'machine-pref'` |
     `'auto'`) while preserving every existing key.
   - Receipt captures the selected wire model, effort, and observed model
     identity (`init.model` on `agy`, `modelUsage` on `claude`).
8. **Version bump & docs**:
   - Bump `.claude-plugin/marketplace.json` `afk-skills` version `1.4.2` ->
     `1.4.3` and run `node scripts/sync-marketplace.mjs`.
   - Update `skills/afk-claude-review/SKILL.md` (preserving
     `scripts/design-gate.test.mjs:103` constraint),
     `skills/afk/references/external-review.md`,
     `skills/afk/references/kickoff.md`, `README.md`, and
     `templates/afk-config.example.md`.

**Explicit non-goals**:

- Running non-Claude models through `afk-claude-review`.
- Treating `claude` CLI and `agy` Claude as separate reviewer families.
- Reading `claude` or `agy` credential files during local presence probing.
- Changing built-in `gates: codex` or `priority` defaults.
- Modifying `gemini-gate.mjs` observable behavior or CLI contract.

## Observed CLI behaviour (`agy` 1.5.21, macOS arm64, 2026-12-02)

- Official installer (`https://antigravity.google/cli/install.sh`) installs
  `agy` at `~/.local/bin/agy` (older installs used `~/.gemini/bin/agy`).
- `agy models` lists:
  `claude-opus-5-5-low`, `claude-opus-5-5-medium`, `claude-opus-5-5-high`,
  `claude-sonnet-5-5-low`, `claude-sonnet-5-5-medium`, `claude-sonnet-5-5-high`.
- Effort tier is composed into the model ID identically to Gemini models.
- Live headless run (`agy --model claude-opus-5-5-high --mode plan --sandbox`,
  2026-12-02) confirmed `init.model` echoes `"claude-opus-5-5-high"` verbatim,
  `read_file` succeeds, and calling `run_command` is auto-denied under
  `denied_actions: [{"action":"command"}]` and aborts the turn with an empty
  response — motivating the explicit prohibition in `AGY_TOOLS_CLAUSE`.

## Assumptions (unverified until live smoke)

- **A1 `agy` `init.model` echo for Claude models.** Assumed to echo
  `claude-opus-5-5-high` verbatim just as observed for `gemini-4-*` in #145.
  Verified by the live smoke review before PR readiness.
- **A2 `agy` rate-limit wording for Claude models.** Same as #145 A1: error
  strings matching `429`, `rate limit`, `quota`, or `resource exhausted` map to
  rate-limit `SKIPPED`; unrecognized errors fail visible as `ERROR`.
- **A3 `agy` effort tiers for Claude models.** `agy models` currently lists
  `low`, `medium`, `high` for Claude 5.5 (not `xhigh`/`max`). `model-select.mjs`
  retains `['low', 'medium', 'high', 'xhigh', 'max']` for forward compatibility;
  requesting an unlisted tier fails safely as `model_unavailable` `SKIPPED`
  from `agy` rather than silently downgrading.
- **A4 Read-only boundary on `agy`.** Same as #145: `--mode plan` + `--sandbox`
  and prompt prohibition are not enforced by tool allowlist construction, and
  `agy` may write conversation/plan state under `~/.gemini/antigravity-cli/`.
  Documented explicitly in `skills/afk-claude-review/SKILL.md`.

## Approach

1. Extract shared `agy` invocation, stream-json parser, `init.model`
   verification, delegation check, and skip/error classification from
   `skills/afk-gemini-review/gemini-gate.mjs` into `lib/gate/agy.mjs`, keeping
   `gemini-gate.mjs` behavior identical.
2. Add `lib/gate/machine-prefs.mjs` for strict, fail-closed, atomic
   machine-level preferences outside the plugin and repository, with a small
   CLI for `--get`/`--set`/`--clear`.
3. Add `lib/gate/claude-backend.mjs` to parse `--backend`, read
   `CLAUDE_REVIEW_BACKEND` / `CLAUDE_GATE_BIN` / `CLAUDE_AGY_BIN` / machine
   prefs, probe local executable presence (`PATH`-based + explicit path `isFile`
   checks, zero credential reads), resolve the backend or emit
   `choice_required`, and provide a read-only CLI for kickoff.
4. Extend `lib/gate/model-select.mjs` (JS API and CLI) so `--family claude`
   accepts optional `--backend <claude|agy>`, applying `claude-*` family
   restriction, `agy`-aligned aliases (`opus`, `sonnet`), and
   `composeEffortInModelId` when `backend === 'agy'`.
5. Wire `claude-gate.mjs` with the two-stage validation order in §2, calling
   `receipt.capture({ selection })` once with the final backend selection, and
   dispatching either to the existing `claude` CLI path (unchanged prompt/argv)
   or to `runAgyReview` in `lib/gate/agy.mjs`, annotating unavailability skips
   with the non-automatic alternative-backend note when present.
6. Update `scripts/gate-test-env.mjs` to scrub `CLAUDE_AGY_` and
   `AFK_MACHINE_PREFS_PATH` and set `AFK_GATE_NO_MACHINE_PREFS: '1'`, update
   `scripts/gate-test-env.test.mjs`, convert raw `process.env` calls in
   `scripts/claude-gate.test.mjs` (`:228, :260, :894, :901`) to `gateTestEnv()`,
   and pin `CLAUDE_REVIEW_BACKEND: 'claude'` in existing Claude-CLI tests in
   `scripts/claude-gate.test.mjs` (including `:494, :518, :839, :919`) and
   `scripts/review-input-boundaries.test.mjs` (`:33-37`), keeping all existing
   tests hermetic on `agy`-only and both-installed hosts.

Alternatives rejected:

- **Creating a separate `afk-agy-opus-review` skill/family.** Rejected because
  Opus via `claude` CLI and Opus via `agy` are the same `claude` model family;
  splitting them risks accidental double-Claude reviews and fragments role
  flags/profiles.
- **Silently falling back from `claude` CLI to `agy` on 429/auth.** Rejected by
  operator requirement: switching billing/quota channels must be explicit.
- **Probing `~/.claude` or `~/.gemini` credential files during auto-detect.**
  Rejected: violates the repo's narrow local-presence and credential-isolation
  boundary and breaks across CLI updates/keychains.
- **Sharing `GEMINI_GATE_BIN` inside `claude-gate.mjs`.** Rejected (D5):
  couples a Gemini-only setting into Claude backend resolution and triggers
  unexpected `choice_required` errors.

## Files to change

| Path | Change | Reason |
| --- | --- | --- |
| `lib/gate/agy.mjs` | add | Shared `agy` runner, stream-json parser, identity & delegation checks |
| `lib/gate/machine-prefs.mjs` | add | Strict, atomic machine-level preference store + CLI (`--get`/`--set`/`--clear`) |
| `lib/gate/machine-prefs.test.mjs` | add | Unit tests for prefs path, XDG relative ignore, symlink/size/key fail-closed, atomic write, clear, CLI |
| `lib/gate/claude-backend.mjs` | add | Backend resolution precedence, local presence probe, choice-required, read-only kickoff CLI |
| `lib/gate/claude-backend.test.mjs` | add | Unit tests for all backend resolution paths, explicit-path checks, POSIX `X_OK`/dir rejection, CLI |
| `lib/gate/model-select.mjs` | edit | Optional `backend: 'agy'` support in API and `--backend` CLI flag for `claude` family |
| `lib/gate/model-select.test.mjs` | edit | Add tests for `claude` + `backend: 'agy'` composition, aliases, CLI `--backend`, non-Claude refusal |
| `skills/afk-gemini-review/gemini-gate.mjs` | edit | Import shared `lib/gate/agy.mjs` (no duplicated stream-json/delegation logic) |
| `skills/afk-claude-review/claude-gate.mjs` | edit | Two-stage validation, `--backend`, machine-pref/auto resolution, `agy` dispatch, alt-backend skip note |
| `scripts/gate-test-env.mjs` | edit | Scrub `CLAUDE_AGY_` and `AFK_MACHINE_PREFS_PATH`; set `AFK_GATE_NO_MACHINE_PREFS: '1'` |
| `scripts/gate-test-env.test.mjs` | edit | Pin scrubbing of new env vars and `AFK_GATE_NO_MACHINE_PREFS` |
| `scripts/claude-gate.test.mjs` | edit | Convert raw `process.env` to `gateTestEnv()`; pin `CLAUDE_REVIEW_BACKEND: 'claude'` in existing Claude-CLI tests; add full stub-`agy`, choice-required, override, receipt, and no-silent-fallback tests |
| `scripts/review-input-boundaries.test.mjs` | edit | Pin `CLAUDE_REVIEW_BACKEND: 'claude'` in Claude preview helper for hermeticity on both-installed/agy-only hosts |
| `skills/afk-claude-review/SKILL.md` | edit | Document `agy` backend, `--backend`, `CLAUDE_AGY_BIN`, machine prefs, read-only caveat, no-silent-fallback |
| `skills/afk/references/external-review.md` | edit | Document `claude` backend selection, `model-select.mjs --backend`, machine default prompt, `choice_required`, and interactive/unattended unavailability rules |
| `skills/afk/references/kickoff.md` | edit | Note probing and restating resolved Claude backend (`claude` CLI vs `agy`) at step 7 |
| `README.md` | edit | Update Claude role table/setup with `agy` backend and machine preference notes |
| `templates/afk-config.example.md` | edit | Keep comments accurate if affected (no new consuming config key) |
| `.claude-plugin/marketplace.json` (+ synced manifests via `npm run sync`) | edit | Bump `afk-skills` version `1.4.2` -> `1.4.3` |

## Execution surface

- **Allowed writes**: only the files listed in the table above plus this spec
  (`docs/designs/specs/2026-12-02-claude-agy-backend.md`) and `.afk/runs/2026-12-02-issue-148/`.
- **Generated outputs**: `node scripts/sync-marketplace.mjs` regenerates
  `plugin.json`, `package.json`, `.codex-plugin/plugin.json`,
  `.agents/plugins/marketplace.json`, and `.github/plugin/marketplace.json`
  from `.claude-plugin/marketplace.json`.
- **Executed checks**: `node --test`, `node scripts/sync-marketplace.mjs --check`,
  `node scripts/lint-skills.mjs`, `node scripts/check-links.mjs`,
  `node scripts/scan-provenance.mjs`, plus one live smoke of `claude-gate.mjs
  --backend agy --implementer gemini` against this repo (verifying `git status`
  remains clean afterward).

## Risk assessment

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Existing `claude-gate.test.mjs` or `review-input-boundaries.test.mjs` fails on hosts with `agy` (or both CLIs) installed | High (this host has `agy` only) | Test suite failure | Hermetic `AFK_GATE_NO_MACHINE_PREFS` in `gateTestEnv`, convert raw `process.env` calls, pin `CLAUDE_REVIEW_BACKEND: 'claude'` in Claude-CLI tests; synthetic `PATH` in backend-detection tests |
| `gemini-gate.mjs` behavior drifts during shared `lib/gate/agy.mjs` extraction | Low | Regression in Gemini gate | Keep exact error/skip text and classification order; existing `scripts/gemini-gate.test.mjs` + `review-receipt-gates.test.mjs` must pass unmodified |
| Corrupt or symlinked `preferences.json` silently falls back to wrong channel | Low | Unexpected billing channel | `O_NOFOLLOW`, `isFile()`, 16 KiB cap, strict key/version/value validation, fail closed with `ERROR` naming file path |
| `agy` receives a non-Claude model ID (e.g. `gemini-4-neon-high`) through `CLAUDE_REVIEW_MODEL` | Low | Breaks reviewer independence | Enforce `/^claude-[A-Za-z0-9._-]*\d[A-Za-z0-9._-]*$/` before spawn + verify exact `init.model` echo |
| Receipt profile mismatch when `claude` runs via `agy` | Medium | Receipt checker rejects valid run | `model-select.mjs --backend agy` + single deferred `receipt.capture({ selection })` after backend resolution |

## Test plan

1. `lib/gate/machine-prefs.test.mjs`: default path resolution (XDG absolute vs
   relative ignored / APPDATA / HOME / `AFK_MACHINE_PREFS_PATH` / empty
   homedir), missing file, atomic write + read back, `--clear` removes file
   when empty, `{ "version": 1 }` treated as unset, corrupt JSON / unknown key /
   wrong version / invalid backend value / directory / symlink / >16 KiB fail
   closed, CLI `--get`/`--set`/`--clear`.
2. `lib/gate/claude-backend.test.mjs`: precedence order (`--backend` >
   `CLAUDE_REVIEW_BACKEND` > single `CLAUDE_GATE_BIN`/`CLAUDE_AGY_BIN` >
   machine-pref > auto-detect), `GEMINI_GATE_BIN` ignored, whitespace-only env
   treated as unset, invalid/duplicate `--backend` and invalid env fail closed,
   local presence matrix (claude-only, agy-only, both -> `choice_required`,
   neither -> unavailable), explicit missing/directory path rejected on both
   Windows and POSIX, POSIX `X_OK` + symlink allowed + directory rejected,
   alternative-backend presence flag, read-only CLI output.
3. `lib/gate/model-select.test.mjs`: `claude` with `backend: 'agy'` default
   (`claude-opus-5-5-high`), `--model opus --effort low` ->
   `claude-opus-5-5-low`, `--model sonnet` -> `claude-sonnet-5-5-high`,
   trailing effort suffix conflict vs override, non-`claude-*` refusal
   (`gemini-4-neon-high`, `gpt-6.1-sol`, `gemini-pro-orchestrator`), CLI
   `--family claude --backend agy` success and `--family codex --backend agy`
   refusal.
4. `scripts/claude-gate.test.mjs`:
   - All existing `claude` CLI tests stay green (isolated from host `agy` and
     machine prefs).
   - New `agy` backend tests using stub `agy`: success verdict between
     `CLAUDE REVIEW` markers, exact `agy` argv (`--input-format stream-json`,
     `--output-format stream-json`, `--model claude-opus-5-5-high`, `--mode
     plan`, `--sandbox`, `--print-timeout`), stdin NDJSON payload, prompt uses
     `agy` read-only clause (not `Read,Grep,Glob`), design mode (`SOUND`),
     identity mismatch -> `ERROR`, delegation step -> `ERROR`, timeout/exit 3 ->
     `ERROR`, rate-limit/auth/unknown-model -> `SKIPPED` without invoking
     `claude` stub (proving no silent fallback) + alternative-backend note when
     `claude` stub is present, `--review-receipt` with `model-select.mjs
     --backend agy` passes `checkReviewReceipts`.
   - Both `claude` and `agy` on synthetic `PATH` with no preference -> non-zero
     `choice_required` `ERROR`; saving preference via `machine-prefs.mjs` makes
     subsequent runs succeed automatically; `--backend` overrides without
     mutating preference file; `CLAUDE_REVIEW_GATE=off` and `--implementer
     claude` still skip cleanly even when both CLIs are present.
5. Full regression: `node --test`, `sync-marketplace.mjs --check`,
   `lint-skills.mjs`, `check-links.mjs`, `scan-provenance.mjs`.
6. Live smoke: `node skills/afk-claude-review/claude-gate.mjs --backend agy
   --implementer gemini --base main` (and actual outer gate review of this PR).

## Handoff notes

- Preserve the literal regex `/Buffer\.byteLength\(diff, 'utf8'\)/` in
  `skills/afk-claude-review/claude-gate.mjs` (`scripts/claude-gate.test.mjs:870`).
- Preserve `/ERROR: .*alias/` wording when an alias is passed via
  `CLAUDE_REVIEW_MODEL` (`scripts/claude-gate.test.mjs:414`).
- Preserve `scripts/design-gate.test.mjs:103` rule forbidding
  `claude-gate.mjs" --implementer` in `skills/afk-claude-review/SKILL.md`.
- Keep `selection.sources` strictly `{ model, effort }` for
  `lib/gate/review-receipt.mjs:431`.

## Debate

Round 1 (independent critic subagent, same model family as author):

- D1 (P1, supported): `model-select.mjs` CLI lacked `--backend`, which would
  cause `review-receipt.mjs` to reject driver-managed `claude`-on-`agy`
  receipts on `expected.model` mismatch. Fixed: added `--backend <claude|agy>`
  to `model-select.mjs` CLI in §3, acceptance criteria, Files table, and test
  plan.
- D2 (P1, supported): Early `resolveReviewSelection` + `receipt.capture` before
  `guardFor` and backend resolution conflicted with `agy` receipts and
  per-backend validation rules. Fixed: specified two-stage validation order in
  §2 with single deferred `receipt.capture({ selection })` after final backend
  resolution.
- D3 (P1, supported): `resolveCliBin` returns explicit Windows paths verbatim
  without checking `isFile()`, and POSIX `X_OK` matches directories. Fixed:
  tightened `hasCliExecutable` in §1.5 to verify `statSync().isFile()` for
  explicit Windows paths and symlink-following `isFile()` + `X_OK` on POSIX.
- D4 (P2, supported): `DEFINITIONS.claude.aliases.sonnet` (`claude-sonnet-5`)
  would expand to unavailable `claude-sonnet-5-high` on `agy`. Fixed: added
  `agy`-aligned alias map (`opus: 'claude-opus-5-5'`, `sonnet:
  'claude-sonnet-5-5'`) in §3 while leaving `claude` CLI aliases unchanged.
- D5 (P2, supported): Probing `GEMINI_GATE_BIN` inside `claude-backend.mjs`
  coupled Gemini-only configuration into Claude `choice_required` errors and
  left `agy` spawn binary unspecified. Fixed: scoped Claude backend overrides
  strictly to `CLAUDE_GATE_BIN` and `CLAUDE_AGY_BIN` in §1.3, §1.5, and spawn
  selection.
- D6 (P2, supported): `machine-prefs.mjs` lacked relative `XDG_CONFIG_HOME`
  rejection, `O_NOFOLLOW`/size cap, strict key validation, `--clear` semantics,
  and empty-`homedir()` behavior. Fixed: tightened §1.4 and test plan.
- D7 (P2, supported): Unisolated `process.env` calls and unpinned
  `--print-args`/`--print-prompt`/over-budget/Windows tests in
  `scripts/claude-gate.test.mjs` and `scripts/review-input-boundaries.test.mjs`
  would fail on `agy`-only or both-installed hosts. Fixed: updated Approach,
  Files table, Risk assessment, and Test plan.
- D8 (minor, supported): Unattended AFK disposition of `choice_required` and
  kickoff backend probe command were unspecified. Fixed: classified
  `choice_required` as non-transient configuration error in §5 and added a
  read-only CLI to `lib/gate/claude-backend.mjs` in §1.

Round 2 (same critic, revalidating by name): D1–D8 all confirmed resolved; no
new findings. No revision needed, ending the debate.
