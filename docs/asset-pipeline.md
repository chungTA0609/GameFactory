# Zero-LLM Asset Pipeline (`FCT-P1-04`)

This document describes the deterministic, zero-LLM Asset Pipeline (`@game-factory/integration-assets`) implemented in **FCT-P1-04**.

## 1. Overview & Architectural Invariants

- **Zero LLM Orchestration (ADR-01):** `@game-factory/integration-assets` has zero LLM dependencies and guarantees `llmTokensUsed: 0` and `llmCallsMade: 0`. External image/audio generation APIs (when explicitly configured) may incur separate provider charges, which are tracked separately in `AssetRecordOutcome.providerCost`.
- **Approved Manifest as Sole Source of Truth (P0-03 & P1-02):** Arbitrary disk files named `ASSET_MANIFEST.json` are never treated as authorization. `ZeroLlmAssetPipeline` requires an `ApprovedAssetManifestAuthorizer` bound to the exact `(projectId, featureRecordId, featureId, specRevisionId, specRevision, expectedSnapshotHash)` persisted and approved in PostgreSQL, then re-validates the manifest using `validateAssetManifestDocument`.
- **Unity-first & Editor-API-Only Serialization (ADR-08):** External TypeScript code may stage verified raw assets (e.g., `.png`, `.wav`, `.ogg`, `.ttf`, `.glb`, `.fbx`) into authorized `Assets/...` destinations, but **never** writes or patches `.unity`, `.prefab`, or `.meta` files directly. All imports, importer configurations (`TextureImporter`, `AudioImporter`, `ModelImporter`, `TrueTypeFontImporter`), `.meta` generation, and optional prefabs are delegated exclusively to `FCT-P1-03` (`UnityAssetImportPort` / `UnityPrefabBuildPort` / `FactoryBuilder.cs`).
- **Governance & Review Gates:** An asset import `PASS` never implies human task approval or feature completion (`humanApprovalRequired: true`, preserving `per_task` and `milestone_only` review modes).

## 2. Deterministic Pipeline Flow

```text
Approved Feature Spec Revision (P1-02 Authorizer)
  -> P0-03 ASSET_MANIFEST.json Schema + DAG + Collision Validation
  -> Canonical Worktree / Unity Project Verification (P1-03) + Lease Fencing Check
  -> Topological Subset Selection & Dependency Readiness Verification
  -> License / Provenance Metadata Evaluation (preserves unverified uncertainty)
  -> Content-Addressed SHA-256 Cache Lookup (when manifest pins content_hash)
  -> Source Acquisition (reuse_existing | local_copy | script_api | procedural_script)
  -> Byte Signature (Magic-Byte) + Asset-Type + Size + SHA-256 Hash Validation
  -> Content-Addressed Cache Atomic Promotion
  -> Authorized Raw Asset Staging (scope, symlink, collision, overwrite checks)
  -> Pre-Unity Lease Check -> P1-03 Unity Import + Manifest Importer Settings
  -> Optional Unity Prefab Generation (FactoryBuilder.BuildPrefabs)
  -> Verified Output GUIDs + Trusted Provenance Receipts + Import-Context Cache
```

## 3. Supported & Unsupported Source Types

All four P0-03 `ASSET_SOURCE_KINDS` are handled deterministically:

| `source.kind` | Behavior | Configuration Required |
| --- | --- | --- |
| `reuse_existing` | Reuses an existing regular file inside the canonical Unity project or configured read-only `localPacks.packRoots` without modifying the original asset pack. | None for in-project files; `localPacks.packRoots` for external asset packs. |
| `local_copy` | Reads an existing regular file strictly inside configured read-only `localPacks.packRoots` (rejecting symlinks, junctions, and escapes). | `localPacks.packRoots`. |
| `script_api` (registered provider) | Invokes an explicitly registered `AssetGenerationProviderAdapter` with credentials from `AssetSecretResolver` (never hard-coded paid services or embedded keys). Reports provider charges separately in `providerCost`. | Registered `generationProviders` entry + `secretResolver`. Returns `BLOCKED` (`ASSET_PROVIDER_UNAVAILABLE`) when absent. |
| `script_api` (trusted remote URL) | Downloads via `fetch` with HTTPS enforcement, explicit `allowedOrigins`/`allowedHosts` allowlist, literal + DNS private/local IP SSRF blocking, manual redirect validation, streaming byte limit, Content-Type filtering, and bounded retries respecting `Retry-After`. | `remotePolicy` with explicit `allowedOrigins` or `allowedHosts`. Fail-closed (`BLOCKED`) when unset. |
| `procedural_script` | Dispatches only to an explicitly registered deterministic `ProceduralAssetGeneratorAdapter`. Never executes arbitrary shell commands or downloaded scripts. | Registered `proceduralGenerators` entry. Returns `BLOCKED` (`ASSET_PROVIDER_UNAVAILABLE`) when absent. |

### Unsupported Sources
- **Archive extraction (`.zip`, `.tar`, `.gz`, `.7z`, `.rar`, `.unitypackage`):** P0-03 `ASSET_MANIFEST.json` does not define an archive extraction source contract; archive inputs are rejected deterministically with `BLOCKED` (`ASSET_ARCHIVE_UNSUPPORTED`).
- **Executables and scripts:** Native binaries (`MZ`, `ELF`, `Mach-O`) and script extensions (`.exe`, `.dll`, `.ps1`, `.bat`, `.sh`, `.js`, etc.) are always rejected (`ASSET_CONTENT_INVALID`).

### License & Provenance Handling
- Required `source.provenance` and `source.license` fields are always preserved on every asset record and cache metadata entry.
- A declared license string is **not** treated as legal proof of redistribution rights: unless an operator explicitly supplies `licensePolicy.approvedLicenses`, every asset records `licenseVerification.state = "declared_unverified"` and `reviewRequired: true`. Denied licenses in `licensePolicy.deniedLicenses` are blocked.

## 4. Content-Addressed Cache Design

`ContentAddressedAssetCache` stores local filesystem entries under `cache.cacheRoot`:

- **Raw Blob Store (`blobs/<h[0..1]>/<sha256>.bin` + `.meta.json`):** Keyed strictly by verified lowercase SHA-256 content hash. Duplicate identical bytes are deduplicated without redundant writes.
- **Import-Context Index (`contexts/<c[0..1]>/<contextHash>.json`):** Keyed by a canonical SHA-256 hash of `(rawContentSha256, specRevision, targetPath, unityEditorVersion, importConfig, dependencyHashes, generationParams)`. Changing manifest revision, Unity version, dependencies, or import settings invalidates derived import context even when raw bytes are identical.
- **Corruption Detection:** Every lookup re-reads and re-hashes the cached blob bytes and verifies metadata consistency; corrupt or symlinked entries are safely evicted and reacquired (`cacheDecision: "corrupt_reacquired"`).
- **Atomic Writes & Concurrency:** Writes go to `<file>.<uuid>.tmp` with `fsyncSync` and atomic `renameSync`, guarded by narrow per-key lockfiles (`O_CREAT | O_EXCL` with stale-lock recovery). Unity's persistent `Library/` cache is never modified or deleted.

## 5. Unity Import Settings & Prefab Integration

`ZeroLlmAssetPipeline` reuses `FCT-P1-03` directly (`UnityAssetImportPort` and `UnityPrefabBuildPort`) without creating a second Unity runner.

Narrow `FCT-P1-03` extensions added for `ASSET_MANIFEST.json` `import_config`:
- `packages/contracts/src/unity-runner.ts` (`UnityAssetImportSettingSpec`, `UnityPrefabBuildPort`)
- `integrations/unity/src/runner/job-descriptor.ts` (strict validation & flat JsonUtility serialization of `importSettings`)
- `integrations/unity/src/runner/adapter.ts` (`createAssetImportPort()` forwards `importSettings`; added `createPrefabBuildPort()`)
- `unity/Assets/Editor/FactoryBuilder.cs` (`TryApplyAssetImportSettings` applies `TextureImporter` sprite/texture type, `spritePixelsPerUnit`, `filterMode`, `mipmapEnabled`, `textureCompression`, and `AudioImporter.defaultSampleSettings.loadType` via Unity Editor APIs + `SaveAndReimport()`, verifying GUID preservation).

## 6. Collision, Staging, and Error Semantics

- **Collisions:** Duplicate manifest IDs, Windows case-insensitive target path collisions (both within the manifest and against existing directory entries), and existing destination files with different SHA-256 bytes fail closed with `ASSET_COLLISION` (identical SHA-256 bytes are skipped safely to preserve `.meta` GUIDs).
- **Bounded Retries:** Only retryable transient acquisition errors (HTTP 429 honoring `Retry-After`, HTTP 5xx, network timeout, or explicitly `supportsIdempotentRetry: true` providers) are retried up to configured bounds. Invalid licenses, SSRF blocks, approval failures, hash mismatches, and non-idempotent paid provider requests are never silently retried.
- **Partial Failures:** Staged valid raw assets are never deleted merely because a later asset or Unity import failed; `DeterministicAssetTaskResult` reports per-asset acquisition/cache/staging/import outcomes and `recoveryHints`.

## 7. Known Runtime Limitations

- Live Unity Editor compilation of `FactoryBuilder.cs`, real `AssetDatabase.ImportAsset` / `TextureImporter` / `AudioImporter` execution, real `PrefabUtility.SaveAsPrefabAsset` execution, and end-to-end live pipeline runs remain `NOT_VERIFIED` / `BLOCKED` until executed on a host with a compatible installed Unity Editor and an authorized isolated Unity project.
- External billable asset generation providers are not called during implementation verification; operators must explicitly register concrete `AssetGenerationProviderAdapter` implementations and supply credentials via `AssetSecretResolver`.
