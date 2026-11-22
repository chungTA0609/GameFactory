# Future Engine Adapter Boundary & Architecture Change Request Policy (FCT-P3-03)

## 1. Current State — Unity-First Only

- **Implemented & Active Engine:** `unity` (`UnityCliAdapter` + `FactoryBuilder.cs`), wrapped cleanly via `createUnityEngineAdapterBoundary`.
- **Other Game Engines:** **NOT IMPLEMENTED.** Zero Godot, Unreal Engine, or third-party engine code, packages, MCP servers, scene builders, or CI jobs exist in this repository.
- **Fail-Closed Behavior:** Requesting any engine other than `"unity"` through `assertSupportedGameEngine(...)`, `GameEngineAdapterRegistry.resolve(...)`, or `validateMultiProjectIsolation(...)` raises `UnsupportedEngineError` (`ENG_UNSUPPORTED_ENGINE`, `architectureChangeRequestRequired: true`). Unsupported engines are **never** silently routed to Unity or given fabricated stub adapters.

## 2. Narrow Engine Adapter Interface (`packages/contracts/src/engine-adapter.ts`)

Only capabilities justified by existing Unity implementations are represented:

- `EngineIdentityDescriptor` — engine ID, supported platforms, declared capabilities.
- `EngineProjectValidatorPort` — canonical project & toolchain validation.
- `UnityAssetImportPort` / `UnityPrefabBuildPort` — narrow asset import and prefab/scene construction ports.
- `EngineStaticCompilePort` — authoritative headless static compilation with bounded redacted `errorSlice`.
- `GameEngineAdapterRegistry` — deterministic resolution of the active engine adapter.

## 3. Mandatory Architecture Change Request (ACR) Policy

An interface boundary does **not** authorize implementing another engine. Before adding any additional engine (for example, Godot or Unreal Engine — **documentation-only examples**), an operator MUST submit and obtain explicit human approval for an **Architecture Change Request (ACR)** addressing all 14 mandatory items:

1. **Engine Purpose:** Clear product/business justification why Unity does not cover the target game.
2. **Supported Platforms:** Target mobile/desktop build matrix (Android, optional iOS, etc.).
3. **Project Format:** Canonical directory structure, project metadata file, and version pinning.
4. **Asset Import:** Deterministic import mechanism and metadata ownership rules (comparable to Unity `AssetDatabase` / `.meta`).
5. **Scene Serialization:** Whether text/binary scenes require engine-API-only mutation (comparable to ADR-08).
6. **Build Pipeline:** Headless CLI flags, debug internal build output, and APK/AAB/IPA packaging.
7. **Static Checks:** Fast pre-check + authoritative headless engine compilation order (no automated gameplay QA per ADR-04).
8. **Resource Isolation:** Per-project/per-slot cache isolation (comparable to Unity `Library/` separation in FCT-P3-01).
9. **Toolchain Dependencies:** Required SDKs, compilers, editor binaries, and `factory doctor` probes.
10. **Worker Interaction:** Scoped context indexing, prompt prefix rules, and localized patch boundaries for Codex/Antigravity.
11. **Security Implications:** Path guardrails, signing secret isolation, and process containment.
12. **Budget & Cost Differences:** Build duration, token/context impact, and versioned pricing updates.
13. **Migration Strategy:** Guaranteeing zero regression or slowdown for the existing Unity pipeline.
14. **Explicit Human Approval:** Recorded approval of the ACR before writing any adapter code or installing engine packages.
