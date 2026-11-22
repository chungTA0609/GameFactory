import type {
  UnityAssetImportPort,
  UnityBuildTarget,
  UnityPrefabBuildPort,
  UnityVerificationStatus
} from "./unity-runner.js";

/**
 * Future Engine Adapter Boundary — Interface Only (FCT-P3-03).
 *
 * Architectural invariants:
 * - Unity ("unity") is the DEFAULT and ONLY implemented/executable game engine.
 * - No other game engine (e.g., Godot, Unreal Engine) is implemented here.
 * - Requesting an unsupported engine fails closed with `UnsupportedEngineError`
 *   requiring an approved Architecture Change Request (ACR); it NEVER silently
 *   routes to Unity or fabricates a stub adapter.
 * - Zero runtime dependencies, zero LLM dependencies.
 */

export const SUPPORTED_GAME_ENGINES = ["unity"] as const;
export type SupportedGameEngine = (typeof SUPPORTED_GAME_ENGINES)[number];
export const DEFAULT_GAME_ENGINE: SupportedGameEngine = "unity";

export const ENGINE_CAPABILITY_IDS = [
  "project_validation",
  "toolchain_inspection",
  "asset_import",
  "scene_construction",
  "prefab_construction",
  "static_compilation",
  "android_build",
  "ios_export"
] as const;

export type EngineCapabilityId = (typeof ENGINE_CAPABILITY_IDS)[number];

export type UnsupportedEngineErrorCode = "ENG_UNSUPPORTED_ENGINE" | "ENG_ACR_REQUIRED";

export class UnsupportedEngineError extends Error {
  public readonly code: UnsupportedEngineErrorCode;
  public readonly requestedEngine: string;
  public readonly supportedEngines: readonly SupportedGameEngine[] = SUPPORTED_GAME_ENGINES;
  public readonly architectureChangeRequestRequired = true as const;

  public constructor(
    requestedEngine: string,
    code: UnsupportedEngineErrorCode = "ENG_UNSUPPORTED_ENGINE",
    detail?: string
  ) {
    super(
      detail ??
        `Unsupported game engine "${requestedEngine}". Only [${SUPPORTED_GAME_ENGINES.join(", ")}] is implemented; adding another engine requires an approved Architecture Change Request (FCT-P3-03).`
    );
    this.name = "UnsupportedEngineError";
    this.code = code;
    this.requestedEngine = requestedEngine;
  }
}

export function isSupportedGameEngine(engineId: string): engineId is SupportedGameEngine {
  return (SUPPORTED_GAME_ENGINES as readonly string[]).includes(engineId.trim().toLowerCase());
}

/**
 * Validates requested engine identity fail-closed.
 * Empty/omitted defaults to `"unity"`; any non-Unity engine throws `UnsupportedEngineError`.
 */
export function assertSupportedGameEngine(engineId?: string | null): SupportedGameEngine {
  if (engineId === undefined || engineId === null || engineId.trim().length === 0) {
    return DEFAULT_GAME_ENGINE;
  }
  const normalized = engineId.trim().toLowerCase();
  if (!isSupportedGameEngine(normalized)) {
    throw new UnsupportedEngineError(engineId);
  }
  return normalized;
}

export interface EngineIdentityDescriptor {
  readonly engineId: SupportedGameEngine;
  readonly displayName: string;
  readonly implemented: true;
  readonly isDefault: boolean;
  readonly supportedPlatforms: readonly UnityBuildTarget[];
  readonly capabilities: readonly EngineCapabilityId[];
}

export interface EngineProjectValidationSummary {
  readonly engineId: SupportedGameEngine;
  readonly valid: boolean;
  readonly status: UnityVerificationStatus;
  readonly canonicalProjectRoot: string | null;
  readonly detectedEngineVersion: string | null;
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
}

export interface EngineProjectValidatorPort {
  validateProject(input: {
    readonly worktreePath: string;
    readonly engineProjectPath?: string;
    readonly executablePath?: string;
    readonly expectedVersion?: string;
    readonly requestedTargets?: readonly UnityBuildTarget[];
  }): EngineProjectValidationSummary;
}

export interface EngineStaticCompileSummary {
  readonly engineId: SupportedGameEngine;
  readonly outcome: UnityVerificationStatus;
  readonly executed: boolean;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly reason: string;
  readonly errorSlice: string | null;
}

export interface EngineStaticCompilePort {
  runStaticCompile(input: {
    readonly executablePath?: string;
    readonly engineProjectPath: string;
    readonly worktreePath: string;
    readonly timeoutMs: number;
    readonly errorSliceMaxBytes: number;
    readonly taskScope: readonly string[];
    readonly abortSignal?: AbortSignal;
  }): Promise<EngineStaticCompileSummary>;
}

/**
 * Thin, composable engine adapter boundary wrapping ONLY capabilities justified by
 * existing Unity implementations (`UnityCliAdapter` + `FactoryBuilder.cs`).
 */
export interface GameEngineAdapter {
  readonly identity: EngineIdentityDescriptor;
  readonly projectValidator: EngineProjectValidatorPort;
  readonly assetImport?: UnityAssetImportPort;
  readonly prefabBuild?: UnityPrefabBuildPort;
  readonly staticCompile: EngineStaticCompilePort;
}

/**
 * Deterministic engine registry enforcing Unity-only execution until a human-approved
 * Architecture Change Request authorizes another engine.
 */
export class GameEngineAdapterRegistry {
  readonly #adapters = new Map<SupportedGameEngine, GameEngineAdapter>();

  public register(adapter: GameEngineAdapter): void {
    const engineId = assertSupportedGameEngine(adapter.identity.engineId);
    this.#adapters.set(engineId, adapter);
  }

  public listSupportedEngines(): readonly SupportedGameEngine[] {
    return SUPPORTED_GAME_ENGINES;
  }

  public resolve(engineId?: string | null): GameEngineAdapter {
    const supported = assertSupportedGameEngine(engineId);
    const adapter = this.#adapters.get(supported);
    if (adapter === undefined) {
      throw new UnsupportedEngineError(
        supported,
        "ENG_UNSUPPORTED_ENGINE",
        `Engine "${supported}" is supported by policy but no adapter instance was registered.`
      );
    }
    return adapter;
  }
}
