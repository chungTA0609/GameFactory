# Mobile Game Agent Factory — Unity-first

> **Status:** `APPROVED — Architecture v1.0`  
> **Approval date:** 2026-11-21  
> **Objective:** Build a mobile game production pipeline based on **Deterministic Pipeline + Stateless Worker**, optimized for **LLM token cost**, **Unity-first** development, and **human-in-the-loop** governance.  
> **Scope:** The approved architectural reference for use during implementation. This document is **not** evidence that the system has already been implemented or verified in a real environment.

## 1. Approved Architectural Decisions

| ID | Decision | Verification constraint |
|---|---|---|
| ADR-01 | **The Control Plane runs on code/scripts, not on an LLM orchestrator** | Scheduling, workflows, routing, retries, state, and progress tracking consume **0 LLM tokens**. |
| ADR-02 | **Unity is the only game engine in the initial phase** | Do not implement multi-engine support yet; retain an adapter interface for future expansion. |
| ADR-03 | **The Production Plane uses a three-stage pipeline** | Spec & Plan Generator → Human Approve → Asset Pipeline → Stateless Code & Scene Worker. |
| ADR-04 | **No automated QA or testing of any kind** | No QA Agent, test runner, automated functional/visual testing, test reports, or automated test screenshots/videos. All QA and testing are performed **manually** by humans. |
| ADR-05 | **Automated static checks and builds are permitted** | Roslyn/.NET C# compilation, linting/syntax checks, Unity CLI import/compile/build, and CI/CD signing use no LLM tokens. These are **not** gameplay tests. |
| ADR-06 | **Conditional routing; do not force every task through two LLMs** | Complex core tasks → Codex; small/local tasks → Antigravity directly. Do not read the codebase twice by default. |
| ADR-07 | **Workers are stateless per task** | Start a new LLM session for each task, commit when complete, discard conversation history/session afterward, and **reuse 1–2 fixed worktrees**. |
| ADR-08 | **Never directly edit Unity scene/prefab YAML** | Use C#, Editor Builder Scripts, or Unity MCP. Unity CLI/Editor handles importing, generating `.meta` files, and saving prefabs/scenes. |
| ADR-09 | **Hard budgets and fail-fast behavior** | Enforce task-level `max_tokens` and `max_turns`, allow at most **1–2 compile-error retries**, and transition to `Blocked` when limits are exceeded. |
| ADR-10 | **Diff-based edits for C# source** | Produce localized patches/diffs; do not patch `.unity`/`.prefab` files directly. |
| ADR-11 | **Human approval is mandatory** | Approve specifications before production, and require manual review/approval before completion or release. |
| ADR-12 | **Deliverables contain only product artifacts** | APK/AAB/IPA, source code, and assets/scenes; no automated test reports or test screenshots/videos. |

> **Cost distinction:** “0 tokens” means **0 LLM tokens for orchestration logic, scripts, and CI/CD**. It does not mean zero CPU costs, build resources, asset API fees, image/audio generation model fees, or licensing costs.

## 2. Overall Architecture Diagram

```mermaid
flowchart TB
  U["User · Idea / Feature Request / Design Reference"]
  D["Game Factory Dashboard · Review / Approve / Progress"]

  subgraph CTRL["FACTORY CONTROL PLANE — 100% CODE / 0 LLM TOKEN"]
    O["Deterministic Orchestrator<br/>Read TASKS.json & schedule<br/>Manage dependencies · Pipeline · Progress<br/>Bounded retries · Block on limit exceeded"]
    W["Workflow Engine<br/>State Machine"]
    S["Task Scheduler<br/>DAG / Worktree Lock"]
    G["Static Checks & Guardrails<br/>dotnet build / Roslyn → Unity CLI<br/>max_tokens · max_turns · 1–2 retries"]
    M["Project Memory Filter<br/>Retrieve only relevant context"]
    A["Human Approval Gates"]
    R["Rule-based Task Classifier<br/>Read labels from TASKS.json"]
    O --- W
    O --- S
    O --- G
    O --- M
    O --- A
    O --- R
  end

  subgraph PROD["GAME PRODUCTION PLANE — THREE-STAGE PIPELINE"]
    P1["1. Spec & Plan Generator — strong LLM<br/>GDD.md · TECH_SPEC.md<br/>ASSET_MANIFEST.json · TASKS.json"]
    H["HUMAN APPROVE — mandatory"]
    P2["2. Asset Pipeline — scripts / APIs<br/>Raw sprites · textures · UI · audio<br/>Unity CLI import & prefab builder"]
    P3["3. Stateless Code & Scene Worker<br/>C# code · Editor Builder Script · Unity MCP<br/>1–2 fixed worktrees · 1 task / session"]
    P1 --> H --> P2 --> P3
  end

  subgraph EXEC["EXECUTION & TOOL LAYER"]
    C["Codex SDK<br/>Complex core tasks: plan & execute end-to-end<br/>or output a short plan when needed"]
    AG["Antigravity MCP<br/>Small/local tasks: execute directly"]
    UNITY["Unity toolchain<br/>C# / Editor batchmode / Import / Build"]
    TOOLS["Asset Tools / APIs<br/>Mount MCP tools per task"]
    CI["CI/CD · Build / Sign / Artifact"]
  end

  subgraph DATA["PERSISTENCE & CACHE"]
    PG[("PostgreSQL<br/>Tasks · State · Runs")]
    CACHE[("Cache / hashes<br/>Prompt prefix · Context · Assets")]
    OBJ[("Object Storage<br/>Raw assets · Build artifacts")]
    GIT[("Git repository<br/>Branches · 1–2 worktrees")]
  end

  Q["Manual Review / Manual QA<br/>Performed directly by humans"]
  OUT["DELIVERABLES<br/>APK / AAB / IPA · Source Code · Assets / Scenes"]

  U --> D --> O
  O --> P1
  O --> R
  R -->|core_complex| C
  R -->|small_local| AG
  C --> P3
  AG --> P3
  P2 --> TOOLS
  P2 --> UNITY
  P3 --> UNITY
  P3 --> G
  G -->|pass| CI
  CI --> Q
  Q -->|approve| OUT
  O --- PG
  M --- CACHE
  P2 --- OBJ
  P3 --- GIT
```

**How to read the diagram:** The `P2 → P3` arrow represents a production dependency; the routing block selects **the worker that executes a task**. A single task does not have to invoke both Codex and Antigravity. Independent asset and code tasks may run concurrently **only if** the dependencies in `TASKS.json` permit it and there is no Unity Editor/worktree resource conflict.

## 3. LLM vs. Deterministic Code Responsibilities

| Activity | Mechanism | LLM tokens | Responsible component |
|---|---|---|---|
| Capture requests, store versions, track progress | Backend / Dashboard | **0** | Control Plane |
| Read `TASKS.json`, construct DAG, schedule tasks, route by label | Backend/scripts | **0** | Orchestrator + Scheduler + Classifier |
| Filter project memory, related files, and interface signatures | Backend/scripts | **0** | Context Filter |
| Generate `GDD.md`, `TECH_SPEC.md`, `ASSET_MANIFEST.json`, `TASKS.json` | **Strong LLM** (Codex, per feature) | **Yes, bounded** | Spec & Plan Generator |
| Approve specifications | Human | **0** | Human Approve |
| Generate raw assets through scripts/APIs | Scripts + Asset Tools | **0 orchestration LLM tokens** | Asset Pipeline |
| Import raw assets and generate `.meta`, prefabs/scenes | Unity Editor / CLI `-batchmode` | **0** | Asset Pipeline / Unity |
| Small/local changes | **Antigravity MCP directly** | **Yes, limited** | Stateless Worker |
| Complex core/architecture tasks | **Codex SDK** | **Yes, selectively** | Stateless Worker |
| Precheck C# before Unity | Roslyn / `dotnet build` with valid references | **0** | Static Checks |
| Unity import/compile, build, package signing | Unity CLI + CI/CD | **0** | Toolchain / Release |
| Functional QA, visual QA, device testing, release decision | **Human-performed manual work** | **0** | Human Review |

**Model tiering:** “Strong LLM” and “low-cost LLM” are **configurable roles**. Specific models, versions, and prices are not locked. Choose models based on actual availability at implementation time; do not hard-code model names into business logic. Asset APIs may themselves use generative models and incur separate fees even when no intermediate LLM worker is involved.

## 4. End-to-End Workflow

1. **Idea & Requirement:** Submit the feature, scope, acceptance criteria, and design references.
2. **Spec & Tech/Art Design:** Run **one strong-LLM stage per feature** (when needed) to generate four standardized files.
3. **Human Approve:** The user approves the specifications and task graph. Rejection returns the process to specification revision; **production must not start automatically**.
4. **Production:** Scripts generate raw assets, Unity imports them, and Stateless Workers implement C#/scenes via Editor APIs while respecting task dependencies.
5. **Static Check & Auto Build:** Perform C# prechecks first, then Unity CLI import/compile/build. Retry compile errors no more than 1–2 times; do not run automated tests.
6. **Manual QA & Release:** A human runs and tests the game manually. Release/package signing requires approval under the defined policy. Do not automatically generate test reports, screenshots, or test videos.

**Important handoff:** An internal build for manual testing may be produced at step 5. **Release signing/publishing** is triggered only after the corresponding approval at step 6 and remains a CI/CD operation (**0 LLM tokens**).

## 5. Input/Output Data Contracts

### 5.1. Four mandatory outputs from the Spec & Plan Generator

| File | Minimum contents | Consumer |
|---|---|---|
| `GDD.md` | Objective, gameplay loop, mechanics, scope, acceptance criteria | Human reviewer, workers |
| `TECH_SPEC.md` | Unity architecture, modules, interface contracts, data flow, technical constraints | Workers, Context Filter |
| `ASSET_MANIFEST.json` | Asset ID, type, source, raw asset generation parameters, path, import configuration, dependencies | Asset scripts, Unity importer |
| `TASKS.json` | Task ID, type, complexity label, dependencies, file scope, budget, outputs/acceptance criteria | Orchestrator (reads directly) |

**Contract:** Each file belongs to a specific revision/snapshot, and human approval references that exact revision. Any post-approval change must create a new revision and account for effects on dependent tasks. Workers must never consume unapproved specifications.

### 5.2. Example `TASKS.json` (initial schema, not real tasks)

```json
{
  "schema_version": "1.0",
  "feature_id": "market-stall-interaction",
  "spec_revision": "approved-revision-id",
  "tasks": [
    {
      "id": "ASSET-001",
      "kind": "asset",
      "complexity": "deterministic",
      "depends_on": [],
      "scope": ["Assets/Art/Stalls/**"],
      "handler": "asset_script",
      "max_tokens": 0,
      "max_turns": 0,
      "compile_retries": 0,
      "acceptance": ["Raw assets exist", "Unity import succeeds"]
    },
    {
      "id": "CODE-001",
      "kind": "code_scene",
      "complexity": "small_local",
      "depends_on": ["ASSET-001"],
      "scope": ["Assets/Scripts/Stalls/**", "Assets/Editor/Builders/**"],
      "handler": "antigravity",
      "max_tokens": 0,
      "max_turns": 0,
      "compile_retries": 1,
      "acceptance": ["C# compile succeeds", "Unity batchmode import/build succeeds"]
    },
    {
      "id": "CODE-002",
      "kind": "code_scene",
      "complexity": "core_complex",
      "depends_on": ["CODE-001"],
      "scope": ["Assets/Scripts/Core/**"],
      "handler": "codex",
      "max_tokens": 0,
      "max_turns": 0,
      "compile_retries": 2,
      "acceptance": ["Core interface contract is preserved", "C# compile succeeds"]
    }
  ]
}
```

**Important:** `max_tokens: 0` and `max_turns: 0` in the example above are **unconfigured placeholders** and **must not be used to execute LLM tasks**. Before an `antigravity` or `codex` task can become `Ready`, the validator must require positive integers for both fields according to the approved budget policy; `0` is valid only for the 0-LLM `asset_script` handler. `TASKS.json` must also pass schema validation, dependency existence checks, DAG cycle detection, path-scope authorization checks, and handler-to-label consistency checks.

### 5.3. Context-optimized data flow

```mermaid
flowchart LR
  SPEC["Approved spec revision"] --> INDEX["File/interface index + content hashes"]
  TASK["Task in TASKS.json"] --> FILTER["Deterministic Context Filter"]
  INDEX --> FILTER
  FILTER --> PACK["Minimal task packet<br/>task / acceptance / relevant signatures<br/>allowed file slices / edit constraints"]
  PREFIX["Stable prompt prefix<br/>role + Unity rules + output contract"] --> CALL["ONE LLM WORKER PER TASK"]
  PACK --> CALL
  TOOLS["Only required MCP tools"] --> CALL
  CALL --> DIFF["Code patch / Editor Builder source"]
  DIFF --> SC["Static checks → Unity CLI"]
  SC --> COMMIT["Commit + evidence metadata + destroy LLM session"]
```

The **minimal task packet** includes `task_id`, `approved_spec_revision`, a brief objective, acceptance criteria, path allowlist, related interface signatures, relevant file slices, tool allowlist, budget/retry policy, and the required output format. **Do not** attach the entire `Project Memory`, entire repository, or full build log by default.

### 5.4. Routing policy

```text
if task.kind == "asset" or task.kind == "build":
    execute_script_or_ci()                # 0 LLM token
elif task.complexity == "small_local":
    run_antigravity_directly(task_packet) # 1 LLM worker
elif task.complexity == "core_complex":
    run_codex_end_to_end(task_packet)      # 1 LLM worker
else:
    block("unsupported classification")
```

- `Codex SDK`: **Plans and completes complex core tasks end-to-end**, or emits a **short plan** when a particular workflow requires a handoff. Do not force a completed Codex task through Antigravity.
- `Antigravity (MCP)`: Executes small/local tasks directly. Do not invoke Codex planning first by default.
- `Rule-based classifier`: Reads only the labels/handlers in approved `TASKS.json` and checks policy; **never reclassifies with an LLM**.
- `Dynamic Tool Mounting`: Mount only the Unity/asset/MCP tools required for the current task. Do not insert the global tool list into the prompt.
- `Prompt Caching`: Keep the prefix stable across compatible policy/Unity versions. Caching works only when the provider/model supports it and prefixes match; never assume that all input tokens are cached.
- `Diff-based Editing`: Use localized edits for **C#** and suitable text files; **never directly modify `.unity`/`.prefab` YAML**.

## 6. Stateless Worker and Unity Integration

### 6.1. Task lifecycle

1. The Scheduler allocates **one** locked worktree slot and synchronizes it to the approved branch/base commit.
2. Start a new worker session, loading only the minimal task packet and required tools.
3. The worker modifies **C# and Editor Builder Scripts** or uses **Unity MCP** to operate on scenes/prefabs.
4. Restrict modifications to allowlisted paths, and inspect the diff before committing.
5. Run `dotnet build`/Roslyn prechecks against configured Unity references, then use Unity CLI `-batchmode` to import/compile/build as appropriate.
6. If compilation fails, extract **only relevant diagnostics/stack traces**, cap their length, and send them to the worker according to the retry policy (1–2 attempts).
7. On success, commit the changes; store the commit SHA, task-run metadata, token usage, and tool execution status. **Do not** retain the conversation history as context for the next task.
8. Release the slot. **Keep the worktree and its `Library/` cache** for reuse; **destroy the LLM session/history**.

### 6.2. Unity-specific guardrails

- **Do not** create `.meta` or `.prefab` files manually using external scripts. Import assets via Unity AssetDatabase/Editor CLI and let Unity manage GUIDs and serialization. Do not delete and recreate existing `.meta` files if references must be preserved.
- **Do not** string-patch `.unity` or `.prefab` YAML. Modify scenes through the **Unity Editor API / Builder Scripts / Unity MCP** to avoid corrupting serialization and fileID/GUID references.
- `dotnet build / Roslyn` is a **fast precheck** and is meaningful only when Unity assemblies, `asmdef` files, compilation defines, and package dependencies are configured correctly. **Unity batchmode compile/import** remains the authoritative project check; standalone prechecks may not cover everything.
- Pin the **Unity Editor version** per project and configure packages (manifest/lock), target platforms, and build scripts. Workers must not upgrade the engine on their own.
- Reuse **1–2 fixed worktrees**, each with its **own `Library/` cache**. Never allow two Unity Editor processes to write to the same `Library/` or project path concurrently. Changing branches can trigger reimport; cache reuse is a conditional optimization, not a 100% cache-hit guarantee.
- Use file locks/DB leases for worktrees; do not checkout/reset while uncommitted changes remain or a build process is running. Do not merge automatically when conflicts exist.
- Never include signing secrets in LLM prompts or source repositories. CI/CD retrieves secrets from a dedicated secret store. Android APK/AAB builds use the Android toolchain; iOS/IPA builds require a suitable macOS/Xcode environment and provisioning.

## 7. State Machine and Transition Rules

```mermaid
flowchart LR
  C([Created]) --> R([Ready])
  R --> RUN([Running])
  RUN --> CHECK([Static Check])
  CHECK -->|pass + internal build| HR([Human Review])
  HR -->|manual approval| DONE([Completed])

  RUN -->|execution/compile failure| FAIL([Failed · retry 1–2])
  CHECK -->|compile/build failure| FAIL
  FAIL -->|budget left| R
  FAIL -->|retry exceeded / hard budget| BLOCK([Blocked])
  HR -->|Reject / Rework| R
  HR -->|Reject / Block| BLOCK
```

**Rules:**

- `Created → Ready`: Schema is valid, dependencies have passed, the spec revision is approved, budgets are valid, and slots/resources can be scheduled.
- `Running → Static Check`: Code/scene changes or asset scripts have completed and produced output for static validation.
- `Static Check → Human Review`: The task's prechecks and Unity batchmode compilation/build have **succeeded**; no automated QA/tests are run.
- `Running` or `Static Check → Failed`: Record execution/compilation/build failures, the relevant error slice, and retry counter. **There is no `Created → Failed` transition.**
- `Failed → Ready`: Allowed only when retry budget remains, after recording the attempt and preparing a new task packet. Transition **`Failed → Blocked`** if retry, token/turn budget, recoverability, or policy limits are exceeded.
- `Human Review → Completed`: A human reviews/tests manually and approves. `Reject / Rework → Ready` requires a new revision/task attempt under the applicable policy; `Reject / Block → Blocked` applies when the task cannot proceed.
- `Completed`: Indicates an approved result; **it does not mean the system has automatically tested gameplay**.

**Two distinct approval types:** **Specification approval** occurs **before** production. `Human Review` approves **task/build outputs** at the end. A valid `TASKS.json` must never bypass the spec approval gate.

## 8. Static Checks, Retries, and Token Budgets

### 8.1. Required sequence

```text
Task output
  -> path/permission/diff checks             (code, 0 LLM token)
  -> dotnet build / Roslyn precheck           (code, 0 LLM token)
  -> Unity CLI -batchmode import + compile   (code, 0 LLM token)
  -> Unity CLI / CI auto build               (code, 0 LLM token)
  -> manual review + manual QA               (human)
  -> approve -> release signing/publish      (CI/CD, 0 LLM token)
```

Do not replace Unity compilation with `.NET build` alone. Do not invoke gameplay/visual tests, screenshot bots, automated reports, or an AI reviewer.

### 8.2. Budget and error policy

| Parameter | Approved policy | Concrete value |
|---|---|---|
| `max_tokens` | Hard limit per LLM task | **CONFIG_REQUIRED** (do not invent a value) |
| `max_turns` | Hard limit per LLM task | **CONFIG_REQUIRED** |
| `compile_retries` | At most **1–2 retries** for LLM tasks | Choose 1 or 2 according to policy |
| `retry_payload` | Relevant error class, source location, diagnostics/stack trace only, with capped length | **CONFIG_REQUIRED** |
| `on_budget_exceeded` | Stop further LLM calls → `Blocked` | Mandatory |
| `on_retries_exceeded` | Stop further LLM calls → `Blocked` | Mandatory |
| `token_usage` | Record input, cached input (if available), and output tokens per run | Mandatory |

**Technical limitation:** If an SDK/provider cannot directly enforce the requested `max_turns` or `max_tokens`, the wrapper must track call count and token budget and stop before initiating further calls that would exceed the limit. Do not claim an absolute spending cap when a provider reports token usage only after a call has finished. Also apply response/output limits where supported.

## 9. Persistence, Caching, and Cost Optimization

| Component | Stored data | Cache key / behavior |
|---|---|---|
| PostgreSQL | Projects, approved spec revisions, tasks, DAGs, statuses, attempts, approvals, run costs | `project_id + feature_id + revision + task_id` |
| File / Redis cache (if needed) | Stable prefixes, related-file indexes, parsed interface signatures, build/asset cache metadata | Content hash + policy version + Unity version |
| Git | Code, Editor Builder Scripts, versioned specifications/manifests, commits | SHA/revision; worktree slot lock |
| Local / Object Storage | Raw assets, Unity-imported assets/prefabs, APK/AAB/IPA artifacts | Artifact hash + manifest revision |
| Unity `Library/` per slot | Local import cache for each fixed worktree | Retained across branch changes; Unity determines whether reimport is necessary |

**Never reuse stale caches blindly:** When a file, approved specification, interface, Unity version, import configuration, or dependency changes, invalidate dependent results. Do not supply stale cached data to a worker if its hash/revision no longer matches.

### Optimizations required from the MVP

- **P1 already includes prompt caching and a basic routing policy**; do not postpone them until P3.
- Read once at the backend: construct file/interface indexes and supply only relevant excerpts.
- Restrict prompts to **task + signatures + file slices + constraints**.
- Scope tool schemas to each task; do not mount every MCP tool.
- Use small C# patches; perform Unity asset/scene operations through Editor Builder Scripts.
- Never send the entire compile log or repository when an error occurs.
- Enforce bounded retries; `Blocked` requires a human decision.

## 10. Deliverables and Implementation Roadmap

### 10.1. Final artifacts

1. **APK/AAB/IPA** (when the relevant platform and build/signing environment are configured).
2. **Source code** (Unity project, scripts, and versioned specifications).
3. **Assets and scenes** (assets, prefabs, and scenes correctly imported/serialized by Unity).

There are **no system-generated test reports, test screenshots, or test videos** among the deliverables.

### 10.2. P0–P3 roadmap

| Phase | Scope | Acceptance criteria |
|---|---|---|
| **P0 — Foundation** | Code-only Orchestrator; `TASKS.json` schema/validator; DAG; state machine; project revisions; static checks; context filter; Git isolation; budget and retry policy | Deterministic tasks run with **0 LLM tokens**; correct state transitions; budget/retry violations → `Blocked`. |
| **P1 — Unity Pipeline MVP** | Four-file Spec Generator; human approval; asset scripts + Unity import; fixed worktrees; stateless Antigravity/Codex routing; **prompt caching + basic routing policy**; scoped context | One small Unity feature passes through the pipeline; correct routing; no full-repository prompt; commit and close LLM session after every task. |
| **P2 — CI/CD & Human Review** | Gate-controlled build/signing flow; Android/iOS toolchains based on the environment; artifact storage; approve/rework/block UI; worktree/cache management; stable Unity import/build | Internal builds are available for humans to test manually; releases require approval; **no automated QA/testing**. |
| **P3 — Scale & Extensibility** | Advanced cost optimization; batch scheduling; multiple projects; cost observability; standardize an engine adapter interface **for future use** | Multiple projects operate with isolation and budgets; implement other engine adapters only after approval. |

## 11. Implementation Verification Checklist

### Control Plane

- [ ] No LLM calls for workflows, states, progress, retries, dependencies, or routing.
- [ ] Orchestrator **reads `TASKS.json` and schedules tasks**; it does not decompose tasks using AI.
- [ ] Validator checks schema, DAG, dependencies, scope, handler, budget, and approved spec revision.
- [ ] Task Classifier is **rule-based, 0-token**, reading labels from `TASKS.json`.
- [ ] Static Checks run **Roslyn/dotnet before Unity CLI**, while retaining official Unity compile/import checks.
- [ ] `max_tokens`, `max_turns`, 1–2 retries, and `Blocked` behavior are enforced.

### Production Plane

- [ ] Spec Generator emits all four files: `GDD.md`, `TECH_SPEC.md`, `ASSET_MANIFEST.json`, `TASKS.json`.
- [ ] **Human approval** is mandatory before asset/code production.
- [ ] Asset scripts generate raw sprites/textures/UI/audio; **Unity** imports them and creates `.meta` files/prefabs.
- [ ] Code/Scene Worker edits only C# and Editor Builder Scripts or uses Unity MCP; it never directly diffs scene/prefab YAML.
- [ ] Worker reuses **1–2 fixed worktrees**, each with a separate `Library/`, under concurrency locks.
- [ ] After each task, commit, release the slot, and destroy the LLM session/history.

### Execution & Optimization

- [ ] Small tasks go **directly to Antigravity**, without prior Codex planning.
- [ ] Complex core tasks are **completed end-to-end by Codex** or produce a short plan when explicitly needed; do not read the repo twice by default.
- [ ] Context contains only the task packet and necessary related files/interfaces.
- [ ] MCP tools are dynamically mounted per task.
- [ ] Prefixes are versioned to benefit from **prompt caching** where providers support it.
- [ ] C# is edited through patches/diffs; Unity scene/prefab operations use Editor APIs.
- [ ] Build failures send only relevant diagnostics/stack traces, never the entire log.

### Human Gates, State, and Delivery

- [ ] State transitions match `Created → Ready → Running → Static Check → Human Review → Completed`.
- [ ] Both `Running` and `Static Check` can transition to `Failed`.
- [ ] `Failed` retries through `Ready` or goes to `Blocked` when limits are exceeded; no `Created → Failed` edge.
- [ ] `Human Review` supports `Approve → Completed`, `Reject/Rework → Ready`, or `Blocked`.
- [ ] **No QA Agent, automated QA/tests, or automatically generated test reports/screenshots/videos** at any stage.
- [ ] APK/AAB/IPA, source code, and assets/scenes are the primary artifacts; release signing/publishing requires approval.
- [ ] P1 includes **prompt caching + basic routing**; P3 covers scaling, multiple projects, and future engine adapters only.

## 12. Decisions Still Required During Implementation Planning

The following items **have not been approved at a specific value or configuration** and must not be inferred from the diagrams:

1. Unity Editor/LTS version, Android/iOS targets, build backend, and runner operating systems.
2. Exact models/providers for Codex and Antigravity, and their current token pricing.
3. `max_tokens`, `max_turns`, default retry counts per task type, and error-slice length.
4. Backend language (Node.js/TypeScript, Go, .NET, etc.) and queue/CI provider choices.
5. Official schemas for the four files, versioning strategy, permission model, and merge policy.
6. `Unity MCP` scope, raw asset generation APIs, licensing/asset-reuse conditions, and fallback behavior for unsupported tools.
7. Rework approval rules, signing/publishing permissions, and the macOS/Xcode environment for iOS.

> **Implementation rule:** If an implementation differs from an approved ADR or checklist item, create an **Architecture Change Request** and obtain approval before proceeding. Do not independently add automated QA, multi-engine support, an LLM orchestrator, or direct Unity YAML editing.
