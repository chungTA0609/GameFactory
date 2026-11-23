import assert from "node:assert/strict";
import test from "node:test";

import {
  buildFeatureStatusPayload,
  formatFeatureStatusText
} from "../dist/index.js";

function makeStatusInput(overrides = {}) {
  return {
    project: {
      projectKey: "gamefactory-integration"
    },
    feature: {
      featureId: "phase3-integration-probe",
      status: "spec_approved",
      gitBranch: "feat/phase3-integration-probe",
      reviewGateMode: "per_task"
    },
    revision: {
      id: "cb71d16e-5c48-40df-8f48-1552a9455ae3",
      specRevision: "rev-0007",
      snapshotHash: "e2b21457a115328d75c8c0add7e95c6683501bcf3d343cf7d02765d6b7fc0a0c"
    },
    governanceStatus: "approved_active",
    decision: {
      decision: "approved",
      actor: "chunglnt0609",
      decidedAt: "2026-11-23T07:51:53.747Z",
      note: "Approved active revision"
    },
    activeSpecRevisionId: "cb71d16e-5c48-40df-8f48-1552a9455ae3",
    activeSpecRevision: "rev-0007",
    revisionCount: 7,
    productionEligible: true,
    productionBlockers: [],
    completion: {
      eligibleForCompletion: true,
      blockingReasons: []
    },
    holdingLeases: [],
    tasks: [
      {
        id: "e68597db-569f-4d12-8f5e-78e39ed0e71e",
        projectId: "63cc4a54-884b-4ecf-83ac-8aca652fc24a",
        featureRecordId: "43b1d383-8973-44e3-be3c-739d65760017",
        specRevisionId: "cb71d16e-5c48-40df-8f48-1552a9455ae3",
        taskKey: "P3_PROBE_ANDROID_DEV_BUILD",
        title: "Build Android Development APK",
        kind: "build",
        complexity: "deterministic",
        handler: "ci_build",
        scope: ["unity/Assets/Scenes/**"],
        acceptance: ["Valid debug APK"],
        outputs: ["artifacts/app.apk"],
        maxTokens: 0,
        maxTurns: 0,
        compileRetries: 0,
        priority: 50,
        isMilestone: true,
        isEndOfFeature: true,
        requiresHumanReview: true,
        currentState: "Completed",
        staticCheckStatus: "pass",
        latestCommitSha: "fce31e3f01e275277ded3b6e143f2bf3341603e7",
        createdAt: "2026-11-23T07:46:20.776Z",
        updatedAt: "2026-11-23T08:02:59.812Z"
      }
    ],
    detailed: true,
    usageSummary: {
      llmRecords: 5,
      llmKnownTotalTokens: 0,
      llmHasUnknownTokens: true,
      llmKnownCostUsd: null,
      assetApiRecords: 0,
      assetApiKnownCostUsd: null,
      buildInfraRecords: 0,
      buildInfraKnownCostUsd: null
    },
    buildsCount: 2,
    artifactsCount: 1,
    releaseApprovalsCount: 0,
    ...overrides
  };
}

test("P3H-001 (F): factory status JSON contract preserves backward-compatible fields and Model A spec_approved + eligibleForCompletion=true", () => {
  const detailedPayload = buildFeatureStatusPayload(makeStatusInput({ detailed: true }));

  // Exact backward-compatible core fields
  assert.equal(detailedPayload.projectKey, "gamefactory-integration");
  assert.equal(detailedPayload.featureId, "phase3-integration-probe");
  assert.equal(detailedPayload.featureStatus, "spec_approved");
  assert.equal(detailedPayload.specGovernanceStatus, "approved_active");
  assert.equal(detailedPayload.specApproved, true);
  assert.equal(detailedPayload.productionEligible, true);
  assert.deepEqual(detailedPayload.productionBlockers, []);
  assert.equal(detailedPayload.eligibleForCompletion, true);
  assert.deepEqual(detailedPayload.blockingReasons, []);
  assert.deepEqual(detailedPayload.holdingLeases, []);
  assert.equal(detailedPayload.buildsCount, 2);
  assert.equal(detailedPayload.artifactsCount, 1);
  assert.equal(detailedPayload.releaseApprovalsCount, 0);
  assert.equal(detailedPayload.llmCallsExecutedForStatus, 0);
  assert.equal(detailedPayload.tasks.length, 1);
  assert.equal(detailedPayload.tasks[0].state, "Completed");

  // Must NOT invent misleading fields or silently rewrite featureStatus to "completed"
  assert.equal(Object.prototype.hasOwnProperty.call(detailedPayload, "featureCompleted"), false);
  assert.notEqual(detailedPayload.featureStatus, "completed");

  // Non-detailed (`factory tasks list --json`) preserves exact key omission for status-only fields
  const listPayload = buildFeatureStatusPayload(makeStatusInput({ detailed: false }));
  assert.equal(listPayload.featureStatus, "spec_approved");
  assert.equal(listPayload.eligibleForCompletion, true);
  assert.equal("buildsCount" in listPayload, false);
  assert.equal("llmCallsExecutedForStatus" in listPayload, false);
});

test("P3H-001 (F): human-readable status text clearly distinguishes persisted status, computed completion model, and release approval", () => {
  const readyText = formatFeatureStatusText(
    makeStatusInput({ detailed: true }),
    "APPROVED_ACTIVE by chunglnt0609"
  );

  assert.match(readyText, /persisted_status=spec_approved/);
  assert.match(readyText, /Spec Governance Status: approved_active/);
  assert.match(readyText, /Persisted Feature Status: spec_approved/);
  assert.match(readyText, /Completion Eligibility: YES/);
  assert.match(readyText, /Completion Model: computed \(Model A/);
  assert.match(readyText, /NOT release signing approval/);
  assert.match(readyText, /Release Approvals: 0/);

  const blockedText = formatFeatureStatusText(
    makeStatusInput({
      detailed: true,
      productionEligible: false,
      productionBlockers: ["Active holding lease on slot-1"],
      completion: {
        eligibleForCompletion: false,
        blockingReasons: ['Task "P3_PROBE_ANDROID_DEV_BUILD" requires explicit Human Review approval.']
      }
    }),
    "APPROVED_ACTIVE by chunglnt0609"
  );

  assert.match(blockedText, /Completion Eligibility: NO/);
  assert.match(blockedText, /spec_blocker: Active holding lease on slot-1/);
  assert.match(blockedText, /blocker: Task "P3_PROBE_ANDROID_DEV_BUILD" requires explicit Human Review approval\./);
});
