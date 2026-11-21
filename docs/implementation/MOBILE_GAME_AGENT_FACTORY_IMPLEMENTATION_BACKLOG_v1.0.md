# Mobile Game Agent Factory — Implementation Backlog v1.0

**Status:** `READY_TO_IMPLEMENT — proposed task breakdown`. This document inherits **`MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md`** (architecture APPROVED on 2026-11-21). This implementation breakdown **does not change any approved ADR**.

**Purpose:** Assign individual tasks to Codex in dependency order, then review and approve each task before proceeding. The companion JSON (`FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json`) is the backlog for **building the Factory**, not the runtime **`TASKS.json`** generated for individual game features.

## A. Non-negotiable principles

1. The Control Plane, scheduler, rule-based routing, approvals, retries, state management, and compile/build/sign processes use **plain code, not an LLM**.
2. **No automated QA/testing**, including unit/integration/functional/visual test runners, automatically generated test reports, or automated testing screenshots/videos. Static validation, Roslyn/dotnet checks, Unity compilation, and CI builds are permitted. All QA is performed manually by a human.
3. **Unity-first**. Do not implement a second engine during P0–P2. Write scenes/prefabs only through Unity Editor C#/MCP; **never patch `.unity`/`.prefab` YAML directly**.
4. The Spec Generator creates versioned `TASKS.json` **per game feature**. **Human approval is mandatory** before production; the orchestrator reads approved tasks but never uses AI to decompose them.
5. Route `small_local` directly to Antigravity and let Codex handle `core_complex` end to end. Do not require every task to traverse both.
6. Each LLM task gets a fresh session, minimal scoped context, task-specific tools, C# patches, and explicit budgets. Allow at most 1–2 compile retries; exceeding limits results in `Blocked`.
7. Reuse 1–2 fixed Git worktrees with a distinct Unity `Library/` cache per slot. Never launch two Unity processes against the same worktree/project simultaneously.
8. Production release signing/publishing requires manual approval. Never place secrets in an LLM prompt or repository.

## B. Working defaults for immediate implementation (not new ADRs)

- **Proposed backend:** Node.js LTS + TypeScript + `pnpm`, CLI-first, PostgreSQL with migrations. Redis and a web dashboard are not needed in P0.
- **Primary environment:** Run Node.js/pnpm **directly in Windows PowerShell** for `FCT-P0-01`. Do not mix WSL/containers with native Windows dependencies in this task, to avoid `node_modules` and LF/CRLF inconsistencies with `Unity.exe`. During P0, `factory doctor` must **actually invoke** `Unity.exe -batchmode -quit -projectPath <unity-project>` and check the real handshake/capabilities of the **Antigravity MCP bridge** on the target machine. Determine outcomes using actual exit codes/handshakes, not just file existence. Do not assume a Unity, SDK, NDK, or JDK version.
- **Android first:** Prioritize debug APK, then release AAB behind the approval gate. IPA requires macOS/Xcode/certificates; P2-05 is optional.
- **Concurrency and Git (Option A):** MVP `concurrency=1`; one branch `feat/<feature-id>` for the entire feature. Tasks commit sequentially on the same fixed worktree/branch after Static Check PASS; each subsequent task inherits the previous HEAD. Save `before_task_ref` for safe rollback. No merges between individual tasks; merge the feature only after human approval. Retain `Library/` per worktree; enable a second slot only after locking/resource isolation is reliable.
- **LLM:** Configure model/provider IDs, token budgets, and prompts. Exact `max_tokens`/`max_turns` values are not APPROVED; never start an LLM worker without valid positive values.
- **Runtime review gate:** `review_gate_mode ∈ {per_task, milestone_only}` (configurable; working default `per_task`). With `per_task`, each task requires human review. With `milestone_only`, non-milestone tasks release dependencies after Static Check PASS; only milestone/end-of-feature tasks wait at Human Review. **Both modes require spec approval before production and manual approval before feature/release completion.**
- **Provider prompt caching:** Reuse a stable prompt prefix when a provider supports caching. Never assume a 100% input cache hit.

## C. Dependency overview by phase

```mermaid
flowchart LR
  P001["P0-01..03<br/>Repo + Contracts"] --> P004["P0-04..06<br/>State + DAG"]
  P004 --> P007["P0-07..10 → P0-12 → P0-11<br/>Worktree + Guards + Static Runner + CLI"]
  P007 --> P101["P1-01..04<br/>Specs + Unity + Assets"]
  P007 --> P105["P1-05..09<br/>Codex / Antigravity + Worker + Routing"]
  P101 --> P110["P1-10<br/>Unity Vertical Slice"]
  P105 --> P110
  P110 --> P201["P2-01..04<br/>Android Build + Manual Review + Release"]
  P201 --> P301["P3<br/>Scale & Extensibility"]
```

**Scheduling note:** Tasks within a phase do not always have to run sequentially; the DAG determines valid ordering. However, while **building the Factory**, assign **one task at a time**, review it, and proceed only after human confirmation to conserve Codex capacity and keep changes reviewable.

## D. Implementation task order

| ID | Task | Depends on | Start condition |
|---|---|---|---|
| `FCT-P0-01` | Initialize repository and module boundaries | — | No dependencies |
| `FCT-P0-02` | Configure policies, environment, and secret boundaries | `FCT-P0-01` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P0-03` | Define JSON Schemas for runtime specs and TASKS.json | `FCT-P0-01`, `FCT-P0-02` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P0-04` | Implement PostgreSQL schema, migrations, and project/spec revisions | `FCT-P0-02`, `FCT-P0-03` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P0-05` | Implement state machine and human approval guards | `FCT-P0-03`, `FCT-P0-04` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P0-06` | Implement DAG scheduler, dependencies, and resource leases | `FCT-P0-03`, `FCT-P0-04`, `FCT-P0-05` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P0-07` | Implement fixed Git worktree manager and Unity Library cache | `FCT-P0-01`, `FCT-P0-04`, `FCT-P0-06` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P0-08` | Implement scope allowlists, diff guardrails, and commit policy | `FCT-P0-03`, `FCT-P0-07` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P0-09` | Build context file index, hashes, and scoped task packets | `FCT-P0-02`, `FCT-P0-03` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P0-10` | Implement token/turn budgets, bounded retries, and error slicing | `FCT-P0-02`, `FCT-P0-04`, `FCT-P0-05` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P0-12` | Define Static Check runner contract: Roslyn before Unity | `FCT-P0-02`, `FCT-P0-08` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P0-11` | Implement initial CLI and doctor command | `FCT-P0-03`, `FCT-P0-04`, `FCT-P0-05`, `FCT-P0-06`, `FCT-P0-07`, `FCT-P0-10`, `FCT-P0-08`, `FCT-P0-12` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P1-01` | Implement Spec & Plan Generator: four outputs per feature | `FCT-P0-03`, `FCT-P0-04`, `FCT-P0-09`, `FCT-P0-10` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P1-02` | Implement approval/rejection of exact spec revision snapshots | `FCT-P0-05`, `FCT-P0-11`, `FCT-P1-01` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P1-03` | Implement Unity-first CLI adapter and C# Editor Builder | `FCT-P0-07`, `FCT-P0-12` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P1-04` | Implement zero-LLM Asset Pipeline worker: raw assets to Unity import | `FCT-P1-01`, `FCT-P1-02`, `FCT-P1-03` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P1-05` | Implement Codex SDK adapter for core_complex tasks | `FCT-P0-08`, `FCT-P0-09`, `FCT-P0-10` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P1-06` | Implement Antigravity MCP adapter for small_local tasks | `FCT-P0-08`, `FCT-P0-09`, `FCT-P0-10` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P1-07` | Implement prompt-prefix caching and basic model tiering | `FCT-P0-02`, `FCT-P0-09`, `FCT-P1-05`, `FCT-P1-06` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P1-08` | Implement Stateless Code & Scene Worker lifecycle | `FCT-P0-06`, `FCT-P0-07`, `FCT-P0-08`, `FCT-P0-10`, `FCT-P1-03`, `FCT-P1-05`, `FCT-P1-06`, `FCT-P1-07` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P1-09` | Implement end-to-end rule-based dispatch from TASKS.json | `FCT-P0-06`, `FCT-P1-05`, `FCT-P1-06`, `FCT-P1-08`, `FCT-P1-04` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P1-10` | Deliver the first Unity vertical slice for human review | `FCT-P1-01`, `FCT-P1-02`, `FCT-P1-03`, `FCT-P1-04`, `FCT-P1-07`, `FCT-P1-08`, `FCT-P1-09` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P2-01` | Implement CI/CD for internal Android APK/AAB builds | `FCT-P1-03`, `FCT-P1-10` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P2-02` | Implement Human Review, Rework, and Block actions | `FCT-P0-05`, `FCT-P1-02`, `FCT-P1-10` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P2-03` | Implement production signing and release gate | `FCT-P2-01`, `FCT-P2-02` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P2-04` | Implement artifact storage, audit, and minimal status dashboard | `FCT-P0-04`, `FCT-P0-11`, `FCT-P2-01`, `FCT-P2-02` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P2-05` | Implement optional iOS IPA path when a macOS runner exists *(optional)* | `FCT-P2-01`, `FCT-P2-03` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P3-01` | Implement multi-project isolation and concurrent slots | `FCT-P0-06`, `FCT-P0-07`, `FCT-P2-04` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P3-02` | Implement advanced cost optimization and scheduling | `FCT-P1-07`, `FCT-P2-04` | Dependencies completed / approved under the Factory implementation backlog |
| `FCT-P3-03` | Define future engine adapter boundary (do not implement another engine) *(optional)* | `FCT-P1-03`, `FCT-P3-01` | Dependencies completed / approved under the Factory implementation backlog |

**Important distinction:** Table D coordinates **implementation of the Factory itself**, where you manually review each task in this backlog. The `review_gate_mode` added in P0-05/P0-06 is a **runtime policy for game features**; it does not change your approval process for these 30 Factory implementation tasks.

## E. Task contracts — ready to assign individually to Codex

**Acceptance policy:** The acceptance criteria below are for static/technical checks or **manual human review**. They do **not** request automated tests. While **building the Factory**, the user reviews each task before the next one begins.

### P0 — Foundation

#### FCT-P0-01 — Initialize repository and module boundaries
- **Dependencies:** none.
- **Objective:** Create a TypeScript/Node.js monorepo for the Control Plane, contracts, worker adapter, Unity adapter, and CLI. Establish the structure and configuration only; do not invoke any LLM.
- **Outputs:** `package/workspace config`, `apps/cli/`, `packages/contracts/`, `packages/core/`, `packages/worker/`, `integrations/unity/`, `docs/`, `pnpm-workspace.yaml`, `.gitattributes`.
- **Manual acceptance / technical verification:**
  - [ ] Initialize packages and run a placeholder CLI command using local Node.js
  - [ ] Provide a README explaining installation, execution, and the location of the APPROVED architecture document
  - [ ] Do not add LLM dependencies to the Control Plane core
  - [ ] Declare integrations/* in pnpm-workspace.yaml now so FCT-P1-04 can add integrations/assets/ without changing workspace configuration
  - [ ] Install node_modules using native Windows Node.js/pnpm in PowerShell; define an LF/CRLF policy compatible with Unity.exe
  - [ ] Do not create a Git commit during FCT-P0-01; leave the working tree unchanged for the user to review the diff
- **Notes:** Working defaults: Node.js LTS + TypeScript + pnpm, running directly in Windows PowerShell (not WSL or a container for this task); record actual installed versions. pnpm-workspace.yaml must already list apps/*, packages/*, integrations/* although P0-01 creates only integrations/unity/. Define a consistent line-ending policy for Unity.exe via .gitattributes. When building the Factory, P0-01 MUST NOT create a Git commit; preserve the working tree for human diff review.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P0-02 — Configure policies, environment, and secret boundaries
- **Dependencies:** `FCT-P0-01`.
- **Objective:** Design the configuration loader and policies for the Unity executable, repository paths, database, token/turn budgets, retries, routing, tool allowlists, and review_gate_mode (per_task or milestone_only). Supply secrets only through environment variables or a vault.
- **Outputs:** `factory.config.example.yaml`, `packages/core/src/config/`, `.env.example (no real values)`.
- **Manual acceptance / technical verification:**
  - [ ] Report missing required configuration with an explicit error code; do not silently fall back to arbitrary defaults
  - [ ] Never write API keys or signing secrets into logs or prompts
  - [ ] Do not hard-code model/provider choices into the workflow
  - [ ] Accept only per_task or milestone_only for review_gate_mode; both modes still require human approval of the spec revision before production
- **Notes:** LLM max_tokens/max_turns must be greater than zero before Ready. compile_retries must be 1 or 2 according to policy. review_gate_mode is a configurable runtime policy per feature/project, with a working default of per_task (not a new ADR).
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P0-03 — Define JSON Schemas for runtime specs and TASKS.json
- **Dependencies:** `FCT-P0-01`, `FCT-P0-02`.
- **Objective:** Create versioned schemas for GDD/TECH_SPEC metadata, ASSET_MANIFEST.json, and TASKS.json. The validator must check dependencies, DAG cycles, path scopes, handler/complexity combinations, budgets, schema_version, and milestone/end-of-feature flags used by review_gate_mode.
- **Outputs:** `schemas/tasks.schema.json`, `schemas/asset-manifest.schema.json`, `packages/contracts/src/validators/`.
- **Manual acceptance / technical verification:**
  - [ ] Reject duplicate task IDs, cycles, missing dependencies, and path traversal outside the allowed scope
  - [ ] Deterministic handlers must consume zero LLM tokens; LLM handlers require valid budgets
  - [ ] Do not use AI to reclassify task complexity
  - [ ] Represent milestone/end-of-feature tasks explicitly in TASKS.json; milestone_only requires at least one human-reviewed milestone before the feature is considered finished
- **Notes:** GDD.md and TECH_SPEC.md must include a metadata header or manifest linking them to a specific revision.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P0-04 — Implement PostgreSQL schema, migrations, and project/spec revisions
- **Dependencies:** `FCT-P0-02`, `FCT-P0-03`.
- **Objective:** Persist projects, features, immutable spec revisions, tasks, DAGs, task runs/attempts, approvals, audits, tool usage, and leases. Store review_actions.human_feedback (called review_note in the CLI/UI), task_attempts.human_feedback (a rework-attempt snapshot), and source_review_action_id linking an attempt to its originating review action. Use transactions for state changes.
- **Outputs:** `migrations/`, `packages/core/src/repositories/`, `docker-compose.dev.yml (if needed)`.
- **Manual acceptance / technical verification:**
  - [ ] Persist task state across process restarts
  - [ ] Bind approvals to immutable revision hashes, not an unstable latest pointer
  - [ ] Use unique keys to prevent duplicate runs/approvals
  - [ ] Store human_feedback/review_note with task_id, review_action_id, attempt_id, actor, revision, and timestamp on the review action; do not overwrite historical audit events
  - [ ] Store a snapshot of the most recent review action's human_feedback and source_review_action_id on the new rework attempt in the same state-transition transaction
- **Notes:** MVP uses PostgreSQL; Redis is not required. human_feedback is the canonical field; review_note is the CLI/UI parameter or label. Retain the original review event and a separate snapshot used only for a rework attempt.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P0-05 — Implement state machine and human approval guards
- **Dependencies:** `FCT-P0-03`, `FCT-P0-04`.
- **Objective:** Implement Created -> Ready -> Running -> Static Check -> Human Review -> Completed, including Failed/Blocked/retry branches, an independent spec approval gate, Reject/Rework with human_feedback, and configurable review_gate_mode (per_task/milestone_only).
- **Outputs:** `packages/core/src/workflow/`, `event/audit transitions`.
- **Manual acceptance / technical verification:**
  - [ ] Reject invalid state transitions
  - [ ] Failed is reachable only from Running or Static Check; retry returns to Ready; exceeded limits lead to Blocked
  - [ ] Human Review reject/rework returns to Ready through a new attempt, or moves to Blocked
  - [ ] Do not add any QA/test runner to the workflow
  - [ ] Reject/Rework must persist nonempty human_feedback on both the review action and the new attempt, then set the new attempt to Ready; use Blocked when the user chooses block
  - [ ] per_task: every task waits for Human Review after Static Check PASS; milestone_only: a non-milestone task with Static Check PASS may release its dependencies without an individual review, while milestones/end-of-feature tasks wait at Human Review
  - [ ] Spec approval is mandatory before production in both review_gate_mode settings; a feature/release must not be Completed before its milestone receives human approval
- **Notes:** Human approval is a manual action and must never be inferred. Under milestone_only, intermediate tasks may have static_check=PASS without individual human approval; do not mistake this for feature approval. Manual rework always creates a new attempt.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P0-06 — Implement DAG scheduler, dependencies, and resource leases
- **Dependencies:** `FCT-P0-03`, `FCT-P0-04`, `FCT-P0-05`.
- **Objective:** Implement a code-only scheduler that reads approved TASKS.json, schedules by dependencies/priority and review_gate_mode, and grants worktree/Unity Editor leases. Never use an LLM to schedule tasks.
- **Outputs:** `packages/core/src/scheduler/`, `lease expiration/recovery`.
- **Manual acceptance / technical verification:**
  - [ ] Mark a task Ready only when dependency requirements and spec revision approval are satisfied
  - [ ] Never assign one Unity Editor slot to two tasks simultaneously
  - [ ] Worker crashes or lease expiration must not allow concurrent writes to the same slot
  - [ ] per_task releases dependencies after Human Review approval; milestone_only releases dependencies of non-milestone tasks after Static Check PASS, but milestones/end-of-feature tasks must pass Human Review
  - [ ] Never run a production task against an unapproved spec revision, regardless of review_gate_mode
- **Notes:** MVP concurrency=1; up to two slots may be introduced in P3. Read milestone flags from approved TASKS.json. milestone_only does not remove human approval for the feature.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P0-07 — Implement fixed Git worktree manager and Unity Library cache
- **Dependencies:** `FCT-P0-01`, `FCT-P0-04`, `FCT-P0-06`.
- **Objective:** Keep one fixed Git worktree for the MVP (concurrency=1), with a second slot deferred to P3. Use Option A: one feature branch feat/<feature-id> for the entire feature. Execute dependent tasks sequentially on the same branch/worktree, starting from HEAD containing previous task commits. Keep a separate Library/ per slot and guard reset/switch/merge operations.
- **Outputs:** `packages/core/src/worktrees/`, `git worktree management scripts`.
- **Manual acceptance / technical verification:**
  - [ ] Do not checkout a branch while the worktree is dirty, Unity is running, or its lease has not been released
  - [ ] Do not commit Library/; do commit source files and .meta files generated by Unity
  - [ ] Associate commit SHA with the task run; branch conflicts require Blocked/manual resolution
  - [ ] Record before_task_ref=HEAD before each task and commit to the same feat/<feature-id> branch only after Static Check PASS; the next task inherits that HEAD without a per-task branch or merge
  - [ ] On task failure, restore to the exact before_task_ref only inside an isolated worktree, after preserving the diff for review and confirming there are no user changes; do not delete Library/ or reset while Unity or its lease is active
  - [ ] Merge the feature branch into the base branch only after human milestone/feature approval; conflicts result in Blocked and manual resolution
- **Notes:** Option A applies to runtime Factory: one feat/<feature-id> branch with sequential commits; no merges between dependent tasks. MVP concurrency=1, with a separate Library/ cache per slot. Distinguish this from building the Factory with CODEX_START_FCT_P0_01.md, where Codex must not commit P0-01.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P0-08 — Implement scope allowlists, diff guardrails, and commit policy
- **Dependencies:** `FCT-P0-03`, `FCT-P0-07`.
- **Objective:** Control file paths, symlinks, patches, and Git diffs. Prevent workers from editing out-of-scope files, secrets, or Unity .unity/.prefab YAML directly. Commit only after Static Check PASS.
- **Outputs:** `packages/core/src/guardrails/`, `allowlist denylist config`.
- **Manual acceptance / technical verification:**
  - [ ] Reject patches outside the allowlist and retain evidence explaining the rejection
  - [ ] Block direct YAML edits to .unity/.prefab, while recognizing changes written by a trusted Unity Editor step
  - [ ] Commit only approved changes and attach the task ID
- **Notes:** Do not use uncontrolled broad path wildcards.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P0-09 — Build context file index, hashes, and scoped task packets
- **Dependencies:** `FCT-P0-02`, `FCT-P0-03`.
- **Objective:** Index files/interface signatures with content hashes and construct a minimal packet from task details, approved revision, and allowlist. For a rework attempt, attach only the latest human_feedback from the review action linked to that attempt; never load the full repository or conversation history.
- **Outputs:** `packages/core/src/context/`, `packet contract + stable prefix version`.
- **Manual acceptance / technical verification:**
  - [ ] Include the task, acceptance criteria, allowed files, related signatures, and relevant file slices in the packet
  - [ ] Invalidate related cache entries when file hashes or spec revisions change
  - [ ] Never send the full Project Memory unnecessarily
  - [ ] A rework packet must contain only the latest human_feedback for the task/revision, located via source_review_action_id; exclude earlier feedback, audit trails, and prior-attempt conversation history
  - [ ] Provide rework workers with a minimal task packet and a completely new session (stateless)
- **Notes:** Do not read outside the allowed scope merely because a keyword matches. Keep audit trails and older feedback in the database but NEVER include them in LLM context. Block rework when no valid originating review action can be found.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P0-10 — Implement token/turn budgets, bounded retries, and error slicing
- **Dependencies:** `FCT-P0-02`, `FCT-P0-04`, `FCT-P0-05`.
- **Objective:** Implement budget policies, usage accounting, and stop-before-next-call enforcement when a budget is exceeded. Allow only 1–2 compile retries and extract only relevant diagnostic/stack-trace slices, capped by byte length.
- **Outputs:** `packages/core/src/budget/`, `packages/core/src/diagnostics/`.
- **Manual acceptance / technical verification:**
  - [ ] No unbounded retries; exceeding the limit results in Blocked
  - [ ] Never send the full Editor.log to an LLM
  - [ ] Store input/output/cache token usage when provided by the provider
- **Notes:** Do not promise an absolute cost hard cap if the provider reports usage only after a call finishes.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P0-12 — Define Static Check runner contract: Roslyn before Unity
- **Dependencies:** `FCT-P0-02`, `FCT-P0-08`.
- **Objective:** Create a zero-LLM runner with stages: path/diff checks -> dotnet build/Roslyn when project references are valid -> Unity batchmode hook. Parse exit codes and diagnostics. For Unity-generated .csproj files with explicit Compile Include lists, verify every new .cs file is included in compilation.
- **Outputs:** `packages/core/src/static-checks/`, `check stages + result schema`.
- **Manual acceptance / technical verification:**
  - [ ] Roslyn precheck does not replace Unity compilation; mark it not-applicable when references are missing
  - [ ] Make the Unity CLI stage mandatory when the integration is available
  - [ ] Do not run unit, functional, or visual tests
  - [ ] If an explicit Compile Include list omits a new .cs file, mark Roslyn as not-applicable/partial (never a false PASS) and require Unity CLI -batchmode compilation as the decisive result
  - [ ] Unity CLI compilation/import is authoritative; when a required Unity stage is unavailable, use Blocked/NOT_VERIFIED, not a dotnet build PASS as a substitute
- **Notes:** P0 defines the contract and hook; real Unity integration is built in FCT-P1-03. If prechecks do not cover all files, asmdefs, or Unity references, mark partial/not-applicable and do not call them a full project compile PASS.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P0-11 — Implement initial CLI and doctor command
- **Dependencies:** `FCT-P0-03`, `FCT-P0-04`, `FCT-P0-05`, `FCT-P0-06`, `FCT-P0-07`, `FCT-P0-10`, `FCT-P0-08`, `FCT-P0-12`.
- **Objective:** Implement the minimal P0 CLI flow without an LLM: doctor, project init, tasks import, tasks list/status, spec revision approval, deterministic run (through guardrails/static runner), review CLI, and basic state transitions. In P0, doctor must actually invoke Unity.exe -batchmode -quit with a valid -projectPath and check the Antigravity MCP bridge handshake/capabilities on the target machine.
- **Outputs:** `apps/cli commands`, `docs/cli-usage.md`.
- **Manual acceptance / technical verification:**
  - [ ] doctor detects missing Unity/Android/DB/tool dependencies and reports BLOCKED instead of fabricating PASS
  - [ ] Task imports never invoke a model
  - [ ] Status/review display states and blockers grounded in persisted data
  - [ ] factory doctor actually runs Unity.exe -batchmode -quit with a valid project path and temporary log file, records its exit code, and verifies an Antigravity MCP bridge connection/handshake rather than only checking file existence
  - [ ] P0 CLI review implements only minimal transitions; it accepts --decision rework --note "<reason>", persists the note, and creates a Ready attempt according to the P0 contract, without full Android manual QA audit/UI
  - [ ] factory run deterministic invokes FCT-P0-08 scope guardrails and FCT-P0-12 static runner whenever that command is enabled; neither may be skipped
- **Notes:** Implement after FCT-P0-12. Early P0 doctor must demonstrate real Unity batchmode execution and Antigravity connectivity on the target machine. Unavailable dependencies result in BLOCKED/NOT_VERIFIED, never a fabricated PASS. Full rework/audit workflow and Android manual QA checklist belong to FCT-P2-02.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.


### P1 — Unity Pipeline MVP

#### FCT-P1-01 — Implement Spec & Plan Generator: four outputs per feature
- **Dependencies:** `FCT-P0-03`, `FCT-P0-04`, `FCT-P0-09`, `FCT-P0-10`.
- **Objective:** Call one strong LLM per feature to produce concise GDD.md, TECH_SPEC.md, ASSET_MANIFEST.json, and TASKS.json. Prefer approximately 3–5 meaningful, verifiable tasks/milestones per feature unless there is a clear reason otherwise; mark milestones and validate before saving a revision.
- **Outputs:** `packages/worker/src/spec-generator/`, `4 generated files + manifest revision`.
- **Manual acceptance / technical verification:**
  - [ ] Produce all four schema-valid files without DAG cycles
  - [ ] Do not start asset or code production before human approval
  - [ ] Track budget and report token usage for spec generation
  - [ ] Prefer roughly 3–5 sufficiently coarse tasks in TASKS.json to make review meaningful, rather than splitting each small C# edit into a separate task; explain deviations
  - [ ] Clearly label milestone/end-of-feature tasks for the milestone_only review gate
- **Notes:** This step uses LLM reasoning; the orchestrator must not split tasks. The 3–5 tasks/feature guideline is a design recommendation, not a hard schema limit.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P1-02 — Implement approval/rejection of exact spec revision snapshots
- **Dependencies:** `FCT-P0-05`, `FCT-P0-11`, `FCT-P1-01`.
- **Objective:** Create a snapshot hash for all four files. Let the user approve/reject through the CLI. Allow tasks to execute only against an approved immutable revision.
- **Outputs:** `feature approval command`, `revision hash binding`.
- **Manual acceptance / technical verification:**
  - [ ] Editing files after approval must produce a new revision and invalidate affected data
  - [ ] Rejection stops production
  - [ ] Store the approver, timestamp, and revision; approval must never be created by AI
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P1-03 — Implement Unity-first CLI adapter and C# Editor Builder
- **Dependencies:** `FCT-P0-07`, `FCT-P0-12`.
- **Objective:** Invoke Unity.exe with -batchmode -quit -projectPath -executeMethod -logFile. Create Editor script entry points for importing assets/building scenes and check editor version and installed modules. Before evaluating Roslyn results, compare new .cs files against explicit Compile Include entries in Unity-generated .csproj files.
- **Outputs:** `integrations/unity/src/runner/`, `unity/Assets/Editor/FactoryBuilder.cs (template)`.
- **Manual acceptance / technical verification:**
  - [ ] Run Unity Editor CLI against the correct project path and capture its exit code
  - [ ] Let Unity generate .meta during import and use C# builders to create prefabs/scenes
  - [ ] Never directly modify .unity/.prefab YAML; never run two Unity processes against the same worktree concurrently
  - [ ] If new .cs files are not listed in the .csproj, mark dotnet build/Roslyn as partial/not-applicable and require Unity CLI -batchmode compilation as the decisive outcome rather than reporting a false PASS
- **Notes:** ProjectVersion.txt determines the Unity version. .NET precheck depends on references, asmdefs, and Compile Include coverage. Unity CLI compilation/import is authoritative. FCT-P0-11 doctor has already checked whether Unity Editor can run on the target machine.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P1-04 — Implement zero-LLM Asset Pipeline worker: raw assets to Unity import
- **Dependencies:** `FCT-P1-01`, `FCT-P1-02`, `FCT-P1-03`.
- **Objective:** Use ordinary scripts to read ASSET_MANIFEST.json, fetch/copy/call APIs for raw sprite/texture/UI/audio assets, and save content hashes. Use Unity Editor to import assets, configure import settings, and build prefabs.
- **Outputs:** `integrations/assets/`, `Unity import handler`, `asset cache by content hash`.
- **Manual acceptance / technical verification:**
  - [ ] Drive deterministic asset operations from the manifest, including provenance/license fields
  - [ ] Never write .meta/.prefab YAML from an external script
  - [ ] Image/audio generation APIs may incur separate costs but do not require an LLM orchestrator
- **Notes:** Allow reuse of an existing asset pack instead of regenerating it; handle rate limits and artifact name/content collisions.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P1-05 — Implement Codex SDK adapter for core_complex tasks
- **Dependencies:** `FCT-P0-08`, `FCT-P0-09`, `FCT-P0-10`.
- **Objective:** Build a one-task-one-session Codex executor. For core_complex tasks, Codex plans and implements the entire task, emitting a brief plan only when explicit handoff is required.
- **Outputs:** `packages/worker/src/codex/`, `provider result adapter`.
- **Manual acceptance / technical verification:**
  - [ ] Receive scoped task packets rather than the entire repository/history
  - [ ] Respect wrapper limits for streaming, usage, and stopping
  - [ ] Do not invoke Antigravity automatically after every Codex task
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P1-06 — Implement Antigravity MCP adapter for small_local tasks
- **Dependencies:** `FCT-P0-08`, `FCT-P0-09`, `FCT-P0-10`.
- **Objective:** Check MCP bridge connectivity, tool schemas, file/size limits, and support for small patches. Route small_local tasks directly to Antigravity without a preceding Codex planning step.
- **Outputs:** `packages/worker/src/antigravity/`, `MCP capability check`.
- **Manual acceptance / technical verification:**
  - [ ] Unavailable bridge results in Blocked/capability error, not a fabricated success
  - [ ] Run a small_local task through Antigravity only
  - [ ] Do not mount unnecessary MCP tools or send the entire repository
- **Notes:** Do not assume the Windows bridge is running; doctor must verify the actual runtime connection.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P1-07 — Implement prompt-prefix caching and basic model tiering
- **Dependencies:** `FCT-P0-02`, `FCT-P0-09`, `FCT-P1-05`, `FCT-P1-06`.
- **Objective:** Stabilize and version the system prompt prefix, Unity rules, and output contract; put task-specific data at the end. Measure cache usage when supported by the provider and map model tiers to task labels.
- **Outputs:** `packages/worker/src/prompts/`, `prompt-prefix version + config`.
- **Manual acceptance / technical verification:**
  - [ ] Keep changing task-specific data out of the stable prompt prefix
  - [ ] Continue to function correctly if the provider does not support caching
  - [ ] Do not chain two LLMs in the default routing path
- **Notes:** Model IDs are not locked; configure them according to actual provider availability.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P1-08 — Implement Stateless Code & Scene Worker lifecycle
- **Dependencies:** `FCT-P0-06`, `FCT-P0-07`, `FCT-P0-08`, `FCT-P0-10`, `FCT-P1-03`, `FCT-P1-05`, `FCT-P1-06`, `FCT-P1-07`.
- **Objective:** For each task: acquire a fixed worktree lease -> build scoped packet with stable cached prefix and task-specific tools -> run exactly one provider/session -> apply C# patch or Editor Builder changes -> static checks -> commit on feat/<feature-id> -> destroy the session -> release lease. For rework attempts, add only the latest human_feedback from the new packet.
- **Outputs:** `packages/worker/src/executor/`, `run metadata + commit record`.
- **Manual acceptance / technical verification:**
  - [ ] Do not carry conversation history between tasks
  - [ ] Use diff-based C# edits; modify scenes/prefabs through Unity Editor/MCP
  - [ ] Failure results in bounded retry/Blocked; do not commit before static checks pass
  - [ ] Each rework attempt uses a fresh session with only the most recent human_feedback added to the standard task packet; do not include old history
  - [ ] Dependent tasks run on HEAD containing the preceding task's Static-Check-PASS commit; use before_task_ref for rollback on failure
- **Notes:** At runtime, workers commit after Static Check PASS per the approved architecture. This differs from FCT-P0-01 while building the Factory: Codex must not create a commit before the user reviews its diff.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P1-09 — Implement end-to-end rule-based dispatch from TASKS.json
- **Dependencies:** `FCT-P0-06`, `FCT-P1-05`, `FCT-P1-06`, `FCT-P1-08`, `FCT-P1-04`.
- **Objective:** Connect the scheduler to handler mapping: deterministic=Asset Pipeline script (FCT-P1-04), small_local=Antigravity, core_complex=Codex. Enforce kind/handler constraints and review_gate_mode.
- **Outputs:** `packages/core/src/dispatcher/`.
- **Manual acceptance / technical verification:**
  - [ ] Routing decisions use zero LLM tokens and log the rule ID
  - [ ] small_local never uses Codex to read the codebase before Antigravity
  - [ ] Unknown labels/handlers result in Blocked before invoking any provider
  - [ ] Execute deterministic=script through FCT-P1-04 without creating an LLM session
  - [ ] Release dependencies according to review_gate_mode without bypassing spec approval
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P1-10 — Deliver the first Unity vertical slice for human review
- **Dependencies:** `FCT-P1-01`, `FCT-P1-02`, `FCT-P1-03`, `FCT-P1-04`, `FCT-P1-07`, `FCT-P1-08`, `FCT-P1-09`.
- **Objective:** Run a small feature (for example, select an item and display an interaction state) through approved spec -> assets -> code/scene -> static check -> commit -> manual review.
- **Outputs:** `Unity sample project source`, `feature 4 files`, `git commit + manual approval`.
- **Manual acceptance / technical verification:**
  - [ ] Route at least one small_local task directly to Antigravity
  - [ ] If a core_complex task exists, let Codex handle it separately; do not require both workers for the same task
  - [ ] The human opens Unity, plays/builds, and evaluates the result manually; never run automated gameplay tests or capture test screenshots
- **Notes:** A feature from an actual game project may be used once the toolchain is stable.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.


### P2 — CI/CD & Human Review

#### FCT-P2-01 — Implement CI/CD for internal Android APK/AAB builds
- **Dependencies:** `FCT-P1-03`, `FCT-P1-10`.
- **Objective:** Build Android through Unity CLI/scripts from an approved revision, run compile/import, and store artifact hashes. Do not perform production signing without authorization.
- **Outputs:** `scripts/build-android.*`, `CI job config`, `APK/AAB internal artifact`.
- **Manual acceptance / technical verification:**
  - [ ] Automatically collect build logs/status, but do not run tests
  - [ ] Have doctor verify target SDK/NDK/JDK/Unity modules
  - [ ] Build failure results in Failed/Blocked; send only relevant error slices to an LLM if retrying
- **Notes:** CI vendor is not locked; prefer getting local builds working first to reduce external dependencies.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P2-02 — Implement Human Review, Rework, and Block actions
- **Dependencies:** `FCT-P0-05`, `FCT-P1-02`, `FCT-P1-10`.
- **Objective:** Expand the P0-11 review CLI/UI into a complete Human Review/Rework/Block flow. The user manually reviews Unity/game behavior on an Android device, enters human_feedback/review_note for reject/rework, persists detailed audit actions, creates a new Ready attempt, and receives a manual-only Android QA checklist.
- **Outputs:** `review commands + audit`, `manual QA checklist (human-readable only)`.
- **Manual acceptance / technical verification:**
  - [ ] Do not add a QA Agent, automated tests, or automatically generated test reports/screenshots
  - [ ] Reject creates a new Ready attempt for the correct revision, or moves the task to Blocked
  - [ ] A successful build must not automatically mark a task Completed
  - [ ] Reject/Rework requires --note "<reason>" or a nonempty UI note; persist human_feedback on the review action and new attempt, and pass only the latest review note through P0-09 on retry
  - [ ] Audit records actor, time, task, revision, attempt, decision, and human_feedback; retain immutable history even when Blocked
  - [ ] The Android manual QA checklist is instructions for humans only; never execute it, mark it PASS, or produce reports/screenshots automatically
- **Notes:** FCT-P0-11 provides only the minimal CLI and state transition; FCT-P2-02 adds complete rework, detailed audit, and an Android manual QA checklist. review_gate_mode still enforces Human Review at milestones/end-of-feature.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P2-03 — Implement production signing and release gate
- **Dependencies:** `FCT-P2-01`, `FCT-P2-02`.
- **Objective:** After human release approval, let CI securely access signing secrets to sign Android APK/AAB artifacts. Publishing requires a separate explicit user opt-in.
- **Outputs:** `CI signing scripts`, `signing policy config`.
- **Manual acceptance / technical verification:**
  - [ ] Do not expose signing secrets in source code, LLM prompts, or logs
  - [ ] Separate permissions for internal builds and release signing
  - [ ] Never publish to an app store without approval
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P2-04 — Implement artifact storage, audit, and minimal status dashboard
- **Dependencies:** `FCT-P0-04`, `FCT-P0-11`, `FCT-P2-01`, `FCT-P2-02`.
- **Objective:** Store builds, source references, asset references, revisions, costs, states, and blockers. The UI may be limited to read/status and approve actions.
- **Outputs:** `artifact store/index`, `minimal dashboard or CLI views`.
- **Manual acceptance / technical verification:**
  - [ ] Product artifacts are only APK/AAB/IPA, source code, and assets/scenes; internal operational logs are not test reports
  - [ ] Display task/revision/commit/usage in the dashboard without launching an LLM
  - [ ] Do not automatically generate QA screenshots or videos
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P2-05 — Implement optional iOS IPA path when a macOS runner exists (OPTIONAL)
- **Dependencies:** `FCT-P2-01`, `FCT-P2-03`.
- **Objective:** Add Unity iOS export and Xcode archive/sign on macOS with provisioning. Keep the task conditional when the machine or certificates are unavailable.
- **Outputs:** `macOS runner job`, `IPA build process`.
- **Manual acceptance / technical verification:**
  - [ ] Do not assume a complete signed IPA can be produced on Windows
  - [ ] Missing Mac/Xcode/certificates results in Blocked/Deferred with a reason
  - [ ] Apply the same release approval gate as Android
- **Notes:** Optional; it must not block the Android MVP.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `true` / `todo`.


### P3 — Scale & Extensibility

#### FCT-P3-01 — Implement multi-project isolation and concurrent slots
- **Dependencies:** `FCT-P0-06`, `FCT-P0-07`, `FCT-P2-04`.
- **Objective:** Support multiple Unity projects, per-project/slot leases, and 1–2 isolated worktrees per project without mixing caches.
- **Outputs:** `multi-project scheduler configs`, `isolation policy`.
- **Manual acceptance / technical verification:**
  - [ ] Never share a mutable Library/ directory between projects or slots
  - [ ] Use explicit lease locks and project revision keys
  - [ ] Keep P1/P2 code paths usable for a single project
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P3-02 — Implement advanced cost optimization and scheduling
- **Dependencies:** `FCT-P1-07`, `FCT-P2-04`.
- **Objective:** Measure spending/tokens per feature, prefix cache hits, context size, retry cost, and asset API fees. Optimize batching only when resources do not conflict.
- **Outputs:** `cost telemetry dashboard`, `policy tunables`.
- **Manual acceptance / technical verification:**
  - [ ] Report LLM, asset API, and build infrastructure costs separately
  - [ ] Do not include out-of-scope context just to increase cache hits
  - [ ] Never add an LLM to manage the workflow
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `false` / `todo`.

#### FCT-P3-03 — Define future engine adapter boundary (do not implement another engine) (OPTIONAL)
- **Dependencies:** `FCT-P1-03`, `FCT-P3-01`.
- **Objective:** Standardize build/import/scene-runner contracts so Godot/Unreal adapters may be added in the future if the user approves. Unity remains the only default engine.
- **Outputs:** `adapter interfaces + docs`.
- **Manual acceptance / technical verification:**
  - [ ] Do not implement multi-engine support in this phase
  - [ ] Do not slow down the current Unity pipeline
  - [ ] Require an Architecture Change Request before adding another engine
- **Notes:** Optional if no engine expansion is needed.
- **Implementation route:** `Codex implementation`.
- **Optional / status:** `true` / `todo`.

## F. Phase completion gates

| Gate | Required | Not required yet |
|---|---|---|
| **P0** | CLI can import/validate deterministic `TASKS.json`, persist state, apply routing rules, lock a worktree, enforce budget/permission guardrails, and define the static runner contract. `factory doctor` actually probes Unity batchmode and the Antigravity MCP handshake on the target machine; unavailable tools must report BLOCKED/NOT_VERIFIED. | Unity gameplay and a dashboard; real production tasks executed by Codex/Antigravity workers are not required yet. |
| **P1** | Generate four files per feature (prefer ~3–5 meaningful tasks) -> Human Approve -> scripted assets + Unity import -> properly routed Antigravity/Codex -> static checks -> sequential feature-branch commits -> human opens the game and reviews task/milestone according to `review_gate_mode`. | Production-release CI, multi-project support, automated QA. |
| **P2** | Internal Android debug build artifact, manual rework/approval, signing behind release approval, and visible status/cost/artifacts. | iOS without macOS, another game engine, automated QA. |
| **P3** | Improved cost/cache efficiency and multi-project support, with Unity remaining the production engine. | Unreal/Godot implementation unless a new architecture change is approved. |

## G. Target CLI commands (not available until their respective implementation tasks are complete)

```bash
factory doctor
factory project init --config factory.config.yaml
factory tasks import --file <feature>/TASKS.json
factory tasks list --feature <feature-id>
factory spec approve --feature <feature-id> --revision <hash>
factory run --feature <feature-id>
factory review --task <task-id> --decision approve
factory review --task <task-id> --decision rework --note "<reason>"
factory status --feature <feature-id>
```

The `TASKS.json` referenced by these commands is the **runtime TASKS.json for a game feature**, not `FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json`. `--note "<reason>"` is required for `rework`; it stores the review action's `human_feedback` and links it to the new attempt. P0-11 implements minimal CLI/state transitions; P2-02 adds detailed audit and a manual-only Android QA checklist.

## H. How to assign tasks to Codex and review the result

1. Place `MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md` and this backlog in `docs/architecture/` and `docs/implementation/`, respectively; put the JSON in the implementation directory too.
2. Assign **only one task** by ID, starting with `FCT-P0-01`. Do not hand all 30 tasks to one session.
3. Have Codex read only the relevant sources/diffs and stay within the current task. Clarify open implementation choices without silently changing approved ADRs.
4. Upon completion, report: changed files, executed commands (static checks/build only; no automated tests), exit codes, an uncommitted diff for P0-01, a commit SHA **only for later tasks explicitly authorized to commit**, blockers, and PASS/FAIL/NOT_VERIFIED for each acceptance criterion.
5. The human reviews the diff and marks the task DONE before continuing. On failure, report Blocked with the actual reason; do not fabricate results.

## I. Setup values to configure before real execution

- `factory_repo_root`, `unity_project_path`, Unity Editor version/path, and Android build modules.
- PostgreSQL endpoint and credentials supplied via environment; never insert secrets into model context.
- Actual Codex SDK and Antigravity MCP availability/capabilities, model IDs, and routing price tiers.
- Token/turn caps by task type; `compile_retries=1` or `2` per policy.
- Tool allowlists, allowed Git paths, `review_gate_mode` (`per_task`/`milestone_only`), milestone flags, and target build (Android first).
- macOS runner and provisioning only if iOS is enabled.

**Warning:** Source code generated by Codex when implementing this backlog still requires human review. The checklist in this document is not evidence that the implementation has run or satisfies every requirement.
