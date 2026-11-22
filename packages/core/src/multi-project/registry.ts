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
}
