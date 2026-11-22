# Multi-Project Isolation & Concurrent Worktree Slots (FCT-P3-01)

## Isolation Invariants

1. **Canonical Identity:** Projects are keyed by canonical `projectId` + `projectKey` (case-insensitive collision-checked on Windows); display names are never assumed unique.
2. **Per-Project Worktree & Unity `Library/` Isolation:** Every `(projectId, slotId)` owns a dedicated directory `<worktreesRoot>/<projectKey>/<slotId>` and a dedicated mutable `<worktree>/<unityProjectRel>/Library` cache. `validateMultiProjectIsolation` rejects any identical or nested repo roots, worktree paths, or `Library/` paths across slots, as well as symlink/junction escapes.
3. **Slot & Concurrency Ceilings:** MVP defaults remain `globalMaxConcurrency = 1`, `slotCount = 1`, `maxConcurrency = 1`. Up to `2` fixed slots (`slot-1`, `slot-2`) may be explicitly configured per project, and effective concurrency never exceeds `min(project.maxConcurrency, project.slotCount, globalMaxConcurrency)` or available leased slots.
4. **Reuse Without Duplication:** `MultiProjectCoordinator` wraps existing P0-06 `DagScheduler` / `ResourceLeaseManager` and P0-07 `FixedWorktreeManager` while enforcing `assertProjectScopedRecord` to prevent cross-project reads/mutations.
5. **Single-Project Backward Compatibility:** Existing single-project CLI configs, P1 workers, P2 builds, and `slot-1` paths continue working unchanged.
