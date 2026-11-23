import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_RELEASE_SIGNING_POLICY,
  SpecRevisionGovernanceService,
  WorkflowEngine,
  WorkflowError,
  classifySpecRevisionGovernanceStatus,
  computeSpecArtifactDigests,
  evaluateReleaseSigningGate
} from "../dist/index.js";

const PROJECT_ID = "63cc4a54-884b-4ecf-83ac-8aca652fc24a";
const OTHER_PROJECT_ID = "99999999-9999-4999-8999-999999999999";
const FEATURE_ID = "43b1d383-8973-44e3-be3c-739d65760017";
const OTHER_FEATURE_ID = "88888888-8888-4888-8888-888888888888";
const REV7_ID = "cb71d16e-5c48-40df-8f48-1552a9455ae3";
const REV6_ID = "2105e56e-aead-43a8-9007-6b38729b7a6e";
const TASK1_ID = "20430d1a-5d22-4f07-9d89-3d1b43795220";
const TASK2_ID = "e68597db-569f-4d12-8f5e-78e39ed0e71e";

function makeValidSpecRevisionFixture({
  id = REV7_ID,
  projectId = PROJECT_ID,
  featureRecordId = FEATURE_ID,
  featureId = "phase3-integration-probe",
  specRevision = "rev-0007",
  reviewGateMode = "per_task"
} = {}) {
  const gddContent = [
    "---",
    'schema_version: "1.0"',
    'doc_type: "gdd"',
    `feature_id: "${featureId}"`,
    `spec_revision: "${specRevision}"`,
    'approval_status: "draft"',
    "---",
    "",
    "# Feature GDD",
    "Deterministic test fixture."
  ].join("\n");

  const techSpecContent = [
    "---",
    'schema_version: "1.0"',
    'doc_type: "tech_spec"',
    `feature_id: "${featureId}"`,
    `spec_revision: "${specRevision}"`,
    'approval_status: "draft"',
    "---",
    "",
    "# Technical Specification",
    "Deterministic test fixture."
  ].join("\n");

  const assetManifest = {
    schema_version: "1.0",
    feature_id: featureId,
    spec_revision: specRevision,
    assets: []
  };

  const tasksDocument = {
    schema_version: "1.0",
    feature_id: featureId,
    spec_revision: specRevision,
    review_gate_mode: reviewGateMode,
    tasks: [
      {
        id: "P3_PROBE_ANDROID_DEV_BUILD",
        title: "Build Android Development APK",
        kind: "build",
        complexity: "deterministic",
        handler: "ci_build",
        depends_on: [],
        scope: ["unity/Assets/Scenes/**"],
        max_tokens: 0,
        max_turns: 0,
        compile_retries: 0,
        acceptance: ["Valid development APK produced"],
        outputs: ["artifacts/app.apk"],
        priority: 50,
        milestone: true,
        end_of_feature: true,
        requires_human_review: true
      }
    ]
  };

  const digests = computeSpecArtifactDigests({
    featureId,
    specRevision,
    gddContent,
    techSpecContent,
    assetManifest,
    tasksDocument
  });

  return {
    id,
    projectId,
    featureRecordId,
    specRevision,
    snapshotHash: digests.snapshotHash,
    gddSha256: digests.gddSha256,
    techSpecSha256: digests.techSpecSha256,
    assetManifestSha256: digests.assetManifestSha256,
    tasksJsonSha256: digests.tasksJsonSha256,
    gddMetadata: {
      schema_version: "1.0",
      doc_type: "gdd",
      feature_id: featureId,
      spec_revision: specRevision,
      approval_status: "draft"
    },
    techSpecMetadata: {
      schema_version: "1.0",
      doc_type: "tech_spec",
      feature_id: featureId,
      spec_revision: specRevision,
      approval_status: "draft"
    },
    assetManifest,
    tasksDocument,
    createdBy: "human-spec-author",
    createdAt: "2026-11-23T07:46:20.776Z"
  };
}

const REV7_FIXTURE = makeValidSpecRevisionFixture({
  id: REV7_ID,
  specRevision: "rev-0007"
});
const REV6_FIXTURE = makeValidSpecRevisionFixture({
  id: REV6_ID,
  specRevision: "rev-0006"
});

function makeProject(overrides = {}) {
  return {
    id: PROJECT_ID,
    projectKey: "gamefactory-integration",
    name: "GameFactory Integration",
    repoRootPath: "D:/Coding/AI-Tool/GameFactory-Integration/repo",
    unityProjectSubpath: "unity",
    defaultBranch: "main",
    createdAt: "2026-11-22T20:40:00.000Z",
    updatedAt: "2026-11-22T20:40:00.000Z",
    ...overrides
  };
}

function makeFeature(overrides = {}) {
  return {
    id: FEATURE_ID,
    projectId: PROJECT_ID,
    featureId: "phase3-integration-probe",
    title: "Phase 3 Integration Probe",
    reviewGateMode: "per_task",
    gitBranch: "feat/phase3-integration-probe",
    status: "spec_approved",
    activeSpecRevisionId: REV7_ID,
    createdAt: "2026-11-22T20:45:29.633Z",
    updatedAt: "2026-11-23T07:51:53.747Z",
    ...overrides
  };
}

function makeApproval(overrides = {}) {
  return {
    id: "spec-appr-7",
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_FIXTURE.snapshotHash,
    decision: "approved",
    actor: "chunglnt0609",
    note: "Approved active revision",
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
    scope: ["Assets/Scenes/Main.unity"],
    acceptance: ["Valid development APK produced"],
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
// 1. WorkflowEngine.checkFeatureCompletionEligibility() — Cases A–D + Invariants
// =========================================================================

test("P3H-001-F03 (Section 14): checkFeatureCompletionEligibility enforces exact activeSpecRevisionId === specRevisionId across Cases A–D and preserves read-only/isolation guards", async () => {
  const executedSql = [];
  let currentFeature = makeFeature();
  let currentApproval = makeApproval();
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
      throw new Error("checkFeatureCompletionEligibility must remain strictly read-only");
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

  // Case A: Initial draft feature (activeSpecRevisionId = null, no approval, incomplete tasks)
  currentFeature = makeFeature({ status: "spec_pending", activeSpecRevisionId: null });
  currentApproval = undefined;
  currentTasks = [makeTask({ currentState: "Created", staticCheckStatus: "not_run" })];
  approvedTaskIds = [];

  const caseA = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: REV7_FIXTURE.snapshotHash
  });
  assert.equal(caseA.specApproved, false);
  assert.equal(caseA.eligibleForCompletion, false);
  assert.equal(caseA.eligibleForRelease, false);
  assert.ok(
    caseA.blockingReasons.some((r) => /has no matching human approval record/i.test(r)),
    `Case A draft must report missing approval, got: ${JSON.stringify(caseA.blockingReasons)}`
  );
  assert.equal(
    caseA.blockingReasons.some((r) => /activeSpecRevisionId is null/i.test(r)),
    false,
    "Case A initial draft must not be misclassified as an unactivated approved revision"
  );

  // Case B (CRITICAL): Same-feature approved spec + completed human-approved tasks,
  // but feature.activeSpecRevisionId === null -> MUST FAIL CLOSED.
  currentFeature = makeFeature({ status: "spec_pending", activeSpecRevisionId: null });
  currentApproval = makeApproval();
  currentTasks = [makeTask({ currentState: "Completed", staticCheckStatus: "pass" })];
  approvedTaskIds = [TASK2_ID];

  const caseB = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: REV7_FIXTURE.snapshotHash
  });
  assert.equal(caseB.specApproved, false);
  assert.equal(caseB.eligibleForCompletion, false);
  assert.equal(caseB.eligibleForRelease, false);
  assert.ok(
    caseB.blockingReasons.some(
      (r) => /no active approved spec revision/i.test(r) && /activeSpecRevisionId is null/i.test(r)
    ),
    `Case B must emit deterministic unactivated-revision blocking reason, got: ${JSON.stringify(caseB.blockingReasons)}`
  );
  assert.equal(
    caseB.blockingReasons.some((r) => /has no matching human approval record/i.test(r)),
    false,
    "Case B blocking reason should report unactivated revision rather than contradictory missing-approval text"
  );

  // Case C: Canonical active approved revision + completed human-approved tasks -> PASS.
  currentFeature = makeFeature({ status: "spec_approved", activeSpecRevisionId: REV7_ID });
  currentApproval = makeApproval();
  currentTasks = [makeTask({ currentState: "Completed", staticCheckStatus: "pass" })];
  approvedTaskIds = [TASK2_ID];

  const caseC = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: REV7_FIXTURE.snapshotHash
  });
  assert.equal(caseC.specApproved, true);
  assert.equal(caseC.eligibleForCompletion, true);
  assert.equal(caseC.eligibleForRelease, true);
  assert.deepEqual(caseC.blockingReasons, []);

  // Case D: Superseded revision (activeSpecRevisionId = REV7_ID, checking REV6_ID) -> FAIL CLOSED.
  currentFeature = makeFeature({ status: "spec_approved", activeSpecRevisionId: REV7_ID });
  currentApproval = makeApproval({
    id: "spec-appr-6",
    specRevisionId: REV6_ID,
    specRevision: "rev-0006",
    snapshotHash: REV6_FIXTURE.snapshotHash
  });
  currentTasks = [makeTask({ id: TASK1_ID, specRevisionId: REV6_ID })];
  approvedTaskIds = [TASK1_ID];

  const caseD = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV6_ID,
    expectedSpecRevision: "rev-0006",
    expectedSnapshotHash: REV6_FIXTURE.snapshotHash
  });
  assert.equal(caseD.specApproved, false);
  assert.equal(caseD.eligibleForCompletion, false);
  assert.equal(caseD.eligibleForRelease, false);
  assert.ok(caseD.blockingReasons.some((r) => /superseded by active revision/i.test(r)));

  // Snapshot hash mismatch on active revision -> FAIL CLOSED.
  currentFeature = makeFeature({ activeSpecRevisionId: REV7_ID });
  currentApproval = makeApproval();
  currentTasks = [makeTask()];
  approvedTaskIds = [TASK2_ID];
  const badHash = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: "0".repeat(64)
  });
  assert.equal(badHash.specApproved, false);
  assert.equal(badHash.eligibleForCompletion, false);

  // Cross-project approval -> FAIL CLOSED.
  currentApproval = makeApproval({ projectId: OTHER_PROJECT_ID });
  const crossProjectApproval = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: REV7_FIXTURE.snapshotHash
  });
  assert.equal(crossProjectApproval.specApproved, false);
  assert.equal(crossProjectApproval.eligibleForCompletion, false);

  // Cross-feature approval -> FAIL CLOSED.
  currentApproval = makeApproval({ featureRecordId: OTHER_FEATURE_ID });
  const crossFeatureApproval = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: REV7_FIXTURE.snapshotHash
  });
  assert.equal(crossFeatureApproval.specApproved, false);
  assert.equal(crossFeatureApproval.eligibleForCompletion, false);

  // Foreign task ownership -> REJECT with WF_SPEC_FEATURE_MISMATCH.
  currentApproval = makeApproval();
  currentTasks = [makeTask({ projectId: OTHER_PROJECT_ID })];
  await assert.rejects(
    () =>
      engine.checkFeatureCompletionEligibility({
        expectedProjectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV7_ID,
        expectedSpecRevision: "rev-0007",
        expectedSnapshotHash: REV7_FIXTURE.snapshotHash
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_SPEC_FEATURE_MISMATCH"
  );

  // Mutable revision alias -> REJECT with WF_STALE_SPEC_REVISION.
  currentTasks = [makeTask()];
  await assert.rejects(
    () =>
      engine.checkFeatureCompletionEligibility({
        expectedProjectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV7_ID,
        expectedSpecRevision: "latest",
        expectedSnapshotHash: REV7_FIXTURE.snapshotHash
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_STALE_SPEC_REVISION"
  );

  // Strictly read-only SQL verification
  assert.ok(executedSql.length > 0);
  assert.ok(
    executedSql.every((sql) => /^SELECT\b/i.test(sql)),
    `Expected strictly read-only SELECT statements, got: ${JSON.stringify(executedSql)}`
  );
});

// =========================================================================
// 2. WorkflowEngine.assertSpecRevisionApproved() — Fail-Closed Active Check
// =========================================================================

test("P3H-001-F03 (Section 15): assertSpecRevisionApproved rejects approved-but-unactivated revisions, accepts active approved revisions, and preserves ownership/hash/supersession guards", async () => {
  let currentFeature = makeFeature({ activeSpecRevisionId: null });
  let currentRevision = REV7_FIXTURE;
  let currentDecisions = [makeApproval()];

  const mockDb = {
    async query() {
      return { rowCount: 1, rows: [{ id: currentRevision.id }] };
    },
    async withTransaction() {
      throw new Error("Unexpected transaction in assertSpecRevisionApproved unit test");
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
      async getSpecRevisionById(id) {
        return id === currentRevision.id ? currentRevision : undefined;
      },
      async listSpecDecisionsByRevision() {
        return currentDecisions;
      }
    }
  };

  const engine = new WorkflowEngine(mockDb, mockRepos);

  // 1. Approved-but-unactivated (activeSpecRevisionId === null) -> REJECTED with WF_STALE_SPEC_REVISION
  await assert.rejects(
    () =>
      engine.assertSpecRevisionApproved(
        REV7_ID,
        "rev-0007",
        REV7_FIXTURE.snapshotHash,
        mockDb,
        { expectedProjectId: PROJECT_ID, expectedFeatureRecordId: FEATURE_ID }
      ),
    (err) =>
      err instanceof WorkflowError &&
      err.code === "WF_STALE_SPEC_REVISION" &&
      /activeSpecRevisionId is null/i.test(err.message)
  );

  // 2. Active & approved -> ACCEPTED
  currentFeature = makeFeature({ activeSpecRevisionId: REV7_ID });
  const accepted = await engine.assertSpecRevisionApproved(
    REV7_ID,
    "rev-0007",
    REV7_FIXTURE.snapshotHash,
    mockDb,
    { expectedProjectId: PROJECT_ID, expectedFeatureRecordId: FEATURE_ID }
  );
  assert.equal(accepted.id, "spec-appr-7");
  assert.equal(accepted.specRevisionId, REV7_ID);

  // 3. Superseded revision (active = REV6_ID while asserting REV7_ID) -> REJECTED with WF_SPEC_REVISION_SUPERSEDED
  currentFeature = makeFeature({ activeSpecRevisionId: REV6_ID });
  await assert.rejects(
    () =>
      engine.assertSpecRevisionApproved(
        REV7_ID,
        "rev-0007",
        REV7_FIXTURE.snapshotHash,
        mockDb,
        { expectedProjectId: PROJECT_ID, expectedFeatureRecordId: FEATURE_ID }
      ),
    (err) => err instanceof WorkflowError && err.code === "WF_SPEC_REVISION_SUPERSEDED"
  );

  // 4. Missing approval (distinguished from approved-but-unactivated) -> REJECTED with WF_SPEC_APPROVAL_REQUIRED
  currentFeature = makeFeature({ activeSpecRevisionId: null });
  currentDecisions = [];
  await assert.rejects(
    () =>
      engine.assertSpecRevisionApproved(
        REV7_ID,
        "rev-0007",
        REV7_FIXTURE.snapshotHash,
        mockDb,
        { expectedProjectId: PROJECT_ID, expectedFeatureRecordId: FEATURE_ID }
      ),
    (err) => err instanceof WorkflowError && err.code === "WF_SPEC_APPROVAL_REQUIRED"
  );

  // 5. Wrong snapshot hash -> REJECTED with WF_SPEC_HASH_MISMATCH
  currentFeature = makeFeature({ activeSpecRevisionId: REV7_ID });
  currentDecisions = [makeApproval()];
  await assert.rejects(
    () =>
      engine.assertSpecRevisionApproved(
        REV7_ID,
        "rev-0007",
        "f".repeat(64),
        mockDb,
        { expectedProjectId: PROJECT_ID, expectedFeatureRecordId: FEATURE_ID }
      ),
    (err) => err instanceof WorkflowError && err.code === "WF_SPEC_HASH_MISMATCH"
  );

  // 6. Cross-project and cross-feature ownership -> REJECTED with WF_SPEC_FEATURE_MISMATCH
  await assert.rejects(
    () =>
      engine.assertSpecRevisionApproved(
        REV7_ID,
        "rev-0007",
        REV7_FIXTURE.snapshotHash,
        mockDb,
        { expectedProjectId: OTHER_PROJECT_ID, expectedFeatureRecordId: FEATURE_ID }
      ),
    (err) => err instanceof WorkflowError && err.code === "WF_SPEC_FEATURE_MISMATCH"
  );
  await assert.rejects(
    () =>
      engine.assertSpecRevisionApproved(
        REV7_ID,
        "rev-0007",
        REV7_FIXTURE.snapshotHash,
        mockDb,
        { expectedProjectId: PROJECT_ID, expectedFeatureRecordId: OTHER_FEATURE_ID }
      ),
    (err) => err instanceof WorkflowError && err.code === "WF_SPEC_FEATURE_MISMATCH"
  );
});

// =========================================================================
// 3. classifySpecRevisionGovernanceStatus() & inspectSpecRevision()
// =========================================================================

test("P3H-001-F03 (Section 16): classifySpecRevisionGovernanceStatus and inspectSpecRevision refuse approved/null as approved_active and set productionEligible=false with explicit blocker", async () => {
  const approvedDecision = makeApproval();
  const rejectedDecision = makeApproval({
    id: "spec-rej-7",
    decision: "rejected",
    note: "Needs scope fix",
    idempotencyKey: "spec:reject:rev-0007"
  });

  // Pure classification matrix
  assert.equal(
    classifySpecRevisionGovernanceStatus({
      specRevisionId: REV7_ID,
      activeSpecRevisionId: null,
      decisions: []
    }).status,
    "draft_pending_approval"
  );
  assert.equal(
    classifySpecRevisionGovernanceStatus({
      specRevisionId: REV7_ID,
      activeSpecRevisionId: REV7_ID,
      decisions: [approvedDecision]
    }).status,
    "approved_active"
  );
  assert.equal(
    classifySpecRevisionGovernanceStatus({
      specRevisionId: REV6_ID,
      activeSpecRevisionId: REV7_ID,
      decisions: [makeApproval({ specRevisionId: REV6_ID, specRevision: "rev-0006" })]
    }).status,
    "approved_superseded"
  );
  const caseBClassified = classifySpecRevisionGovernanceStatus({
    specRevisionId: REV7_ID,
    activeSpecRevisionId: null,
    decisions: [approvedDecision]
  });
  assert.equal(caseBClassified.status, "conflicting_blocked");
  assert.notEqual(caseBClassified.status, "approved_active");

  assert.equal(
    classifySpecRevisionGovernanceStatus({
      specRevisionId: REV7_ID,
      activeSpecRevisionId: null,
      decisions: [rejectedDecision]
    }).status,
    "rejected"
  );
  assert.equal(
    classifySpecRevisionGovernanceStatus({
      specRevisionId: REV7_ID,
      activeSpecRevisionId: REV7_ID,
      decisions: [approvedDecision, rejectedDecision]
    }).status,
    "conflicting_blocked"
  );

  // Full SpecRevisionGovernanceService.inspectSpecRevision() behavior
  let currentFeature = makeFeature({ status: "spec_pending", activeSpecRevisionId: null });
  let currentDecisions = [approvedDecision];

  const mockDb = {
    async query() {
      throw new Error("inspectSpecRevision should only read via repositories");
    },
    async withTransaction() {
      throw new Error("inspectSpecRevision must remain read-only");
    },
    async close() {}
  };

  const mockRepos = {
    projects: {
      async getProjectById() {
        return makeProject();
      },
      async getFeatureByKey() {
        return currentFeature;
      }
    },
    specRevisions: {
      async listSpecRevisionsByFeature() {
        return [REV7_FIXTURE];
      },
      async getSpecRevisionByKey() {
        return REV7_FIXTURE;
      },
      async listSpecDecisionsByFeature() {
        return currentDecisions;
      }
    },
    tasks: {
      async listTasksBySpecRevision() {
        return [makeTask()];
      }
    },
    telemetryLeases: {
      async listHoldingLeases() {
        return [];
      }
    }
  };

  const governance = new SpecRevisionGovernanceService(mockDb, mockRepos);

  // Case B inspection: valid 4-artifact integrity + approved decision + activeSpecRevisionId = null
  const caseBInspection = await governance.inspectSpecRevision({
    projectId: PROJECT_ID,
    featureId: "phase3-integration-probe",
    specRevision: "rev-0007"
  });
  assert.equal(caseBInspection.integrity.valid, true);
  assert.equal(caseBInspection.governanceStatus, "conflicting_blocked");
  assert.notEqual(caseBInspection.governanceStatus, "approved_active");
  assert.equal(caseBInspection.isActiveRevision, false);
  assert.equal(caseBInspection.activeSpecRevisionId, null);
  assert.equal(caseBInspection.productionEligible, false);
  assert.ok(
    caseBInspection.productionBlockers.some(
      (b) => /has an approval record/i.test(b) && /activeSpecRevisionId is null/i.test(b)
    ),
    `Expected explicit unactivated-revision production blocker, got: ${JSON.stringify(caseBInspection.productionBlockers)}`
  );
  assert.equal(caseBInspection.revisionHistory[0].governanceStatus, "conflicting_blocked");
  assert.equal(caseBInspection.revisionHistory[0].isActive, false);

  // Conflicting approve + reject decisions preserve conflicting blocker wording
  currentFeature = makeFeature({ activeSpecRevisionId: REV7_ID });
  currentDecisions = [approvedDecision, rejectedDecision];
  const conflictingInspection = await governance.inspectSpecRevision({
    projectId: PROJECT_ID,
    featureId: "phase3-integration-probe",
    specRevision: "rev-0007"
  });
  assert.equal(conflictingInspection.governanceStatus, "conflicting_blocked");
  assert.equal(conflictingInspection.productionEligible, false);
  assert.ok(
    conflictingInspection.productionBlockers.some((b) =>
      /conflicting approval\/rejection records/i.test(b)
    )
  );

  // Case C inspection: active approved revision -> approved_active & productionEligible=true
  currentFeature = makeFeature({ status: "spec_approved", activeSpecRevisionId: REV7_ID });
  currentDecisions = [approvedDecision];
  const caseCInspection = await governance.inspectSpecRevision({
    projectId: PROJECT_ID,
    featureId: "phase3-integration-probe",
    specRevision: "rev-0007"
  });
  assert.equal(caseCInspection.governanceStatus, "approved_active");
  assert.equal(caseCInspection.isActiveRevision, true);
  assert.equal(caseCInspection.productionEligible, true);
  assert.deepEqual(caseCInspection.productionBlockers, []);
});

// =========================================================================
// 4. Supported Specification Approval Workflow Regression (manageFeatureState: false)
// =========================================================================

test("P3H-001-F03 (Section 18): supported approveSpecRevision transaction succeeds with intermediate manageFeatureState=false, activates revision, and passes subsequent inspection, assertion, and completion eligibility", async () => {
  let persistedFeature = makeFeature({
    status: "spec_pending",
    activeSpecRevisionId: null
  });
  const persistedDecisions = [];
  const recordedApprovalCalls = [];
  const persistedTasks = [makeTask({ currentState: "Completed", staticCheckStatus: "pass" })];
  const approvedTaskIds = [TASK2_ID];

  const tx = {
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      if (normalized.startsWith("SELECT id FROM features WHERE project_id = $1")) {
        return { rowCount: 1, rows: [{ id: persistedFeature.id }] };
      }
      if (
        normalized.startsWith("SELECT id FROM spec_revisions WHERE id = $1") ||
        normalized.startsWith("SELECT id FROM spec_revisions WHERE feature_record_id = $1")
      ) {
        return { rowCount: 1, rows: [{ id: REV7_ID }] };
      }
      if (normalized.startsWith("SELECT id, spec_revision_id, spec_revision, snapshot_hash, decision, actor, note FROM spec_approvals WHERE idempotency_key = $1")) {
        const match = persistedDecisions.find((d) => d.idempotencyKey === params[0]);
        if (!match) {
          return { rowCount: 0, rows: [] };
        }
        return {
          rowCount: 1,
          rows: [
            {
              id: match.id,
              spec_revision_id: match.specRevisionId,
              spec_revision: match.specRevision,
              snapshot_hash: match.snapshotHash,
              decision: match.decision,
              actor: match.actor,
              note: match.note
            }
          ]
        };
      }
      if (normalized.startsWith("SELECT id, task_key, spec_revision_id, current_state FROM tasks")) {
        return { rowCount: 0, rows: [] };
      }
      if (normalized.startsWith("UPDATE features SET active_spec_revision_id = $1, status = 'spec_approved'")) {
        persistedFeature = {
          ...persistedFeature,
          activeSpecRevisionId: params[0],
          status: "spec_approved"
        };
        return { rowCount: 1, rows: [] };
      }
      if (normalized.startsWith("SELECT f.id FROM features f JOIN spec_revisions sr")) {
        return { rowCount: 1, rows: [{ id: persistedFeature.id }] };
      }
      if (normalized.startsWith("SELECT id FROM spec_approvals WHERE spec_revision_id = $1")) {
        return { rowCount: persistedDecisions.length, rows: persistedDecisions.map((d) => ({ id: d.id })) };
      }
      if (normalized.startsWith("SELECT DISTINCT task_id FROM review_actions")) {
        return {
          rowCount: approvedTaskIds.length,
          rows: approvedTaskIds.map((task_id) => ({ task_id }))
        };
      }
      throw new Error(`Unexpected SQL in approval workflow test: ${normalized}`);
    }
  };

  const db = {
    query: tx.query,
    async withTransaction(fn) {
      return fn(tx);
    },
    async close() {}
  };

  const repos = {
    projects: {
      async getProjectById() {
        return makeProject();
      },
      async getFeatureByKey() {
        return persistedFeature;
      },
      async getFeatureById() {
        return persistedFeature;
      }
    },
    specRevisions: {
      async listSpecRevisionsByFeature() {
        return [REV7_FIXTURE];
      },
      async getSpecRevisionByKey() {
        return REV7_FIXTURE;
      },
      async getSpecRevisionById() {
        return REV7_FIXTURE;
      },
      async listSpecDecisionsByRevision() {
        return [...persistedDecisions];
      },
      async listSpecDecisionsByFeature() {
        return [...persistedDecisions];
      },
      async getApprovedSpecRevision() {
        return persistedDecisions.find((d) => d.decision === "approved");
      },
      async recordSpecApproval(input) {
        recordedApprovalCalls.push(input);
        // Simulate intermediate manageFeatureState: false behavior (does NOT update persistedFeature yet)
        const record = makeApproval({
          id: "spec-appr-tx-1",
          actor: input.actor,
          note: input.note ?? null,
          idempotencyKey: input.idempotencyKey
        });
        persistedDecisions.push(record);
        return record;
      }
    },
    tasks: {
      async listTasksBySpecRevision() {
        return persistedTasks;
      }
    },
    telemetryLeases: {
      async listHoldingLeases() {
        return [];
      },
      async appendAuditEvent(input) {
        return {
          id: "audit-spec-approve-1",
          ...input,
          createdAt: "2026-11-23T07:51:53.747Z"
        };
      }
    }
  };

  const governance = new SpecRevisionGovernanceService(db, repos);
  const workflow = new WorkflowEngine(db, repos);

  // 1. Execute supported approval transaction
  const approveResult = await governance.approveSpecRevision({
    projectId: PROJECT_ID,
    featureId: "phase3-integration-probe",
    specRevision: "rev-0007",
    expectedSnapshotHash: REV7_FIXTURE.snapshotHash,
    actor: "chunglnt0609",
    note: "Approve rev-0007",
    idempotencyKey: "spec:approve:rev-0007"
  });

  // Verify intermediate manageFeatureState: false was exercised without breaking transaction
  assert.equal(recordedApprovalCalls.length, 1);
  assert.equal(recordedApprovalCalls[0].manageFeatureState, false);

  // Verify committed state has activeSpecRevisionId set and approved_active
  assert.equal(approveResult.governanceStatus, "approved_active");
  assert.equal(approveResult.productionEligible, true);
  assert.equal(approveResult.productionStarted, false);
  assert.equal(approveResult.feature.activeSpecRevisionId, REV7_ID);
  assert.equal(persistedFeature.activeSpecRevisionId, REV7_ID);
  assert.equal(persistedFeature.status, "spec_approved");

  // 2. Post-commit governance inspection classifies as approved_active
  const inspection = await governance.inspectSpecRevision({
    projectId: PROJECT_ID,
    featureId: "phase3-integration-probe",
    specRevision: "rev-0007"
  });
  assert.equal(inspection.governanceStatus, "approved_active");
  assert.equal(inspection.isActiveRevision, true);
  assert.equal(inspection.productionEligible, true);

  // 3. Post-commit assertSpecRevisionApproved passes
  const asserted = await workflow.assertSpecRevisionApproved(
    REV7_ID,
    "rev-0007",
    REV7_FIXTURE.snapshotHash,
    db,
    { expectedProjectId: PROJECT_ID, expectedFeatureRecordId: FEATURE_ID }
  );
  assert.equal(asserted.specRevisionId, REV7_ID);

  // 4. Post-commit completion eligibility passes
  const completion = await workflow.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: REV7_FIXTURE.snapshotHash
  });
  assert.equal(completion.specApproved, true);
  assert.equal(completion.eligibleForCompletion, true);
  assert.deepEqual(completion.blockingReasons, []);

  // 5. Legitimate idempotent replay succeeds while activeSpecRevisionId === REV7_ID
  const replay = await governance.approveSpecRevision({
    projectId: PROJECT_ID,
    featureId: "phase3-integration-probe",
    specRevision: "rev-0007",
    expectedSnapshotHash: REV7_FIXTURE.snapshotHash,
    actor: "chunglnt0609",
    note: "Approve rev-0007",
    idempotencyKey: "spec:approve:rev-0007"
  });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.governanceStatus, "approved_active");

  // 6. Anomalous replay when activeSpecRevisionId was cleared to null fails closed
  persistedFeature = { ...persistedFeature, activeSpecRevisionId: null };
  await assert.rejects(
    () =>
      governance.approveSpecRevision({
        projectId: PROJECT_ID,
        featureId: "phase3-integration-probe",
        specRevision: "rev-0007",
        expectedSnapshotHash: REV7_FIXTURE.snapshotHash,
        actor: "chunglnt0609",
        note: "Approve rev-0007",
        idempotencyKey: "spec:approve:rev-0007"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_SPEC_CONFLICTING_DECISION"
  );
});

// =========================================================================
// 5. Review Gate Modes (per_task / milestone_only) & Release Separation
// =========================================================================

test("P3H-001-F03 (Sections 17 & 19): preserves per_task/milestone_only review gates and strict release signing separation under active-revision validation", async () => {
  let currentFeature = makeFeature({ reviewGateMode: "per_task", activeSpecRevisionId: REV7_ID });
  let currentTasks = [
    makeTask({
      id: TASK1_ID,
      taskKey: "CODE_001",
      kind: "code_scene",
      complexity: "small_local",
      handler: "antigravity",
      isMilestone: false,
      isEndOfFeature: false,
      currentState: "Completed",
      staticCheckStatus: "pass"
    })
  ];
  let approvedTaskIds = [TASK1_ID];

  const mockDb = {
    async query() {
      return {
        rowCount: approvedTaskIds.length,
        rows: approvedTaskIds.map((task_id) => ({ task_id }))
      };
    },
    async withTransaction() {
      throw new Error("checkFeatureCompletionEligibility must remain read-only");
    },
    async close() {}
  };

  const mockRepos = {
    projects: {
      async getFeatureById() {
        return currentFeature;
      }
    },
    specRevisions: {
      async getApprovedSpecRevision() {
        return makeApproval();
      }
    },
    tasks: {
      async listTasksBySpecRevision() {
        return currentTasks;
      }
    }
  };

  const engine = new WorkflowEngine(mockDb, mockRepos);

  // per_task without end_of_feature task passes when active revision is set and task is approved
  const perTaskActive = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: REV7_FIXTURE.snapshotHash
  });
  assert.equal(perTaskActive.eligibleForCompletion, true);

  // Same per_task feature fails closed if activeSpecRevisionId === null
  currentFeature = makeFeature({ reviewGateMode: "per_task", activeSpecRevisionId: null });
  const perTaskNullActive = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: REV7_FIXTURE.snapshotHash
  });
  assert.equal(perTaskNullActive.specApproved, false);
  assert.equal(perTaskNullActive.eligibleForCompletion, false);

  // milestone_only with non-milestone task in Human Review (staticCheckStatus=pass) + approved milestone
  currentFeature = makeFeature({ reviewGateMode: "milestone_only", activeSpecRevisionId: REV7_ID });
  currentTasks = [
    makeTask({
      id: TASK1_ID,
      taskKey: "CODE_001",
      isMilestone: false,
      isEndOfFeature: false,
      currentState: "Human Review",
      staticCheckStatus: "pass"
    }),
    makeTask({
      id: TASK2_ID,
      taskKey: "BUILD_FINAL",
      isMilestone: true,
      isEndOfFeature: true,
      currentState: "Completed",
      staticCheckStatus: "pass"
    })
  ];
  approvedTaskIds = [TASK2_ID];

  const milestoneActive = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: REV7_FIXTURE.snapshotHash
  });
  assert.equal(milestoneActive.eligibleForCompletion, true);

  // Same milestone_only feature fails closed if activeSpecRevisionId === null
  currentFeature = makeFeature({ reviewGateMode: "milestone_only", activeSpecRevisionId: null });
  const milestoneNullActive = await engine.checkFeatureCompletionEligibility({
    expectedProjectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    expectedSpecRevision: "rev-0007",
    expectedSnapshotHash: REV7_FIXTURE.snapshotHash
  });
  assert.equal(milestoneNullActive.specApproved, false);
  assert.equal(milestoneNullActive.eligibleForCompletion, false);

  // Release signing separation remains strictly enforced even when eligibleForCompletion === true
  const artifactSha = "06c01db5b987ec1bdf1f3ec5aeae4572a3535954b658423015c97d47514b7656";
  const enabledPolicy = {
    ...DEFAULT_RELEASE_SIGNING_POLICY,
    signingEnabled: true,
    requireVerifiedApproverIdentity: true
  };
  const missingRelease = evaluateReleaseSigningGate({
    policy: enabledPolicy,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV7_ID,
    specRevision: "rev-0007",
    snapshotHash: REV7_FIXTURE.snapshotHash,
    specApproved: milestoneActive.specApproved,
    humanReviewCompleted: milestoneActive.eligibleForCompletion,
    artifactId: "9d6bc1b1-75d2-47c1-8c5b-f36bbec6d124",
    artifactFormat: "apk",
    artifactBuildConfiguration: "release_candidate",
    linkedBuildConfiguration: "release_candidate",
    sourceSigningStatus: "debug_internal",
    actualArtifactSha256: artifactSha,
    releaseChannel: "closed-beta",
    releaseApproval: undefined
  });
  assert.equal(missingRelease.allowed, false);
  assert.equal(missingRelease.errorCode, "REL_APPROVAL_MISSING");
});
