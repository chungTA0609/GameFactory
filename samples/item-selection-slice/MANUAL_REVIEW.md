# FCT-P1-10 — First Unity Vertical Slice: Manual Verification & Human Review Guide

**Feature ID:** `item-selection-state`  
**Spec Revision:** `rev-0001` (`approval_status: draft` — **NOT self-approved**)  
**Review Gate Mode:** `per_task`

## 1. Included Vertical Slice Artifacts

- **Draft Specification Bundle (P0-03 schema-validated, awaiting explicit human approval):**
  - `samples/item-selection-slice/spec/GDD.md`
  - `samples/item-selection-slice/spec/TECH_SPEC.md`
  - `samples/item-selection-slice/spec/ASSET_MANIFEST.json`
  - `samples/item-selection-slice/spec/TASKS.json`
- **Raw Local Asset (0-LLM Asset Pipeline input; NO manually written `.meta`):**
  - `unity/Assets/Art/ItemSelection/item_icon.png` (SHA-256 `c414cd0e204de974f73753c7e28d7638e7b3691bb8b1a2bab6b25bb7fed7ce77`)
- **Minimal Unity C# Gameplay Scripts (`.cs` only; NO manually written `.unity` or `.prefab` YAML):**
  - `unity/Assets/Scripts/ItemSelection/SelectableItem.cs`
  - `unity/Assets/Scripts/ItemSelection/ItemInteractionLabel.cs`
  - `unity/Assets/Scripts/ItemSelection/ItemSelectionController.cs`
- **Authorized Unity Editor Builder Job Descriptor (ADR-08):**
  - `samples/item-selection-slice/scene-build-job.json` (targets `FactoryBuilder.BuildScene` -> `Assets/Scenes/ItemSelectionSlice.unity`)

## 2. Prerequisites for Full Runtime Verification

1. **PostgreSQL** running with P0-04 migrations applied (`DATABASE_URL` / `FACTORY_DB_*` configured).
2. **Unity Editor** installed (e.g., Unity 6 / 2022.3 LTS) with `FACTORY_UNITY_EXECUTABLE_PATH` pointing to `Unity.exe` and a valid Unity project layout (`ProjectSettings/ProjectVersion.txt`, `Packages/manifest.json`) in the isolated worktree slot (`slot-1`).
3. **LLM Provider Credentials** (for live Codex SDK `core_complex` and Antigravity MCP `small_local` runs) configured via `factory.config.json` / env secret refs.

## 3. Step-by-Step Human Approval & Execution Flow

1. **Inspect & Approve Draft Spec Revision (Explicit Human Gate — ADR-11):**
   - Inspect all four files in `samples/item-selection-slice/spec/`.
   - Persist the draft revision and approve the exact `rev-0001` + 4-artifact `snapshot_hash`:
     ```bash
     factory spec approve --project <project-key> --feature item-selection-state --revision rev-0001 --hash <EXACT_SNAPSHOT_HASH> --actor <your-name>
     ```
2. **Run Deterministic & Rule-Based Dispatch (`FCT-P1-09` + `FCT-P1-04` + `FCT-P1-08`):**
   - Dispatch tasks sequentially via `factory run --project <project-key> --feature item-selection-state --revision rev-0001 --hash <EXACT_SNAPSHOT_HASH> --actor <your-name> --commit` (pass `--scene-job samples/item-selection-slice/scene-build-job.json` for `TASK-SCENE-001`):
   - `TASK-ASSET-001` routes via `ROUTE_ASSET_SCRIPT` (0 LLM tokens) -> verifies `item_icon.png` SHA-256 and imports via `FactoryBuilder.ImportAssets` (generating `.meta` via Unity `AssetDatabase`).
   - `TASK-CODE-001` routes via `ROUTE_CORE_COMPLEX_CODEX` -> single Codex session -> Roslyn + Unity batchmode compile -> guarded commit -> `Human Review`.
   - `TASK-CODE-002` routes via `ROUTE_SMALL_LOCAL_ANTIGRAVITY` -> single Antigravity MCP call on `ItemInteractionLabel.cs` -> Roslyn + Unity batchmode compile -> guarded commit -> `Human Review`.
   - `TASK-SCENE-001` routes via `ROUTE_CORE_COMPLEX_CODEX` + `FactoryBuilder.BuildScene` (`scene-build-job.json`) -> generates `Assets/Scenes/ItemSelectionSlice.unity` via `EditorSceneManager` -> Roslyn + Unity batchmode compile -> guarded commit -> `Human Review`.
3. **Human Gameplay Verification in Unity Editor (Authoritative — ADR-04):**
   - Open the Unity project in Unity Editor.
   - Open `Assets/Scenes/ItemSelectionSlice.unity`.
   - Verify Console shows zero compile errors and zero missing-script warnings.
   - Enter **Play Mode**.
   - Confirm top-left UI box displays **`Sample Relic State: Idle`** and cube appears cool grey-blue.
   - Click the cube -> confirm cube turns warm gold and UI box updates to **`Sample Relic State: Selected`**.
   - Click the cube again -> confirm cube returns to idle color and UI box updates to **`Sample Relic State: Idle`**.
4. **Record Explicit Human Review Decision:**
   - Approve task/milestone:
     ```bash
     factory review --project <project-key> --task <TASK_ID> --attempt <ATTEMPT_ID> --decision approve --actor <your-name> --note "Verified Play Mode item selection toggle"
     ```
   - Or request focused single-feedback rework (fresh stateless worker session):
     ```bash
     factory review --project <project-key> --task <TASK_ID> --attempt <ATTEMPT_ID> --decision rework --actor <your-name> --note "<specific change requested>"
     ```
