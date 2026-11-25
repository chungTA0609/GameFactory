import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ChildProcessGitRunner,
  createGitSourceBaselineInspector,
  evaluateDagSchedule,
  FeatureWorkflowRunner,
  RuleBasedTaskDispatcher,
  WorkflowError
} from "../dist/index.js";

const SNAP_HASH = "a".repeat(64);

function createDisposableGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), "gf-p4t11-"));
  const git = (args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();

  git(["init", "-b", "main"]);
  git(["config", "user.name", "Factory Test"]);
  git(["config", "user.email", "factory-test@example.local"]);
  writeFileSync(join(dir, "README.md"), "# Market Stall Base\n", "utf8");
  git(["add", "README.md"]);
  git(["commit", "-m", "chore: base commit"]);
  const baseCommitSha = git(["rev-parse", "HEAD"]);
  const baseTreeSha = git(["rev-parse", "HEAD^{tree}"]);
  git(["checkout", "-b", "feat/interactive-market-stall"]);

  const commitFile = (relPath, content, message) => {
    const full = join(dir, relPath);
    writeFileSync(full, content, "utf8");
    git(["add", relPath]);
    git(["commit", "-m", message]);
    return git(["rev-parse", "HEAD"]);
  };

  const gitInspector = createGitSourceBaselineInspector(new ChildProcessGitRunner(), dir);
  return {
    dir,
    baseCommitSha,
    baseTreeSha,
    gitInspector,
    commitFile,
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}

function createInteractiveMarketStallHarness(options = {}) {
  const now = "2026-11-25T00:00:00.000Z";
  const projectId = "proj-market";
  const featureRecordId = "feat-market-rec";
  const featureId = "interactive-market-stall";
  const specRevisionId = "rev-market-1";
  const specRevision = "rev-0001";
  const reviewGateMode = options.reviewGateMode ?? "milestone_only";
  const repo = options.repo;

  const taskIds = {
    T01: "11111111-1111-4111-8111-111111111101",
    T02: "11111111-1111-4111-8111-111111111102",
    T03: "11111111-1111-4111-8111-111111111103",
    T04: "11111111-1111-4111-8111-111111111104",
    T05: "11111111-1111-4111-8111-111111111105"
  };

  const tasks = new Map([
    [
      taskIds.T01,
      {
        id: taskIds.T01,
        projectId,
        featureRecordId,
        specRevisionId,
        taskKey: "T01",
        title: "Core market stall inventory & pricing logic",
        kind: "code_scene",
        complexity: "core_complex",
        handler: "codex",
        scope: ["Assets/Scripts/Market/StallCore.cs"],
        acceptance: ["Compiles"],
        outputs: ["Assets/Scripts/Market/StallCore.cs"],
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
      }
    ],
    [
      taskIds.T02,
      {
        id: taskIds.T02,
        projectId,
        featureRecordId,
        specRevisionId,
        taskKey: "T02",
        title: "Import market stall awning & sign sprites",
        kind: "asset",
        complexity: "deterministic",
        handler: "asset_script",
        scope: ["Assets/Art/Market/**"],
        acceptance: ["Imported"],
        outputs: ["Assets/Art/Market/StallSign.png"],
        maxTokens: 0,
        maxTurns: 0,
        compileRetries: 0,
        priority: 20,
        isMilestone: false,
        isEndOfFeature: false,
        requiresHumanReview: false,
        currentState: "Ready",
        staticCheckStatus: null,
        latestCommitSha: null,
        createdAt: now,
        updatedAt: now
      }
    ],
    [
      taskIds.T03,
      {
        id: taskIds.T03,
        projectId,
        featureRecordId,
        specRevisionId,
        taskKey: "T03",
        title: "Wire HUD tooltip interaction label",
        kind: "code_scene",
        complexity: "small_local",
        handler: "antigravity",
        scope: ["Assets/Scripts/UI/StallTooltip.cs"],
        acceptance: ["Compiles"],
        outputs: ["Assets/Scripts/UI/StallTooltip.cs"],
        maxTokens: 4000,
        maxTurns: 4,
        compileRetries: 2,
        priority: 30,
        isMilestone: false,
        isEndOfFeature: false,
        requiresHumanReview: false,
        currentState: "Created",
        staticCheckStatus: null,
        latestCommitSha: null,
        createdAt: now,
        updatedAt: now
      }
    ],
    [
      taskIds.T04,
      {
        id: taskIds.T04,
        projectId,
        featureRecordId,
        specRevisionId,
        taskKey: "T04",
        title: "Assemble InteractiveMarketStall scene (milestone)",
        kind: "code_scene",
        complexity: "core_complex",
        handler: "codex",
        scope: ["Assets/Scenes/MarketStall.unity"],
        acceptance: ["Scene built"],
        outputs: ["Assets/Scenes/MarketStall.unity"],
        maxTokens: 8000,
        maxTurns: 6,
        compileRetries: 2,
        priority: 40,
        isMilestone: true,
        isEndOfFeature: false,
        requiresHumanReview: true,
        currentState: "Created",
        staticCheckStatus: null,
        latestCommitSha: null,
        createdAt: now,
        updatedAt: now
      }
    ],
    [
      taskIds.T05,
      {
        id: taskIds.T05,
        projectId,
        featureRecordId,
        specRevisionId,
        taskKey: "T05",
        title: "Build Android development APK (end of feature)",
        kind: "build",
        complexity: "deterministic",
        handler: "ci_build",
        scope: ["Assets/Scenes/MarketStall.unity"],
        acceptance: ["APK built"],
        outputs: ["artifacts/market-stall.apk"],
        maxTokens: 0,
        maxTurns: 0,
        compileRetries: 0,
        priority: 50,
        isMilestone: true,
        isEndOfFeature: true,
        requiresHumanReview: true,
        currentState: "Created",
        staticCheckStatus: null,
        latestCommitSha: null,
        createdAt: now,
        updatedAt: now
      }
    ]
  ]);

  const dependencies = [
    { id: "d1", specRevisionId, taskId: taskIds.T03, dependsOnTaskId: taskIds.T01, createdAt: now },
    { id: "d2", specRevisionId, taskId: taskIds.T04, dependsOnTaskId: taskIds.T02, createdAt: now },
    { id: "d3", specRevisionId, taskId: taskIds.T04, dependsOnTaskId: taskIds.T03, createdAt: now },
    { id: "d4", specRevisionId, taskId: taskIds.T05, dependsOnTaskId: taskIds.T04, createdAt: now }
  ];

  const attempts = new Map();
  let attemptSeq = 1;
  const executedOrder = [];
  const quarantineEvents = [...(options.initialQuarantineEvents ?? [])];
  const holdingSlotLeases = [...(options.holdingSlotLeases ?? [])];
  const holdingBranchLeases = [...(options.holdingBranchLeases ?? [])];
  const cancellationCalls = [];
  let activeSpecRevisionId = options.activeSpecRevisionId ?? specRevisionId;
  let specApproved = options.specApproved ?? true;
  let baseline =
    options.baseline === undefined
      ? {
          id: "base-market-1",
          projectId,
          featureRecordId,
          specRevisionId,
          specRevision,
          snapshotHash: SNAP_HASH,
          featureBranch: `feat/${featureId}`,
          baselineCommitSha: repo.baseCommitSha,
          baselineTreeSha: repo.baseTreeSha,
          verificationMethod: "verified_clean_base",
          remediationSummary: null,
          resolvedInvalidationIds: [],
          actor: "human:owner",
          idempotencyKey: "base-idem-market-1",
          verifiedAt: now
        }
      : options.baseline;

  const featureObj = () => ({
    id: featureRecordId,
    projectId,
    featureId,
    title: "Interactive Market Stall",
    status: "spec_approved",
    gitBranch: `feat/${featureId}`,
    reviewGateMode,
    activeSpecRevisionId,
    createdAt: now,
    updatedAt: now
  });

  const revisionObj = {
    id: specRevisionId,
    projectId,
    featureRecordId,
    specRevision,
    snapshotHash: SNAP_HASH,
    createdAt: now
  };

  const repos = {
    projects: {
      async getFeatureById() {
        return featureObj();
      }
    },
    specRevisions: {
      async getSpecRevisionById() {
        return revisionObj;
      }
    },
    tasks: {
      async getTaskById(id) {
        const t = tasks.get(id);
        return t ? { ...t } : undefined;
      },
      async listTasksBySpecRevision() {
        return [...tasks.values()].map((t) => ({ ...t }));
      },
      async listAttemptsByTask(taskId) {
        return [...attempts.values()]
          .filter((a) => a.taskId === taskId)
          .sort((a, b) => a.attemptNumber - b.attemptNumber);
      }
    },
    telemetryLeases: {
      async appendAuditEvent(evt) {
        return { id: `audit-${attemptSeq++}`, ...evt, createdAt: now };
      },
      async listAllHoldingLeases(resourceType) {
        return resourceType === "feature_branch" ? holdingBranchLeases : holdingSlotLeases;
      }
    },
    sourceBaselines:
      options.missingBaselineSchema === true
        ? {
            async getVerifiedSourceBaselineByRevision() {
              throw new WorkflowError(
                "WF_BASELINE_SCHEMA_UNAVAILABLE",
                'relation "spec_revision_source_baselines" does not exist'
              );
            },
            async listQuarantineEventsForRevision() {
              return [];
            }
          }
        : {
            async getVerifiedSourceBaselineByRevision() {
              return baseline ?? undefined;
            },
            async listQuarantineEventsForRevision() {
              return [...quarantineEvents];
            }
          }
  };

  const workflow = {
    async assertSpecRevisionApproved() {
      if (!specApproved) {
        throw new WorkflowError("WF_SPEC_NOT_APPROVED", "Spec revision is not approved.");
      }
      return {
        projectId,
        featureRecordId,
        specRevisionId,
        specRevision,
        snapshotHash: SNAP_HASH
      };
    },
    async checkFeatureCompletionEligibility() {
      const list = [...tasks.values()];
      const allCompleted = list.every((t) => t.currentState === "Completed");
      return {
        eligibleForCompletion: allCompleted,
        blockingReasons: allCompleted
          ? []
          : list
              .filter((t) => t.currentState !== "Completed")
              .map((t) => `Task ${t.taskKey} is ${t.currentState}`)
      };
    }
  };

  const scheduler = {
    async evaluateFeatureSchedule() {
      return evaluateDagSchedule({
        featureRecordId,
        specRevisionId,
        reviewGateMode,
        specApproved,
        tasks: [...tasks.values()].map((t) => ({ ...t })),
        dependencies
      });
    },
    async scheduleNextTask() {
      // Promote any promotable Created -> Ready deterministically
      const preEval = await this.evaluateFeatureSchedule();
      const promotedTaskIds = [];
      for (const p of preEval.promotableToReady) {
        const rec = tasks.get(p.id);
        if (rec && rec.currentState === "Created") {
          rec.currentState = "Ready";
          promotedTaskIds.push(rec.id);
        }
      }
      const postEval = await this.evaluateFeatureSchedule();
      const candidate = postEval.claimableReady[0];
      if (!candidate) {
        return {
          status: "idle",
          reason: "No claimable tasks",
          promotedTaskIds,
          evaluation: postEval,
          featureCompletion: await workflow.checkFeatureCompletionEligibility()
        };
      }
      const attId = `att-${candidate.taskKey}-${attemptSeq++}`;
      const existingCount = [...attempts.values()].filter((a) => a.taskId === candidate.id).length;
      const attempt = {
        id: attId,
        taskId: candidate.id,
        taskRunId: `run-${candidate.taskKey}`,
        attemptNumber: existingCount + 1,
        attemptKind: "initial",
        state: "Ready",
        beforeTaskRef: repo.baseCommitSha,
        commitSha: null,
        staticCheckStatus: null,
        createdAt: now,
        updatedAt: now
      };
      attempts.set(attId, attempt);

      return {
        status: "claimed",
        task: { ...tasks.get(candidate.id) },
        attempt,
        lease: {
          id: `lease-slot-${attemptSeq}`,
          projectId,
          resourceType: "unity_editor",
          resourceKey: `${projectId}:slot-1`,
          slotId: "slot-1",
          holderId: "runner",
          fencingToken: attemptSeq,
          status: "active",
          taskId: candidate.id,
          attemptId: attId,
          expiresAt: "2026-11-25T01:00:00.000Z"
        },
        slot: {
          projectId,
          featureRecordId,
          gitBranch: `feat/${featureId}`,
          slotId: "slot-1",
          lease: {
            leaseId: `lease-slot-${attemptSeq}`,
            projectId,
            resourceType: "unity_editor",
            resourceKey: `${projectId}:slot-1`,
            slotId: "slot-1",
            holderId: "runner",
            fencingToken: attemptSeq,
            taskId: candidate.id,
            attemptId: attId,
            expiresAt: "2026-11-25T01:00:00.000Z"
          }
        },
        specRevision,
        snapshotHash: SNAP_HASH,
        reviewGateMode,
        promotedTaskIds,
        evaluation: postEval
      };
    }
  };

  const leaseManager = {
    async assertResourceLeaseFencingValid() {
      return { status: "active" };
    },
    async releaseClaimedLease(token) {
      return { lease: { id: token.leaseId, status: "released" }, alreadyReleased: false };
    },
    async markResourceLeaseRecoveryBlocked(token) {
      return { id: token.leaseId, status: "recovery_blocked", fencingToken: token.fencingToken };
    }
  };

  const makePortExecutor = (routeName) => async (context) => {
    const t = tasks.get(context.claim.task.id);
    executedOrder.push(`${t.taskKey}:${routeName}`);
    const commitSha = repo.commitFile(
      `${t.taskKey}.txt`,
      `output for ${t.taskKey} by ${routeName}\n`,
      `feat(${t.taskKey}): deterministic output`
    );
    t.currentState = "Human Review";
    t.staticCheckStatus = "pass";
    t.latestCommitSha = commitSha;
    const att = attempts.get(context.claim.attempt.id);
    if (att) {
      att.state = "Human Review";
      att.staticCheckStatus = "pass";
      att.commitSha = commitSha;
    }
    if (options.onAfterTaskExecuted) {
      await options.onAfterTaskExecuted({ taskKey: t.taskKey, quarantineEvents });
    }
    return {
      status: "HUMAN_REVIEW_PENDING",
      finalTaskState: "Human Review",
      finalTaskStateConfirmed: true,
      summary: `${t.taskKey} executed via ${routeName} and entered Human Review.`,
      commitSha,
      humanReviewCompleted: false
    };
  };

  const providerPreflight =
    options.omitProviderPreflight === true
      ? undefined
      : options.providerPreflight ?? {
          async checkProviderAvailability({ routingDecision }) {
            return {
              available: true,
              provider: routingDecision.targetRoute,
              reason: "Available"
            };
          }
        };

  const dispatcher = new RuleBasedTaskDispatcher({
    repos,
    workflow,
    scheduler,
    leaseManager,
    ...(providerPreflight !== undefined ? { providerPreflight } : {}),
    ports: {
      codexWorker: { executeCoreComplexTask: makePortExecutor("codex_sdk") },
      assetPipeline: { executeAssetTask: makePortExecutor("asset_pipeline") },
      antigravityWorker: { executeSmallLocalTask: makePortExecutor("antigravity_mcp") },
      ciBuild: { executeCiBuildTask: makePortExecutor("ci_build") }
    }
  });

  const runner = new FeatureWorkflowRunner({
    repos,
    workflow,
    scheduler,
    dispatcher,
    gitInspector: options.omitGitInspector === true ? undefined : repo.gitInspector,
    baselineService: options.omitBaselineService === true ? undefined : {},
    recoveryService: options.omitRecoveryService === true ? undefined : {},
    provenancePortWired: options.provenancePortWired ?? true,
    baselineCliReady: options.baselineCliReady ?? true,
    onQuarantineCancellation:
      options.omitCancellationHook === true
        ? undefined
        : async (ctx) => {
            cancellationCalls.push(ctx);
          }
  });

  const runInput = {
    projectId,
    featureRecordId,
    featureId,
    specRevisionId,
    expectedSpecRevision: specRevision,
    expectedSnapshotHash: SNAP_HASH,
    holderIdPrefix: "test-runner",
    actor: "factory-runner",
    maxCycles: options.maxCycles ?? 10
  };

  const approveTask = (taskKey) => {
    const rec = tasks.get(taskIds[taskKey]);
    assert.ok(rec);
    assert.equal(rec.currentState, "Human Review");
    rec.currentState = "Completed";
  };

  return {
    runner,
    runInput,
    tasks,
    taskIds,
    executedOrder,
    quarantineEvents,
    cancellationCalls,
    approveTask
  };
}

describe("P4-T11: FeatureWorkflowRunner, P4-CLOSE-F03 Operational Readiness Gate & Interactive Market Stall Simulation", () => {
  it("enforces all 10 P4-CLOSE-F03 operational readiness prerequisites fail-closed (including Scenario #40 partial init without P4-T09)", async () => {
    const repo = createDisposableGitRepo();
    try {
      // 1. Missing baseline schema (Migration 0009 absent)
      const h1 = createInteractiveMarketStallHarness({ repo, missingBaselineSchema: true });
      const r1 = await h1.runner.runFeature(h1.runInput);
      assert.equal(r1.readiness.ready, false);
      assert.equal(r1.stopReason, "STOPPED_ON_MISSING_BASELINE_SCHEMA");
      assert.equal(r1.errorCode, "WF_BASELINE_SCHEMA_UNAVAILABLE");
      assert.equal(r1.cyclesExecuted, 0);

      // 2. Unbootstrapped feature branch (never auto-created!)
      const h2 = createInteractiveMarketStallHarness({ repo, omitGitInspector: true });
      const r2 = await h2.runner.runFeature(h2.runInput);
      assert.equal(r2.stopReason, "STOPPED_ON_UNBOOTSTRAPPED_BRANCH");
      assert.equal(r2.errorCode, "WT_FEATURE_BRANCH_NOT_BOOTSTRAPPED");
      assert.equal(r2.cyclesExecuted, 0);

      // 3. Unapproved spec revision
      const h3 = createInteractiveMarketStallHarness({ repo, specApproved: false });
      const r3 = await h3.runner.runFeature(h3.runInput);
      assert.equal(r3.stopReason, "STOPPED_ON_UNAPPROVED_SPEC_REVISION");
      assert.equal(r3.cyclesExecuted, 0);

      // 4a. Unverified source baseline
      const h4a = createInteractiveMarketStallHarness({ repo, baseline: null });
      const r4a = await h4a.runner.runFeature(h4a.runInput);
      assert.equal(r4a.stopReason, "STOPPED_ON_UNVERIFIED_SOURCE_BASELINE");
      assert.equal(r4a.cyclesExecuted, 0);

      // 4b. Quarantined source baseline
      const h4b = createInteractiveMarketStallHarness({
        repo,
        initialQuarantineEvents: [
          {
            id: "q-1",
            projectId: "proj-market",
            featureRecordId: "feat-market-rec",
            specRevisionId: "rev-market-1",
            baselineId: "base-market-1",
            actor: "human:owner",
            reason: "Emergency quarantine",
            idempotencyKey: "q-idem-1",
            quarantinedAt: "2026-11-25T00:01:00.000Z",
            invalidatedAt: "2026-11-25T00:01:00.000Z"
          }
        ]
      });
      const r4b = await h4b.runner.runFeature(h4b.runInput);
      assert.equal(r4b.stopReason, "STOPPED_ON_INVALIDATED_BASELINE");
      assert.equal(r4b.cyclesExecuted, 0);

      // 5. Invalid effective source lineage (unaccounted commit on branch)
      repo.commitFile("ROGUE.txt", "rogue manual commit\n", "chore: rogue commit");
      const h5 = createInteractiveMarketStallHarness({ repo });
      const r5 = await h5.runner.runFeature(h5.runInput);
      assert.equal(r5.stopReason, "STOPPED_ON_INVALID_SOURCE_LINEAGE");
      assert.equal(r5.cyclesExecuted, 0);
    } finally {
      repo.cleanup();
    }

    // Fresh clean repo for prerequisites 6..10
    const cleanRepo = createDisposableGitRepo();
    try {
      // 6. Missing quarantine / cancellation wiring
      const h6 = createInteractiveMarketStallHarness({
        repo: cleanRepo,
        omitBaselineService: true
      });
      const r6 = await h6.runner.runFeature(h6.runInput);
      assert.equal(r6.stopReason, "STOPPED_ON_MISSING_PREREQUISITE_WIRING");
      assert.ok(r6.readiness.failedCheckIds.includes("PREREQ_06_QUARANTINE_AND_CANCELLATION_WIRING"));

      // 7. Missing P4-T12 provider preflight wiring
      const h7 = createInteractiveMarketStallHarness({
        repo: cleanRepo,
        omitProviderPreflight: true
      });
      const r7 = await h7.runner.runFeature(h7.runInput);
      assert.equal(r7.stopReason, "STOPPED_ON_MISSING_PREREQUISITE_WIRING");
      assert.ok(r7.readiness.failedCheckIds.includes("PREREQ_07_PROVIDER_PREFLIGHT_WIRING"));

      // 8. Missing P4-T05 minimal baseline CLI capability
      const h8 = createInteractiveMarketStallHarness({
        repo: cleanRepo,
        baselineCliReady: false
      });
      const r8 = await h8.runner.runFeature(h8.runInput);
      assert.equal(r8.stopReason, "STOPPED_ON_MISSING_PREREQUISITE_WIRING");
      assert.ok(r8.readiness.failedCheckIds.includes("PREREQ_08_MINIMAL_BASELINE_CLI_CAPABILITY"));

      // 9. Scenario #40: Missing P4-T09 provenance port wiring (partial init refused!)
      const h9 = createInteractiveMarketStallHarness({
        repo: cleanRepo,
        provenancePortWired: false
      });
      const r9 = await h9.runner.runFeature(h9.runInput);
      assert.equal(r9.stopReason, "STOPPED_ON_MISSING_PREREQUISITE_WIRING");
      assert.equal(r9.errorCode, "RUNNER_MISSING_PROVENANCE_WIRING");
      assert.ok(r9.readiness.failedCheckIds.includes("PREREQ_09_PROVENANCE_PORT_WIRING"));

      // 10. Unsafe recovery_blocked lease prevents startup
      const h10 = createInteractiveMarketStallHarness({
        repo: cleanRepo,
        holdingSlotLeases: [
          {
            id: "lease-rb-1",
            projectId: "proj-market",
            resourceType: "unity_editor",
            resourceKey: "proj-market:slot-1",
            slotId: "slot-1",
            status: "recovery_blocked",
            fencingToken: 7
          }
        ]
      });
      const r10 = await h10.runner.runFeature(h10.runInput);
      assert.equal(r10.stopReason, "STOPPED_ON_UNSAFE_CONCURRENCY_OR_LEASE");
      assert.equal(r10.errorCode, "SCH_SLOT_RECOVERY_BLOCKED");
    } finally {
      cleanRepo.cleanup();
    }
  });

  it("Scenario #13 + Interactive Market Stall (per_task): stops on first Human Review (T01) and NEVER runs independent T02 on unapproved commit", async () => {
    const repo = createDisposableGitRepo();
    try {
      const h = createInteractiveMarketStallHarness({ repo, reviewGateMode: "per_task" });

      // Run 1: Executes T01 only -> enters Human Review -> stops immediately (T02 depends_on: [] MUST NOT run!)
      const run1 = await h.runner.runFeature(h.runInput);
      assert.equal(run1.llmTokensUsedForOrchestration, 0);
      assert.equal(run1.humanReviewCompleted, false);
      assert.equal(run1.stopReason, "STOPPED_AWAITING_HUMAN_REVIEW");
      assert.equal(run1.cyclesExecuted, 1);
      assert.deepEqual(h.executedOrder, ["T01:codex_sdk"]);
      assert.equal(h.tasks.get(h.taskIds.T02).currentState, "Ready");

      // Run 2 BEFORE human approves T01 -> stops immediately with 0 cycles (P4-DEC-004 Option A!)
      const run2Blocked = await h.runner.runFeature(h.runInput);
      assert.equal(run2Blocked.stopReason, "STOPPED_AWAITING_HUMAN_REVIEW");
      assert.equal(run2Blocked.cyclesExecuted, 0);
      assert.deepEqual(h.executedOrder, ["T01:codex_sdk"]);

      // Human approves T01 -> Run 3 executes T02 (asset_pipeline) and stops for Human Review
      h.approveTask("T01");
      const run3 = await h.runner.runFeature(h.runInput);
      assert.equal(run3.stopReason, "STOPPED_AWAITING_HUMAN_REVIEW");
      assert.equal(run3.cyclesExecuted, 1);
      assert.deepEqual(h.executedOrder, ["T01:codex_sdk", "T02:asset_pipeline"]);

      // Step through T02 -> T03 -> T04 -> T05 with explicit human approvals after each task
      h.approveTask("T02");
      const run4 = await h.runner.runFeature(h.runInput);
      assert.equal(run4.stopReason, "STOPPED_AWAITING_HUMAN_REVIEW");
      assert.equal(run4.cycles[0].taskKey, "T03");

      h.approveTask("T03");
      const run5 = await h.runner.runFeature(h.runInput);
      assert.equal(run5.stopReason, "STOPPED_AWAITING_HUMAN_REVIEW");
      assert.equal(run5.cycles[0].taskKey, "T04");

      h.approveTask("T04");
      const run6 = await h.runner.runFeature(h.runInput);
      assert.equal(run6.stopReason, "STOPPED_AWAITING_HUMAN_REVIEW");
      assert.equal(run6.cycles[0].taskKey, "T05");

      h.approveTask("T05");
      const run7 = await h.runner.runFeature(h.runInput);
      assert.equal(run7.stopReason, "STOPPED_FEATURE_ELIGIBLE_FOR_COMPLETION");
      assert.equal(run7.cyclesExecuted, 0);
      assert.deepEqual(h.executedOrder, [
        "T01:codex_sdk",
        "T02:asset_pipeline",
        "T03:antigravity_mcp",
        "T04:codex_sdk",
        "T05:ci_build"
      ]);
    } finally {
      repo.cleanup();
    }
  });

  it("Interactive Market Stall (milestone_only): advances T01->T02->T03->T04 autonomously, stops at milestone T04, then advances to end-of-feature T05", async () => {
    const repo = createDisposableGitRepo();
    try {
      const h = createInteractiveMarketStallHarness({ repo, reviewGateMode: "milestone_only" });

      // Run 1: Executes non-milestone T01 (codex), T02 (asset), T03 (antigravity), then milestone T04 (codex) -> stops at milestone T04!
      const run1 = await h.runner.runFeature(h.runInput);
      assert.equal(run1.llmTokensUsedForOrchestration, 0);
      assert.equal(run1.humanReviewCompleted, false);
      assert.equal(run1.stopReason, "STOPPED_AWAITING_HUMAN_REVIEW");
      assert.equal(run1.cyclesExecuted, 4);
      assert.equal(run1.stickySlotId, "slot-1");
      assert.deepEqual(h.executedOrder, [
        "T01:codex_sdk",
        "T02:asset_pipeline",
        "T03:antigravity_mcp",
        "T04:codex_sdk"
      ]);
      assert.equal(h.tasks.get(h.taskIds.T05).currentState, "Created");

      // Human approves T01..T04 -> Run 2 executes end-of-feature T05 (ci_build) and stops for review
      h.approveTask("T01");
      h.approveTask("T02");
      h.approveTask("T03");
      h.approveTask("T04");
      const run2 = await h.runner.runFeature(h.runInput);
      assert.equal(run2.stopReason, "STOPPED_AWAITING_HUMAN_REVIEW");
      assert.equal(run2.cyclesExecuted, 1);
      assert.equal(run2.cycles[0].taskKey, "T05");

      // Human approves T05 -> Feature eligible for completion (Model A)
      h.approveTask("T05");
      const run3 = await h.runner.runFeature(h.runInput);
      assert.equal(run3.stopReason, "STOPPED_FEATURE_ELIGIBLE_FOR_COMPLETION");
    } finally {
      repo.cleanup();
    }
  });

  it("stops immediately on mid-run quarantine (invoking Operation B cancellation), respects maxCycles, and stops cleanly on provider_unavailable", async () => {
    const repo = createDisposableGitRepo();
    try {
      // 1. Mid-run quarantine right after T01 executes -> stops BEFORE claiming T02 & invokes Operation B cancellation!
      const hQ = createInteractiveMarketStallHarness({
        repo,
        reviewGateMode: "milestone_only",
        onAfterTaskExecuted: async ({ taskKey, quarantineEvents }) => {
          if (taskKey === "T01") {
            quarantineEvents.push({
              id: "q-mid-1",
              projectId: "proj-market",
              featureRecordId: "feat-market-rec",
              specRevisionId: "rev-market-1",
              baselineId: "base-market-1",
              actor: "human:owner",
              reason: "Mid-run baseline invalidation",
              idempotencyKey: "q-mid-idem-1",
              quarantinedAt: "2026-11-25T00:05:00.000Z",
              invalidatedAt: "2026-11-25T00:05:00.000Z"
            });
          }
        }
      });
      const resQ = await hQ.runner.runFeature(hQ.runInput);
      assert.equal(resQ.stopReason, "STOPPED_ON_INVALIDATED_BASELINE");
      assert.equal(resQ.cyclesExecuted, 1);
      assert.equal(resQ.quarantineCancellationInvoked, true);
      assert.equal(hQ.cancellationCalls.length, 1);
      assert.deepEqual(hQ.executedOrder, ["T01:codex_sdk"]);
    } finally {
      repo.cleanup();
    }

    // 2. Bounded maxCycles = 2 stops cleanly after 2 cycles under milestone_only
    const repo2 = createDisposableGitRepo();
    try {
      const hMax = createInteractiveMarketStallHarness({
        repo: repo2,
        reviewGateMode: "milestone_only",
        maxCycles: 2
      });
      const resMax = await hMax.runner.runFeature(hMax.runInput);
      assert.equal(resMax.stopReason, "STOPPED_MAX_CYCLES_REACHED");
      assert.equal(resMax.cyclesExecuted, 2);
      assert.deepEqual(hMax.executedOrder, ["T01:codex_sdk", "T02:asset_pipeline"]);
    } finally {
      repo2.cleanup();
    }

    // 3. Provider unavailable pre-claim -> stops cleanly with 0 leases
    const repo3 = createDisposableGitRepo();
    try {
      const hProv = createInteractiveMarketStallHarness({
        repo: repo3,
        reviewGateMode: "milestone_only",
        providerPreflight: {
          async checkProviderAvailability({ routingDecision }) {
            return {
              available: false,
              provider: routingDecision.targetRoute,
              failureKind: "outage",
              reason: "Codex upstream 503"
            };
          }
        }
      });
      const resProv = await hProv.runner.runFeature(hProv.runInput);
      assert.equal(resProv.stopReason, "STOPPED_PROVIDER_UNAVAILABLE");
      assert.equal(hProv.executedOrder.length, 0);
    } finally {
      repo3.cleanup();
    }
  });
});
