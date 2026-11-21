# Codex Implementation Guide — FCT-P0-07 through FCT-P0-11

**Project:** Mobile Game Agent Factory — Unity-first  
**Phase:** P0 — Foundation  
**Document type:** Sequential Codex assignments with mandatory human review  
**Status:** READY FOR IMPLEMENTATION; not evidence that any task has run  
**Baseline:** `docs/architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md` (APPROVED; do not modify ADRs)

> **Dependency correction — do not skip:** `FCT-P0-11` depends on `FCT-P0-12`. Therefore the executable sequence needed to reach P0-11 is **P0-07 → P0-08 → P0-09 → P0-10 → P0-12 → P0-11**. P0-12 is included as an **explicit intermediate prerequisite**, not as a renumbering or modification of the approved backlog. Do not mark P0-11 complete unless P0-12 is complete and reviewed.

## 1. Authoritative sources and invariants

Read the following **existing repository files** before making changes:

1. `docs/architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md` — approved ADRs; immutable in this effort.
2. `docs/implementation/FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json` — authoritative task contracts and `depends_on`.
3. `docs/implementation/MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md` — readable contracts; must agree with JSON.
4. The implemented P0-01 through P0-06 code, especially contracts, PostgreSQL repositories/transactions, workflow guards, scheduler and lease interfaces.

**Non-negotiable constraints:**

- Control Plane, scheduler, routes, Git/worktree operations, budget checks, diagnostics and CLI must be **deterministic code; zero LLM calls in Control Plane**.
- **Unity-first**. Do not add a second game engine or a general multi-engine runtime now.
- **No automated QA or automated tests**: no unit/integration/functional/visual test suites, screenshot/video bots or generated test reports. Manual human review remains the verification gate. Static checks, typechecking, linting, database/schema validation, Roslyn and Unity compilation are allowed.
- Never edit `.unity` or `.prefab` YAML directly. Future scene/prefab writes must go through Unity Editor C#/MCP; preserve Unity-generated `.meta` files.
- Runtime Factory MVP: **`concurrency=1`, one persistent worktree slot**, one shared `feat/<feature-id>` branch per feature, sequential task commits after **Static Check PASS**. The next dependent task inherits the previous HEAD; record `before_task_ref`. The slot retains its own Unity `Library/` cache and must be lease-locked.
- **Distinct workflow while building the Factory:** Codex must **not automatically commit these P0 implementation tasks**. Leave the working tree for the human to inspect, approve and commit manually. This does not change the runtime Factory's commit policy.
- Preserve `per_task` and `milestone_only` review policies. The **initial spec approval before production** and the **human milestone/feature approval before completion/release** remain mandatory in both modes.
- Use **native Windows PowerShell** with the established Node.js/TypeScript/pnpm toolchain. Respect existing `.gitattributes` and workspace patterns. Never expose secrets in prompts, logs or Git.
- Do not invent passing evidence. Mark unavailable verification `NOT_VERIFIED` or `BLOCKED`, never `PASS`.

## 2. Dependency map and execution order

| Execution step | Task | Approved `depends_on` | Expected scope |
|---|---|---|---|
| 1 | **FCT-P0-07** — Git worktree manager and Unity Library cache | `FCT-P0-01`, `FCT-P0-04`, `FCT-P0-06` | `packages/core/src/worktrees/`, Git scripts |
| 2 | **FCT-P0-08** — Scope/diff guardrails and commit policy | `FCT-P0-03`, `FCT-P0-07` | `packages/core/src/guardrails/`, allow/deny rules |
| 3 | **FCT-P0-09** — Scoped context and content hashes | `FCT-P0-02`, `FCT-P0-03` | `packages/core/src/context/`, packet contract |
| 4 | **FCT-P0-10** — Token/turn budgets, retry and error slicing | `FCT-P0-02`, `FCT-P0-04`, `FCT-P0-05` | `packages/core/src/budget/`, `packages/core/src/diagnostics/` |
| **Prerequisite** | **FCT-P0-12** — Static Check runner contract | `FCT-P0-02`, `FCT-P0-08` | `packages/core/src/static-checks/` |
| 5 | **FCT-P0-11** — Initial CLI and doctor | `FCT-P0-03`, `FCT-P0-04`, `FCT-P0-05`, `FCT-P0-06`, `FCT-P0-07`, `FCT-P0-10`, `FCT-P0-08`, `FCT-P0-12` | `apps/cli/`, `docs/cli-usage.md` |

`FCT-P0-09` has no additional P0-07/P0-08 dependency in the approved JSON; placing it third is an **operator sequence**, not a changed dependency. If an approved task contract changes, stop and request human review; do not rewrite the ADR or backlog silently.

### Mandatory task-by-task protocol

1. **One task per Codex run.** On receiving this document, start with **FCT-P0-07 only**. Do not run later tasks unless the user explicitly tells you to proceed to that task after reviewing the prior one.
2. Verify all dependencies exist in the **current local repository**, not solely in a previous assistant report. Preserve unrelated changes and do not overwrite the user's work.
3. Implement only the selected task contract; do not pre-implement later tasks to make today's task appear complete. Expose narrow interfaces/stubs when a later integration is required.
4. Perform only allowed **static/compile** checks, recording the exact command and exit code. Do not create or execute automated QA/tests.
5. Report changes, acceptance status (`PASS` / `FAIL` / `NOT_VERIFIED`), risks, `git status --short` and diff summary. **No Git commit by Codex.** Stop for human review.
6. After the user reviews and commits the task, a new explicit assignment may begin the next step. Do not continue automatically.

---

## 3. FCT-P0-07 — Fixed Git worktree manager and Unity `Library/` cache

**Dependencies:** `FCT-P0-01`, `FCT-P0-04`, `FCT-P0-06`.  
**Outputs:** `packages/core/src/worktrees/`; narrowly scoped Git worktree scripts/helpers.  
**Assignment:** Implement **only FCT-P0-07**.

### Required implementation

1. Reuse P0-06 lease/resource contracts; manage **one persistent worktree slot** in MVP. Do not allocate multiple Unity writers or introduce P3 parallelism.
2. Use **Option A**: one `feat/<feature-id>` branch for the feature. Each eligible runtime task begins at the existing branch HEAD (including approved predecessor commits). Record `before_task_ref` **before** attempting a task. There is no per-task branch/merge.
3. Guard `checkout`, `switch`, `reset`, worktree removal, and merge operations: refuse while working tree is dirty, Unity Editor/child processes are active, slot is leased, or ownership is uncertain.
4. Keep Unity `Library/` local to the persistent slot and out of Git. Include Unity-generated source and `.meta` files in the permitted tracked artifacts. Do not destroy/recreate `Library/` merely to change feature branches.
5. Persist the task-to-commit SHA/reference link using existing repository APIs. Conflicts or unrecoverable ownership ambiguity must yield `Blocked` for manual resolution; never force-merge silently.
6. Define safe failure recovery: preserve diff/evidence; verify isolated slot, clean ownership, no user changes, no Unity processes or active lease; only then allow rollback to `before_task_ref`. No destructive reset without these checks.
7. Define the runtime **commit-after-Static-Check-PASS** interface; actual guardrail enforcement is implemented in P0-08. **Do not make a commit while implementing P0-07 itself.**

### Manual acceptance / static verification

- [ ] Fixed worktree path, branch strategy, lease/Unity-process guards and `Library/` separation are explicit.
- [ ] Switching or reset is prohibited with dirty changes, active Unity or active/uncertain leases.
- [ ] Runtime task retains `before_task_ref`; successor inherits previous task HEAD; no per-task merge.
- [ ] `Library/` is excluded from commits, while Unity-generated `.meta` files can be tracked.
- [ ] Conflict handling yields `Blocked`; rollback is conditional and non-destructive by default.
- [ ] Typecheck/compile results and actual exit codes are reported; no automated QA/tests.

**Out of scope:** P0-08 diff policy, P0-11 CLI/doctor, automated Unity runner, parallel slots, automatic commits of this implementation task.

---

## 4. FCT-P0-08 — Scope allowlists, diff guardrails and commit policy

**Dependencies:** `FCT-P0-03`, `FCT-P0-07`.  
**Outputs:** `packages/core/src/guardrails/`; minimal allowlist/denylist configuration.  
**Assignment:** Implement **only FCT-P0-08**.

### Required implementation

1. Canonicalize and verify every candidate path against **task-scoped allowlists**. Reject path traversal, unsafe symlinks/reparse points, out-of-repository targets, secret/private files and overbroad wildcard access.
2. Inspect file changes and Git diff **including untracked files**; identify exactly which paths a worker changed. Reject out-of-scope changes with a precise reason saved as task evidence.
3. Block **direct text/YAML editing** of `.unity`/`.prefab`; distinguish trusted Unity Editor-generated changes using a verifiable provenance/operation boundary. Never permit a worker to claim an arbitrary YAML edit was produced by Unity.
4. Provide narrow patch/diff validation for C# and other permitted text files. Avoid rewriting full files when local edits suffice.
5. Expose a guarded runtime commit policy: staged content must match authorized paths, trusted Unity outputs and a recorded **Static Check PASS**. Attach task ID and commit SHA to the task run. Coordinate commit operation with the P0-07 worktree manager.
6. Keep credentials and excluded caches (`Library/`, `node_modules/`, etc.) out of staged content. Never auto-commit the *Factory implementation* in this Codex run.

### Manual acceptance / static verification

- [ ] Unauthorized/out-of-scope and symlink-escaped paths are rejected with evidence.
- [ ] Direct `.unity`/`.prefab` YAML patches are blocked; trusted Unity writes are an explicit separate mechanism.
- [ ] The runtime commit path cannot bypass Static Check PASS or stage unrelated files.
- [ ] Typecheck/compile and lint/static checks report real exit codes; no automated QA/tests.

**Out of scope:** Implementing the actual Unity Editor adapter (P1-03), P0-12 check runner, P0-11 CLI or new automated tests.

---

## 5. FCT-P0-09 — Minimal context indexing and stateless task packets

**Dependencies:** `FCT-P0-02`, `FCT-P0-03`.  
**Outputs:** `packages/core/src/context/`; packet schema/contract and stable prompt-prefix version metadata.  
**Assignment:** Implement **only FCT-P0-09**.

### Required implementation

1. Build deterministic indexes for eligible files and relevant interface signatures with content hashes, tied to the approved spec revision and task file scope. Read only allowed files/file slices.
2. Assemble a minimal packet containing `task_id`, exact `approved_spec_revision`, objective, acceptance criteria, allowed paths, required relevant signatures/file slices, tool allowlist, budget and retry policy, and stable prefix version.
3. Invalidate cached indexes/packets when a relevant file hash, interface, policy version or approved revision changes. Do not send full repository trees or full Project Memory by default.
4. For a **rework** attempt, load **only the most recent `human_feedback`** for that task/revision via `source_review_action_id` recorded by P0-04/P0-05. Include no earlier feedback, unrelated audit trail, previous LLM conversation, or older attempt history.
5. If the source review action is missing, revision-mismatched or invalid, **block** packet creation rather than guessing feedback.
6. Specify a **fresh LLM session per task/attempt**; P0-09 constructs a packet only and does not invoke Codex/Antigravity itself.

### Manual acceptance / static verification

- [ ] Packet includes required task info, constrained file slices/signatures, and scoped tool policy.
- [ ] Hash/revision invalidation is implemented; no uncontrolled repository scanning or memory dump.
- [ ] Rework packet includes only latest linked feedback, not prior conversations or review history.
- [ ] Invalid source-review linkage is blocked and reported explicitly.
- [ ] Typecheck/compile checks have recorded exit codes; no automated QA/tests.

**Out of scope:** Worker execution (P1-08), actual provider prompt-cache API integration (P1-07), full conversational memory system.

---

## 6. FCT-P0-10 — LLM budgets, bounded retries and diagnostic slicing

**Dependencies:** `FCT-P0-02`, `FCT-P0-04`, `FCT-P0-05`.  
**Outputs:** `packages/core/src/budget/`; `packages/core/src/diagnostics/`.  
**Assignment:** Implement **only FCT-P0-10**.

### Required implementation

1. Implement policy validation and accounting for `max_tokens` and `max_turns` per LLM task/attempt. Refuse to start an LLM worker without valid positive limits; deterministic script handlers use zero LLM tokens.
2. Enforce stop-before-next-call decisions using available usage/estimates. Persist input/output/cached-input token usage **when exposed by provider**, with clear `unknown` for unavailable fields.
3. Limit **compile-related retries to 1–2** (configured policy). On exhaustion or budget limit, transition through the existing P0-05 workflow to `Blocked`; do not independently mutate state fields.
4. Extract bounded **diagnostics relevant to the failed task**: error category, source/file/line when available, diagnostic identifiers and narrow stack trace. Cap payload by bytes/tokens. Never send complete `Editor.log`, full stdout/stderr or unrelated source to a worker.
5. Implement clear non-retryable failure classification and safety behavior; failed recovery or unknown budget/lease state must not trigger infinite retries or uncontrolled LLM calls.
6. Document provider nuance: a provider may report usage only after a call completes; never claim a perfectly hard cost ceiling without a provider-enforced output cap.

### Manual acceptance / static verification

- [ ] All LLM tasks have valid positive turn/token budgets; deterministic ones consume no LLM turns.
- [ ] Retry exhaustion/over-budget stops additional calls and results in `Blocked` through workflow guards.
- [ ] Only capped, relevant diagnostics are eligible for retry context; no full Unity logs.
- [ ] Usage records distinguish known versus unavailable input/output/cached-input metrics.
- [ ] Typecheck/compile command outcomes are reported; no automated QA/tests.

**Out of scope:** Codex/Antigravity adapters (P1-05/P1-06), Unity adapter (P1-03), changing approved retry limits.

---

## 7. Mandatory bridge: FCT-P0-12 — Static Check runner contract (before P0-11)

**Why included:** The approved dependency graph states that **P0-11 requires P0-12**. Do **not** omit this task to satisfy the numerical range 07–11.  
**Dependencies:** `FCT-P0-02`, `FCT-P0-08`.  
**Outputs:** `packages/core/src/static-checks/`; stage/result contracts.  
**Assignment:** Implement P0-12 **only after explicit human approval to proceed beyond P0-10**.

### Required implementation

1. Implement a deterministic stage contract: **scope/diff guardrails → .NET/Roslyn precheck (when valid) → Unity Editor batchmode compile/import hook (decisive)**.
2. Report `PASS`, `FAIL`, `PARTIAL` or `NOT_APPLICABLE` (and `BLOCKED`/`NOT_VERIFIED` when the required tool is unavailable), with bounded error summaries and actual process exit codes.
3. Unity-generated `.csproj` files may have **explicit `<Compile Include="..." />` lists**. Detect whether every newly created `.cs` is included. If not, **do not report Roslyn PASS as complete**: mark its stage `PARTIAL` / `NOT_APPLICABLE` and require Unity batchmode compile to decide.
4. Account for missing Unity assembly references, asmdefs, defines and package dependency coverage; `dotnet build` alone never proves the Unity project compiled.
5. P0-12 creates a **runner contract and Unity CLI hook**, not the full Unity integration/build system planned for P1-03. If Unity is unavailable for mandatory checks, record `BLOCKED` / `NOT_VERIFIED`, never fabricate PASS.
6. Do not add any unit, functional, visual or automated gameplay tests.

### Manual acceptance / static verification

- [ ] Static check stages and status meanings are unambiguous.
- [ ] New `.cs` not covered by explicit compile includes cannot produce a full Roslyn PASS.
- [ ] Unity Editor compilation is authoritative when required; missing Unity is not silently ignored.
- [ ] Stage results include real exit codes when executed, or explicit non-execution reasons.
- [ ] No test runner or runtime QA infrastructure is added.

**After P0-12 is reviewed and approved, P0-11 is unblocked.**

---

## 8. FCT-P0-11 — Initial CLI and `factory doctor`

**Dependencies:** `FCT-P0-03`, `FCT-P0-04`, `FCT-P0-05`, `FCT-P0-06`, `FCT-P0-07`, `FCT-P0-08`, `FCT-P0-10`, **`FCT-P0-12`**.  
**Outputs:** CLI commands in `apps/cli/`; `docs/cli-usage.md`.  
**Assignment:** Implement **only FCT-P0-11**, after all prerequisites (including P0-12) have been reviewed.

### Required implementation

1. Implement the minimal **zero-LLM** CLI: `factory doctor`, project initialization, runtime `TASKS.json` import, tasks list/status, spec revision approval, deterministic task run, minimal review decisions/state transitions.
2. Keep runtime game-feature `TASKS.json` distinct from `docs/implementation/FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json`. Import only schema-valid approved feature revisions; do not start production against an unapproved revision.
3. `factory doctor` must perform real environment checks on the **target Windows machine**:
   - Invoke the configured **`Unity.exe -batchmode -quit -projectPath <valid-project-path> -logFile <temporary-log-path>`**, capture its exit code and relevant diagnostics. Do not claim success based solely on file existence or executable path.
   - Attempt a **real Antigravity MCP bridge connection and handshake/capability discovery**, using the configured bridge; do not mistake process existence for an MCP handshake.
   - Surface missing Unity Editor, Android toolchain, PostgreSQL or required integrations as `BLOCKED`/`NOT_VERIFIED` with precise remediation and actual evidence.
4. Implement `factory review --task <task-id> --decision rework --note "<reason>"` as the **minimal P0** review path: require nonempty note, persist `human_feedback` linked to review action, create a new `Ready` attempt via existing transaction/state guards; preserve audit history.
5. `factory run deterministic` **must invoke** both **P0-08 guardrails and P0-12 static-check runner**. If either is missing or required Unity validation is unavailable, stop and report `BLOCKED` or `NOT_VERIFIED`; do not bypass.
6. Keep `per_task` and `milestone_only` semantics consistent with existing workflow/scheduler. Manual spec approval is required in both. Use existing repositories and state machine; avoid duplicate business logic in the CLI.
7. P0-11 implements **only the minimum review CLI**; the full rework audit/UI and Android manual QA checklist belong to **FCT-P2-02**.

### Manual acceptance / static verification

- [ ] CLI commands are documented and use persisted state; task import/dispatch has zero LLM involvement.
- [ ] `factory doctor` actually executes Unity batchmode and a real MCP handshake on the target, with recorded outcomes.
- [ ] Missing dependencies produce truthful `BLOCKED` / `NOT_VERIFIED` outcomes.
- [ ] Rework CLI preserves one nonempty feedback note and creates the new Ready attempt atomically.
- [ ] Deterministic run always passes through path/diff guardrails and the static-check contract.
- [ ] No automated QA/testing, no direct Unity YAML edits and no P2-02 implementation.

**Out of scope:** GUI/dashboard, full Android release pipeline and manual-QA UI (P2), Codex/Antigravity worker adapters (P1), extra engine adapters.

---

## 9. Required completion report for EACH task

At the end of each Codex run, produce **one** report with the following structure, then **STOP**:

```text
TASK: FCT-P0-XX
STATUS: PASS | PARTIAL | BLOCKED

FILES CHANGED:
- path: brief reason

TECHNICAL DECISIONS:
- Scope-limited notes; no ADR changes

COMMANDS / ACTUAL EXIT CODES:
- <command> -> <exit code or NOT_RUN + reason>

ACCEPTANCE CHECKLIST:
- criterion -> PASS | FAIL | NOT_VERIFIED + evidence or reason

GIT:
- git status --short
- git diff --stat
- untracked file summary
- git commit: NOT CREATED

RISKS / BLOCKERS:
- concrete items (or none)

NEXT ACTION:
- Wait for user review and approval. Do not start the next task.
```

If the user rejects a change, address only that task's feedback; do not launch later tasks. After the human approves and commits a task, the next task can be assigned explicitly.

## 10. Quick-start instructions for Codex

Paste the instruction below when starting with this guide:

> Read `CODEX_IMPLEMENT_FCT_P0_07_TO_P0_11.md` and the three authoritative repository documents named in Section 1. Implement **FCT-P0-07 only**. Verify P0-06 integration before editing; follow P0-07's scope and acceptance contract exactly. Use Windows PowerShell; do not create or execute automated QA/tests; do not modify approved ADRs; do not make a Git commit. Report actual static-check exit codes, all acceptance statuses and the Git diff summary. **STOP for my review before FCT-P0-08.**

To proceed later, replace the selected task ID with the next **eligible** task from Section 2. For P0-11, **first complete and review P0-12**.
