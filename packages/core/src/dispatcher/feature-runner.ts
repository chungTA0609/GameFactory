import type { ReviewGateMode, TaskHandler } from "@game-factory/contracts";
import { redactSecretsFromText } from "../config/secrets.js";
import {
  isMissingBaselineSchemaError,
  type BaselineQuarantineEventRecord,
  type FactoryRepositories,
  type ResourceLeaseRecord,
  type TaskRecord,
  type TaskState,
  type VerifiedSourceBaselineRecord
} from "../repositories/index.js";
import {
  DEFAULT_SLOT_RESOURCE_TYPE,
  type DagScheduleEvaluation,
  type DagScheduler
} from "../scheduler/index.js";
import { findPerTaskUnapprovedExposureTasks } from "../scheduler/scheduler.js";
import {
  evaluateActiveRevisionSourceBaseline,
  evaluateEffectiveSourceLineage,
  WorkflowEngine,
  WorkflowError,
  type SourceBaselineGitInspector,
  type SourceBaselineVerificationService
} from "../workflow/index.js";
import type { WorkflowRecoveryService } from "../workflow/recovery.js";
import type { RuleBasedTaskDispatcher } from "./dispatcher.js";
import type { DispatchCycleResult, DispatchedHandlerStatus } from "./types.js";

export type FeatureWorkflowStopReason =
  | "STOPPED_ON_MISSING_BASELINE_SCHEMA"
  | "STOPPED_ON_UNBOOTSTRAPPED_BRANCH"
  | "STOPPED_ON_UNAPPROVED_SPEC_REVISION"
  | "STOPPED_ON_UNVERIFIED_SOURCE_BASELINE"
  | "STOPPED_ON_INVALIDATED_BASELINE"
  | "STOPPED_ON_INVALID_SOURCE_LINEAGE"
  | "STOPPED_ON_MISSING_PREREQUISITE_WIRING"
  | "STOPPED_ON_UNSAFE_CONCURRENCY_OR_LEASE"
  | "STOPPED_AWAITING_HUMAN_REVIEW"
  | "STOPPED_FEATURE_ELIGIBLE_FOR_COMPLETION"
  | "STOPPED_TASK_BLOCKED"
  | "STOPPED_PROVIDER_UNAVAILABLE"
  | "STOPPED_SLOTS_BUSY"
  | "STOPPED_BLOCKED_FOR_RECOVERY"
  | "STOPPED_MAX_CYCLES_REACHED"
  | "STOPPED_IDLE";

export type OperationalReadinessCheckId =
  | "PREREQ_01_BASELINE_SCHEMA"
  | "PREREQ_02_FEATURE_BRANCH_BOOTSTRAPPED"
  | "PREREQ_03_ACTIVE_APPROVED_SPEC_REVISION"
  | "PREREQ_04_ACCEPTED_NON_QUARANTINED_BASELINE"
  | "PREREQ_05_EFFECTIVE_SOURCE_LINEAGE"
  | "PREREQ_06_QUARANTINE_AND_CANCELLATION_WIRING"
  | "PREREQ_07_PROVIDER_PREFLIGHT_WIRING"
  | "PREREQ_08_MINIMAL_BASELINE_CLI_CAPABILITY"
  | "PREREQ_09_PROVENANCE_PORT_WIRING"
  | "PREREQ_10_CONCURRENCY_AND_RECOVERY_CLEAR";

export interface OperationalReadinessCheckResult {
  readonly id: OperationalReadinessCheckId;
  readonly passed: boolean;
  readonly errorCode: string | null;
  readonly detail: string;
}

export interface FeatureOperationalReadinessReport {
  readonly ready: boolean;
  readonly llmTokensUsedForReadinessCheck: 0;
  readonly stopReason: FeatureWorkflowStopReason | null;
  readonly errorCode: string | null;
  readonly summary: string;
  readonly baselineVerdict: string | null;
  readonly baselineId: string | null;
  readonly failedCheckIds: readonly OperationalReadinessCheckId[];
  readonly checks: readonly OperationalReadinessCheckResult[];
}

export interface FeatureWorkflowCycleTrace {
  readonly cycleNumber: number;
  readonly dispatchStatus: DispatchCycleResult["status"];
  readonly taskId: string | null;
  readonly taskKey: string | null;
  readonly handler: string | null;
  readonly routingRuleId: string | null;
  readonly slotId: string | null;
  readonly outcomeStatus: DispatchedHandlerStatus | null;
  readonly finalTaskState: TaskState | null;
  readonly commitSha: string | null;
  readonly leaseReleased: boolean | null;
  readonly reason: string;
}

export interface FeatureWorkflowRunnerDependencies {
  readonly repos: FactoryRepositories;
  readonly workflow: WorkflowEngine;
  readonly scheduler: DagScheduler;
  readonly dispatcher: RuleBasedTaskDispatcher;
  readonly gitInspector?: SourceBaselineGitInspector;
  readonly baselineService?: SourceBaselineVerificationService;
  readonly recoveryService?: WorkflowRecoveryService;
  /**
   * Explicit P4-T09 provenance & manifest port wiring indicator (Scenario #40 / P4-CLOSE-F03).
   * Defaults to false so partial initialization without P4-T09 fails closed deterministically.
   */
  readonly provenancePortWired?: boolean;
  /**
   * Explicit P4-T05 minimal baseline human CLI capability flag (P4-CLOSE-F03).
   * Defaults to true when `baselineService` is wired; set false to verify fail-closed gate.
   */
  readonly baselineCliReady?: boolean;
  /**
   * Optional explicit override for provider preflight wiring check; defaults to
   * `dispatcher.hasProviderPreflight`.
   */
  readonly providerPreflightWired?: boolean;
  /**
   * Optional Operation B quarantine cancellation hook invoked best-effort when an active
   * baseline is quarantined before or between runner cycles.
   */
  readonly onQuarantineCancellation?: (context: {
    readonly projectId: string;
    readonly featureRecordId: string;
    readonly featureId: string;
    readonly specRevisionId: string;
    readonly baselineId: string;
    readonly quarantineEventId: string;
    readonly actor: string;
    readonly reason: string;
  }) => Promise<void>;
}

export interface RunFeatureWorkflowInput {
  readonly projectId: string;
  readonly featureRecordId: string;
  readonly featureId: string;
  readonly specRevisionId: string;
  readonly expectedSpecRevision: string;
  readonly expectedSnapshotHash: string;
  readonly holderIdPrefix: string;
  readonly actor: string;
  readonly maxCycles?: number;
  readonly leaseTtlMs?: number;
  readonly ownerPid?: number | null;
  readonly ownerHostname?: string | null;
  readonly allowedScopePrefixes?: readonly string[];
  readonly deniedScopePrefixes?: readonly string[];
  readonly allowedHandlers?: readonly TaskHandler[];
  readonly preferredSlotId?: string;
}

export interface RunFeatureWorkflowResult {
  readonly llmTokensUsedForOrchestration: 0;
  readonly humanReviewCompleted: false;
  readonly reviewGateMode: ReviewGateMode | null;
  readonly stopReason: FeatureWorkflowStopReason;
  readonly errorCode: string | null;
  readonly summary: string;
  readonly cyclesExecuted: number;
  readonly maxCycles: number;
  readonly stickySlotId: string | null;
  readonly readiness: FeatureOperationalReadinessReport;
  readonly cycles: readonly FeatureWorkflowCycleTrace[];
  readonly lastEvaluation: DagScheduleEvaluation | null;
  readonly quarantineCancellationInvoked: boolean;
}

const DEFAULT_MAX_CYCLES = 10;
const HARD_MAX_CYCLES_CEILING = 500;

/**
 * Bounded Deterministic Multi-Task Feature Workflow Runner (P4-T11 / P4-CLOSE-F03).
 *
 * Strictly zero-LLM orchestration (`llmTokensUsedForOrchestration: 0`) built solely on
 * approved Phase 4 Control Plane services (`DagScheduler`, `RuleBasedTaskDispatcher`,
 * `WorkflowEngine`, `SourceBaselineRepository`, `WorkflowRecoveryService`).
 *
 * Core invariants:
 * - Enforces all 10 mandatory fail-closed Operational Readiness Gate prerequisites before Cycle 1.
 * - Never auto-creates branches, never auto-approves baselines, never applies DB migrations.
 * - Enforces `P4-DEC-004 Option A`: under `per_task`, stops immediately on the first `Human Review`
 *   task and NEVER runs an independent task (`depends_on: []`) on top of an unapproved commit;
 *   under `milestone_only`, advances only eligible non-milestone tasks until a milestone,
 *   end-of-feature, contamination, rework, block, quarantine, recovery, or provider boundary.
 * - Revalidates active spec revision and non-quarantined A2 baseline between every cycle;
 *   if quarantined mid-run, stops new claims immediately and invokes Operation B cancellation.
 * - Preserves sticky slot affinity, continuous `feature_branch` lease ownership, and fail-closed
 *   handling of unknown external outcomes / `recovery_blocked` leases.
 */
export class FeatureWorkflowRunner {
  readonly #deps: FeatureWorkflowRunnerDependencies;

  public constructor(deps: FeatureWorkflowRunnerDependencies) {
    this.#deps = deps;
  }

  public async checkOperationalReadiness(
    input: RunFeatureWorkflowInput
  ): Promise<FeatureOperationalReadinessReport> {
    const checks: OperationalReadinessCheckResult[] = [];
    const failedCheckIds: OperationalReadinessCheckId[] = [];
    let firstStopReason: FeatureWorkflowStopReason | null = null;
    let firstErrorCode: string | null = null;
    let firstSummary: string | null = null;
    let baselineVerdict: string | null = null;
    let baselineId: string | null = null;

    const recordCheck = (
      id: OperationalReadinessCheckId,
      passed: boolean,
      errorCode: string | null,
      detail: string,
      stopReason?: FeatureWorkflowStopReason
    ): void => {
      checks.push({ id, passed, errorCode, detail });
      if (!passed) {
        failedCheckIds.push(id);
        if (firstStopReason === null && stopReason !== undefined) {
          firstStopReason = stopReason;
          firstErrorCode = errorCode;
          firstSummary = detail;
        }
      }
    };

    // Load feature and revision read-only for prerequisite checks
    const feature = await this.#deps.repos.projects.getFeatureById(input.featureRecordId);
    const revision = await this.#deps.repos.specRevisions.getSpecRevisionById(input.specRevisionId);

    // PREREQ 01: Readable A2 spec_revision_source_baselines schema (Migration 0009)
    let baseline: VerifiedSourceBaselineRecord | undefined;
    let quarantineEvents: readonly BaselineQuarantineEventRecord[] = [];
    let schemaAvailable = false;

    if (this.#deps.repos.sourceBaselines === undefined) {
      recordCheck(
        "PREREQ_01_BASELINE_SCHEMA",
        false,
        "WF_BASELINE_SCHEMA_UNAVAILABLE",
        "SourceBaselineRepository is not wired; cannot verify migration 0009 A2 source baseline schema.",
        "STOPPED_ON_MISSING_BASELINE_SCHEMA"
      );
    } else {
      try {
        baseline = await this.#deps.repos.sourceBaselines.getVerifiedSourceBaselineByRevision(
          input.specRevisionId
        );
        quarantineEvents = await this.#deps.repos.sourceBaselines.listQuarantineEventsForRevision(
          input.specRevisionId
        );
        schemaAvailable = true;
        recordCheck(
          "PREREQ_01_BASELINE_SCHEMA",
          true,
          null,
          "spec_revision_source_baselines schema is readable."
        );
      } catch (err) {
        const isMissing =
          isMissingBaselineSchemaError(err) ||
          (err instanceof WorkflowError && err.code === "WF_BASELINE_SCHEMA_UNAVAILABLE");
        recordCheck(
          "PREREQ_01_BASELINE_SCHEMA",
          false,
          isMissing ? "WF_BASELINE_SCHEMA_UNAVAILABLE" : "DB_READ_ERROR",
          redactSecretsFromText(err instanceof Error ? err.message : String(err)),
          "STOPPED_ON_MISSING_BASELINE_SCHEMA"
        );
      }
    }

    // PREREQ 02: Existing bootstrapped feature branch (NEVER auto-create!)
    let headIdentity: { readonly commitSha: string; readonly treeSha: string } | null = null;
    if (feature === undefined || feature.projectId !== input.projectId) {
      recordCheck(
        "PREREQ_02_FEATURE_BRANCH_BOOTSTRAPPED",
        false,
        "WF_ENTITY_NOT_FOUND",
        `Feature "${input.featureRecordId}" not found under project "${input.projectId}".`,
        "STOPPED_ON_UNBOOTSTRAPPED_BRANCH"
      );
    } else if (this.#deps.gitInspector === undefined) {
      recordCheck(
        "PREREQ_02_FEATURE_BRANCH_BOOTSTRAPPED",
        false,
        "WT_FEATURE_BRANCH_NOT_BOOTSTRAPPED",
        `No authoritative Git inspector wired to verify bootstrapped branch "${feature.gitBranch}".`,
        "STOPPED_ON_UNBOOTSTRAPPED_BRANCH"
      );
    } else {
      try {
        headIdentity = await this.#deps.gitInspector.resolveCommitAndTree(feature.gitBranch);
        if (headIdentity === null) {
          recordCheck(
            "PREREQ_02_FEATURE_BRANCH_BOOTSTRAPPED",
            false,
            "WT_FEATURE_BRANCH_NOT_BOOTSTRAPPED",
            `Feature branch "${feature.gitBranch}" is not bootstrapped in Git; run \`factory spec bootstrap-baseline\` first (auto-creation is forbidden).`,
            "STOPPED_ON_UNBOOTSTRAPPED_BRANCH"
          );
        } else {
          recordCheck(
            "PREREQ_02_FEATURE_BRANCH_BOOTSTRAPPED",
            true,
            null,
            `Feature branch "${feature.gitBranch}" is bootstrapped at ${headIdentity.commitSha}.`
          );
        }
      } catch (err) {
        recordCheck(
          "PREREQ_02_FEATURE_BRANCH_BOOTSTRAPPED",
          false,
          "WF_SOURCE_IDENTITY_MISMATCH",
          redactSecretsFromText(err instanceof Error ? err.message : String(err)),
          "STOPPED_ON_UNBOOTSTRAPPED_BRANCH"
        );
      }
    }

    // PREREQ 03: Exact active immutable spec revision + human spec_approvals
    let specApprovedActive = false;
    if (
      feature === undefined ||
      revision === undefined ||
      feature.activeSpecRevisionId !== input.specRevisionId
    ) {
      recordCheck(
        "PREREQ_03_ACTIVE_APPROVED_SPEC_REVISION",
        false,
        "WF_STALE_SPEC_REVISION",
        `Spec revision "${input.specRevisionId}" is not the active revision for feature "${input.featureId}" (active="${feature?.activeSpecRevisionId ?? "none"}").`,
        "STOPPED_ON_UNAPPROVED_SPEC_REVISION"
      );
    } else {
      try {
        await this.#deps.workflow.assertSpecRevisionApproved(
          input.specRevisionId,
          input.expectedSpecRevision,
          input.expectedSnapshotHash,
          undefined,
          {
            expectedProjectId: input.projectId,
            expectedFeatureRecordId: input.featureRecordId
          }
        );
        specApprovedActive = true;
        recordCheck(
          "PREREQ_03_ACTIVE_APPROVED_SPEC_REVISION",
          true,
          null,
          `Active spec revision "${input.expectedSpecRevision}" is human-approved.`
        );
      } catch (err) {
        const code = err instanceof WorkflowError ? err.code : "WF_SPEC_NOT_APPROVED";
        recordCheck(
          "PREREQ_03_ACTIVE_APPROVED_SPEC_REVISION",
          false,
          code,
          redactSecretsFromText(err instanceof Error ? err.message : String(err)),
          "STOPPED_ON_UNAPPROVED_SPEC_REVISION"
        );
      }
    }

    // PREREQ 04: Accepted human-verified non-quarantined A2 source baseline
    let baselineAccepted = false;
    if (!schemaAvailable) {
      recordCheck(
        "PREREQ_04_ACCEPTED_NON_QUARANTINED_BASELINE",
        false,
        "WF_BASELINE_SCHEMA_UNAVAILABLE",
        "Cannot check source baseline because migration 0009 schema is unavailable.",
        "STOPPED_ON_MISSING_BASELINE_SCHEMA"
      );
    } else if (baseline === undefined) {
      baselineVerdict = "UNVERIFIED_BASELINE";
      recordCheck(
        "PREREQ_04_ACCEPTED_NON_QUARANTINED_BASELINE",
        false,
        "WF_SOURCE_BASELINE_UNVERIFIED",
        `No human-verified A2 source baseline recorded for spec revision "${input.expectedSpecRevision}".`,
        "STOPPED_ON_UNVERIFIED_SOURCE_BASELINE"
      );
    } else {
      baselineId = baseline.id;
      const matchingQuarantines = quarantineEvents.filter((q) => q.baselineId === baseline!.id);
      if (matchingQuarantines.length > 0) {
        baselineVerdict = "INVALIDATED_BASELINE";
        const latestQ = matchingQuarantines[matchingQuarantines.length - 1]!;
        recordCheck(
          "PREREQ_04_ACCEPTED_NON_QUARANTINED_BASELINE",
          false,
          "WF_BASELINE_INVALIDATED",
          `Source baseline "${baseline.id}" is quarantined (${latestQ.reason}); production execution is blocked.`,
          "STOPPED_ON_INVALIDATED_BASELINE"
        );
      } else if (
        baseline.specRevision !== input.expectedSpecRevision ||
        baseline.snapshotHash !== input.expectedSnapshotHash ||
        (feature !== undefined && baseline.featureBranch !== feature.gitBranch)
      ) {
        baselineVerdict = "SOURCE_IDENTITY_MISMATCH";
        recordCheck(
          "PREREQ_04_ACCEPTED_NON_QUARANTINED_BASELINE",
          false,
          "WF_SOURCE_IDENTITY_MISMATCH",
          `Source baseline "${baseline.id}" identity mismatches active revision/branch.`,
          "STOPPED_ON_INVALID_SOURCE_LINEAGE"
        );
      } else {
        baselineAccepted = true;
        baselineVerdict =
          baseline.verificationMethod === "verified_remediation_commit"
            ? "VERIFIED_REMEDIATED_BASELINE"
            : "VERIFIED_CLEAN_BASELINE";
        recordCheck(
          "PREREQ_04_ACCEPTED_NON_QUARANTINED_BASELINE",
          true,
          null,
          `Source baseline "${baseline.id}" verified (${baselineVerdict}) at ${baseline.baselineCommitSha}.`
        );
      }
    }

    // PREREQ 05: Valid effective source lineage (ancestry + post-baseline commit accounting + no unremediated contaminated ancestors)
    if (
      !baselineAccepted ||
      !specApprovedActive ||
      feature === undefined ||
      revision === undefined ||
      headIdentity === null ||
      this.#deps.gitInspector === undefined ||
      baseline === undefined
    ) {
      recordCheck(
        "PREREQ_05_EFFECTIVE_SOURCE_LINEAGE",
        false,
        "WF_SOURCE_IDENTITY_MISMATCH",
        "Skipped/failed effective source lineage check because prerequisite baseline, branch, or approved revision is not valid.",
        "STOPPED_ON_INVALID_SOURCE_LINEAGE"
      );
    } else {
      try {
        const revTasks = await this.#deps.repos.tasks.listTasksBySpecRevision(revision.id);
        const authorizedCommits = new Set<string>();
        for (const t of revTasks) {
          if (t.latestCommitSha !== null && t.latestCommitSha.trim().length > 0) {
            authorizedCommits.add(t.latestCommitSha.trim().toLowerCase());
          }
          const attempts = await this.#deps.repos.tasks.listAttemptsByTask(t.id);
          for (const a of attempts) {
            if (a.commitSha !== null && a.commitSha.trim().length > 0) {
              authorizedCommits.add(a.commitSha.trim().toLowerCase());
            }
          }
        }

        const evalRes = await evaluateActiveRevisionSourceBaseline({
          feature,
          revision,
          baseline,
          quarantineEvents,
          headIdentity,
          gitInspector: this.#deps.gitInspector,
          authorizedPostBaselineCommitShas: authorizedCommits
        });
        baselineVerdict = evalRes.verdict;
        if (!evalRes.allowed) {
          const stopForVerdict: FeatureWorkflowStopReason =
            evalRes.verdict === "INVALIDATED_BASELINE"
              ? "STOPPED_ON_INVALIDATED_BASELINE"
              : "STOPPED_ON_INVALID_SOURCE_LINEAGE";
          recordCheck(
            "PREREQ_05_EFFECTIVE_SOURCE_LINEAGE",
            false,
            evalRes.verdict === "INVALIDATED_BASELINE"
              ? "WF_BASELINE_INVALIDATED"
              : "WF_SOURCE_IDENTITY_MISMATCH",
            evalRes.reason,
            stopForVerdict
          );
        } else {
          // Verify full effective lineage at branch HEAD when HEAD equals baseline or latest recorded task commit
          const headTask = revTasks.find(
            (t) =>
              t.latestCommitSha !== null &&
              t.latestCommitSha.toLowerCase() === headIdentity!.commitSha.toLowerCase()
          );
          if (headTask !== undefined) {
            const allAttemptSnapshots = [];
            for (const t of revTasks) {
              const attempts = await this.#deps.repos.tasks.listAttemptsByTask(t.id);
              for (const a of attempts) {
                allAttemptSnapshots.push({
                  id: a.id,
                  taskId: a.taskId,
                  specRevisionId: revision.id,
                  attemptNumber: a.attemptNumber,
                  attemptKind: a.attemptKind,
                  state: a.state,
                  commitSha: a.commitSha,
                  staticCheckStatus: t.staticCheckStatus
                });
              }
            }
            const headAttempts = allAttemptSnapshots.filter((a) => a.taskId === headTask.id);
            const latestHeadAttempt = headAttempts[headAttempts.length - 1];
            if (latestHeadAttempt !== undefined) {
              const lineageRes = await evaluateEffectiveSourceLineage({
                feature,
                revision,
                baseline,
                quarantineEvents,
                gitInspector: this.#deps.gitInspector,
                tasks: revTasks.map((t) => ({
                  id: t.id,
                  taskKey: t.taskKey,
                  specRevisionId: t.specRevisionId,
                  currentState: t.currentState,
                  staticCheckStatus: t.staticCheckStatus,
                  isMilestone: t.isMilestone,
                  isEndOfFeature: t.isEndOfFeature
                })),
                attempts: allAttemptSnapshots,
                directUpstreamTaskIds: [],
                target: {
                  taskId: headTask.id,
                  taskKey: headTask.taskKey,
                  attemptId: latestHeadAttempt.id,
                  attemptNumber: latestHeadAttempt.attemptNumber,
                  attemptKind: latestHeadAttempt.attemptKind,
                  specRevisionId: revision.id,
                  commitSha: headIdentity.commitSha,
                  treeSha: headIdentity.treeSha
                }
              });
              if (!lineageRes.valid) {
                recordCheck(
                  "PREREQ_05_EFFECTIVE_SOURCE_LINEAGE",
                  false,
                  "WF_SOURCE_IDENTITY_MISMATCH",
                  lineageRes.reason,
                  "STOPPED_ON_INVALID_SOURCE_LINEAGE"
                );
              } else {
                recordCheck(
                  "PREREQ_05_EFFECTIVE_SOURCE_LINEAGE",
                  true,
                  null,
                  lineageRes.reason
                );
              }
            } else {
              recordCheck(
                "PREREQ_05_EFFECTIVE_SOURCE_LINEAGE",
                true,
                null,
                evalRes.reason
              );
            }
          } else {
            recordCheck(
              "PREREQ_05_EFFECTIVE_SOURCE_LINEAGE",
              true,
              null,
              evalRes.reason
            );
          }
        }
      } catch (err) {
        recordCheck(
          "PREREQ_05_EFFECTIVE_SOURCE_LINEAGE",
          false,
          "WF_SOURCE_IDENTITY_MISMATCH",
          redactSecretsFromText(err instanceof Error ? err.message : String(err)),
          "STOPPED_ON_INVALID_SOURCE_LINEAGE"
        );
      }
    }

    // PREREQ 06: Emergency quarantine & supervised cancellation wiring (P4-T05 + P4-T06)
    const quarantineWired =
      this.#deps.baselineService !== undefined &&
      (this.#deps.recoveryService !== undefined || this.#deps.onQuarantineCancellation !== undefined);
    recordCheck(
      "PREREQ_06_QUARANTINE_AND_CANCELLATION_WIRING",
      quarantineWired,
      quarantineWired ? null : "RUNNER_MISSING_QUARANTINE_WIRING",
      quarantineWired
        ? "Emergency quarantine and Operation B cancellation/recovery wiring is present."
        : "Missing P4-T05 baselineService and/or P4-T06 recovery/cancellation wiring; refusing FeatureWorkflowRunner startup.",
      "STOPPED_ON_MISSING_PREREQUISITE_WIRING"
    );

    // PREREQ 07: Provider availability preflight wiring (P4-T12)
    const preflightWired =
      this.#deps.providerPreflightWired ?? this.#deps.dispatcher.hasProviderPreflight;
    recordCheck(
      "PREREQ_07_PROVIDER_PREFLIGHT_WIRING",
      preflightWired,
      preflightWired ? null : "RUNNER_MISSING_PROVIDER_PREFLIGHT",
      preflightWired
        ? "P4-T12 pre-claim provider availability preflight is wired."
        : "Missing P4-T12 pre-claim provider availability preflight wiring; refusing FeatureWorkflowRunner startup.",
      "STOPPED_ON_MISSING_PREREQUISITE_WIRING"
    );

    // PREREQ 08: Minimal human baseline CLI / capability readiness (P4-T05)
    const baselineCliReady =
      this.#deps.baselineCliReady ?? this.#deps.baselineService !== undefined;
    recordCheck(
      "PREREQ_08_MINIMAL_BASELINE_CLI_CAPABILITY",
      baselineCliReady,
      baselineCliReady ? null : "RUNNER_MISSING_BASELINE_CLI",
      baselineCliReady
        ? "P4-T05 minimal human baseline verification/invalidation CLI capability is ready."
        : "P4-T05 minimal human baseline CLI capability is unavailable; refusing startup.",
      "STOPPED_ON_MISSING_PREREQUISITE_WIRING"
    );

    // PREREQ 09: Mandatory P4-T09 provenance & manifest port wiring (Scenario #40)
    const provenanceWired = this.#deps.provenancePortWired === true;
    recordCheck(
      "PREREQ_09_PROVENANCE_PORT_WIRING",
      provenanceWired,
      provenanceWired ? null : "RUNNER_MISSING_PROVENANCE_WIRING",
      provenanceWired
        ? "P4-T09 mandatory build/release/signing provenance & manifest port is wired."
        : "Missing P4-T09 mandatory provenance/manifest port wiring (Scenario #40); refusing unsafe partial initialization.",
      "STOPPED_ON_MISSING_PREREQUISITE_WIRING"
    );

    // PREREQ 10: Safe concurrency & zero recovery_blocked slot/branch leases
    const maxCycles = input.maxCycles ?? DEFAULT_MAX_CYCLES;
    if (!Number.isInteger(maxCycles) || maxCycles < 1 || maxCycles > HARD_MAX_CYCLES_CEILING) {
      recordCheck(
        "PREREQ_10_CONCURRENCY_AND_RECOVERY_CLEAR",
        false,
        "RUNNER_INVALID_MAX_CYCLES",
        `maxCycles must be an integer between 1 and ${HARD_MAX_CYCLES_CEILING} (received ${String(maxCycles)}).`,
        "STOPPED_ON_UNSAFE_CONCURRENCY_OR_LEASE"
      );
    } else {
      const slotLeases: readonly ResourceLeaseRecord[] =
        typeof this.#deps.repos.telemetryLeases.listAllHoldingLeases === "function"
          ? await this.#deps.repos.telemetryLeases.listAllHoldingLeases(DEFAULT_SLOT_RESOURCE_TYPE)
          : [];
      const branchLeases: readonly ResourceLeaseRecord[] =
        typeof this.#deps.repos.telemetryLeases.listAllHoldingLeases === "function"
          ? await this.#deps.repos.telemetryLeases.listAllHoldingLeases("feature_branch")
          : [];
      const featureBranchKey = `${input.projectId}:${input.featureRecordId}`;
      const blockingRecoveryLeases = [
        ...slotLeases.filter(
          (l) => l.projectId === input.projectId && l.status === "recovery_blocked"
        ),
        ...branchLeases.filter(
          (l) =>
            l.projectId === input.projectId &&
            l.resourceKey === featureBranchKey &&
            l.status === "recovery_blocked"
        )
      ];
      if (blockingRecoveryLeases.length > 0) {
        recordCheck(
          "PREREQ_10_CONCURRENCY_AND_RECOVERY_CLEAR",
          false,
          "SCH_SLOT_RECOVERY_BLOCKED",
          `Found ${blockingRecoveryLeases.length} recovery_blocked lease(s) on project/feature; run \`factory recover\` before executing FeatureWorkflowRunner.`,
          "STOPPED_ON_UNSAFE_CONCURRENCY_OR_LEASE"
        );
      } else {
        recordCheck(
          "PREREQ_10_CONCURRENCY_AND_RECOVERY_CLEAR",
          true,
          null,
          "Concurrency bounds valid and zero recovery_blocked slot/branch leases present."
        );
      }
    }

    const ready = failedCheckIds.length === 0;
    return {
      ready,
      llmTokensUsedForReadinessCheck: 0,
      stopReason: ready ? null : (firstStopReason ?? "STOPPED_ON_MISSING_PREREQUISITE_WIRING"),
      errorCode: ready ? null : firstErrorCode,
      summary: ready
        ? `Operational readiness verified (10/10 prerequisites passed; baseline=${baselineVerdict ?? "verified"}).`
        : (firstSummary ?? `Operational readiness failed (${failedCheckIds.join(", ")}).`),
      baselineVerdict,
      baselineId,
      failedCheckIds,
      checks
    };
  }

  public async runFeature(input: RunFeatureWorkflowInput): Promise<RunFeatureWorkflowResult> {
    const maxCycles = input.maxCycles ?? DEFAULT_MAX_CYCLES;
    const readiness = await this.checkOperationalReadiness(input);
    if (!readiness.ready) {
      return {
        llmTokensUsedForOrchestration: 0,
        humanReviewCompleted: false,
        reviewGateMode: null,
        stopReason: readiness.stopReason ?? "STOPPED_ON_MISSING_PREREQUISITE_WIRING",
        errorCode: readiness.errorCode,
        summary: readiness.summary,
        cyclesExecuted: 0,
        maxCycles,
        stickySlotId: input.preferredSlotId ?? null,
        readiness,
        cycles: [],
        lastEvaluation: null,
        quarantineCancellationInvoked: false
      };
    }

    const cycles: FeatureWorkflowCycleTrace[] = [];
    let stickySlotId: string | null = input.preferredSlotId ?? null;
    let lastEvaluation: DagScheduleEvaluation | null = null;
    let reviewGateMode: ReviewGateMode | null = null;
    let quarantineCancellationInvoked = false;

    const checkQuarantineBoundary = async (): Promise<{
      readonly quarantined: boolean;
      readonly reason: string | null;
    }> => {
      if (this.#deps.repos.sourceBaselines === undefined) {
        return { quarantined: false, reason: null };
      }
      const currentBaseline =
        await this.#deps.repos.sourceBaselines.getVerifiedSourceBaselineByRevision(
          input.specRevisionId
        );
      if (currentBaseline === undefined) {
        return {
          quarantined: true,
          reason: `Source baseline for spec revision "${input.expectedSpecRevision}" is missing.`
        };
      }
      const events = await this.#deps.repos.sourceBaselines.listQuarantineEventsForRevision(
        input.specRevisionId
      );
      const matching = events.filter((q) => q.baselineId === currentBaseline.id);
      if (matching.length === 0) {
        return { quarantined: false, reason: null };
      }
      const latest = matching[matching.length - 1]!;
      if (this.#deps.onQuarantineCancellation !== undefined) {
        quarantineCancellationInvoked = true;
        try {
          await this.#deps.onQuarantineCancellation({
            projectId: input.projectId,
            featureRecordId: input.featureRecordId,
            featureId: input.featureId,
            specRevisionId: input.specRevisionId,
            baselineId: currentBaseline.id,
            quarantineEventId: latest.id,
            actor: input.actor,
            reason: latest.reason
          });
        } catch {
          // Operation B cancellation errors must NEVER reopen execution or release uncertain leases.
        }
      }
      return {
        quarantined: true,
        reason: `Baseline "${currentBaseline.id}" quarantined (${latest.reason}); stopping further task claims.`
      };
    };

    for (let cycle = 1; cycle <= maxCycles; cycle += 1) {
      // 1. Revalidate quarantine & active approved spec revision before every cycle
      const qCheck = await checkQuarantineBoundary();
      if (qCheck.quarantined) {
        return {
          llmTokensUsedForOrchestration: 0,
          humanReviewCompleted: false,
          reviewGateMode,
          stopReason: "STOPPED_ON_INVALIDATED_BASELINE",
          errorCode: "WF_BASELINE_INVALIDATED",
          summary: qCheck.reason ?? "Source baseline was quarantined; stopping runner.",
          cyclesExecuted: cycles.length,
          maxCycles,
          stickySlotId,
          readiness,
          cycles,
          lastEvaluation,
          quarantineCancellationInvoked
        };
      }

      const featureNow = await this.#deps.repos.projects.getFeatureById(input.featureRecordId);
      if (
        featureNow === undefined ||
        featureNow.activeSpecRevisionId !== input.specRevisionId
      ) {
        return {
          llmTokensUsedForOrchestration: 0,
          humanReviewCompleted: false,
          reviewGateMode,
          stopReason: "STOPPED_ON_UNAPPROVED_SPEC_REVISION",
          errorCode: "WF_STALE_SPEC_REVISION",
          summary: `Active spec revision changed away from "${input.specRevisionId}"; stopping runner.`,
          cyclesExecuted: cycles.length,
          maxCycles,
          stickySlotId,
          readiness,
          cycles,
          lastEvaluation,
          quarantineCancellationInvoked
        };
      }

      // 2. Check Model A completion eligibility
      const completion = await this.#deps.workflow.checkFeatureCompletionEligibility({
        expectedProjectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        expectedSpecRevision: input.expectedSpecRevision,
        expectedSnapshotHash: input.expectedSnapshotHash
      });
      if (completion.eligibleForCompletion) {
        return {
          llmTokensUsedForOrchestration: 0,
          humanReviewCompleted: false,
          reviewGateMode: featureNow.reviewGateMode,
          stopReason: "STOPPED_FEATURE_ELIGIBLE_FOR_COMPLETION",
          errorCode: null,
          summary: `All tasks in active spec revision "${input.expectedSpecRevision}" are Completed and feature is eligible for completion (Model A).`,
          cyclesExecuted: cycles.length,
          maxCycles,
          stickySlotId,
          readiness,
          cycles,
          lastEvaluation,
          quarantineCancellationInvoked
        };
      }

      // 3. Pre-cycle DAG & P4-DEC-004 Option A Human Review Stop Policy check (0 LLM)
      const evaluation = await this.#deps.scheduler.evaluateFeatureSchedule({
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        specRevisionId: input.specRevisionId,
        expectedSpecRevision: input.expectedSpecRevision,
        expectedSnapshotHash: input.expectedSnapshotHash,
        ...(input.allowedScopePrefixes !== undefined
          ? { allowedScopePrefixes: input.allowedScopePrefixes }
          : {}),
        ...(input.deniedScopePrefixes !== undefined
          ? { deniedScopePrefixes: input.deniedScopePrefixes }
          : {}),
        ...(input.allowedHandlers !== undefined ? { allowedHandlers: input.allowedHandlers } : {})
      });
      lastEvaluation = evaluation;
      reviewGateMode = evaluation.reviewGateMode;

      const allTasks: readonly TaskRecord[] = evaluation.statuses.map((s) => s.task);

      if (evaluation.reviewGateMode === "per_task") {
        // P4-DEC-004 Option A: Under per_task, STOP immediately when ANY task is in Human Review
        // or holds an unapproved commit on feat/<feature-id>, even if another task has depends_on: [].
        const unapprovedTasks = allTasks.filter(
          (t) =>
            t.currentState !== "Completed" &&
            (t.currentState === "Human Review" ||
              (t.latestCommitSha !== null && t.latestCommitSha.trim().length > 0))
        );
        if (unapprovedTasks.length > 0) {
          return {
            llmTokensUsedForOrchestration: 0,
            humanReviewCompleted: false,
            reviewGateMode,
            stopReason: "STOPPED_AWAITING_HUMAN_REVIEW",
            errorCode: null,
            summary: `Stopping under per_task policy (P4-DEC-004 Option A): task(s) [${unapprovedTasks.map((t) => `${t.taskKey}(${t.currentState})`).join(", ")}] await Human Review before any other task may run on ${featureNow.gitBranch}.`,
            cyclesExecuted: cycles.length,
            maxCycles,
            stickySlotId,
            readiness,
            cycles,
            lastEvaluation,
            quarantineCancellationInvoked
          };
        }
      } else {
        // milestone_only: stop immediately at any milestone or end-of-feature Human Review gate
        const gatedReviewTasks = evaluation.waitingForHumanReview.filter(
          (t) => t.isMilestone || t.isEndOfFeature
        );
        if (gatedReviewTasks.length > 0) {
          return {
            llmTokensUsedForOrchestration: 0,
            humanReviewCompleted: false,
            reviewGateMode,
            stopReason: "STOPPED_AWAITING_HUMAN_REVIEW",
            errorCode: null,
            summary: `Stopping under milestone_only policy: milestone/end-of-feature task(s) [${gatedReviewTasks.map((t) => t.taskKey).join(", ")}] await Human Review.`,
            cyclesExecuted: cycles.length,
            maxCycles,
            stickySlotId,
            readiness,
            cycles,
            lastEvaluation,
            quarantineCancellationInvoked
          };
        }
      }

      // Check whether any dispatchable task exists
      const eligibleReady = evaluation.claimableReady.filter(
        (t) => findPerTaskUnapprovedExposureTasks(allTasks, t.id, evaluation.reviewGateMode).length === 0
      );
      const eligiblePromotable = evaluation.promotableToReady.filter(
        (t) => findPerTaskUnapprovedExposureTasks(allTasks, t.id, evaluation.reviewGateMode).length === 0
      );
      if (eligibleReady.length === 0 && eligiblePromotable.length === 0) {
        if (evaluation.waitingForHumanReview.length > 0) {
          return {
            llmTokensUsedForOrchestration: 0,
            humanReviewCompleted: false,
            reviewGateMode,
            stopReason: "STOPPED_AWAITING_HUMAN_REVIEW",
            errorCode: null,
            summary: `No additional eligible tasks remain; awaiting Human Review on [${evaluation.waitingForHumanReview.map((t) => t.taskKey).join(", ")}].`,
            cyclesExecuted: cycles.length,
            maxCycles,
            stickySlotId,
            readiness,
            cycles,
            lastEvaluation,
            quarantineCancellationInvoked
          };
        }
        if (evaluation.blockedTasks.length > 0) {
          return {
            llmTokensUsedForOrchestration: 0,
            humanReviewCompleted: false,
            reviewGateMode,
            stopReason: "STOPPED_TASK_BLOCKED",
            errorCode: "WF_TASK_BLOCKED",
            summary: `No eligible tasks remain because task(s) [${evaluation.blockedTasks.map((t) => t.taskKey).join(", ")}] are in terminal Blocked state.`,
            cyclesExecuted: cycles.length,
            maxCycles,
            stickySlotId,
            readiness,
            cycles,
            lastEvaluation,
            quarantineCancellationInvoked
          };
        }
        return {
          llmTokensUsedForOrchestration: 0,
          humanReviewCompleted: false,
          reviewGateMode,
          stopReason: "STOPPED_IDLE",
          errorCode: null,
          summary: "No eligible tasks available to schedule in this cycle.",
          cyclesExecuted: cycles.length,
          maxCycles,
          stickySlotId,
          readiness,
          cycles,
          lastEvaluation,
          quarantineCancellationInvoked
        };
      }

      // 4. Execute one bounded deterministic dispatch cycle via RuleBasedTaskDispatcher
      const dispatchResult = await this.#deps.dispatcher.dispatchNextTask({
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        featureId: input.featureId,
        specRevisionId: input.specRevisionId,
        expectedSpecRevision: input.expectedSpecRevision,
        expectedSnapshotHash: input.expectedSnapshotHash,
        holderId: `${input.holderIdPrefix}-c${cycle}`,
        actor: input.actor,
        acquireFeatureBranchLease: true,
        ...(stickySlotId !== null ? { preferredSlotId: stickySlotId } : {}),
        ...(input.leaseTtlMs !== undefined ? { leaseTtlMs: input.leaseTtlMs } : {}),
        ...(input.ownerPid !== undefined ? { ownerPid: input.ownerPid } : {}),
        ...(input.ownerHostname !== undefined ? { ownerHostname: input.ownerHostname } : {}),
        ...(input.allowedScopePrefixes !== undefined
          ? { allowedScopePrefixes: input.allowedScopePrefixes }
          : {}),
        ...(input.deniedScopePrefixes !== undefined
          ? { deniedScopePrefixes: input.deniedScopePrefixes }
          : {}),
        ...(input.allowedHandlers !== undefined ? { allowedHandlers: input.allowedHandlers } : {})
      });

      if (dispatchResult.status === "provider_unavailable") {
        cycles.push({
          cycleNumber: cycle,
          dispatchStatus: "provider_unavailable",
          taskId: dispatchResult.task.id,
          taskKey: dispatchResult.task.taskKey,
          handler: dispatchResult.task.handler,
          routingRuleId: dispatchResult.routingDecision.ruleId,
          slotId: null,
          outcomeStatus: null,
          finalTaskState: dispatchResult.task.currentState,
          commitSha: null,
          leaseReleased: null,
          reason: dispatchResult.reason
        });
        return {
          llmTokensUsedForOrchestration: 0,
          humanReviewCompleted: false,
          reviewGateMode,
          stopReason: "STOPPED_PROVIDER_UNAVAILABLE",
          errorCode: `PROVIDER_UNAVAILABLE_${dispatchResult.failureKind.toUpperCase()}`,
          summary: `Provider "${dispatchResult.provider}" unavailable (${dispatchResult.failureKind}): ${dispatchResult.reason}`,
          cyclesExecuted: cycles.length,
          maxCycles,
          stickySlotId,
          readiness,
          cycles,
          lastEvaluation,
          quarantineCancellationInvoked
        };
      }

      if (dispatchResult.status === "blocked_for_recovery") {
        cycles.push({
          cycleNumber: cycle,
          dispatchStatus: "blocked_for_recovery",
          taskId: null,
          taskKey: null,
          handler: null,
          routingRuleId: null,
          slotId: null,
          outcomeStatus: null,
          finalTaskState: null,
          commitSha: null,
          leaseReleased: false,
          reason: dispatchResult.reason
        });
        return {
          llmTokensUsedForOrchestration: 0,
          humanReviewCompleted: false,
          reviewGateMode,
          stopReason: "STOPPED_BLOCKED_FOR_RECOVERY",
          errorCode: "SCH_SLOT_RECOVERY_BLOCKED",
          summary: dispatchResult.reason,
          cyclesExecuted: cycles.length,
          maxCycles,
          stickySlotId,
          readiness,
          cycles,
          lastEvaluation,
          quarantineCancellationInvoked
        };
      }

      if (dispatchResult.status === "slots_busy") {
        cycles.push({
          cycleNumber: cycle,
          dispatchStatus: "slots_busy",
          taskId: null,
          taskKey: null,
          handler: null,
          routingRuleId: null,
          slotId: null,
          outcomeStatus: null,
          finalTaskState: null,
          commitSha: null,
          leaseReleased: null,
          reason: dispatchResult.reason
        });
        return {
          llmTokensUsedForOrchestration: 0,
          humanReviewCompleted: false,
          reviewGateMode,
          stopReason: "STOPPED_SLOTS_BUSY",
          errorCode: "SCH_SLOTS_BUSY",
          summary: dispatchResult.reason,
          cyclesExecuted: cycles.length,
          maxCycles,
          stickySlotId,
          readiness,
          cycles,
          lastEvaluation,
          quarantineCancellationInvoked
        };
      }

      if (dispatchResult.status === "idle") {
        lastEvaluation = dispatchResult.evaluation;
        cycles.push({
          cycleNumber: cycle,
          dispatchStatus: "idle",
          taskId: null,
          taskKey: null,
          handler: null,
          routingRuleId: null,
          slotId: null,
          outcomeStatus: null,
          finalTaskState: null,
          commitSha: null,
          leaseReleased: null,
          reason: dispatchResult.reason
        });
        if (dispatchResult.featureCompletion.eligibleForCompletion) {
          return {
            llmTokensUsedForOrchestration: 0,
            humanReviewCompleted: false,
            reviewGateMode,
            stopReason: "STOPPED_FEATURE_ELIGIBLE_FOR_COMPLETION",
            errorCode: null,
            summary: dispatchResult.reason,
            cyclesExecuted: cycles.length,
            maxCycles,
            stickySlotId,
            readiness,
            cycles,
            lastEvaluation,
            quarantineCancellationInvoked
          };
        }
        return {
          llmTokensUsedForOrchestration: 0,
          humanReviewCompleted: false,
          reviewGateMode,
          stopReason:
            dispatchResult.evaluation.waitingForHumanReview.length > 0
              ? "STOPPED_AWAITING_HUMAN_REVIEW"
              : "STOPPED_IDLE",
          errorCode: null,
          summary: dispatchResult.reason,
          cyclesExecuted: cycles.length,
          maxCycles,
          stickySlotId,
          readiness,
          cycles,
          lastEvaluation,
          quarantineCancellationInvoked
        };
      }

      if (dispatchResult.status === "blocked") {
        cycles.push({
          cycleNumber: cycle,
          dispatchStatus: "blocked",
          taskId: dispatchResult.claim.task.id,
          taskKey: dispatchResult.claim.task.taskKey,
          handler: dispatchResult.claim.task.handler,
          routingRuleId: dispatchResult.routingDecision.ruleId,
          slotId: dispatchResult.claim.slot.slotId,
          outcomeStatus: "BLOCKED",
          finalTaskState: dispatchResult.finalTaskState,
          commitSha: null,
          leaseReleased: dispatchResult.leaseReleased,
          reason: dispatchResult.reason
        });
        return {
          llmTokensUsedForOrchestration: 0,
          humanReviewCompleted: false,
          reviewGateMode,
          stopReason:
            dispatchResult.leaseReleased === false
              ? "STOPPED_BLOCKED_FOR_RECOVERY"
              : "STOPPED_TASK_BLOCKED",
          errorCode:
            dispatchResult.leaseReleased === false
              ? "SCH_SLOT_RECOVERY_BLOCKED"
              : "WF_TASK_BLOCKED",
          summary: dispatchResult.reason,
          cyclesExecuted: cycles.length,
          maxCycles,
          stickySlotId,
          readiness,
          cycles,
          lastEvaluation,
          quarantineCancellationInvoked
        };
      }

      // status === "dispatched"
      stickySlotId = dispatchResult.claim.slot.slotId;
      cycles.push({
        cycleNumber: cycle,
        dispatchStatus: "dispatched",
        taskId: dispatchResult.claim.task.id,
        taskKey: dispatchResult.claim.task.taskKey,
        handler: dispatchResult.claim.task.handler,
        routingRuleId: dispatchResult.routingDecision.ruleId,
        slotId: dispatchResult.claim.slot.slotId,
        outcomeStatus: dispatchResult.outcome.status,
        finalTaskState: dispatchResult.outcome.finalTaskState,
        commitSha: dispatchResult.outcome.commitSha ?? null,
        leaseReleased: dispatchResult.leaseReleased,
        reason: dispatchResult.outcome.summary
      });

      // Re-check quarantine immediately after cycle completion
      const postCycleQ = await checkQuarantineBoundary();
      if (postCycleQ.quarantined) {
        return {
          llmTokensUsedForOrchestration: 0,
          humanReviewCompleted: false,
          reviewGateMode,
          stopReason: "STOPPED_ON_INVALIDATED_BASELINE",
          errorCode: "WF_BASELINE_INVALIDATED",
          summary: postCycleQ.reason ?? "Source baseline was quarantined during cycle execution.",
          cyclesExecuted: cycles.length,
          maxCycles,
          stickySlotId,
          readiness,
          cycles,
          lastEvaluation,
          quarantineCancellationInvoked
        };
      }

      if (dispatchResult.outcome.leaseRetainedForRecovery === true || !dispatchResult.leaseReleased) {
        return {
          llmTokensUsedForOrchestration: 0,
          humanReviewCompleted: false,
          reviewGateMode,
          stopReason: "STOPPED_BLOCKED_FOR_RECOVERY",
          errorCode: "SCH_SLOT_RECOVERY_BLOCKED",
          summary: `Lease for task "${dispatchResult.claim.task.taskKey}" was retained for recovery; stopping fail-closed.`,
          cyclesExecuted: cycles.length,
          maxCycles,
          stickySlotId,
          readiness,
          cycles,
          lastEvaluation,
          quarantineCancellationInvoked
        };
      }

      if (
        dispatchResult.outcome.status === "BLOCKED" ||
        dispatchResult.outcome.status === "FAILED"
      ) {
        return {
          llmTokensUsedForOrchestration: 0,
          humanReviewCompleted: false,
          reviewGateMode,
          stopReason: "STOPPED_TASK_BLOCKED",
          errorCode: dispatchResult.outcome.errorCode ?? "WF_TASK_BLOCKED",
          summary: dispatchResult.outcome.summary,
          cyclesExecuted: cycles.length,
          maxCycles,
          stickySlotId,
          readiness,
          cycles,
          lastEvaluation,
          quarantineCancellationInvoked
        };
      }

      if (
        dispatchResult.outcome.status === "RETRY_SCHEDULED" &&
        dispatchResult.outcome.finalTaskStateConfirmed === false
      ) {
        return {
          llmTokensUsedForOrchestration: 0,
          humanReviewCompleted: false,
          reviewGateMode,
          stopReason: "STOPPED_BLOCKED_FOR_RECOVERY",
          errorCode: "WF_UNKNOWN_OUTCOME",
          summary: `Refusing unsafe retry after unconfirmed outcome on "${dispatchResult.claim.task.taskKey}".`,
          cyclesExecuted: cycles.length,
          maxCycles,
          stickySlotId,
          readiness,
          cycles,
          lastEvaluation,
          quarantineCancellationInvoked
        };
      }

      if (dispatchResult.outcome.status === "HUMAN_REVIEW_PENDING") {
        const mode = dispatchResult.reviewGateMode;
        if (mode === "per_task") {
          return {
            llmTokensUsedForOrchestration: 0,
            humanReviewCompleted: false,
            reviewGateMode: mode,
            stopReason: "STOPPED_AWAITING_HUMAN_REVIEW",
            errorCode: null,
            summary: `Task "${dispatchResult.claim.task.taskKey}" entered Human Review; stopping immediately under per_task policy (P4-DEC-004 Option A).`,
            cyclesExecuted: cycles.length,
            maxCycles,
            stickySlotId,
            readiness,
            cycles,
            lastEvaluation,
            quarantineCancellationInvoked
          };
        }
        if (dispatchResult.claim.task.isMilestone || dispatchResult.claim.task.isEndOfFeature) {
          return {
            llmTokensUsedForOrchestration: 0,
            humanReviewCompleted: false,
            reviewGateMode: mode,
            stopReason: "STOPPED_AWAITING_HUMAN_REVIEW",
            errorCode: null,
            summary: `Milestone / end-of-feature task "${dispatchResult.claim.task.taskKey}" entered Human Review; stopping under milestone_only policy.`,
            cyclesExecuted: cycles.length,
            maxCycles,
            stickySlotId,
            readiness,
            cycles,
            lastEvaluation,
            quarantineCancellationInvoked
          };
        }
      }
    }

    return {
      llmTokensUsedForOrchestration: 0,
      humanReviewCompleted: false,
      reviewGateMode,
      stopReason: "STOPPED_MAX_CYCLES_REACHED",
      errorCode: null,
      summary: `Reached bounded execution ceiling of ${maxCycles} cycle(s); stopping deterministically.`,
      cyclesExecuted: cycles.length,
      maxCycles,
      stickySlotId,
      readiness,
      cycles,
      lastEvaluation,
      quarantineCancellationInvoked
    };
  }
}
