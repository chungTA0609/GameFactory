import {
  evaluateDagSchedule,
  type AuditEventRecord,
  type BaselineQuarantineEventRecord,
  type FeatureCompletionEligibility,
  type FeatureRecord,
  type ProjectRecord,
  type RejectedBaselineProposalRecord,
  type ResourceLeaseRecord,
  type SourceBaselineVerdict,
  type SpecApprovalRecord,
  type SpecRevisionGovernanceStatus,
  type SpecRevisionRecord,
  type TaskAttemptRecord,
  type TaskDependencyRecord,
  type TaskRecord,
  type VerifiedSourceBaselineRecord
} from "@game-factory/core";

export type FeatureStatusBaselineVerdict =
  | SourceBaselineVerdict
  | "BASELINE_SCHEMA_UNAVAILABLE";

export interface FeatureStatusSourceBaselineSummary {
  readonly verdict: FeatureStatusBaselineVerdict;
  readonly allowed: boolean;
  readonly quarantined: boolean;
  readonly baselineId: string | null;
  readonly baselineCommitSha: string | null;
  readonly baselineTreeSha: string | null;
  readonly verificationMethod: string | null;
  readonly verifiedBy: string | null;
  readonly verifiedAt: string | null;
  readonly quarantineCount: number;
  readonly rejectedProposalCount: number;
  readonly reason: string;
}

export interface FeatureStatusDagSummary {
  readonly totalTasks: number;
  readonly byState: Readonly<Record<string, number>>;
  readonly promotableToReadyTaskKeys: readonly string[];
  readonly claimableReadyTaskKeys: readonly string[];
  readonly waitingOnDependenciesTaskKeys: readonly string[];
  readonly waitingForHumanReviewTaskKeys: readonly string[];
  readonly activeInFlightTaskKeys: readonly string[];
  readonly failedTaskKeys: readonly string[];
  readonly blockedTaskKeys: readonly string[];
  readonly completedTaskKeys: readonly string[];
}

export interface FeatureStatusUnresolvedRemediation {
  readonly taskId: string;
  readonly taskKey: string;
  readonly state: TaskRecord["currentState"];
  readonly category: "contaminated_cascade" | "rework_pending" | "blocked_task";
  readonly sourceTaskKey: string | null;
  readonly impactFingerprint: string | null;
  readonly reason: string;
}

export interface FeatureStatusUsageSummary {
  readonly llmRecords: number;
  readonly llmKnownTotalTokens: number;
  readonly llmHasUnknownTokens: boolean;
  readonly llmKnownCostUsd: number | null;
  readonly assetApiRecords: number;
  readonly assetApiKnownCostUsd: number | null;
  readonly buildInfraRecords: number;
  readonly buildInfraKnownCostUsd: number | null;
}

export interface FeatureStatusTaskSummary {
  readonly id: string;
  readonly taskKey: string;
  readonly kind: TaskRecord["kind"];
  readonly handler: TaskRecord["handler"];
  readonly state: TaskRecord["currentState"];
  readonly staticCheckStatus: TaskRecord["staticCheckStatus"];
  readonly isMilestone: boolean;
  readonly isEndOfFeature: boolean;
  readonly latestCommitSha: string | null;
}

export interface FeatureStatusPresentationInput {
  readonly project: Pick<ProjectRecord, "projectKey">;
  readonly feature: Pick<FeatureRecord, "featureId" | "status" | "gitBranch" | "reviewGateMode">;
  readonly revision: Pick<SpecRevisionRecord, "id" | "specRevision" | "snapshotHash">;
  readonly governanceStatus: SpecRevisionGovernanceStatus;
  readonly decision: Pick<SpecApprovalRecord, "decision" | "actor" | "decidedAt" | "note"> | null;
  readonly activeSpecRevisionId: string | null;
  readonly activeSpecRevision: string | null;
  readonly revisionCount: number;
  readonly productionEligible: boolean;
  readonly productionBlockers: readonly string[];
  readonly completion: Pick<FeatureCompletionEligibility, "eligibleForCompletion" | "blockingReasons">;
  readonly holdingLeases: readonly Pick<ResourceLeaseRecord, "slotId" | "status" | "fencingToken">[];
  readonly tasks: readonly TaskRecord[];
  readonly detailed: boolean;
  readonly usageSummary: FeatureStatusUsageSummary | null;
  readonly buildsCount: number;
  readonly artifactsCount: number;
  readonly releaseApprovalsCount: number;
  /** Strictly additive P4-T13 authoritative source baseline verdict summary. */
  readonly sourceBaselineStatus?: FeatureStatusSourceBaselineSummary | null;
  /** Strictly additive P4-T13 read-only DAG schedule summary. */
  readonly dagSummary?: FeatureStatusDagSummary | null;
  /** Strictly additive P4-T13 task keys contaminated by upstream Option A cascade rework. */
  readonly contaminatedTaskKeys?: readonly string[];
  /** Strictly additive P4-T13 unresolved remediations (contaminated/rework/blocked tasks). */
  readonly unresolvedRemediations?: readonly FeatureStatusUnresolvedRemediation[];
}

export interface FeatureStatusJsonPayload {
  readonly projectKey: string;
  readonly featureId: string;
  readonly featureStatus: FeatureRecord["status"];
  readonly gitBranch: string;
  readonly reviewGateMode: FeatureRecord["reviewGateMode"];
  readonly specRevision: string;
  readonly specRevisionId: string;
  readonly snapshotHash: string;
  readonly specGovernanceStatus: SpecRevisionGovernanceStatus;
  readonly specApproved: boolean;
  readonly specApprovedBy: string | null;
  readonly specDecision: SpecApprovalRecord["decision"] | null;
  readonly specDecidedBy: string | null;
  readonly specDecidedAt: string | null;
  readonly specDecisionNote: string | null;
  readonly activeSpecRevisionId: string | null;
  readonly activeSpecRevision: string | null;
  readonly revisionCount: number;
  readonly productionEligible: boolean;
  readonly productionBlockers: readonly string[];
  readonly eligibleForCompletion: boolean;
  readonly blockingReasons: readonly string[];
  readonly holdingLeases: readonly Pick<ResourceLeaseRecord, "slotId" | "status" | "fencingToken">[];
  readonly usageSummary?: FeatureStatusUsageSummary | null;
  readonly buildsCount?: number;
  readonly artifactsCount?: number;
  readonly releaseApprovalsCount?: number;
  readonly llmCallsExecutedForStatus?: 0;
  readonly sourceBaselineStatus?: FeatureStatusSourceBaselineSummary | null;
  readonly dagSummary?: FeatureStatusDagSummary | null;
  readonly contaminatedTaskKeys?: readonly string[];
  readonly unresolvedRemediations?: readonly FeatureStatusUnresolvedRemediation[];
  readonly tasks: readonly FeatureStatusTaskSummary[];
}

export interface BuildFeatureStatusEnrichmentInput {
  readonly feature: Pick<
    FeatureRecord,
    "id" | "featureId" | "gitBranch" | "reviewGateMode" | "activeSpecRevisionId"
  >;
  readonly revision: Pick<SpecRevisionRecord, "id" | "specRevision" | "snapshotHash">;
  readonly governanceStatus: SpecRevisionGovernanceStatus;
  readonly tasks: readonly TaskRecord[];
  readonly dependencies: readonly TaskDependencyRecord[];
  readonly baseline: VerifiedSourceBaselineRecord | null;
  readonly quarantineEvents: readonly BaselineQuarantineEventRecord[];
  readonly rejectedProposals: readonly RejectedBaselineProposalRecord[];
  readonly baselineSchemaUnavailable?: boolean;
  readonly invalidationAuditEvents: readonly AuditEventRecord[];
  readonly latestAttemptsByTaskId?: ReadonlyMap<string, TaskAttemptRecord>;
}

/**
 * Pure 0-LLM, 0-write P4-T13 status enrichment calculator derived strictly from a consistent
 * read-only snapshot (`REPEATABLE READ READ ONLY`). Never invents approvals or mutates state.
 */
export function buildFeatureStatusEnrichment(
  input: BuildFeatureStatusEnrichmentInput
): {
  readonly sourceBaselineStatus: FeatureStatusSourceBaselineSummary;
  readonly dagSummary: FeatureStatusDagSummary;
  readonly contaminatedTaskKeys: readonly string[];
  readonly unresolvedRemediations: readonly FeatureStatusUnresolvedRemediation[];
} {
  // 1. Authoritative Source Baseline Verdict (strictly read-only DB evidence; never claims clean if unverified/quarantined/superseded)
  let sourceBaselineStatus: FeatureStatusSourceBaselineSummary;
  const isSuperseded =
    input.feature.activeSpecRevisionId !== null &&
    input.feature.activeSpecRevisionId !== input.revision.id;

  if (input.baselineSchemaUnavailable === true) {
    sourceBaselineStatus = {
      verdict: "BASELINE_SCHEMA_UNAVAILABLE",
      allowed: false,
      quarantined: false,
      baselineId: null,
      baselineCommitSha: null,
      baselineTreeSha: null,
      verificationMethod: null,
      verifiedBy: null,
      verifiedAt: null,
      quarantineCount: 0,
      rejectedProposalCount: 0,
      reason:
        "Table spec_revision_source_baselines is unavailable; apply approved migration 0009 before verifying source baselines."
    };
  } else if (isSuperseded || input.governanceStatus === "approved_superseded") {
    sourceBaselineStatus = {
      verdict: "STALE_SUPERSEDED_REVISION",
      allowed: false,
      quarantined: input.quarantineEvents.length > 0,
      baselineId: input.baseline?.id ?? null,
      baselineCommitSha: input.baseline?.baselineCommitSha ?? null,
      baselineTreeSha: input.baseline?.baselineTreeSha ?? null,
      verificationMethod: input.baseline?.verificationMethod ?? null,
      verifiedBy: input.baseline?.actor ?? null,
      verifiedAt: input.baseline?.verifiedAt ?? null,
      quarantineCount: input.quarantineEvents.length,
      rejectedProposalCount: input.rejectedProposals.length,
      reason: `Spec revision "${input.revision.specRevision}" is superseded and is not the active revision.`
    };
  } else if (input.baseline === null) {
    sourceBaselineStatus = {
      verdict: "UNVERIFIED_BASELINE",
      allowed: false,
      quarantined: false,
      baselineId: null,
      baselineCommitSha: null,
      baselineTreeSha: null,
      verificationMethod: null,
      verifiedBy: null,
      verifiedAt: null,
      quarantineCount: input.quarantineEvents.length,
      rejectedProposalCount: input.rejectedProposals.length,
      reason: `No human-verified A2 source baseline exists for spec revision "${input.revision.specRevision}".`
    };
  } else {
    const matchingQuarantines = input.quarantineEvents.filter(
      (q) => q.baselineId === input.baseline!.id
    );
    if (matchingQuarantines.length > 0) {
      const latestQ = matchingQuarantines[matchingQuarantines.length - 1]!;
      sourceBaselineStatus = {
        verdict: "INVALIDATED_BASELINE",
        allowed: false,
        quarantined: true,
        baselineId: input.baseline.id,
        baselineCommitSha: input.baseline.baselineCommitSha,
        baselineTreeSha: input.baseline.baselineTreeSha,
        verificationMethod: input.baseline.verificationMethod,
        verifiedBy: input.baseline.actor,
        verifiedAt: input.baseline.verifiedAt,
        quarantineCount: matchingQuarantines.length,
        rejectedProposalCount: input.rejectedProposals.length,
        reason: `Source baseline "${input.baseline.id}" was quarantined by ${latestQ.actor}: ${latestQ.reason}`
      };
    } else if (
      input.baseline.snapshotHash !== input.revision.snapshotHash ||
      input.baseline.specRevision !== input.revision.specRevision ||
      input.baseline.featureBranch !== input.feature.gitBranch
    ) {
      sourceBaselineStatus = {
        verdict: "SOURCE_IDENTITY_MISMATCH",
        allowed: false,
        quarantined: false,
        baselineId: input.baseline.id,
        baselineCommitSha: input.baseline.baselineCommitSha,
        baselineTreeSha: input.baseline.baselineTreeSha,
        verificationMethod: input.baseline.verificationMethod,
        verifiedBy: input.baseline.actor,
        verifiedAt: input.baseline.verifiedAt,
        quarantineCount: 0,
        rejectedProposalCount: input.rejectedProposals.length,
        reason:
          "Verified baseline identity (snapshotHash, specRevision, or featureBranch) disagrees with the active spec revision."
      };
    } else {
      const verdict =
        input.baseline.verificationMethod === "verified_remediation_commit"
          ? "VERIFIED_REMEDIATED_BASELINE"
          : "VERIFIED_CLEAN_BASELINE";
      sourceBaselineStatus = {
        verdict,
        allowed: true,
        quarantined: false,
        baselineId: input.baseline.id,
        baselineCommitSha: input.baseline.baselineCommitSha,
        baselineTreeSha: input.baseline.baselineTreeSha,
        verificationMethod: input.baseline.verificationMethod,
        verifiedBy: input.baseline.actor,
        verifiedAt: input.baseline.verifiedAt,
        quarantineCount: 0,
        rejectedProposalCount: input.rejectedProposals.length,
        reason: `Verified by ${input.baseline.actor} via ${input.baseline.verificationMethod} at ${input.baseline.baselineCommitSha}.`
      };
    }
  }

  // 2. Read-Only DAG Schedule Summary (0 LLM, 0 writes)
  const dagEval = evaluateDagSchedule({
    featureRecordId: input.feature.id,
    specRevisionId: input.revision.id,
    reviewGateMode: input.feature.reviewGateMode,
    specApproved: input.governanceStatus === "approved_active",
    tasks: input.tasks,
    dependencies: input.dependencies
  });

  const byState: Record<string, number> = {};
  for (const t of input.tasks) {
    byState[t.currentState] = (byState[t.currentState] ?? 0) + 1;
  }

  const dagSummary: FeatureStatusDagSummary = {
    totalTasks: input.tasks.length,
    byState,
    promotableToReadyTaskKeys: dagEval.promotableToReady.map((t) => t.taskKey),
    claimableReadyTaskKeys: dagEval.claimableReady.map((t) => t.taskKey),
    waitingOnDependenciesTaskKeys: dagEval.waitingOnDependencies.map((t) => t.taskKey),
    waitingForHumanReviewTaskKeys: dagEval.waitingForHumanReview.map((t) => t.taskKey),
    activeInFlightTaskKeys: dagEval.activeInFlight.map((t) => t.taskKey),
    failedTaskKeys: dagEval.failedTasks.map((t) => t.taskKey),
    blockedTaskKeys: dagEval.blockedTasks.map((t) => t.taskKey),
    completedTaskKeys: dagEval.completedTasks.map((t) => t.taskKey)
  };

  // 3. Contaminated tasks & unresolved remediations from authoritative audit/task/attempt state
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));
  const contaminatedByTaskId = new Map<
    string,
    { readonly sourceTaskKey: string | null; readonly impactFingerprint: string | null }
  >();
  for (const evt of input.invalidationAuditEvents) {
    if (evt.eventType !== "task.invalidated_by_upstream_rework" || evt.taskId === null) {
      continue;
    }
    const payload = evt.payload ?? {};
    contaminatedByTaskId.set(evt.taskId, {
      sourceTaskKey:
        typeof payload["source_task_key"] === "string" ? payload["source_task_key"] : null,
      impactFingerprint:
        typeof payload["impact_fingerprint"] === "string" ? payload["impact_fingerprint"] : null
    });
  }

  const contaminatedTaskKeys = [...contaminatedByTaskId.keys()]
    .map((id) => taskById.get(id)?.taskKey)
    .filter((k): k is string => k !== undefined)
    .sort((a, b) => a.localeCompare(b));

  const unresolvedRemediations: FeatureStatusUnresolvedRemediation[] = [];
  for (const task of [...input.tasks].sort((a, b) => a.taskKey.localeCompare(b.taskKey))) {
    const contamination = contaminatedByTaskId.get(task.id);
    if (contamination !== undefined && task.currentState !== "Completed") {
      unresolvedRemediations.push({
        taskId: task.id,
        taskKey: task.taskKey,
        state: task.currentState,
        category: "contaminated_cascade",
        sourceTaskKey: contamination.sourceTaskKey,
        impactFingerprint: contamination.impactFingerprint,
        reason: `Task "${task.taskKey}" was invalidated to terminal Blocked by upstream Option A cascade rework${contamination.sourceTaskKey ? ` on "${contamination.sourceTaskKey}"` : ""}; create a new approved spec revision to re-execute.`
      });
      continue;
    }

    const latestAttempt = input.latestAttemptsByTaskId?.get(task.id);
    if (
      latestAttempt !== undefined &&
      latestAttempt.attemptKind === "rework" &&
      task.currentState !== "Completed"
    ) {
      unresolvedRemediations.push({
        taskId: task.id,
        taskKey: task.taskKey,
        state: task.currentState,
        category: "rework_pending",
        sourceTaskKey: task.taskKey,
        impactFingerprint: null,
        reason: `Task "${task.taskKey}" has an active human-requested rework attempt (#${latestAttempt.attemptNumber}, state=${task.currentState}) awaiting completion and approval.`
      });
      continue;
    }

    if (task.currentState === "Blocked") {
      unresolvedRemediations.push({
        taskId: task.id,
        taskKey: task.taskKey,
        state: task.currentState,
        category: "blocked_task",
        sourceTaskKey: null,
        impactFingerprint: null,
        reason: `Task "${task.taskKey}" is in terminal Blocked state and requires human remediation or a new approved spec revision.`
      });
    }
  }

  return {
    sourceBaselineStatus,
    dagSummary,
    contaminatedTaskKeys,
    unresolvedRemediations
  };
}

/**
 * Builds the backward-compatible JSON status payload for `factory status --json`
 * and `factory tasks list --json` without altering existing field names or semantics.
 */
export function buildFeatureStatusPayload(
  input: FeatureStatusPresentationInput
): FeatureStatusJsonPayload {
  return {
    projectKey: input.project.projectKey,
    featureId: input.feature.featureId,
    featureStatus: input.feature.status,
    gitBranch: input.feature.gitBranch,
    reviewGateMode: input.feature.reviewGateMode,
    specRevision: input.revision.specRevision,
    specRevisionId: input.revision.id,
    snapshotHash: input.revision.snapshotHash,
    specGovernanceStatus: input.governanceStatus,
    specApproved: input.governanceStatus === "approved_active",
    specApprovedBy:
      input.governanceStatus === "approved_active" ||
      input.governanceStatus === "approved_superseded"
        ? (input.decision?.actor ?? null)
        : null,
    specDecision: input.decision?.decision ?? null,
    specDecidedBy: input.decision?.actor ?? null,
    specDecidedAt: input.decision?.decidedAt ?? null,
    specDecisionNote: input.decision?.note ?? null,
    activeSpecRevisionId: input.activeSpecRevisionId,
    activeSpecRevision: input.activeSpecRevision,
    revisionCount: input.revisionCount,
    productionEligible: input.productionEligible,
    productionBlockers: input.productionBlockers,
    eligibleForCompletion: input.completion.eligibleForCompletion,
    blockingReasons: input.completion.blockingReasons,
    holdingLeases: input.holdingLeases,
    ...(input.detailed
      ? {
          usageSummary: input.usageSummary,
          buildsCount: input.buildsCount,
          artifactsCount: input.artifactsCount,
          releaseApprovalsCount: input.releaseApprovalsCount,
          llmCallsExecutedForStatus: 0 as const,
          ...(input.sourceBaselineStatus !== undefined
            ? { sourceBaselineStatus: input.sourceBaselineStatus }
            : {}),
          ...(input.dagSummary !== undefined ? { dagSummary: input.dagSummary } : {}),
          ...(input.contaminatedTaskKeys !== undefined
            ? { contaminatedTaskKeys: input.contaminatedTaskKeys }
            : {}),
          ...(input.unresolvedRemediations !== undefined
            ? { unresolvedRemediations: input.unresolvedRemediations }
            : {})
        }
      : {}),
    tasks: input.tasks.map((t) => ({
      id: t.id,
      taskKey: t.taskKey,
      kind: t.kind,
      handler: t.handler,
      state: t.currentState,
      staticCheckStatus: t.staticCheckStatus,
      isMilestone: t.isMilestone,
      isEndOfFeature: t.isEndOfFeature,
      latestCommitSha: t.latestCommitSha
    }))
  };
}

/**
 * Formats the human-readable `factory status` / `factory tasks list` text view,
 * explicitly distinguishing persisted feature governance status (`featureStatus`)
 * from Model A computed feature completion eligibility (`eligibleForCompletion`)
 * and separate production release approval (`releaseApprovalsCount`).
 */
export function formatFeatureStatusText(
  input: FeatureStatusPresentationInput,
  governanceStatusLabel: string
): string {
  const { feature, revision, tasks, detailed, holdingLeases, usageSummary, completion } = input;
  const lines = [
    `Feature: ${feature.featureId} (persisted_status=${feature.status}, branch=${feature.gitBranch}, review_gate_mode=${feature.reviewGateMode})`,
    `Spec Revision: ${revision.specRevision} (${revision.snapshotHash.slice(0, 12)}...) | Spec Governance Status: ${input.governanceStatus} (${governanceStatusLabel})`,
    ""
  ];
  for (const t of tasks) {
    const flags = [
      t.isMilestone ? "milestone" : null,
      t.isEndOfFeature ? "end_of_feature" : null
    ]
      .filter(Boolean)
      .join(",");
    lines.push(
      `  ${t.taskKey} [${t.currentState}] handler=${t.handler} static=${t.staticCheckStatus ?? "none"} id=${t.id}${flags ? ` (${flags})` : ""}`
    );
  }
  if (detailed) {
    lines.push(
      "",
      `Persisted Feature Status: ${feature.status} (governance field; completion is computed)`,
      `Active Spec Revision: ${input.activeSpecRevision ?? "none"} (total revisions: ${input.revisionCount})`,
      `Spec Production Eligible: ${input.productionEligible ? "YES" : "NO"} (task execution readiness; NOT release signing approval)`,
      `Holding Leases: ${holdingLeases.length} (${holdingLeases.map((l) => `${l.slotId}:${l.status}:token=${l.fencingToken}`).join(", ") || "none"})`,
      `Builds: ${input.buildsCount} | Product Artifacts: ${input.artifactsCount} | Release Approvals: ${input.releaseApprovalsCount}`,
      `Usage Telemetry (0 LLM calls to read): llm=${usageSummary?.llmRecords ?? 0} rec(s) (${usageSummary?.llmKnownTotalTokens ?? 0} known tokens${usageSummary?.llmHasUnknownTokens ? " + unknown" : ""}, cost=${usageSummary?.llmKnownCostUsd !== null && usageSummary?.llmKnownCostUsd !== undefined ? `$${usageSummary.llmKnownCostUsd}` : "unknown"}), asset_api=${usageSummary?.assetApiRecords ?? 0} (cost=${usageSummary?.assetApiKnownCostUsd !== null && usageSummary?.assetApiKnownCostUsd !== undefined ? `$${usageSummary.assetApiKnownCostUsd}` : "unknown"}), build_infra=${usageSummary?.buildInfraRecords ?? 0} (cost=${usageSummary?.buildInfraKnownCostUsd !== null && usageSummary?.buildInfraKnownCostUsd !== undefined ? `$${usageSummary.buildInfraKnownCostUsd}` : "unknown"})`,
      `Completion Eligibility: ${completion.eligibleForCompletion ? "YES" : "NO"}`,
      `Completion Model: computed (Model A — derived from active spec revision & Human Review gates; NOT release signing approval)`
    );
    if (input.sourceBaselineStatus !== undefined && input.sourceBaselineStatus !== null) {
      lines.push(
        `Source Baseline: ${input.sourceBaselineStatus.verdict} (allowed=${input.sourceBaselineStatus.allowed ? "YES" : "NO"}, quarantined=${input.sourceBaselineStatus.quarantined ? "YES" : "NO"}, commit=${input.sourceBaselineStatus.baselineCommitSha ?? "none"})`
      );
    }
    if (input.dagSummary !== undefined && input.dagSummary !== null) {
      lines.push(
        `DAG Summary: total=${input.dagSummary.totalTasks}, ready=[${input.dagSummary.claimableReadyTaskKeys.join(", ") || "none"}], promotable=[${input.dagSummary.promotableToReadyTaskKeys.join(", ") || "none"}], waiting_deps=[${input.dagSummary.waitingOnDependenciesTaskKeys.join(", ") || "none"}], review=[${input.dagSummary.waitingForHumanReviewTaskKeys.join(", ") || "none"}], blocked=[${input.dagSummary.blockedTaskKeys.join(", ") || "none"}], completed=[${input.dagSummary.completedTaskKeys.join(", ") || "none"}]`
      );
    }
    if (input.contaminatedTaskKeys !== undefined && input.contaminatedTaskKeys.length > 0) {
      lines.push(`Contaminated Tasks: ${input.contaminatedTaskKeys.join(", ")}`);
    }
    if (input.unresolvedRemediations !== undefined && input.unresolvedRemediations.length > 0) {
      lines.push(`Unresolved Remediations: ${input.unresolvedRemediations.length}`);
      for (const rem of input.unresolvedRemediations) {
        lines.push(`  remediation [${rem.category}] ${rem.taskKey} (${rem.state}): ${rem.reason}`);
      }
    }
    if (input.productionBlockers.length > 0) {
      for (const blocker of input.productionBlockers) {
        lines.push(`  spec_blocker: ${blocker}`);
      }
    }
    if (completion.blockingReasons.length > 0) {
      for (const reason of completion.blockingReasons) {
        lines.push(`  blocker: ${reason}`);
      }
    }
  }
  return lines.join("\n");
}
