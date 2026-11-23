import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_RELEASE_SIGNING_POLICY,
  WorkflowEngine,
  evaluateFeatureCompletionEligibility,
  evaluateReleaseSigningGate
} from "../dist/index.js";

const PROJECT_ID = "63cc4a54-884b-4ecf-83ac-8aca652fc24a";
const OTHER_PROJECT_ID = "99999999-9999-4999-8999-999999999999";
const FEATURE_ID = "43b1d383-8973-44e3-be3c-739d65760017";
const OTHER_FEATURE_ID = "88888888-8888-4888-8888-888888888888";
const REV7_ID = "cb71d16e-5c48-40df-8f48-1552a9455ae3";
const REV6_ID = "2105e56e-aead-43a8-9007-6b38729b7a6e";
const REV7_HASH = "e2b21457a115328d75c8c0add7e95c6683501bcf3d343cf7d02765d6b7fc0a0c";
const REV6_HASH = "28a3f1f09b49b768ea6c6e77e883da0533aac2814a5bb1904be9e259d1dad374";
const TASK1_ID = "20430d1a-5d22-4f07-9d89-3d1b43795220";
const TASK2_ID = "e68597db-569f-4d12-8f5e-78e39ed0e71e";
const ATTEMPT2_ID = "e38e3352-6e91-4105-b83d-b109ee40aa48";
const RUN2_ID = "6249d71e-39bf-4107-bef3-6a1868cf7dcb";

function makeSpecApproval(overrides = {}) {
  return {
    id: "spec-appr-1",
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_HASH,
    decision: "approved",
    actor: "human-reviewer",
    note: "Approved",
    idempotencyKey: "spec:approve:rev-0007",
    decidedAt: "2026-11-23T07:51:53.747Z",
    ...overrides
  };
}

function makeTask(overrides = {}) {
  return {
    id: TASK2_ID,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    taskKey: "P3_PROBE_ANDROID_DEV_BUILD",
    title: "Build Android Development APK",
    kind: "build",
    complexity: "deterministic",
    handler: "ci_build",
    scope: ["unity/Assets/Scenes/**"],
    acceptance: ["Valid debug APK produced"],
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
    updatedAt: "2026-11-23T08:02:59.812Z",
    ...overrides
  };
}

// =========================================================================
// A. Completion Eligibility Conditions
// =========================================================================

test("P3H-001 (A): evaluateFeatureCompletionEligibility enforces approved spec, non-empty tasks, task states, snapshot hash, and explicit human review", () => {
  // 1. Happy path: approved active revision + completed human-approved task
  const ok = evaluateFeatureCompletionEligibility({
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_HASH,
    reviewGateMode: "per_task",
    specApproval: makeSpecApproval(),
    tasks: [makeTask()],
    humanApprovedTaskIds: new Set([TASK2_ID])
  });
  assert.equal(ok.specApproved, true);
  assert.equal(ok.eligibleForCompletion, true);
  assert.deepEqual(ok.blockingReasons, []);
  assert.deepEqual(ok.approvedMilestoneTaskIds, [TASK2_ID]);
  assert.deepEqual(ok.pendingMilestoneTaskIds, []);

  // 2. Missing explicit Human Review approval even if task state is Completed
  const missingReview = evaluateFeatureCompletionEligibility({
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_HASH,
    reviewGateMode: "per_task",
    specApproval: makeSpecApproval(),
    tasks: [makeTask()],
    humanApprovedTaskIds: new Set()
  });
  assert.equal(missingReview.eligibleForCompletion, false);
  assert.ok(missingReview.blockingReasons.some((r) => /humanApproved=false/i.test(r)));

  // 3. Non-completed task states (Human Review, Ready, Running, Failed, Blocked)
  for (const state of ["Created", "Ready", "Running", "Static Check", "Human Review", "Failed", "Blocked"]) {
    const res = evaluateFeatureCompletionEligibility({
      featureRecordId: FEATURE_ID,
      specRevisionId: REV7_ID,
      specRevision: "rev-0007",
      snapshotHash: REV7_HASH,
      reviewGateMode: "per_task",
      specApproval: makeSpecApproval(),
      tasks: [makeTask({ currentState: state })],
      humanApprovedTaskIds: new Set()
    });
    assert.equal(res.eligibleForCompletion, false, `State "${state}" must not be completion-eligible`);
    assert.ok(res.blockingReasons.length > 0);
  }

  // 4. Empty task set
  const emptyTasks = evaluateFeatureCompletionEligibility({
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_HASH,
    reviewGateMode: "per_task",
    specApproval: makeSpecApproval(),
    tasks: [],
    humanApprovedTaskIds: new Set()
  });
  assert.equal(emptyTasks.eligibleForCompletion, false);
  assert.ok(emptyTasks.blockingReasons.some((r) => /no tasks/i.test(r)));

  // 5. Missing / rejected spec approval & snapshot hash mismatch
  const noApproval = evaluateFeatureCompletionEligibility({
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_HASH,
    reviewGateMode: "per_task",
    specApproval: undefined,
    tasks: [makeTask()],
    humanApprovedTaskIds: new Set([TASK2_ID])
  });
  assert.equal(noApproval.specApproved, false);
  assert.equal(noApproval.eligibleForCompletion, false);

  const hashMismatch = evaluateFeatureCompletionEligibility({
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: "f".repeat(64),
    reviewGateMode: "per_task",
    specApproval: makeSpecApproval(),
    tasks: [makeTask()],
    humanApprovedTaskIds: new Set([TASK2_ID])
  });
  assert.equal(hashMismatch.specApproved, false);
  assert.equal(hashMismatch.eligibleForCompletion, false);
});

// =========================================================================
// B. Review Gate Modes (per_task vs milestone_only)
// =========================================================================

test("P3H-001 (B): enforces per_task and milestone_only review gate contracts without altering approved rules", () => {
  const nonMilestonePass = makeTask({
    id: TASK1_ID,
    taskKey: "CODE_001",
    kind: "code_scene",
    complexity: "small_local",
    handler: "antigravity",
    isMilestone: false,
    isEndOfFeature: false,
    currentState: "Human Review",
    staticCheckStatus: "pass"
  });
  const milestoneDone = makeTask({
    id: TASK2_ID,
    taskKey: "BUILD_FINAL",
    isMilestone: true,
    isEndOfFeature: true,
    currentState: "Completed",
    staticCheckStatus: "pass"
  });

  // Under per_task, non-milestone task in Human Review (without approval) blocks completion.
  const perTaskBlocked = evaluateFeatureCompletionEligibility({
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_HASH,
    reviewGateMode: "per_task",
    specApproval: makeSpecApproval(),
    tasks: [nonMilestonePass, milestoneDone],
    humanApprovedTaskIds: new Set([TASK2_ID])
  });
  assert.equal(perTaskBlocked.eligibleForCompletion, false);
  assert.ok(perTaskBlocked.blockingReasons.some((r) => /CODE_001.*per_task/.test(r)));

  // Under milestone_only, non-milestone task cleared by Static Check PASS + human-approved milestone -> ELIGIBLE.
  const milestoneOnlyPass = evaluateFeatureCompletionEligibility({
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_HASH,
    reviewGateMode: "milestone_only",
    specApproval: makeSpecApproval(),
    tasks: [nonMilestonePass, milestoneDone],
    humanApprovedTaskIds: new Set([TASK2_ID])
  });
  assert.equal(milestoneOnlyPass.eligibleForCompletion, true);
  assert.deepEqual(milestoneOnlyPass.blockingReasons, []);
  assert.deepEqual(milestoneOnlyPass.approvedMilestoneTaskIds, [TASK2_ID]);

  // Under milestone_only, non-milestone task without Static Check PASS blocks completion.
  const nonMilestoneNoPass = evaluateFeatureCompletionEligibility({
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_HASH,
    reviewGateMode: "milestone_only",
    specApproval: makeSpecApproval(),
    tasks: [
      makeTask({
        ...nonMilestonePass,
        staticCheckStatus: "fail"
      }),
      milestoneDone
    ],
    humanApprovedTaskIds: new Set([TASK2_ID])
  });
  assert.equal(nonMilestoneNoPass.eligibleForCompletion, false);

  // Under milestone_only, missing any milestone/end_of_feature task blocks completion even if all tasks pass.
  const missingMilestone = evaluateFeatureCompletionEligibility({
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_HASH,
    reviewGateMode: "milestone_only",
    specApproval: makeSpecApproval(),
    tasks: [nonMilestonePass],
    humanApprovedTaskIds: new Set()
  });
  assert.equal(missingMilestone.eligibleForCompletion, false);
  assert.ok(
    missingMilestone.blockingReasons.some((r) => /at least one human-approved milestone/i.test(r))
  );
});

// =========================================================================
// C & D. Read-Only Evaluation, Revision Supersession, and Cross-Project/Feature Isolation
// =========================================================================

test("P3H-001 (C & D): WorkflowEngine.checkFeatureCompletionEligibility is strictly read-only, supports spec_approved + eligibleForCompletion=true, rejects superseded/foreign revisions", async () => {
  const executedSql = [];
  const featureRow = {
    id: FEATURE_ID,
    projectId: PROJECT_ID,
    featureId: "phase3-integration-probe",
    title: "Phase 3 Integration Probe",
    reviewGateMode: "per_task",
    gitBranch: "feat/phase3-integration-probe",
    status: "spec_approved",
    activeSpecRevisionId: REV7_ID,
    createdAt: "2026-11-22T20:45:29.633Z",
    updatedAt: "2026-11-23T07:51:53.747Z"
  };

  let currentFeature = { ...featureRow };
  let currentApproval = makeSpecApproval();
  let currentTasks = [makeTask()];
  let approvedTaskIds = [TASK2_ID];

  const mockDb = {
    async query(sql) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      executedSql.push(normalized);
      if (normalized.startsWith("SELECT DISTINCT task_id FROM review_actions")) {
        return {
          rowCount: approvedTaskIds.length,
          rows: approvedTaskIds.map((task_id) => ({ task_id }))
        };
      }
      throw new Error(`Unexpected SQL in read-only eligibility check: ${normalized}`);
    },
    async withTransaction() {
      throw new Error("checkFeatureCompletionEligibility must not open a write transaction");
    },
    async close() {}
  };

  const mockRepos = {
    projects: {
      async getFeatureById(id) {
        return id === currentFeature.id ? currentFeature : undefined;
      }
    },
    specRevisions: {
      async getApprovedSpecRevision() {
        return currentApproval;
      }
    },
    tasks: {
      async listTasksBySpecRevision() {
        return currentTasks;
      }
    }
  };

  const engine = new WorkflowEngine(mockDb, mockRepos);

  // 1. Active immutable revision: featureStatus stays "spec_approved" while eligibleForCompletion=true
  const activeRes = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: REV7_HASH
  });
  assert.equal(currentFeature.status, "spec_approved");
  assert.equal(activeRes.eligibleForCompletion, true);
  assert.deepEqual(activeRes.blockingReasons, []);
  assert.ok(
    executedSql.every((sql) => /^SELECT\b/i.test(sql)),
    `Expected strictly read-only SELECT queries, got: ${JSON.stringify(executedSql)}`
  );

  // 2. Superseded revision (rev-0006 when rev-0007 is active) fails closed
  currentApproval = makeSpecApproval({
    specRevisionId: REV6_ID,
    specRevision: "rev-0006",
    snapshotHash: REV6_HASH
  });
  currentTasks = [makeTask({ id: TASK1_ID, specRevisionId: REV6_ID })];
  approvedTaskIds = [TASK1_ID];

  const supersededRes = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV6_ID,
    expectedSpecRevision: "rev-0006",
    expectedSnapshotHash: REV6_HASH
  });
  assert.equal(supersededRes.specApproved, false);
  assert.equal(supersededRes.eligibleForCompletion, false);
  assert.ok(supersededRes.blockingReasons.some((r) => /superseded/i.test(r)));

  // 3. Mutable revision alias ("latest") rejected fail-closed
  await assert.rejects(
    () =>
      engine.checkFeatureCompletionEligibility({
        expectedProjectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV7_ID,
        expectedSpecRevision: "latest",
        expectedSnapshotHash: REV7_HASH
      }),
    /WF_STALE_SPEC_REVISION|Mutable or empty spec revision/i
  );

  // 4. Cross-project expectedProjectId mismatch rejected fail-closed
  await assert.rejects(
    () =>
      engine.checkFeatureCompletionEligibility({
        expectedProjectId: OTHER_PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV7_ID,
        expectedSpecRevision: "rev-0007",
        expectedSnapshotHash: REV7_HASH
      }),
    /WF_SPEC_FEATURE_MISMATCH|belongs to project/i
  );

  // 5. Cross-feature spec approval (even when activeSpecRevisionId is null) is refused
  currentFeature = { ...featureRow, activeSpecRevisionId: null };
  currentApproval = makeSpecApproval({
    featureRecordId: OTHER_FEATURE_ID
  });
  currentTasks = [makeTask()];
  approvedTaskIds = [TASK2_ID];

  const crossFeatureRes = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: REV7_HASH
  });
  assert.equal(crossFeatureRes.specApproved, false);
  assert.equal(crossFeatureRes.eligibleForCompletion, false);

  // 6. Foreign task returned for revision rejected fail-closed
  currentFeature = { ...featureRow };
  currentApproval = makeSpecApproval();
  currentTasks = [makeTask({ projectId: OTHER_PROJECT_ID })];

  await assert.rejects(
    () =>
      engine.checkFeatureCompletionEligibility({
        expectedProjectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV7_ID,
        expectedSpecRevision: "rev-0007",
        expectedSnapshotHash: REV7_HASH
      }),
    /WF_SPEC_FEATURE_MISMATCH|belongs to project\/feature/i
  );
});

// =========================================================================
// C. Human Review Approval Completes Task Only (Never Mutates features.status)
// =========================================================================

test("P3H-001 (C): approveTaskInHumanReview on milestone/end_of_feature task completes task only and never updates features.status", async () => {
  const executedSql = [];
  let persistedFeatureStatus = "spec_approved";
  let persistedTaskState = "Human Review";
  let persistedAttemptState = "Human Review";

  const mockTx = {
    async query(sql) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      executedSql.push(normalized);
      if (/^UPDATE\s+features\b/i.test(normalized)) {
        persistedFeatureStatus = "MUTATED_UNEXPECTEDLY";
      }
      if (/^UPDATE\s+tasks\b/i.test(normalized)) {
        persistedTaskState = "Completed";
      }
      if (/^UPDATE\s+task_attempts\b/i.test(normalized)) {
        persistedAttemptState = "Completed";
      }
      return { rowCount: 1, rows: [{ id: TASK2_ID }] };
    }
  };

  const mockDb = {
    async query() {
      throw new Error("Expected transactional query");
    },
    async withTransaction(fn) {
      return fn(mockTx);
    },
    async close() {}
  };

  const mockRepos = {
    projects: {
      async getFeatureById() {
        return {
          id: FEATURE_ID,
          projectId: PROJECT_ID,
          featureId: "phase3-integration-probe",
          title: "Phase 3 Integration Probe",
          reviewGateMode: "per_task",
          gitBranch: "feat/phase3-integration-probe",
          status: persistedFeatureStatus,
          activeSpecRevisionId: REV7_ID,
          createdAt: "2026-11-22T20:45:29.633Z",
          updatedAt: "2026-11-23T07:51:53.747Z"
        };
      }
    },
    specRevisions: {
      async getSpecRevisionById() {
        return {
          id: REV7_ID,
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_ID,
          specRevision: "rev-0007",
          snapshotHash: REV7_HASH
        };
      },
      async listSpecDecisionsByRevision() {
        return [makeSpecApproval()];
      }
    },
    tasks: {
      async getTaskById() {
        return makeTask({
          currentState: persistedTaskState,
          staticCheckStatus: "pass",
          isMilestone: true,
          isEndOfFeature: true,
          requiresHumanReview: true
        });
      },
      async getLatestAttemptForTask() {
        return {
          id: ATTEMPT2_ID,
          taskRunId: RUN2_ID,
          taskId: TASK2_ID,
          specRevisionId: REV7_ID,
          attemptNumber: 1,
          attemptKind: "initial",
          state: persistedAttemptState
        };
      },
      async getAttemptById() {
        return {
          id: ATTEMPT2_ID,
          taskRunId: RUN2_ID,
          taskId: TASK2_ID,
          specRevisionId: REV7_ID,
          attemptNumber: 1,
          attemptKind: "initial",
          state: persistedAttemptState
        };
      },
      async recordReviewAction(input) {
        return {
          id: "92620ade-b8ca-42dc-8204-ceae46d9d1ff",
          ...input,
          createdAt: "2026-11-23T08:02:59.812Z"
        };
      }
    },
    telemetryLeases: {
      async appendAuditEvent(input) {
        return {
          id: "audit-1",
          ...input,
          createdAt: "2026-11-23T08:02:59.812Z"
        };
      }
    }
  };

  const engine = new WorkflowEngine(mockDb, mockRepos);
  const result = await engine.approveTaskInHumanReview({
    taskId: TASK2_ID,
    attemptId: ATTEMPT2_ID,
    expectedSpecRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: REV7_HASH,
    actor: "chunglnt0609",
    note: null,
    reviewIdempotencyKey: "cli:review:p3h001-test"
  });

  assert.equal(result.task.currentState, "Completed");
  assert.equal(result.reviewAction.decision, "approve");
  assert.equal(result.dependencyEligibility.dependencyReleasable, true);
  assert.equal(persistedFeatureStatus, "spec_approved");
  assert.equal(
    executedSql.some((sql) => /\bUPDATE\s+features\b/i.test(sql)),
    false,
    "approveTaskInHumanReview must NEVER mutate features.status under Model A"
  );
});

// =========================================================================
// E. Release Authorization Separation
// =========================================================================

test("P3H-001 (E): eligibleForCompletion=true never implies or bypasses production release signing approval or verified identity", () => {
  const artifactSha = "06c01db5b987ec1bdf1f3ec5aeae4572a3535954b658423015c97d47514b7656";

  // 1. Default policy (signingEnabled=false) blocks even with humanReviewCompleted=true
  const defaultBlocked = evaluateReleaseSigningGate({
    policy: DEFAULT_RELEASE_SIGNING_POLICY,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_HASH,
    specApproved: true,
    humanReviewCompleted: true,
    artifactId: "9d6bc1b1-75d2-47c1-8c5b-f36bbec6d124",
    artifactFormat: "apk",
    artifactBuildConfiguration: "release_candidate",
    linkedBuildConfiguration: "release_candidate",
    sourceSigningStatus: "debug_internal",
    actualArtifactSha256: artifactSha,
    releaseChannel: "closed-beta",
    releaseApproval: undefined
  });
  assert.equal(defaultBlocked.allowed, false);

  // 2. Even with signingEnabled=true, missing releaseApproval is blocked
  const enabledPolicy = {
    ...DEFAULT_RELEASE_SIGNING_POLICY,
    signingEnabled: true,
    requireVerifiedApproverIdentity: true
  };
  const missingReleaseApproval = evaluateReleaseSigningGate({
    policy: enabledPolicy,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_HASH,
    specApproved: true,
    humanReviewCompleted: true,
    artifactId: "9d6bc1b1-75d2-47c1-8c5b-f36bbec6d124",
    artifactFormat: "apk",
    artifactBuildConfiguration: "release_candidate",
    linkedBuildConfiguration: "release_candidate",
    sourceSigningStatus: "debug_internal",
    actualArtifactSha256: artifactSha,
    releaseChannel: "closed-beta",
    releaseApproval: undefined
  });
  assert.equal(missingReleaseApproval.allowed, false);
  assert.equal(missingReleaseApproval.errorCode, "REL_APPROVAL_MISSING");

  // 3. Even with a local CLI release approval, trusted_local_cli_unauthenticated cannot bypass verified identity
  const unverifiedIdentity = evaluateReleaseSigningGate({
    policy: enabledPolicy,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_HASH,
    specApproved: true,
    humanReviewCompleted: true,
    artifactId: "9d6bc1b1-75d2-47c1-8c5b-f36bbec6d124",
    artifactFormat: "apk",
    artifactBuildConfiguration: "release_candidate",
    linkedBuildConfiguration: "release_candidate",
    sourceSigningStatus: "debug_internal",
    actualArtifactSha256: artifactSha,
    releaseChannel: "closed-beta",
    releaseApproval: {
      id: "rel-appr-1",
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV7_ID,
      specRevision: "rev-0007",
      snapshotHash: REV7_HASH,
      artifactId: "9d6bc1b1-75d2-47c1-8c5b-f36bbec6d124",
      artifactSha256: artifactSha,
      releaseChannel: "closed-beta",
      decision: "approved",
      actor: "chunglnt0609",
      identityAssuranceLevel: "trusted_local_cli_unauthenticated",
      identityEvidence: {},
      note: "Local CLI approval",
      idempotencyKey: "rel:1",
      approvedAt: "2026-11-23T08:10:00.000Z"
    }
  });
  assert.equal(unverifiedIdentity.allowed, false);
  assert.equal(unverifiedIdentity.errorCode, "REL_UNTRUSTED_APPROVER_IDENTITY");

  // 4. Development APK build (like Phase 3's debug APK) is blocked fail-closed even when eligibleForCompletion=true
  const devBuildBlocked = evaluateReleaseSigningGate({
    policy: enabledPolicy,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_HASH,
    specApproved: true,
    humanReviewCompleted: true,
    artifactId: "9d6bc1b1-75d2-47c1-8c5b-f36bbec6d124",
    artifactFormat: "apk",
    artifactBuildConfiguration: "development",
    linkedBuildConfiguration: "development",
    sourceSigningStatus: "debug_internal",
    actualArtifactSha256: artifactSha,
    releaseChannel: "closed-beta",
    releaseApproval: {
      id: "rel-appr-2",
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV7_ID,
      specRevision: "rev-0007",
      snapshotHash: REV7_HASH,
      artifactId: "9d6bc1b1-75d2-47c1-8c5b-f36bbec6d124",
      artifactSha256: artifactSha,
      releaseChannel: "closed-beta",
      decision: "approved",
      actor: "release-manager",
      identityAssuranceLevel: "verified_ci_oidc",
      identityEvidence: { issuer: "https://oidc.example.com" },
      note: "Verified OIDC",
      idempotencyKey: "rel:2",
      approvedAt: "2026-11-23T08:10:00.000Z"
    }
  });
  assert.equal(devBuildBlocked.allowed, false);
  assert.equal(devBuildBlocked.errorCode, "REL_DEVELOPMENT_BUILD_FORBIDDEN");
});
