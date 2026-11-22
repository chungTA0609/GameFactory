import type { ReviewGateMode } from "@game-factory/contracts";
import type { ResourceLeaseRecord } from "../repositories/index.js";

export const DEFAULT_GLOBAL_CONCURRENCY = 1 as const;
export const DEFAULT_PROJECT_SLOT_COUNT = 1 as const;
export const MAX_SLOTS_PER_PROJECT = 2 as const;

export type ProjectSlotId = "slot-1" | "slot-2";

export interface ManagedProjectConfig {
  /** Authoritative canonical UUID / stable ID (never rely on display name uniqueness). */
  readonly projectId: string;
  /** Canonical project slug unique across the Factory registry (e.g. "puzzle-mvp"). */
  readonly projectKey: string;
  readonly displayName: string;
  /** Primary Git repository root for this project. */
  readonly repoRoot: string;
  /** Repository-relative Unity project directory ("" for root-level, or e.g. "unity"). */
  readonly unityProjectRelativePath: string;
  /** Root directory under which this project's isolated persistent worktree slots reside. */
  readonly worktreesRoot: string;
  /** Root directory for this project's isolated artifact storage namespace. */
  readonly artifactsRoot: string;
  readonly baseBranch: string;
  readonly featureBranchPattern?: string;
  /** Fixed persistent worktree slot count for this project (1 or 2; default 1). */
  readonly slotCount?: 1 | 2;
  /** Per-project maximum concurrent active tasks (must be <= slotCount; default 1). */
  readonly maxConcurrency?: 1 | 2;
  readonly unityEditorVersion?: string | null;
  readonly defaultReviewGateMode?: ReviewGateMode;
  /** Engine identifier; Unity ("unity") is the ONLY supported engine (FCT-P3-03). */
  readonly engine?: string;
}

export interface MultiProjectRegistryConfig {
  /** Global concurrency ceiling across all registered projects (MVP working default: 1). */
  readonly globalMaxConcurrency?: number;
  readonly projects: readonly ManagedProjectConfig[];
}

/**
 * Fully canonicalized, isolated worktree & Unity Library/ slot descriptor for one `(projectId, slotId)`.
 */
export interface ProjectSlotDescriptor {
  readonly projectId: string;
  readonly projectKey: string;
  readonly slotId: ProjectSlotId;
  readonly canonicalRepoRoot: string;
  readonly canonicalWorktreesRoot: string;
  readonly canonicalWorktreePath: string;
  readonly canonicalUnityProjectPath: string;
  /** Mutable Unity Library/ directory strictly owned by this single (projectId, slotId). */
  readonly canonicalUnityLibraryPath: string;
  readonly canonicalArtifactScopeRoot: string;
  /** Scoped lease key preventing cross-project lease collisions. */
  readonly scopedLeaseKey: string;
}

export interface ProjectIsolationFinding {
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly projectIds: readonly string[];
  readonly paths: readonly string[];
  readonly message: string;
}

export interface MultiProjectIsolationValidationResult {
  readonly valid: boolean;
  readonly globalMaxConcurrency: number;
  readonly totalConfiguredSlots: number;
  readonly slotDescriptors: readonly ProjectSlotDescriptor[];
  readonly findings: readonly ProjectIsolationFinding[];
}

export interface ProjectSlotRuntimeStatus {
  readonly descriptor: ProjectSlotDescriptor;
  readonly leaseStatus: "free" | "active" | "recovery_blocked";
  readonly activeLease: ResourceLeaseRecord | null;
}

export interface ProjectConcurrencyStatus {
  readonly projectId: string;
  readonly projectKey: string;
  readonly displayName: string;
  readonly configuredSlotCount: number;
  readonly configuredMaxConcurrency: number;
  readonly effectiveMaxConcurrency: number;
  readonly activeLeaseCount: number;
  readonly recoveryBlockedCount: number;
  readonly availableSlotIds: readonly ProjectSlotId[];
  readonly slots: readonly ProjectSlotRuntimeStatus[];
}

export interface MultiProjectSchedulerStatusSnapshot {
  readonly checkedAtUtc: string;
  readonly globalMaxConcurrency: number;
  readonly totalHoldingLeases: number;
  readonly totalRecoveryBlockedLeases: number;
  readonly globalAvailableSlots: number;
  readonly isolatedCacheVerified: boolean;
  readonly projects: readonly ProjectConcurrencyStatus[];
}
