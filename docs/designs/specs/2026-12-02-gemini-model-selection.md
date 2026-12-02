# Gemini model selection: Neon, Carbon, Hydrogen and effort tiers

## Problem

`afk-gemini-review` defaults to `gemini-4-argon-high`. The Antigravity CLI no
longer offers that model, so the default gate ends in a model-unavailable
`SKIPPED` on every run and the role always falls back. Gemini is also the only
CLI family whose model cannot be chosen per run: role flags carry model and
effort qualifiers for Codex and Claude only, and the Gemini gate takes neither
`--model` nor `--effort`.

## Observed CLI behaviour (agy 1.5.21, macOS arm64, 2026-12-02)

`agy models` lists, for a signed-in account:

| Model | Tiers |
| --- | --- |
| `gemini-4-neon-*` | `low`, `medium`, `high`, `xhigh` |
| `gemini-4-carbon-*` | `low`, `medium`, `high` |
| `gemini-4-hydrogen-*` | `low`, `medium`, `high`, `xhigh` |
| `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator` (Carbon), `gemini-pro-orchestrator-argon` | none |
| `claude-opus-5-5-*`, `claude-sonnet-5-5-*` | `low`, `medium`, `high` |

`agy --help` now lists `--effort (low|medium|high|xhigh|max)`.

All probes sent a one-line prompt through the gate's own transport
(`--input-format stream-json --output-format stream-json --mode plan
--sandbox`) from an empty scratch directory.

| Probe | Result |
| --- | --- |
| `--model gemini-4-neon-high` | exit 0; `init.model` is `gemini-4-neon-high`; steps `user_input`, `agent_response`; `result.status: "SUCCESS"` |
| `--model gemini-4-carbon-high` | same shape; `init.model` is `gemini-4-carbon-high` |
| `--model gemini-4-hydrogen-low` | same shape; `init.model` is `gemini-4-hydrogen-low` |
| `--model gemini-4-argon-high` | exit 1, no `init`; `result.error`: `invalid model selection (…): model gemini-4-argon-high is not recognized as a known model or custom model in settings` |
| `--model gemini-4-carbon-xhigh` (a tier Carbon does not have) | the same `not recognized as a known model` error |
| `--model gemini-4-neon --effort xhigh` | exit 0; `init.model` is `gemini-4-neon` — the effort is absent from the stream |
| `--model gemini-4-neon-high --effort low` | exit 1; `--model gemini-4-neon-high conflicts with --effort=low` |
| `--model gemini-pro-orchestrator-neon` | exit 0; `init.model` is `gemini-pro-orchestrator-neon` — the ID names no versioned model |

The event and step shapes are the ones recorded for agy 1.5.5 in
[the transport design](2026-11-11-gemini-agy-gate.md); the gate's parser needs
no change.

## Decisions

1. **Default `gemini-4-neon-high`.** Neon is the model Antigravity itself
   defaults to and `high` matches the Codex and Claude reviewer defaults.
   Carbon stays one qualifier away.
2. **The effort travels in the model ID, not in `--effort`.** With
   `--model <base> --effort <tier>` the `init` event names only the base, so a
   run could not show which tier answered. With the suffixed ID the existing
   identity check covers the tier too. The gate therefore never passes
   `--effort` to `agy`.
3. **Gemini joins the shared selection helper.** `lib/gate/model-select.mjs`
   gains a `gemini` definition, so the gate accepts `--model` / `--effort`,
   reads `GEMINI_REVIEW_MODEL` / `GEMINI_REVIEW_EFFORT`, and role flags accept
   qualifiers (`-gemini carbon high`). No second selection path is added.
   - Aliases (flag and qualifier only, as for Claude): `neon` →
     `gemini-4-neon`, `carbon` → `gemini-4-carbon`, `hydrogen` →
     `gemini-4-hydrogen`.
   - Efforts: `low`, `medium`, `high`, `xhigh`, `max` — the set `agy --effort`
     documents. Which tiers a model has is the account's answer, not the
     helper's: an absent tier is the existing model-unavailable `SKIPPED`.
   - A model value may be a base ID or a full ID ending in an effort. The
     suffix is an effort stated at that model's source. Fields still resolve
     flag > environment > default; when an explicit effort and a suffix come
     from the same source and differ, selection is an `ERROR` (the CLI refuses
     the same combination). `GEMINI_REVIEW_MODEL=gemini-4-neon-high`, the
     documented form so far, keeps working.
   - The resolved selection is the full wire ID plus its effort
     (`gemini-4-neon-high`, `high`). The receipt records both, and the wire ID
     is what the `init` event must equal.
4. **Only a versioned `gemini-*` ID is accepted, as before.** The pattern moves
   into the shared definition (one definition, not two). Orchestrator IDs fail
   it on purpose: they carry no version and do not name the model that
   answers, and an orchestrator exists to delegate, which the gate refuses.
   The error now says so.
5. **Unchanged:** transport, plan mode and sandbox, the delegation allowlist,
   skip/error classification, the opt-in selection rules, the built-in role
   sequence and fallback pool.

## Not in this change

- **Antigravity as the host that drives afk.** `agy plugin validate .` reads
  the existing manifest and finds the 13 skills, and reports that it does not
  load `hooks/hooks.json`. No install or run under that host was exercised, so
  no host claim is added.
- **A Gemini provider for `afk-agent-relay`.** The relay calls tool-less HTTP
  APIs; `agy` starts a full agent session (about 11k input tokens before the
  prompt in the probes above).
- **Gemini in the built-in fallback pool.** That is a default-profile decision
  for the operator, not a consequence of new model names.

## Files to change

| Path | Change |
| --- | --- |
| `lib/gate/model-select.mjs` | `gemini` definition; suffix-effort resolution |
| `lib/gate/model-select.test.mjs` | selection, alias, conflict and qualifier cases |
| `skills/afk-gemini-review/gemini-gate.mjs` | use the shared selection; drop the local default and pattern |
| `scripts/gemini-gate.test.mjs` | new default, flags, environment, conflict, orchestrator refusal |
| `scripts/review-receipt-gates.test.mjs`, `lib/gate/review-receipt.test.mjs` | fixtures name the new default and its effort |
| `skills/afk-gemini-review/SKILL.md`, `skills/afk/references/external-review.md`, `README.md` | model list, knobs, qualifiers |
| `.claude-plugin/marketplace.json` → `node scripts/sync-marketplace.mjs` | 1.4.1 → 1.4.2 |

## Test plan

Stub `agy` only; CI makes no live call.

- defaults resolve to `gemini-4-neon-high` / `high`, and that ID is the
  `--model` value on argv with no `--effort`;
- each alias with each source of effort composes the expected wire ID;
- a full ID in the environment still selects itself; a flag effort outranks an
  environment suffix; a flag suffix outranks an environment effort;
- same-source conflicts (`--model gemini-4-neon-high --effort low`, and the
  environment pair) are errors before any spawn;
- `claude-*`, `gpt-*`, unversioned and orchestrator IDs are errors before any
  spawn; an alias in the environment is refused;
- qualifiers `carbon high` / `high carbon` return the helper flags and leave
  following prose alone;
- a clean Gemini receipt still passes `checkReviewReceipts` and records the
  wire ID and effort.

A live review of this branch through the gate runs locally before merge.

## Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Google retires or renames a model again | the default skips, as Argon does today | the skip names `agy models`; one constant to change |
| A future Gemini ID without an effort tier | unreachable through composition | none added now; no such ID is offered |
| `max` named for a model without that tier | model-unavailable `SKIPPED`, then fallback | the skip message quotes the ID that was refused |
