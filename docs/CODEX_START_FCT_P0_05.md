# Codex kickoff - FCT-P0-05 (THIS TASK ONLY)

You are the implementation agent for **Mobile Game Agent Factory - Unity-first**. The user reports that FCT-P0-04 is complete. Treat that as a status report, not proof that local migrations or acceptance checks have passed.

## Sources of truth (read before editing)

1. `docs/architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md` - APPROVED; do not change any ADR.
2. `docs/implementation/FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json` - use the exact `FCT-P0-05` task contract.
3. `docs/implementation/MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md` - human-readable task contract.
4. Existing P0-02 configuration, P0-03 validators/contracts, and P0-04 migrations/repositories, particularly `review_actions.human_feedback`, `task_attempts.human_feedback`, and `task_attempts.source_review_action_id`.

## Current assignment

**Implement only FCT-P0-05 - State machine and human approval guards.**

- Dependencies: `FCT-P0-03`, `FCT-P0-04`.
- Target: existing Windows PowerShell / Node.js + TypeScript + pnpm monorepo and PostgreSQL persistence layer.
- Outputs: `packages/core/src/workflow/` and durable event/audit transitions using existing repository interfaces.
- Keep the Control Plane deterministic and **0 LLM tokens**.
- Before modifying code, inspect existing P0-04 transaction APIs and schema. If the required persistence contract is absent or incompatible, report `BLOCKED` rather than silently redesigning P0-04.

## Required behavior

### 1. Deterministic transitions

Implement a typed transition policy with the approved primary workflow:

`Created -> Ready -> Running -> Static Check -> Human Review -> Completed`

Apply the following failure and review branches:

- `Running -> Failed` and `Static Check -> Failed` only on a recorded execution/compile/build failure.
- `Failed -> Ready` only if the configured retry/turn/token policy permits another attempt; otherwise `Failed -> Blocked`.
- `Human Review -> Completed` only after an explicit human approval action when review is required.
- `Human Review -> Ready` for `Reject / Rework`, creating a **new attempt**.
- `Human Review -> Blocked` when the human explicitly chooses block.
- Do **not** add a `Created -> Failed` transition or accept any unlisted transition by default.

A transition must be checked against current persisted state, actor/authority, approved spec revision, task/attempt version, and configured policy. Reject stale or unauthorized transitions with explicit errors. Preserve atomicity and idempotency via P0-04's transaction APIs; avoid duplicate attempts or review events on repeated requests.

### 2. Human approval gates

- Spec revision approval is **independent** of task/output review and is mandatory before any production task can enter `Ready`/`Running`, regardless of review mode.
- Approval must reference the exact immutable spec revision/hash. Never infer approval from a task status, a static check, or a mutable `latest` pointer.
- No automatic human review decisions; record a real actor, action, target task/attempt, revision and timestamp.
- Feature completion/release must require the relevant milestone or end-of-feature human approval. Static Check PASS alone is never feature/release approval.

### 3. Configurable `review_gate_mode`

Honor the P0-02 policy, restricted to `per_task` or `milestone_only`:

- `per_task`: after Static Check PASS, every task waits for explicit `Human Review` before its dependencies may be released.
- `milestone_only`: after Static Check PASS, a **non-milestone** task may satisfy dependency-release conditions without an individual human review; milestone and end-of-feature tasks still wait for `Human Review` approval.
- Read milestone/end-of-feature flags from approved P0-03 task contracts. Never fabricate an approval event for a bypassed non-milestone task.
- Implement/expose the deterministic eligibility/guard result for the future P0-06 scheduler; do **not** implement scheduling, dependency graph traversal or resource leases in P0-05.
- If the present state model cannot represent this distinction safely, prefer a separately derived `dependency_releasable`/equivalent predicate from static-check and review status instead of silently treating static-check PASS as human approval. Report any necessary contract adjustment explicitly.

### 4. Reject / Rework feedback and attempts

- Require a **nonempty** `human_feedback` note for Reject/Rework (CLI/UI may call the input `review_note`).
- In **one database transaction**, append a review action with the decision/feedback/actor/task/attempt/revision/timestamp, create the next attempt in `Ready`, and snapshot that latest review action's `human_feedback` with `source_review_action_id` on the new attempt.
- Retain previous review actions and attempts unchanged; do not copy prior conversation history.
- Blocking is an explicit action; never turn a reject into a silent completion or automatic repair loop.
- The scoped worker packet carrying only the **latest** feedback belongs to FCT-P0-09, and the full human-review CLI/manual QA flow belongs to FCT-P2-02. Do not implement those here.

### 5. Retry limits and failure semantics

- Respect the established policy of **at most 1-2 compile retries** and hard token/turn bounds without adding LLM scheduling logic.
- On exceeding allowed attempts or hard limits, transition to `Blocked`, preserving the failure reason and audit history.
- Use existing policy/config and attempt records wherever possible. P0-10 will provide richer budget and error-slicing enforcement; avoid duplicating that future module.

## Definition of Done - report real evidence

- [ ] Typed workflow/state transition logic exists in `packages/core/src/workflow/` and is deterministic.
- [ ] Invalid transitions, stale revisions, and unauthorized human actions are rejected.
- [ ] Only `Running` and `Static Check` can enter `Failed`; retries return to `Ready` within budget, otherwise `Blocked`.
- [ ] Reject/Rework persists nonempty `human_feedback` and a linked new attempt atomically; prior audit records remain immutable.
- [ ] `per_task` and `milestone_only` apply their distinct review/dependency-release rules while requiring spec approval in both modes.
- [ ] Milestone/feature completion cannot bypass explicit human approval.
- [ ] Existing P0-04 persistence contracts are reused instead of building a parallel state store.
- [ ] Typecheck/compile/lint and database migration checks run where feasible; provide **actual commands and exit codes**. Do not label runtime database behavior PASS if PostgreSQL was unavailable; use `NOT_VERIFIED`.
- [ ] No automated QA/test suites, no AI QA agent, no new engine, and no ADR changes.

## Scope exclusions and safeguards

- **Do not implement FCT-P0-06** (DAG scheduler/resource leases), FCT-P0-09 (scoped packets), FCT-P0-10 (complete retry budget/error slicing), FCT-P0-11 (CLI), or FCT-P2-02 (full manual review flow).
- Do **not** add or run unit/integration/functional/visual test runners, automated game QA, test reports, or screenshots/videos. Static typecheck, schema validation, compilation, and migration verification are allowed as technical checks; any human manual inspection must be reported as manual.
- Do not edit Unity `.unity`/`.prefab` YAML or add a second engine.
- Do not leak secrets to source, output, prompts, or logs.
- **Do not create a Git commit**. Preserve changes for the user's diff review.

## Completion report and stop condition

Return:

1. Changed files and design of the workflow API/transition rules.
2. A transition matrix, including `per_task` vs `milestone_only`, `Reject/Rework`, `Failed/Blocked`, and approval guards.
3. How the P0-04 transaction saves review event plus the new rework attempt in one atomic operation.
4. Commands and real exit codes; `PASS`/`FAIL`/`NOT_VERIFIED` for each Definition of Done item.
5. `git status --short`, concise diff summary, risks, assumptions and blockers.

**STOP after FCT-P0-05.** Wait for explicit human review/approval before starting `FCT-P0-06`.
