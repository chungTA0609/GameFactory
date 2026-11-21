# Codex kickoff — FCT-P0-02 (SECOND TASK ONLY)

You are implementing **Mobile Game Agent Factory — Unity-first**, following the already APPROVED architecture.

## Sources of truth

1. `docs/architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md` — approved ADR baseline; do not change it.
2. `docs/implementation/MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md` — implementation sequence and task contract.
3. `docs/implementation/FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json` — machine-readable implementation backlog; this is **not** a runtime feature `TASKS.json`.

## Current assignment

**Implement only `FCT-P0-02` — Configure policies, environment, and secret boundaries.**

Prerequisite: FCT-P0-01 has passed human review and its baseline has been committed. If the previous task is still unreviewed or not committed, report `BLOCKED` and do not proceed.

### Scope

- Inspect the existing monorepo and the FCT-P0-02 contract before making changes. Preserve the existing module boundaries.
- Add a typed, deterministic configuration loader and validation policy in `packages/core/src/config/`, without LLM calls.
- Provide `factory.config.example.yaml` with documented, non-secret examples and `.env.example` containing placeholders only.
- Support configuration for Unity executable/project paths, Git repository/worktree paths, PostgreSQL connectivity, per-task `max_tokens` and `max_turns`, `compile_retries`, rule-based routing policy, task-specific tool allowlists, and `review_gate_mode`.
- `review_gate_mode` must accept **only** `per_task` or `milestone_only`. Working default: `per_task`. Both modes retain mandatory human approval of the exact spec revision before production.
- Validate LLM budgets as **positive integers before an LLM task can become Ready**. Allow `compile_retries` only as 1 or 2 for LLM compile-retry policy; deterministic handlers use no LLM token budget.
- Define and document configuration precedence (file/environment/explicit overrides) without arbitrary silent fallbacks. Distinguish configuration that is required globally from configuration required only by a specific command or workflow stage so the existing placeholder CLI remains usable.
- Resolve secrets only through environment variables or an approved secret store. Never embed actual credentials in examples, repository content, logs, errors, or LLM prompts. Avoid printing resolved configuration containing secret values.
- Make errors actionable with stable error codes for missing or invalid required values.
- Preserve Windows PowerShell/native Node.js/pnpm compatibility, the existing `.gitattributes` policy, and `integrations/*` workspace coverage.

### Out of scope

- No PostgreSQL schema/migrations (FCT-P0-04), task DAG/state machine/scheduler (P0-05/P0-06), worktree manager (P0-07), full runtime CLI/doctor (P0-11), Unity CLI runner (P1-03), Antigravity/Codex integration, or asset pipeline.
- Do not add automated QA, unit/integration/functional/visual test suites, screenshots, or test reports. Static type checking/lint/build are permitted.
- Do not edit Unity scene/prefab YAML or modify any APPROVED ADR.
- Do not make a Git commit. Leave the working tree for human diff review.

## Definition of Done

1. The three expected outputs exist: `factory.config.example.yaml`, `packages/core/src/config/`, `.env.example`.
2. The typed config loader validates relevant settings and emits explicit, stable errors on missing/invalid required configuration.
3. Secrets cannot be exposed by example files, ordinary logs, error messages, or prompt payloads.
4. `review_gate_mode` accepts exactly `per_task`/`milestone_only`; both preserve mandatory spec approval.
5. The model/provider remains configurable rather than hard-coded into workflow logic.
6. `max_tokens`, `max_turns`, and `compile_retries` meet the documented policies for the appropriate handler/stage.
7. Existing workspace installation, static build/typecheck, and placeholder CLI remain functional. Report exact commands and exit codes; do not claim checks that have not been performed.

## Completion report and stop condition

Provide a concise report containing changed-file list, implementation summary, configuration precedence, example config keys, secret-handling precautions, actual static-check commands/exit codes, and PASS/FAIL/NOT_VERIFIED for each DoD criterion. Include risks and a reviewable diff summary.

If required inputs are missing or an architecture conflict is discovered, report `BLOCKED` and the smallest viable proposal. **Stop after FCT-P0-02; do not start FCT-P0-03 without explicit human approval.**
