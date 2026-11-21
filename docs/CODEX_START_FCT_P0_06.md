# Codex kickoff — FCT-P0-06 (THIS TASK ONLY)

You are implementing **Mobile Game Agent Factory — Unity-first**. The user reports that FCT-P0-05 is done; review its implementation before extending it. Do not assume unverified behavior works.

## Sources of truth (read before editing)

1. `docs/architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md` — APPROVED; do not change its ADRs.
2. `docs/implementation/FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json` — the authoritative `FCT-P0-06` task contract and its dependencies.
3. `docs/implementation/MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md` — human-readable task contract.
4. Existing implementations of FCT-P0-03 (schema/validation), FCT-P0-04 (PostgreSQL repositories/transactions), and FCT-P0-05 (state machine/review guards).

## Assignment

**Implement only FCT-P0-06 — DAG Scheduler, Dependencies, and Resource Leases.**

Dependencies: `FCT-P0-03`, `FCT-P0-04`, `FCT-P0-05`.

Work in the existing Node.js/TypeScript/pnpm repository, using native Windows PowerShell. Implement deterministic, code-only orchestration; **zero LLM calls** in the Control Plane.

### Required implementation

1. Add the scheduler under `packages/core/src/scheduler/`, following existing package/repository conventions. Read the **approved runtime feature `TASKS.json`** and its revision; do not use the Factory implementation backlog JSON as a runtime task list. Reuse P0-03 validators; never reclassify tasks with an LLM.
2. Build or consume the validated dependency DAG and derive runnable tasks from persisted task/attempt state, dependency completion, approval state, and available resources. Use approved `TASKS.json` priority fields if the contract defines them. Ensure deterministic tie-breaking and no duplicate dispatch.
3. **Never transition a production task to `Ready` or schedule it unless its exact immutable spec revision has explicit human approval.** Use P0-05 transition guards and P0-04 transaction boundaries rather than writing status fields directly or inventing a parallel state machine.
4. Enforce `review_gate_mode` from approved project/feature policy:
   - `per_task`: dependent tasks unlock only after the predecessor's Human Review approval.
   - `milestone_only`: a non-milestone predecessor can unlock dependents after **Static Check PASS**; milestone/end-of-feature predecessors require Human Review approval. Never infer feature or release approval from intermediate Static Check PASS.
   - In either mode, the initial **spec approval** remains mandatory before production and an end-of-feature milestone must receive human approval before feature/release completion.
5. Implement a **resource lease abstraction** for the Unity Editor/worktree execution slot, backed by the persistence layer if available. Start with **MVP `concurrency=1`**. Lease acquisition must be atomic, identify the owner/task/attempt/slot, and support expiry/heartbeat or renewal, safe release, and recovery. Do not let two tasks hold the same Unity Editor slot simultaneously.
6. Address stale owners and crash recovery: lease expiration alone must not permit concurrent writes by a still-running/stale worker. Apply a lease generation/fencing or equivalent ownership check at every permitted execution boundary and document what the downstream runner must enforce; if safe recovery cannot be guaranteed, block the slot for operator intervention rather than reclaiming it unsafely.
7. Ensure scheduler/repository operations are idempotent under repeated polling or restart. Respect `Failed`/retry and `Blocked` transitions from P0-05/P0-04; **do not** implement new retry policy or the worker execution engine in this task.
8. Provide narrow internal interfaces for the upcoming FCT-P0-07 worktree manager and worker integrations. Keep actual Git worktree switching, Unity CLI invocation, worker execution, queue infrastructure, asset generation, and UI/CLI commands out of scope.

## Definition of Done (manual review / static technical verification)

- [ ] `packages/core/src/scheduler/` contains a deterministic scheduler with explicit contracts for task eligibility, scheduling/claim, and lease lifecycle.
- [ ] A task becomes `Ready` only if all dependency conditions are satisfied **and** its exact spec revision is approved.
- [ ] Both `per_task` and `milestone_only` use the intended dependency-unlock behavior, without bypassing spec or milestone/feature approval.
- [ ] At most one Unity Editor/worktree slot may be assigned at a time for MVP `concurrency=1`; acquisition/release is atomic and idempotent.
- [ ] Lease expiration/crash recovery cannot silently create two active writers. Stale ownership is detected and safe behavior is defined.
- [ ] Repeated scheduling/polling does not create duplicate claims, attempts, or state transitions.
- [ ] Existing P0-03/04/05 APIs and contracts are reused where possible; no extra LLM-driven scheduler or second review-state machine is introduced.
- [ ] TypeScript typecheck/compile and applicable static validation complete, with actual commands, exit codes, and accurate PASS/FAIL/NOT_VERIFIED labels.
- [ ] No automated QA/test suite, no Unity scene/prefab YAML editing, and no changes to APPROVED ADRs.

## Scope constraints

- Do **not** implement FCT-P0-07 (Git worktree manager/Unity Library cache), FCT-P0-08 (diff guardrails), FCT-P0-10 (budget/retry engine), or FCT-P0-11 (CLI/doctor).
- Do **not** create or run unit, integration, functional, visual, screenshot/video, or other automated QA tests. Compilation, typechecking, linting, and schema/static checks are allowed. Any behavioral evaluation must be manually performed and identified as such.
- Do not add speculative infrastructure, extra worktree slots, a Redis requirement, alternative engine adapters, or new ADRs. Use existing PostgreSQL repository conventions.
- Keep secrets out of source, logs, prompts, and commits. Preserve unrelated changes.
- **Do not create a Git commit.** Leave the working tree for the user to review.

## Completion report and stop condition

Report the following:

1. List of created/modified files and the scheduler/lease design in concise terms.
2. Explanation of dependency eligibility for `per_task` and `milestone_only`, including spec and milestone approval guards.
3. Lease safety model (owner, heartbeat/TTL, fencing/recovery) and concurrency assumptions.
4. Actual executed commands and exit codes; PASS/FAIL/NOT_VERIFIED for each Definition of Done item. Distinguish compiled code from behavior not manually verified.
5. `git status --short`, diff summary, blockers, remaining risks, and any assumptions requiring approval.

**STOP after FCT-P0-06.** Do not start FCT-P0-07 without the user's explicit review/approval.
