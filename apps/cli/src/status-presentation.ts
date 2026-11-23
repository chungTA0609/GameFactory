import type {
  FeatureCompletionEligibility,
  FeatureRecord,
  ProjectRecord,
  ResourceLeaseRecord,
  SpecApprovalRecord,
  SpecRevisionGovernanceStatus,
  SpecRevisionRecord,
  TaskRecord
} from "@game-factory/core";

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
  readonly tasks: readonly FeatureStatusTaskSummary[];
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
          llmCallsExecutedForStatus: 0 as const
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
