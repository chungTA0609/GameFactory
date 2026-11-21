# Codex kickoff — FCT-P0-04 (THIS TASK ONLY)

You are implementing **Mobile Game Agent Factory — Unity-first**. This is the next task after the user has completed FCT-P0-03.

## Sources of truth (read before editing)

1. `docs/architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md` — APPROVED; do not modify ADRs.
2. `docs/implementation/FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json` — the exact `FCT-P0-04` task contract.
3. `docs/implementation/MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md` — the human-readable contract and dependencies.
4. Existing implementation from FCT-P0-01, FCT-P0-02 and FCT-P0-03, especially configuration and versioned contract/validator modules.

## Current task

**Implement only FCT-P0-04 — PostgreSQL schema, migrations, and project/spec revisions.**

- Dependencies: `FCT-P0-02`, `FCT-P0-03`.
- Target environment: the existing Windows PowerShell / Node.js + TypeScript + pnpm repository. Do not switch stacks.
- Scope: PostgreSQL persistence and repository/transaction interfaces needed by subsequent deterministic Control Plane tasks.

## Required implementation

1. Introduce a reproducible, versioned PostgreSQL migration setup under `migrations/` (or the existing repository convention). Reuse the project's current database/configuration conventions when available; document any minimum migration tooling choice made within scope.
2. Persist the following entities and relationships, with appropriate identifiers, foreign keys, constraints, and timestamps:
   - Projects and features.
   - Immutable spec revisions identified by a stored content/revision hash; approvals must reference a specific revision, **never** an unstable `latest` pointer.
   - Runtime tasks, dependency references / DAG data, task runs and task attempts.
   - Approval/review actions, append-only audit history, tool usage/cost metadata, and resource leases.
3. Define canonical `human_feedback` storage:
   - `review_actions.human_feedback` (CLI/UI may call it `review_note`).
   - `task_attempts.human_feedback` as the **snapshot** used for a new rework attempt.
   - `task_attempts.source_review_action_id` referencing the originating review action.
   - Review actions preserve task ID, review action ID, attempt ID, actor, spec revision, timestamp, and decision; do not overwrite prior reviews.
4. Provide a safe transaction boundary in the repository layer so that a future **Reject / Rework** transition can atomically persist the review action **and** create the new attempt with the latest `human_feedback` snapshot and `source_review_action_id`. Implement the persistence contract in P0-04; **do not implement the state machine or CLI review workflow** assigned to P0-05/P0-11/P2-02.
5. Provide repository interfaces/implementations under `packages/core/src/repositories/`, using the existing P0-02 config and P0-03 versioned contracts. Use transactions for multi-record state changes and unique constraints / idempotent database operations where applicable, preventing duplicate runs and approvals.
6. Optional: include `docker-compose.dev.yml` **only if needed** for local PostgreSQL. Do not commit credentials. Keep `.env.example` and configuration examples secret-free.

## Definition of Done

- [ ] Schema and migrations cover projects, features, immutable spec revisions, tasks, DAG dependencies, runs/attempts, approvals, audit, usage, and leases.
- [ ] Repository layer preserves persisted state across process restarts (if a PostgreSQL instance is available to verify manually; otherwise mark `NOT_VERIFIED`, not `PASS`).
- [ ] Approvals are bound to immutable revision hashes; no mutable `latest` approval reference.
- [ ] Duplicate runs/approvals are prevented through appropriate keys/constraints and transaction semantics.
- [ ] Review actions retain `human_feedback` plus actor/task/attempt/revision/time identifiers without rewriting past audit events.
- [ ] The rework persistence API can record the latest feedback snapshot and source review action on a new attempt **within one transaction**; transition-policy logic remains for P0-05.
- [ ] Typecheck/compile/static checks succeed where runnable; report actual commands, exit codes and any environmental blockers.
- [ ] No LLM in the Control Plane, no automated QA/test suite, and no unrelated features or ADR changes.

## Scope exclusions and safety rules

- **Do not implement FCT-P0-05** (state machine/approval guards), FCT-P0-06 (scheduler), FCT-P0-11 (CLI), or FCT-P2-02 (manual QA/review workflow).
- **Do not add or run automated QA/tests** (unit, integration, functional, visual, screenshot or video test automation). Schema validation, TypeScript typechecking, migrations and compilation are allowed static/technical work; any database smoke inspection must be performed manually and explicitly reported as such.
- Never expose secrets in source, migrations, prompts or logs.
- Do not edit Unity `.unity`/`.prefab` YAML or add a second engine.
- Preserve files owned by other tasks and do not broaden the work beyond the exact P0-04 contract.
- **Do not create a Git commit.** Keep the working tree available for human diff review.

## Completion report and stop condition

Return:

1. Files created/modified and a concise explanation of the SQL schema and repository transactions.
2. Commands executed with **real exit codes**; note whether PostgreSQL was actually available and migrations applied, and distinguish `PASS`, `FAIL`, `NOT_VERIFIED` for each criterion.
3. Evidence for review-event / rework-attempt feedback linkage and immutable spec revision handling.
4. `git status --short`, a diff summary, unresolved decisions, risks, and blockers.

**STOP after FCT-P0-04.** Do not start FCT-P0-05 until the user reviews and explicitly approves the changes.
