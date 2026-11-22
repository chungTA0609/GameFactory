---
schema_version: "1.0"
doc_type: gdd
feature_id: item-selection-state
spec_revision: rev-0002
approval_status: draft
---

# Feature GDD — Item Selection & Interaction State (`item-selection-state`)

## 1. Feature Goal

Provide the first minimal, playable Unity vertical slice demonstrating end-to-end human review:

1. A single selectable 3D item appears in a clean Unity scene.
2. The player clicks or taps the item during Unity Play Mode.
3. The item toggles between **Idle** (`IsSelected == false`) and **Selected** (`IsSelected == true`).
4. Visual feedback updates immediately (item material highlight + on-screen interaction state label displaying `"Selected"` or `"Idle"`).

## 2. Core User Flow

1. Open `Assets/Scenes/ItemSelectionSlice.unity` (created exclusively via Unity Editor Builder `FactoryBuilder.BuildScene`, never hand-edited YAML) and enter Unity Play Mode.
2. Observe the selectable item in its initial **Idle** state and the interaction state label showing `"Item State: Idle"`.
3. Click or tap the item.
4. Observe the item transition to **Selected** state, visual tint update, and label change to `"Item State: Selected"`.
5. Click or tap the item again to return to **Idle**.

## 3. Non-Goals (MVP Scope Boundary)

- No inventory persistence, networking, audio playback, or multi-item drag/drop.
- No automated QA, unit tests, or PlayMode test runners (human gameplay review in Unity Editor is authoritative per ADR-04).

## 4. Human Review Acceptance Criteria

- [ ] `item_icon.png` imports cleanly via Unity `AssetDatabase` with `Sprite (2D and UI)` settings and auto-generated `.meta`.
- [ ] C# scripts compile cleanly in Unity Editor with zero compiler errors.
- [ ] `Assets/Scenes/ItemSelectionSlice.unity` opens in Unity Editor without missing-script or serialization warnings.
- [ ] Entering Play Mode and clicking the item toggles selection state and updates the interaction label visibly.
