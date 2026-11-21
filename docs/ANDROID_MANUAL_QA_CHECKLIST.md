# Android Manual QA Checklist (Human-Readable Only — FCT-P2-02)

> **ARCHITECTURAL NOTICE (ADR-04):** This checklist is strictly a human-readable guide for manual review on a real Android device or emulator.
> - **NEVER** execute this checklist automatically.
> - **NEVER** auto-mark checklist items `PASS`.
> - **NEVER** generate automated gameplay screenshots, videos, or automated QA test reports.
> - A successful Unity build or APK/AAB installation does **NOT** mark a task `Completed`; only an explicit human `factory review --decision approve` action does.

---

## Pre-Review Identification (Verify Before Testing)

- **Project Key:** `____________________________`
- **Feature ID:** `____________________________`
- **Immutable Spec Revision:** `____________________________`
- **Task Key / Task ID:** `____________________________`
- **Attempt ID & Git Commit SHA:** `____________________________`
- **Internal Build Artifact Path & SHA-256:** `____________________________`
- **Target Android Device / OS Version:** `____________________________`

---

## 1. Installation

- [ ] Artifact SHA-256 matches the recorded internal build metadata (`signingStatus: debug_internal`).
- [ ] Package installs cleanly on the target Android device (e.g. via `adb install -r <internal.apk>` or internal bundle tool) without signature or manifest conflicts.
- [ ] Application icon and display name appear as expected in the launcher.

## 2. Application Launch

- [ ] App launches cleanly from cold start without crash, ANR, or infinite splash screen.
- [ ] Initial scene loads with zero visible missing-shader (magenta) objects or broken prefab references.
- [ ] Frame pacing feels responsive after launch.

## 3. Basic Interaction

- [ ] Primary feature interaction(s) specified in `GDD.md` respond accurately to touch input.
- [ ] Interactive states toggle/transition cleanly and match the feature acceptance criteria.
- [ ] Repeated or rapid taps do not leave the interaction in a wedged state.

## 4. UI Rendering

- [ ] Text, icons, and labels are legible across the device aspect ratio and safe-area cutouts (notch / navigation bar).
- [ ] No overlapping controls, clipped text, or off-screen interactive elements.
- [ ] Visual feedback (colors, highlights, sprites) matches `ASSET_MANIFEST.json` and `GDD.md` intent.

## 5. Stability Observation

- [ ] Backgrounding and resuming the app preserves clean state without crash or black screen.
- [ ] Device rotation / screen lock-unlock (if supported by feature) behaves cleanly.
- [ ] Short manual exploratory play session shows no freezes, severe stutters, or unexpected restarts.

## 6. Device-Specific Behavior

- [ ] Back button / gesture navigation behaves safely (no unintended exit crash).
- [ ] Audio, permissions, or thermal behavior (where applicable to feature) show no obvious regressions.
- [ ] Note any device-specific caveats for follow-up or rework: `____________________________`

---

## 7. Explicit Manual Review Decision

After completing manual observation, record your explicit decision in PostgreSQL (0 LLM tokens):

- **Approve task (moves `Human Review -> Completed`, respects `review_gate_mode`):**
  ```powershell
  corepack pnpm run factory -- review --task <task-id> --attempt <attempt-id> --revision <spec-revision> --decision approve --actor <your-name> --note "Verified on Android device <model>"
  ```
- **Request Rework (mandatory `--note`; persists `human_feedback` and creates a new `Ready` attempt whose fresh worker receives ONLY this latest feedback via P0-09):**
  ```powershell
  corepack pnpm run factory -- review --task <task-id> --attempt <attempt-id> --revision <spec-revision> --decision rework --actor <your-name> --note "<specific actionable feedback>"
  ```
- **Block task (mandatory `--note`; moves task to `Blocked` while preserving full immutable attempt & audit history):**
  ```powershell
  corepack pnpm run factory -- review --task <task-id> --attempt <attempt-id> --revision <spec-revision> --decision block --actor <your-name> --note "<blocking reason>"
  ```

> **Release Separation Reminder (FCT-P2-03):** Approving a task in Human Review does **NOT** authorize production keystore signing or app-store publishing. Production signing requires a separate explicit human release approval bound to the exact artifact SHA-256.
