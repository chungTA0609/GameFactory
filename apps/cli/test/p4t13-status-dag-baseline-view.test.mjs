import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFeatureStatusEnrichment,
  buildFeatureStatusPayload,
  formatFeatureStatusText
} from "../dist/index.js";

const BASE_COMMIT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BASE_TREE = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SNAP_HASH = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

function makeBaseContext(overrides = {}) {
  const now = "2026-11-25T00:00:00.000Z";
  const t1 = {
    id: "11111111-1111-4111-8111-111111111101",
    projectId: "proj-1",
    featureRecordId: "feat-1",
    specRevisionId: "rev-1",
    taskKey: "T01",
    title: "Stall base controller",
    kind: "code_scene",
    complexity: "core_complex",
    handler: "codex",
    scope: ["Assets/Scripts/Stall.cs"],
    acceptance: ["Compiles"],
    outputs: ["Assets/Scripts/Stall.cs"],
    maxTokens: 8000,
    maxTurns: 6,
    compileRetries: 2,
    priority: 10,
    isMilestone: false,
    isEndOfFeature: false,
    requiresHumanReview: true,
    currentState: "Ready",
    staticCheckStatus: null,
    latestCommitSha: null,
    createdAt: now,
    updatedAt: now
  };
  const t2 = {
    ...t1,
    id: "11111111-1111-4111-8111-111111111102",
    taskKey: "T02",
    title: "Downstream UI binding",
    handler: "antigravity",
    complexity: "small_local",
    currentState: "Blocked",
    staticCheckStatus: "pass",
    latestCommitSha: "dddddddddddddddddddddddddddddddddddddddd"
  };
  const t3 = {
    ...t1,
    id: "11111111-1111-4111-8111-111111111103",
    taskKey: "T03",
    title: "End-of-feature build",
    kind: "build",
    complexity: "deterministic",
    handler: "ci_build",
    isMilestone: true,
    isEndOfFeature: true,
    currentState: "Created"
  };

  return {
    feature: {
      id: "feat-1",
      featureId: "interactive-market-stall",
      gitBranch: "feat/interactive-market-stall",
      reviewGateMode: "milestone_only",
      activeSpecRevisionId: "rev-1"
    },
    revision: {
      id: "rev-1",
      specRevision: "rev-0001",
      snapshotHash: SNAP_HASH
    },
    governanceStatus: "approved_active",
    tasks: [t1, t2, t3],
    dependencies: [
      { id: "dep-1", specRevisionId: "rev-1", taskId: t2.id, dependsOnTaskId: t1.id, createdAt: now },
      { id: "dep-2", specRevisionId: "rev-1", taskId: t3.id, dependsOnTaskId: t2.id, createdAt: now }
    ],
    baseline: {
      id: "base-1",
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-1",
      specRevision: "rev-0001",
      snapshotHash: SNAP_HASH,
      featureBranch: "feat/interactive-market-stall",
      baselineCommitSha: BASE_COMMIT,
      baselineTreeSha: BASE_TREE,
      verificationMethod: "verified_clean_base",
      remediationSummary: null,
      resolvedInvalidationIds: [],
      actor: "human:owner",
      idempotencyKey: "base-idem-1",
      verifiedAt: now
    },
    quarantineEvents: [],
    rejectedProposals: [],
    baselineSchemaUnavailable: false,
    invalidationAuditEvents: [
      {
        id: "audit-inv-1",
        projectId: "proj-1",
        featureRecordId: "feat-1",
        specRevisionId: "rev-1",
        taskId: t2.id,
        attemptId: "att-t2-1",
        reviewActionId: "rev-act-1",
        eventType: "task.invalidated_by_upstream_rework",
        actor: "human:reviewer",
        payload: {
          source_task_key: "T01",
          impact_fingerprint: "e".repeat(64)
        },
        createdAt: now
      }
    ],
    latestAttemptsByTaskId: new Map([
      [
        t1.id,
        {
          id: "att-t1-2",
          taskId: t1.id,
          taskRunId: "run-t1-1",
          attemptNumber: 2,
          attemptKind: "rework",
          state: "Ready",
          createdAt: now,
          updatedAt: now
        }
      ]
    ]),
    ...overrides
  };
}

test("P4-T13: enriches factory status --json additively with verified baseline, DAG summary, contaminated tasks, and unresolved remediations while preserving Model A + F03 keys", () => {
  const ctx = makeBaseContext();
  const enrichment = buildFeatureStatusEnrichment(ctx);

  assert.equal(enrichment.sourceBaselineStatus.verdict, "VERIFIED_CLEAN_BASELINE");
  assert.equal(enrichment.sourceBaselineStatus.allowed, true);
  assert.equal(enrichment.sourceBaselineStatus.quarantined, false);
  assert.equal(enrichment.dagSummary.totalTasks, 3);
  assert.deepEqual(enrichment.dagSummary.claimableReadyTaskKeys, ["T01"]);
  assert.deepEqual(enrichment.dagSummary.blockedTaskKeys, ["T02"]);
  assert.deepEqual(enrichment.dagSummary.waitingOnDependenciesTaskKeys, ["T03"]);
  assert.deepEqual(enrichment.contaminatedTaskKeys, ["T02"]);
  assert.equal(enrichment.unresolvedRemediations.length, 2);
  assert.equal(enrichment.unresolvedRemediations[0].category, "rework_pending");
  assert.equal(enrichment.unresolvedRemediations[0].taskKey, "T01");
  assert.equal(enrichment.unresolvedRemediations[1].category, "contaminated_cascade");
  assert.equal(enrichment.unresolvedRemediations[1].taskKey, "T02");

  const payload = buildFeatureStatusPayload({
    project: { projectKey: "market-game" },
    feature: {
      featureId: ctx.feature.featureId,
      status: "spec_approved",
      gitBranch: ctx.feature.gitBranch,
      reviewGateMode: ctx.feature.reviewGateMode
    },
    revision: ctx.revision,
    governanceStatus: "approved_active",
    decision: {
      decision: "approved",
      actor: "human:owner",
      decidedAt: "2026-11-25T00:00:00.000Z",
      note: "Approved"
    },
    activeSpecRevisionId: ctx.revision.id,
    activeSpecRevision: ctx.revision.specRevision,
    revisionCount: 1,
    productionEligible: true,
    productionBlockers: [],
    completion: {
      eligibleForCompletion: false,
      blockingReasons: ['Task "T02" is Blocked.']
    },
    holdingLeases: [],
    tasks: ctx.tasks,
    detailed: true,
    usageSummary: null,
    buildsCount: 0,
    artifactsCount: 0,
    releaseApprovalsCount: 0,
    ...enrichment
  });

  // Model A + F03 keys preserved verbatim
  assert.equal(payload.featureStatus, "spec_approved");
  assert.equal(payload.eligibleForCompletion, false);
  assert.equal(payload.llmCallsExecutedForStatus, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, "featureCompleted"), false);
  // Additive P4-T13 keys present
  assert.equal(payload.sourceBaselineStatus.verdict, "VERIFIED_CLEAN_BASELINE");
  assert.deepEqual(payload.contaminatedTaskKeys, ["T02"]);
  assert.equal(payload.dagSummary.totalTasks, 3);
  assert.equal(payload.unresolvedRemediations.length, 2);

  // Human-readable text renders additive sections cleanly
  const text = formatFeatureStatusText(
    {
      project: { projectKey: "market-game" },
      feature: {
        featureId: ctx.feature.featureId,
        status: "spec_approved",
        gitBranch: ctx.feature.gitBranch,
        reviewGateMode: ctx.feature.reviewGateMode
      },
      revision: ctx.revision,
      governanceStatus: "approved_active",
      decision: null,
      activeSpecRevisionId: ctx.revision.id,
      activeSpecRevision: ctx.revision.specRevision,
      revisionCount: 1,
      productionEligible: true,
      productionBlockers: [],
      completion: { eligibleForCompletion: false, blockingReasons: [] },
      holdingLeases: [],
      tasks: ctx.tasks,
      detailed: true,
      usageSummary: null,
      buildsCount: 0,
      artifactsCount: 0,
      releaseApprovalsCount: 0,
      ...enrichment
    },
    "APPROVED_ACTIVE"
  );
  assert.match(text, /Source Baseline: VERIFIED_CLEAN_BASELINE/);
  assert.match(text, /DAG Summary: total=3/);
  assert.match(text, /Contaminated Tasks: T02/);
  assert.match(text, /Unresolved Remediations: 2/);
});

test("P4-T13: reports exact authoritative baseline verdicts (UNVERIFIED, INVALIDATED, REMEDIATED, MISMATCH, SUPERSEDED, SCHEMA_UNAVAILABLE) with zero synthetic approval", () => {
  const unverified = buildFeatureStatusEnrichment(makeBaseContext({ baseline: null }));
  assert.equal(unverified.sourceBaselineStatus.verdict, "UNVERIFIED_BASELINE");
  assert.equal(unverified.sourceBaselineStatus.allowed, false);

  const quarantined = buildFeatureStatusEnrichment(
    makeBaseContext({
      quarantineEvents: [
        {
          id: "q-1",
          projectId: "proj-1",
          featureRecordId: "feat-1",
          specRevisionId: "rev-1",
          baselineId: "base-1",
          actor: "human:owner",
          reason: "Contaminated pre-existing shader commit",
          idempotencyKey: "q-idem-1",
          quarantinedAt: "2026-11-25T01:00:00.000Z",
          invalidatedAt: "2026-11-25T01:00:00.000Z"
        }
      ]
    })
  );
  assert.equal(quarantined.sourceBaselineStatus.verdict, "INVALIDATED_BASELINE");
  assert.equal(quarantined.sourceBaselineStatus.allowed, false);
  assert.equal(quarantined.sourceBaselineStatus.quarantined, true);

  const remediated = buildFeatureStatusEnrichment(
    makeBaseContext({
      baseline: {
        ...makeBaseContext().baseline,
        verificationMethod: "verified_remediation_commit",
        remediationSummary: "Reverted broken baseline commit"
      }
    })
  );
  assert.equal(remediated.sourceBaselineStatus.verdict, "VERIFIED_REMEDIATED_BASELINE");
  assert.equal(remediated.sourceBaselineStatus.allowed, true);

  const mismatch = buildFeatureStatusEnrichment(
    makeBaseContext({
      baseline: {
        ...makeBaseContext().baseline,
        snapshotHash: "f".repeat(64)
      }
    })
  );
  assert.equal(mismatch.sourceBaselineStatus.verdict, "SOURCE_IDENTITY_MISMATCH");
  assert.equal(mismatch.sourceBaselineStatus.allowed, false);

  const superseded = buildFeatureStatusEnrichment(
    makeBaseContext({
      governanceStatus: "approved_superseded",
      feature: {
        ...makeBaseContext().feature,
        activeSpecRevisionId: "rev-2"
      }
    })
  );
  assert.equal(superseded.sourceBaselineStatus.verdict, "STALE_SUPERSEDED_REVISION");
  assert.equal(superseded.sourceBaselineStatus.allowed, false);

  const schemaMissing = buildFeatureStatusEnrichment(
    makeBaseContext({ baselineSchemaUnavailable: true, baseline: null })
  );
  assert.equal(schemaMissing.sourceBaselineStatus.verdict, "BASELINE_SCHEMA_UNAVAILABLE");
  assert.equal(schemaMissing.sourceBaselineStatus.allowed, false);
});
