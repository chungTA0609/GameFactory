import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type { FactoryConfig, MultiProjectEntryConfig } from "../config/types.js";
import {
  evaluateResourceAwareSchedulePlan,
  type ResourceAwareScheduleDecision,
  type ResourceAwareTaskCandidate
} from "../cost/index.js";
import type {
  FactoryRepositories,
  TransactionalDatabase
} from "../repositories/index.js";
import {
  DagScheduler,
  DEFAULT_SLOT_RESOURCE_TYPE,
  ResourceLeaseManager
} from "../scheduler/index.js";
import type { WorkflowEngine } from "../workflow/index.js";
import { FixedWorktreeManager } from "../worktrees/index.js";
import { MultiProjectError } from "./errors.js";
import {
  buildProjectSlotDescriptors,
  validateMultiProjectIsolation
} from "./isolation.js";
import {
  DEFAULT_GLOBAL_CONCURRENCY,
  DEFAULT_PROJECT_SLOT_COUNT,
  type ManagedProjectConfig,
  type MultiProjectIsolationValidationResult,
  type MultiProjectRegistryConfig,
  type MultiProjectSchedulerStatusSnapshot,
  type ProjectConcurrencyStatus,
  type ProjectSlotDescriptor,
  type ProjectSlotId
} from "./types.js";

/**
 * Deterministic 0-LLM Multi-Project Coordinator (FCT-P3-01).
 *
 * Reuses P0-06 `DagScheduler`, P0-06 `ResourceLeaseManager`, and P0-07 `FixedWorktreeManager`
 * while guaranteeing strict per-project & per-slot isolation (separate worktrees, separate
 * Unity `Library/` caches, scoped leases, global + per-project concurrency ceilings, and
 * full single-project backward compatibility).
 */
export class MultiProjectCoordinator {
  readonly #globalMaxConcurrency: number;
  readonly #projectsById = new Map<string, ManagedProjectConfig>();
  readonly #projectsByKey = new Map<string, ManagedProjectConfig>();
  readonly #slotsByProjectId = new Map<string, readonly ProjectSlotDescriptor[]>();
  readonly #validation: MultiProjectIsolationValidationResult;

  public constructor(config: MultiProjectRegistryConfig) {
    const validation = validateMultiProjectIsolation(config);
    if (!validation.valid) {
      const errorMessages = validation.findings
        .filter((f) => f.severity === "error")
        .map((f) => `[${f.code}] ${f.message}`)
        .join("; ");
      throw new MultiProjectError(
        "MP_INVALID_CONFIG",
        `Multi-project isolation validation failed: ${errorMessages}`,
        { findings: validation.findings }
      );
    }

    this.#validation = validation;
    this.#globalMaxConcurrency = config.globalMaxConcurrency ?? DEFAULT_GLOBAL_CONCURRENCY;

    for (const project of config.projects) {
      this.#projectsById.set(project.projectId, project);
      this.#projectsByKey.set(project.projectKey.toLowerCase(), project);
      this.#slotsByProjectId.set(project.projectId, buildProjectSlotDescriptors(project));
    }
  }

  public get globalMaxConcurrency(): number {
    return this.#globalMaxConcurrency;
  }

  public get isolationValidation(): MultiProjectIsolationValidationResult {
    return this.#validation;
  }

  public listProjects(): readonly ManagedProjectConfig[] {
    return [...this.#projectsById.values()];
  }

  public getProjectById(projectId: string): ManagedProjectConfig {
    const found = this.#projectsById.get(projectId);
    if (found === undefined) {
      throw new MultiProjectError("MP_PROJECT_NOT_FOUND", `Project ID "${projectId}" is not registered.`);
    }
    return found;
  }

  public getProjectByKey(projectKey: string): ManagedProjectConfig {
    const found = this.#projectsByKey.get(projectKey.trim().toLowerCase());
    if (found === undefined) {
      throw new MultiProjectError("MP_PROJECT_NOT_FOUND", `Project key "${projectKey}" is not registered.`);
    }
    return found;
  }

  public getSlotsForProject(projectId: string): readonly ProjectSlotDescriptor[] {
    const slots = this.#slotsByProjectId.get(projectId);
    if (slots === undefined) {
      throw new MultiProjectError("MP_PROJECT_NOT_FOUND", `Project ID "${projectId}" is not registered.`);
    }
    return slots;
  }

  public getSlotDescriptor(projectId: string, slotId: ProjectSlotId): ProjectSlotDescriptor {
    const slot = this.getSlotsForProject(projectId).find((s) => s.slotId === slotId);
    if (slot === undefined) {
      throw new MultiProjectError(
        "MP_INVALID_SLOT_COUNT",
        `Slot "${slotId}" is not configured for project "${projectId}".`,
        { projectId, slotId }
      );
    }
    return slot;
  }

  /**
   * Deterministic project-boundary assertion guarding cross-project reads/mutations.
   */
  public assertProjectScopedRecord(
    expectedProjectId: string,
    record: { readonly projectId: string; readonly id?: string },
    entityLabel: string
  ): void {
    if (record.projectId !== expectedProjectId) {
      throw new MultiProjectError(
        "MP_CROSS_PROJECT_ACCESS_DENIED",
        `Cross-project access denied: ${entityLabel}${record.id ? ` "${record.id}"` : ""} belongs to project "${record.projectId}", not "${expectedProjectId}".`,
        { expectedProjectId, actualProjectId: record.projectId, entityLabel }
      );
    }
  }

  /**
   * Instantiates the existing P0-07 `FixedWorktreeManager` pinned to ONE isolated
   * `(projectId, slotId)` worktree & Unity `Library/` directory.
   */
  public createWorktreeManagerForSlot(
    projectId: string,
    slotId: ProjectSlotId,
    deps: {
      readonly db: TransactionalDatabase;
      readonly repos: FactoryRepositories;
      readonly workflow: WorkflowEngine;
      readonly leaseGuard: ResourceLeaseManager;
    }
  ): FixedWorktreeManager {
    const project = this.getProjectById(projectId);
    const descriptor = this.getSlotDescriptor(projectId, slotId);

    return new FixedWorktreeManager(
      {
        repoRoot: descriptor.canonicalRepoRoot,
        worktreesRoot: descriptor.canonicalWorktreesRoot,
        baseBranch: project.baseBranch,
        ...(project.featureBranchPattern !== undefined
          ? { featureBranchPattern: project.featureBranchPattern }
          : {}),
        slotId: descriptor.slotId,
        unityProjectRelativePath: project.unityProjectRelativePath
      },
      deps
    );
  }

  /**
   * Instantiates the existing P0-06 `DagScheduler` bounded strictly by
   * `min(project.maxConcurrency, project.slotCount, globalMaxConcurrency)`.
   */
  public createSchedulerForProject(
    projectId: string,
    deps: {
      readonly db: TransactionalDatabase;
      readonly repos: FactoryRepositories;
      readonly workflow: WorkflowEngine;
      readonly leaseManager?: ResourceLeaseManager;
    }
  ): DagScheduler {
    const project = this.getProjectById(projectId);
    const slots = this.getSlotsForProject(projectId);
    const configuredMax = project.maxConcurrency ?? DEFAULT_PROJECT_SLOT_COUNT;
    const effectiveMax = Math.min(configuredMax, slots.length, this.#globalMaxConcurrency);

    return new DagScheduler(deps.db, deps.repos, deps.workflow, {
      maxConcurrency: effectiveMax,
      globalMaxConcurrency: this.#globalMaxConcurrency,
      slotIds: slots.slice(0, effectiveMax).map((s) => s.slotId),
      slotResourceType: DEFAULT_SLOT_RESOURCE_TYPE
    });
  }

  /**
   * Read-only PostgreSQL concurrency & slot lease inspection across all registered projects (0 LLM).
   */
  public async inspectGlobalConcurrency(
    repos: FactoryRepositories
  ): Promise<MultiProjectSchedulerStatusSnapshot> {
    const allHolding = await repos.telemetryLeases.listAllHoldingLeases(DEFAULT_SLOT_RESOURCE_TYPE);
    const totalHoldingLeases = allHolding.length;
    const totalRecoveryBlockedLeases = allHolding.filter(
      (l) => l.status === "recovery_blocked"
    ).length;
    const globalAvailableSlots = Math.max(0, this.#globalMaxConcurrency - totalHoldingLeases);

    const projects: ProjectConcurrencyStatus[] = [];
    for (const project of this.listProjects()) {
      const slots = this.getSlotsForProject(project.projectId);
      const projectLeases = allHolding.filter((l) => l.projectId === project.projectId);
      const configuredMax = project.maxConcurrency ?? DEFAULT_PROJECT_SLOT_COUNT;
      const effectiveMax = Math.min(configuredMax, slots.length, this.#globalMaxConcurrency);

      const slotStatuses = slots.map((descriptor) => {
        const match =
          projectLeases.find(
            (l) =>
              l.slotId === descriptor.slotId ||
              l.resourceKey === descriptor.scopedLeaseKey ||
              l.resourceKey === descriptor.slotId
          ) ?? null;
        return {
          descriptor,
          leaseStatus:
            match === null
              ? ("free" as const)
              : match.status === "recovery_blocked"
                ? ("recovery_blocked" as const)
                : ("active" as const),
          activeLease: match
        };
      });

      const activeLeaseCount = slotStatuses.filter((s) => s.leaseStatus === "active").length;
      const recoveryBlockedCount = slotStatuses.filter(
        (s) => s.leaseStatus === "recovery_blocked"
      ).length;
      const projectRemaining = Math.max(
        0,
        Math.min(effectiveMax - (activeLeaseCount + recoveryBlockedCount), globalAvailableSlots)
      );
      const availableSlotIds =
        projectRemaining > 0
          ? slotStatuses
              .filter((s) => s.leaseStatus === "free")
              .slice(0, projectRemaining)
              .map((s) => s.descriptor.slotId)
          : [];

      projects.push({
        projectId: project.projectId,
        projectKey: project.projectKey,
        displayName: project.displayName,
        configuredSlotCount: slots.length,
        configuredMaxConcurrency: configuredMax,
        effectiveMaxConcurrency: effectiveMax,
        activeLeaseCount,
        recoveryBlockedCount,
        availableSlotIds,
        slots: slotStatuses
      });
    }

    return {
      checkedAtUtc: new Date().toISOString(),
      globalMaxConcurrency: this.#globalMaxConcurrency,
      totalHoldingLeases,
      totalRecoveryBlockedLeases,
      globalAvailableSlots,
      isolatedCacheVerified: this.#validation.valid,
      projects
    };
  }

  /**
   * P4-T13 Deterministic 0-LLM Multi-Project Candidate Planning wired directly to
   * `evaluateResourceAwareSchedulePlan()`.
   *
   * Reads both `unity_editor` slot leases AND `feature_branch` holding leases (counting BOTH
   * `active` and `recovery_blocked` leases against `globalMaxConcurrency`), enriches candidate
   * slot worktree/Library paths from registered project descriptors, enforces `featureBranchKey`
   * exclusivity and sticky-slot affinity, and returns a strictly planning-only decision.
   *
   * Authoritative PostgreSQL lease acquisition remains strictly inside `DagScheduler.scheduleNextTask()`.
   */
  public async planMultiProjectCandidateSchedule(
    repos: FactoryRepositories,
    candidates: readonly ResourceAwareTaskCandidate[]
  ): Promise<{
    readonly llmTokensUsedForScheduling: 0;
    readonly planningOnly: true;
    readonly authoritativeLeaseRequired: true;
    readonly globalSnapshot: MultiProjectSchedulerStatusSnapshot;
    readonly plan: ResourceAwareScheduleDecision;
  }> {
    const globalSnapshot = await this.inspectGlobalConcurrency(repos);
    const holdingBranchLeases = await repos.telemetryLeases.listAllHoldingLeases("feature_branch");

    const activeSlotKeys: string[] = [];
    const recoveryBlockedSlotKeys: string[] = [];
    for (const proj of globalSnapshot.projects) {
      for (const slot of proj.slots) {
        const scopedKey = `${proj.projectId}:${slot.descriptor.slotId}`;
        if (slot.leaseStatus === "active") {
          activeSlotKeys.push(scopedKey);
        } else if (slot.leaseStatus === "recovery_blocked") {
          recoveryBlockedSlotKeys.push(scopedKey);
        }
      }
    }

    const activeFeatureBranchKeys: string[] = [];
    const recoveryBlockedFeatureBranchKeys: string[] = [];
    for (const lease of holdingBranchLeases) {
      const key = lease.resourceKey.trim();
      if (lease.status === "recovery_blocked") {
        recoveryBlockedFeatureBranchKeys.push(key);
      } else if (lease.status === "active") {
        activeFeatureBranchKeys.push(key);
      }
    }

    const enrichedCandidates = candidates.map((candidate) => {
      const slots = this.#slotsByProjectId.get(candidate.projectId);
      const matchedSlot = slots?.find((s) => s.slotId === candidate.assignedSlotId);
      return {
        ...candidate,
        featureBranchKey:
          candidate.featureBranchKey ?? `${candidate.projectId}:${candidate.featureRecordId}`,
        canonicalWorktreePath:
          matchedSlot?.canonicalWorktreePath ?? candidate.canonicalWorktreePath,
        canonicalUnityLibraryPath:
          matchedSlot?.canonicalUnityLibraryPath ?? candidate.canonicalUnityLibraryPath
      };
    });

    const plan = evaluateResourceAwareSchedulePlan({
      globalMaxConcurrency: this.#globalMaxConcurrency,
      availableLeaseSlots: globalSnapshot.globalAvailableSlots,
      candidates: enrichedCandidates,
      activeSlotKeys,
      recoveryBlockedSlotKeys,
      activeFeatureBranchKeys,
      recoveryBlockedFeatureBranchKeys,
      holdingSlotLeaseCount: globalSnapshot.totalHoldingLeases,
      holdingBranchLeaseCount: holdingBranchLeases.length
    });

    return {
      llmTokensUsedForScheduling: 0,
      planningOnly: true,
      authoritativeLeaseRequired: true,
      globalSnapshot,
      plan
    };
  }
}

function toManagedProjectConfig(
  entry: MultiProjectEntryConfig,
  projectIdOverride?: string
): ManagedProjectConfig {
  return {
    projectId: projectIdOverride ?? entry.projectId,
    projectKey: entry.projectKey,
    displayName: entry.displayName,
    repoRoot: entry.repoRoot,
    unityProjectRelativePath: entry.unityProjectRelativePath,
    worktreesRoot: entry.worktreesRoot,
    artifactsRoot: entry.artifactsRoot,
    baseBranch: entry.baseBranch,
    ...(entry.featureBranchPattern !== undefined
      ? { featureBranchPattern: entry.featureBranchPattern }
      : {}),
    slotCount: entry.slotCount,
    maxConcurrency: entry.maxConcurrency,
    ...(entry.unityEditorVersion !== undefined
      ? { unityEditorVersion: entry.unityEditorVersion }
      : {}),
    ...(entry.defaultReviewGateMode !== undefined
      ? { defaultReviewGateMode: entry.defaultReviewGateMode }
      : {}),
    ...(entry.engine !== undefined ? { engine: entry.engine } : {})
  };
}

function parseExternalMultiProjectFile(filePath: string): {
  readonly globalMaxConcurrency?: number;
  readonly projects: readonly ManagedProjectConfig[];
} {
  const absPath = resolve(filePath);
  if (!existsSync(absPath)) {
    throw new MultiProjectError(
      "MP_INVALID_CONFIG",
      `Configured multiProject.configPath "${absPath}" does not exist.`
    );
  }

  let parsed: unknown;
  try {
    const raw = readFileSync(absPath, "utf8");
    parsed = absPath.toLowerCase().endsWith(".json") ? JSON.parse(raw) : parseYaml(raw);
  } catch (error) {
    throw new MultiProjectError(
      "MP_INVALID_CONFIG",
      `Failed to parse multiProject.configPath "${absPath}": ${error instanceof Error ? error.message : "invalid file"}`
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new MultiProjectError(
      "MP_INVALID_CONFIG",
      `multiProject.configPath "${absPath}" must contain a top-level object with a "projects" array.`
    );
  }

  const root = parsed as Record<string, unknown>;
  const rawGlobal = root["globalMaxConcurrency"];
  let globalMaxConcurrency: number | undefined;
  if (rawGlobal !== undefined && rawGlobal !== null) {
    if (typeof rawGlobal !== "number" || !Number.isInteger(rawGlobal) || rawGlobal < 1) {
      throw new MultiProjectError(
        "MP_INVALID_CONFIG",
        `multiProject.configPath "${absPath}" has invalid globalMaxConcurrency (${String(rawGlobal)}).`
      );
    }
    globalMaxConcurrency = rawGlobal;
  }

  const rawProjects = root["projects"];
  if (!Array.isArray(rawProjects) || rawProjects.length === 0) {
    throw new MultiProjectError(
      "MP_INVALID_CONFIG",
      `multiProject.configPath "${absPath}" must define a non-empty "projects" array.`
    );
  }

  const projects: ManagedProjectConfig[] = [];
  const seenKeysInFile = new Set<string>();
  const seenIdsInFile = new Set<string>();
  for (let i = 0; i < rawProjects.length; i += 1) {
    const item = rawProjects[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new MultiProjectError(
        "MP_INVALID_CONFIG",
        `multiProject.configPath "${absPath}" projects[${i}] must be an object.`
      );
    }
    const obj = item as Record<string, unknown>;
    const reqStr = (field: string): string => {
      const v = obj[field];
      if (typeof v !== "string" || v.trim().length === 0) {
        throw new MultiProjectError(
          "MP_INVALID_CONFIG",
          `multiProject.configPath "${absPath}" projects[${i}].${field} must be a non-empty string.`
        );
      }
      return v.trim();
    };
    const slotCountRaw = obj["slotCount"] ?? 1;
    const maxConcRaw = obj["maxConcurrency"] ?? slotCountRaw;
    if (slotCountRaw !== 1 && slotCountRaw !== 2) {
      throw new MultiProjectError(
        "MP_INVALID_CONFIG",
        `multiProject.configPath "${absPath}" projects[${i}].slotCount must be 1 or 2.`
      );
    }
    if (maxConcRaw !== 1 && maxConcRaw !== 2) {
      throw new MultiProjectError(
        "MP_INVALID_CONFIG",
        `multiProject.configPath "${absPath}" projects[${i}].maxConcurrency must be 1 or 2.`
      );
    }
    const unityRelRaw = obj["unityProjectRelativePath"];
    const unityRel = typeof unityRelRaw === "string" ? unityRelRaw.trim() : "";

    const projectId = reqStr("projectId");
    const projectKey = reqStr("projectKey");
    const normalizedKey = projectKey.toLowerCase();
    if (seenKeysInFile.has(normalizedKey)) {
      throw new MultiProjectError(
        "MP_INVALID_CONFIG",
        `Duplicate projectKey "${projectKey}" in multiProject.configPath "${absPath}" at projects[${i}]. Each managed project must have a unique projectKey.`,
        { projectKey, source: absPath, index: i }
      );
    }
    if (seenIdsInFile.has(projectId)) {
      throw new MultiProjectError(
        "MP_INVALID_CONFIG",
        `Duplicate projectId "${projectId}" in multiProject.configPath "${absPath}" at projects[${i}]. Each managed project must have a unique projectId.`,
        { projectId, source: absPath, index: i }
      );
    }
    seenKeysInFile.add(normalizedKey);
    seenIdsInFile.add(projectId);

    projects.push({
      projectId,
      projectKey,
      displayName: reqStr("displayName"),
      repoRoot: reqStr("repoRoot"),
      unityProjectRelativePath: unityRel,
      worktreesRoot: reqStr("worktreesRoot"),
      artifactsRoot: reqStr("artifactsRoot"),
      baseBranch: typeof obj["baseBranch"] === "string" && obj["baseBranch"].trim().length > 0
        ? obj["baseBranch"].trim()
        : "main",
      ...(typeof obj["featureBranchPattern"] === "string" && obj["featureBranchPattern"].trim().length > 0
        ? { featureBranchPattern: obj["featureBranchPattern"].trim() }
        : {}),
      slotCount: slotCountRaw,
      maxConcurrency: maxConcRaw,
      ...(typeof obj["unityEditorVersion"] === "string" && obj["unityEditorVersion"].trim().length > 0
        ? { unityEditorVersion: obj["unityEditorVersion"].trim() }
        : {}),
      ...(obj["defaultReviewGateMode"] === "per_task" || obj["defaultReviewGateMode"] === "milestone_only"
        ? { defaultReviewGateMode: obj["defaultReviewGateMode"] }
        : {}),
      ...(typeof obj["engine"] === "string" && obj["engine"].trim().length > 0
        ? { engine: obj["engine"].trim() }
        : {})
    });
  }

  return {
    ...(globalMaxConcurrency !== undefined ? { globalMaxConcurrency } : {}),
    projects
  };
}

/**
 * Resolves `FactoryConfig.multiProject` (`configPath` + inline `projects` + `globalMaxConcurrency`)
 * into a validated `MultiProjectCoordinator` (FRR-009).
 *
 * Returns `null` when neither `multiProject.configPath` nor `multiProject.projects` is configured
 * (preserving single-project backward compatibility). Fails closed on missing/invalid registry files
 * or isolation violations.
 */
export function createMultiProjectCoordinatorFromFactoryConfig(
  config: FactoryConfig,
  projectIdOverridesByKey?: ReadonlyMap<string, string>
): MultiProjectCoordinator | null {
  const hasConfigPath =
    config.multiProject.configPath !== undefined &&
    config.multiProject.configPath.trim().length > 0;
  const hasInlineProjects = config.multiProject.projects.length > 0;

  if (!hasConfigPath && !hasInlineProjects) {
    return null;
  }

  const projectsByKey = new Map<string, ManagedProjectConfig>();
  const keyOrigin = new Map<string, string>();
  let fileGlobalMax: number | undefined;

  if (hasConfigPath) {
    const configPathLabel = `multiProject.configPath("${resolve(config.multiProject.configPath!)}")`;
    const external = parseExternalMultiProjectFile(config.multiProject.configPath!);
    fileGlobalMax = external.globalMaxConcurrency;
    for (const p of external.projects) {
      const normalizedKey = p.projectKey.trim().toLowerCase();
      if (projectsByKey.has(normalizedKey)) {
        throw new MultiProjectError(
          "MP_INVALID_CONFIG",
          `Duplicate projectKey "${p.projectKey}" in ${configPathLabel}. Refusing silent overwrite.`,
          { projectKey: p.projectKey, source: configPathLabel }
        );
      }
      const overrideId = projectIdOverridesByKey?.get(normalizedKey);
      projectsByKey.set(normalizedKey, {
        ...p,
        ...(overrideId !== undefined ? { projectId: overrideId } : {})
      });
      keyOrigin.set(normalizedKey, configPathLabel);
    }
  }

  for (let i = 0; i < config.multiProject.projects.length; i += 1) {
    const inlineEntry = config.multiProject.projects[i]!;
    const normalizedKey = inlineEntry.projectKey.trim().toLowerCase();
    const existingOrigin = keyOrigin.get(normalizedKey);
    if (existingOrigin !== undefined) {
      throw new MultiProjectError(
        "MP_INVALID_CONFIG",
        `Duplicate projectKey "${inlineEntry.projectKey}" detected at multiProject.projects[${i}]; already defined in ${existingOrigin}. Refusing silent overwrite.`,
        {
          projectKey: inlineEntry.projectKey,
          existingSource: existingOrigin,
          conflictingSource: `multiProject.projects[${i}]`
        }
      );
    }
    const overrideId = projectIdOverridesByKey?.get(normalizedKey);
    projectsByKey.set(
      normalizedKey,
      toManagedProjectConfig(inlineEntry, overrideId)
    );
    keyOrigin.set(normalizedKey, `multiProject.projects[${i}]`);
  }

  const effectiveGlobalMax =
    fileGlobalMax !== undefined
      ? Math.min(config.multiProject.globalMaxConcurrency, fileGlobalMax)
      : config.multiProject.globalMaxConcurrency;

  return new MultiProjectCoordinator({
    globalMaxConcurrency: effectiveGlobalMax,
    projects: [...projectsByKey.values()]
  });
}
