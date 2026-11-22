---
schema_version: "1.0"
doc_type: tech_spec
feature_id: item-selection-state
spec_revision: rev-0002
approval_status: draft
---

# Technical Specification — Item Selection & Interaction State (`item-selection-state`)

## 1. Architecture Alignment

- **Engine:** Unity-first C# (`UnityEngine` BCL only; zero third-party packages).
- **Scene/Prefab/Meta Policy (ADR-08):** `.unity` and `.meta` files MUST be generated exclusively by Unity Editor via `FactoryBuilder.ImportAssets` and `FactoryBuilder.BuildScene`. No LLM or TypeScript script may edit Unity YAML directly.
- **Verification Policy (ADR-04):** Verification consists solely of Roslyn pre-check, authoritative Unity batchmode compilation, and explicit human gameplay review in Unity Editor. No automated QA or test suites.
- **Approval Policy (ADR-11):** This specification revision (`rev-0002`) is a DRAFT candidate (superseding draft `rev-0001` to authorize `Assets/Scenes/**` for `TASK-SCENE-001`) until explicitly approved by a human operator via `factory spec approve` with exact revision + `snapshot_hash`.

## 2. Component Design

| Script | Responsibility | Scope / Handler |
|---|---|---|
| `Assets/Scripts/ItemSelection/SelectableItem.cs` | Stores `bool IsSelected`, exposes `ToggleSelection()` / `SetSelected(bool)`, raises `event Action<bool> SelectionChanged`, and updates `Renderer` color feedback. | `core_complex` (`codex`) |
| `Assets/Scripts/ItemSelection/ItemSelectionController.cs` | Reads pointer click / touch down (`Input.GetMouseButtonDown(0)`), raycasts via `Camera.main`, toggles `SelectableItem`, and forwards state to `ItemInteractionLabel`. | `core_complex` (`codex`) |
| `Assets/Scripts/ItemSelection/ItemInteractionLabel.cs` | Small single-file UI state formatter & minimal `OnGUI` label displaying `"Item State: Selected"` / `"Item State: Idle"`. | `small_local` (`antigravity`) |

## 3. Asset & Scene Construction

1. **Raw Asset Import (`TASK-ASSET-001`, 0 LLM):** Reuse local `Assets/Art/ItemSelection/item_icon.png` (SHA-256 verified against `ASSET_MANIFEST.json`) and import via `FactoryBuilder.ImportAssets` (`sprite_2d`).
2. **Scene Construction (`TASK-SCENE-001`):** Build `Assets/Scenes/ItemSelectionSlice.unity` via `FactoryBuilder.BuildScene` using `samples/item-selection-slice/scene-build-job.json` (and `Assets/Editor/ItemSelection/ItemSelectionSceneBuilderConfig.cs`), placing `SelectableItemCube`, `ItemInteractionStateUI`, and `ItemSelectionController` into a default camera + light scene. Task scope explicitly authorizes both `Assets/Editor/ItemSelection/**` and `Assets/Scenes/**`.

## 4. Risk & Rollback Boundaries

- Each task runs in isolated worktree `slot-1` on `feat/item-selection-state` preserving `Library/`.
- Static Check PASS is mandatory before guarded Git commit; Human Review approval is mandatory before marking the feature `Completed`.
