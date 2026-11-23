import assert from "node:assert/strict";
import test from "node:test";

import { StatelessCodeSceneWorker } from "../dist/index.js";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const FEATURE_ID = "22222222-2222-4222-8222-222222222222";
const REV1_ID = "33333333-3333-4333-8333-333333333331";
const TASK1_ID = "44444444-4444-4444-8444-444444444441";
const ATTEMPT1_ID = "66666666-6666-4666-8666-666666666661";
const SNAP_HASH = "a".repeat(64);
const BEFORE_REF = "b".repeat(40);

function makeClaim() {
  return {
    status: "claimed",
    task: {
      id: TASK1_ID,
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      taskKey: "T01",
      title: "Player Controller",
      kind: "code_scene",
      complexity: "core_complex",
      handler: "codex",
      scope: ["Assets/Scripts/Player.cs"],
      acceptance: ["Compiles"],
      outputs: null,
      maxTokens: 4000,
      maxTurns: 4,
      compileRetries: 1,
      priority: 1,
      isMilestone: false,
      isEndOfFeature: false,
      requiresHumanReview: true,
      currentState: "Ready",
      staticCheckStatus: null,
      latestCommitSha: null,
      createdAt: "2026-11-23T10:00:00.000Z",
      updatedAt: "2026-11-23T10:00:00.000Z"
    },
    attempt: {
      id: ATTEMPT1_ID,
      taskRunId: "run-1",
      taskId: TASK1_ID,
      specRevisionId: REV1_ID,
      attemptNumber: 1,
      attemptKind: "initial",
      state: "Ready",
      beforeTaskRef: BEFORE_REF
    },
    lease: { id: "lease-1", fencingToken: 1 },
    slot: {
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      gitBranch: "feat/market-stall",
      slotId: "slot-1",
      lease: {
        leaseId: "lease-1",
        projectId: PROJECT_ID,
        resourceType: "unity_editor",
        resourceKey: `${PROJECT_ID}:slot-1`,
        slotId: "slot-1",
        holderId: "w1",
        fencingToken: 1,
        taskId: TASK1_ID,
        attemptId: ATTEMPT1_ID,
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      }
    },
    specRevision: "rev-0001",
    snapshotHash: SNAP_HASH,
    reviewGateMode: "per_task",
    promotedTaskIds: [],
    evaluation: {}
  };
}

function makeWorkerFixture({ rollbackStatus }) {
  let releaseCalls = 0;
  let recoveryBlockCalls = 0;
  let resolvedStateHealthy = null;

  const ac = new AbortController();
  const worker = new StatelessCodeSceneWorker({
    factoryConfig: {
      providers: {
        codex: { provider: "openai", model: "gpt-5.3-codex", promptCaching: true },
        antigravity: { provider: "antigravity", model: "gemini-2.5-pro", promptCaching: false }
      },
      unity: {}
    },
    repos: {},
    workflow: {
      async assertSpecRevisionApproved() {
        return { decision: "approved" };
      },
      async recordFailure() {
        return { task: { currentState: "Failed" } };
      }
    },
    scheduler: {
      async startClaimedTask() {
        return { task: { currentState: "Running" } };
      }
    },
    leaseManager: {
      startLeaseHeartbeat(claim) {
        return {
          signal: ac.signal,
          ttlMs: 60_000,
          intervalMs: 20_000,
          currentClaim: claim,
          renewalCount: 0,
          failed: false,
          failureError: null,
          assertHealthy() {},
          async stop() {}
        };
      },
      async releaseClaimedLease() {
        releaseCalls += 1;
        return { alreadyReleased: false };
      },
      async releaseResourceLease() {
        releaseCalls += 1;
        return { alreadyReleased: false };
      },
      async markResourceLeaseRecoveryBlocked() {
        recoveryBlockCalls += 1;
        return { status: "recovery_blocked" };
      }
    },
    worktreeManager: {
      async prepareTaskOnFeatureBranch() {
        return {
          slotId: "slot-1",
          worktreePath: "C:/fake-worktree/slot-1",
          unityProjectPath: "C:/fake-worktree/slot-1",
          unityLibraryPath: "C:/fake-worktree/slot-1/Library",
          branchName: "feat/market-stall",
          beforeTaskRef: BEFORE_REF
        };
      },
      async rollbackFailedTaskUnderFencedLease(input) {
        const clean = rollbackStatus === "rolled_back_clean";
        const resolved = await input.resolveTask({
          rollbackClean: clean,
          rollbackReason: clean ? "clean" : "mid-reset lease expired",
          preservedDiffPath: "C:/fake-worktree/.recovery-diffs/t01.patch",
          preservedManifestPath: "C:/fake-worktree/.recovery-diffs/t01.json",
          diffSha256: "c".repeat(64),
          manifestSha256: "d".repeat(64)
        });
        return {
          status: rollbackStatus,
          slotId: "slot-1",
          worktreePath: "C:/fake-worktree/slot-1",
          restoredRef: BEFORE_REF,
          preservedDiffPath: "C:/fake-worktree/.recovery-diffs/t01.patch",
          preservedManifestPath: "C:/fake-worktree/.recovery-diffs/t01.json",
          diffSha256: "c".repeat(64),
          manifestSha256: "d".repeat(64),
          unityLibraryPreserved: true,
          leasesReleased: clean,
          leasesBlockedForRecovery: !clean,
          finalTaskState: resolved.finalTaskState,
          idempotentNoOp: false,
          errorCode: clean ? null : "SCH_LEASE_EXPIRED",
          reason: clean ? "clean" : "mid-reset lease expired",
          supervisedGitOutcomes: []
        };
      }
    },
    packetBuilder: {
      async buildTaskPacket() {
        return {
          packetSchemaVersion: "1.0",
          sessionMode: "fresh_stateless_session",
          packetHash: "e".repeat(64),
          indexKey: "idx-1",
          indexAggregateHash: "f".repeat(64),
          taskId: TASK1_ID,
          taskKey: "T01",
          attemptId: ATTEMPT1_ID,
          attemptNumber: 1,
          attemptKind: "initial",
          approvedSpecRevisionId: REV1_ID,
          approvedSpecRevision: "rev-0001",
          approvedSnapshotHash: SNAP_HASH,
          kind: "code_scene",
          complexity: "core_complex",
          handler: "codex",
          objective: "Implement Player Controller",
          allowedPaths: ["Assets/Scripts/Player.cs"],
          acceptanceCriteria: ["Compiles"],
          budgetPolicy: { maxTokens: 4000, maxTurns: 4, compileRetries: 1 },
          toolAllowlist: ["codex_workspace_write"],
          promptPrefix: {
            prefixSchemaVersion: "1.0",
            prefixVersion: "1.0",
            policyVersion: "1.0",
            unityEditorVersion: "6000.3.28f1",
            handler: "codex",
            stablePrefixHash: "1".repeat(64),
            cachingNote: "enabled"
          },
          signatures: [],
          fileSlices: [],
          reworkFeedback: null,
          errorSlice: null,
          outputContract: {
            editFormat: "localized_diff_or_unity_editor_builder",
            forbidDirectUnityYamlEdits: true,
            forbidAutomatedQaOrTests: true
          }
        };
      }
    },
    budgetCoordinator: {
      async loadTaskBudgetUsageSummary() {
        return {
          currentCycleUsage: { totalTokens: 0, turns: 0, estimatedCostUsd: 0 },
          taskLifetimeUsage: { totalTokens: 0, turns: 0, estimatedCostUsd: 0 },
          unattributedLlmUsageCount: 0
        };
      },
      async recordAttemptUsage() {},
      async resolveFailedAttemptWithBudget(input) {
        resolvedStateHealthy = input.stateHealthy;
        const canRetry = input.stateHealthy === true;
        const nextState = canRetry ? "Ready" : "Blocked";
        return {
          workflowResult: {
            task: { currentState: nextState },
            decision: {
              canRetry,
              reason: canRetry ? "Compile retry scheduled" : "Blocked due to uncertain rollback"
            }
          }
        };
      }
    },
    diffGuardrails: {},
    staticCheckRunner: {},
    commitPolicy: {},
    codexExecutor: {
      async executeTask() {
        return {
          status: "FAILED",
          provider: "codex",
          model: "gpt-5.3-codex",
          summary: "Compile failed in Player.cs",
          errorCode: "CDX_EXECUTION_FAILED",
          failureCategory: "compile_error",
          diagnostics: "CS1002 ; expected",
          usage: {
            metrics: {
              inputTokens: 100,
              cachedInputTokens: 0,
              outputTokens: 50,
              totalTokens: 150,
              turns: 1,
              estimatedCostUsd: 0.01
            }
          }
        };
      }
    }
  });

  return {
    worker,
    getReleaseCalls: () => releaseCalls,
    getRecoveryBlockCalls: () => recoveryBlockCalls,
    getResolvedStateHealthy: () => resolvedStateHealthy
  };
}

test("P4-T04 (Worker): StatelessCodeSceneWorker retains recovery_blocked lease on uncertain rollback (never releases in finally) and releases cleanly on verified rollback", async () => {
  // 1. Uncertain rollback -> leaseReleased=false, leaseRetainedForRecovery=true, finalTaskState=Blocked, 0 releaseClaimedLease calls!
  const uncertain = makeWorkerFixture({ rollbackStatus: "recovery_blocked" });
  const resUncertain = await uncertain.worker.executeClaimedTask({
    claim: makeClaim(),
    featureId: "market-stall",
    actor: "worker",
    unityEditorVersion: "6000.3.28f1"
  });
  assert.equal(resUncertain.status, "BLOCKED");
  assert.equal(resUncertain.finalTaskState, "Blocked");
  assert.equal(resUncertain.leaseReleased, false);
  assert.equal(resUncertain.leaseRetainedForRecovery, true);
  assert.equal(uncertain.getResolvedStateHealthy(), false);
  assert.equal(uncertain.getReleaseCalls(), 0, "finally MUST NOT release lease after uncertain rollback");

  // 2. Clean verified rollback -> leaseReleased=true, leaseRetainedForRecovery undefined, retry scheduled lawfully!
  const clean = makeWorkerFixture({ rollbackStatus: "rolled_back_clean" });
  const resClean = await clean.worker.executeClaimedTask({
    claim: makeClaim(),
    featureId: "market-stall",
    actor: "worker",
    unityEditorVersion: "6000.3.28f1"
  });
  assert.equal(resClean.status, "RETRY_SCHEDULED");
  assert.equal(resClean.finalTaskState, "Ready");
  assert.equal(resClean.leaseReleased, true);
  assert.equal(resClean.leaseRetainedForRecovery, undefined);
  assert.equal(clean.getResolvedStateHealthy(), true);
  assert.equal(clean.getReleaseCalls(), 0, "Fenced rollback already released leases cleanly; finally does not double-release");
});

test("P4-T04 (F03-C8 Worker): Heartbeat failure exiting via finally quarantines BOTH slotLease and branchLease (never skips quarantine and never releases) and handles recovery_unconfirmed safely", async () => {
  const blockedIds = [];
  let releaseCalls = 0;

  const claimWithBranch = makeClaim();
  claimWithBranch.slot.branchLease = {
    leaseId: "lease-branch-99",
    projectId: PROJECT_ID,
    resourceType: "feature_branch",
    resourceKey: `${PROJECT_ID}:${FEATURE_ID}`,
    slotId: "feat/market-stall",
    holderId: "w1",
    fencingToken: 2,
    taskId: TASK1_ID,
    attemptId: ATTEMPT1_ID,
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  };

  const ac = new AbortController();
  let heartbeatFailed = false;

  const worker = new StatelessCodeSceneWorker({
    factoryConfig: {
      providers: {
        codex: { provider: "openai", model: "gpt-5.3-codex", promptCaching: true },
        antigravity: { provider: "antigravity", model: "gemini-2.5-pro", promptCaching: false }
      },
      unity: {}
    },
    repos: {},
    workflow: {
      async assertSpecRevisionApproved() {
        return { decision: "approved" };
      },
      async recordFailure() {
        throw new Error("DB unreachable while recording failure after heartbeat loss");
      }
    },
    scheduler: {
      async startClaimedTask() {
        // Simulate heartbeat failing immediately after task starts, before catch/finally runs!
        heartbeatFailed = true;
        ac.abort(new Error("Heartbeat lost"));
        throw new Error("Simulated abrupt startClaimedTask throw after heartbeat failure");
      }
    },
    leaseManager: {
      startLeaseHeartbeat(claim) {
        return {
          signal: ac.signal,
          ttlMs: 60_000,
          intervalMs: 20_000,
          currentClaim: claim,
          renewalCount: 0,
          get failed() {
            return heartbeatFailed;
          },
          get failureError() {
            return heartbeatFailed ? new Error("Heartbeat lost") : null;
          },
          assertHealthy() {},
          async stop() {}
        };
      },
      async releaseClaimedLease() {
        releaseCalls += 1;
        return { alreadyReleased: false };
      },
      async releaseResourceLease() {
        releaseCalls += 1;
        return { alreadyReleased: false };
      },
      async releaseMultipleResourceLeasesAtomically() {
        releaseCalls += 1;
        return { releases: [], deferredAuditEvents: [] };
      },
      async markResourceLeaseRecoveryBlocked(token) {
        blockedIds.push(token.leaseId);
        return { id: token.leaseId, status: "recovery_blocked", fencingToken: token.fencingToken };
      }
    },
    worktreeManager: {
      async prepareTaskOnFeatureBranch() {
        return {
          slotId: "slot-1",
          worktreePath: "C:/fake-worktree/slot-1",
          unityProjectPath: "C:/fake-worktree/slot-1",
          unityLibraryPath: "C:/fake-worktree/slot-1/Library",
          branchName: "feat/market-stall",
          beforeTaskRef: BEFORE_REF
        };
      }
    },
    packetBuilder: {},
    budgetCoordinator: {},
    diffGuardrails: {},
    staticCheckRunner: {},
    commitPolicy: {},
    codexExecutor: {}
  });

  const res = await worker.executeClaimedTask({
    claim: claimWithBranch,
    featureId: "market-stall",
    actor: "worker",
    unityEditorVersion: "6000.3.28f1"
  });

  assert.equal(res.leaseReleased, false, "MUST NOT release leases when heartbeat failed!");
  assert.equal(res.leaseRetainedForRecovery, true);
  assert.equal(releaseCalls, 0);
  assert.deepEqual(
    blockedIds,
    ["lease-1", "lease-branch-99"],
    "BOTH slot lease and companion branchLease MUST be quarantined on heartbeat failure!"
  );

  // Also verify recovery_unconfirmed from rollbackFailedTaskUnderFencedLease never releases leases!
  const unconfirmed = makeWorkerFixture({ rollbackStatus: "recovery_unconfirmed" });
  const resUnconfirmed = await unconfirmed.worker.executeClaimedTask({
    claim: makeClaim(),
    featureId: "market-stall",
    actor: "worker",
    unityEditorVersion: "6000.3.28f1"
  });
  assert.equal(resUnconfirmed.status, "BLOCKED");
  assert.equal(resUnconfirmed.leaseReleased, false);
  assert.equal(resUnconfirmed.leaseRetainedForRecovery, true);
  assert.equal(unconfirmed.getReleaseCalls(), 0);
});
