# Codex kickoff — FCT-P0-03 (THIS TASK ONLY)

You are implementing **Mobile Game Agent Factory — Unity-first**.

## Sources of truth
1. `docs/architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md` — APPROVED; do not modify its ADRs.
2. `docs/implementation/FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json` — implementation task contracts; do not confuse this with the generated runtime `TASKS.json`.
3. `docs/implementation/MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md` — implementation details and acceptance criteria.
4. Existing repository code, including the **FCT-P0-02** configuration/policy implementation.

## Current assignment
**Implement only `FCT-P0-03` — Define JSON Schemas for runtime specs and `TASKS.json`.**

**Prerequisites:** `FCT-P0-01` and `FCT-P0-02` have been reviewed and committed by the user. If they are incomplete or incompatible, report `BLOCKED` and stop rather than silently building replacements.

## Required deliverables
- `schemas/tasks.schema.json` — versioned schema for per-feature runtime `TASKS.json`.
- `schemas/asset-manifest.schema.json` — versioned schema for `ASSET_MANIFEST.json`.
- `packages/contracts/src/validators/` — deterministic schema and cross-field/DAG validation code, with reusable typed errors/diagnostics.
- Define the **revision-linked metadata contract** for `GDD.md` and `TECH_SPEC.md` (a machine-readable metadata header or companion manifest), using the minimal additions needed to satisfy the approved backlog.

## Validation requirements
1. Check `schema_version` and required fields; reject malformed or unsupported versions explicitly.
2. Reject duplicate task IDs, nonexistent `depends_on` references, self-dependencies, and cycles in the dependency graph.
3. Validate each task's allowed path scope and reject absolute paths, path traversal (`..`), and paths outside configured allowlists. Account for Windows path separators and drive-qualified paths.
4. Validate handler/complexity combinations without any LLM-based reclassification. The deterministic script path must have **zero LLM tokens/turns**; Codex/Antigravity workers require **positive, valid `max_tokens` and `max_turns`** and policy-compliant compile retry limits.
5. Validate `milestone` / `end-of-feature` flags needed by `review_gate_mode` from FCT-P0-02. Under `milestone_only`, enforce that at least one human-reviewed milestone or end-of-feature gate exists before a feature can complete. Both review modes still require human approval of the exact spec revision before production.
6. Associate GDD/TECH_SPEC metadata with an immutable or uniquely identified approved spec revision. Do not assume an unversioned `latest` document is authoritative.
7. Return deterministic, actionable validation diagnostics (field/path + error code); do not call an AI model, generate/auto-run test suites, or implement later-stage scheduling, database, CLI, or Unity production functionality.

## Scope and technical guardrails
- Reuse the configuration/contracts established by P0-02; avoid duplicate configuration logic or incompatible field names.
- Preserve the APPROVED architecture: 0-LLM Control Plane, Unity-first, no automated QA/tests, human approval gates, and no manual YAML edits to Unity `.unity` / `.prefab` files.
- `TASKS.json` in this task is **runtime data for an individual game feature**; do not overwrite or interpret `FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json` as runtime tasks.
- Favor concise schemas and simple deterministic validators over a broad framework. Do not add dependencies unless justified.
- Do not store credentials in code, examples, diagnostics, or logs.
- Run static checks only (for example, package typecheck/compile/lint); no automated QA or test runners.
- **Do not create a Git commit**. Leave the working tree ready for human diff review.

## Definition of Done (report each as PASS / FAIL / NOT_VERIFIED)
1. Both required JSON Schema files exist, have a version, and can be loaded.
2. The validator rejects duplicate IDs, missing dependencies, cycles, and out-of-scope/path-traversal inputs.
3. Deterministic work is constrained to zero LLM usage; LLM work requires valid token/turn budgets and approved handler labels.
4. Milestone flags and spec-revision metadata satisfy the P0-03 contract and align with the P0-02 review-gate policy.
5. No LLM routing, automated QA/testing, database, scheduler, Unity scene/prefab manipulation, or unrelated modules were introduced.
6. The diff is scoped and reviewable; all actual static-check commands and their exit codes are reported.

## Completion report and stop condition
Report: files added/modified, design/validation decisions, commands and exact exit codes, DoD status table, blockers/risks, and an uncommitted diff summary. Do not assert checks you did not execute.

**STOP after FCT-P0-03.** Wait for the user's review and approval before starting `FCT-P0-04`.
