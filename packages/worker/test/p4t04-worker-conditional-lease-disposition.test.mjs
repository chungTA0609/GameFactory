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

test("REAUDIT-F03-01 (Worker): Uncommitted Phase C resolveTask state (Ready / canRetry=true) NEVER leaks into worker result on rollback failure, DB commit drop, or exception", async () => {
  const buildPhaseCFixture = ({
    rollbackBehavior,
    dbTaskAfterThrow = undefined,
    dbGetTaskThrows = false,
    fallbackResolveThrows = false
  }) => {
    let releaseCalls = 0;
    const ac = new AbortController();

    const worker = new StatelessCodeSceneWorker({
      factoryConfig: {
        providers: {
          codex: { provider: "openai", model: "gpt-5.3-codex", promptCaching: true },
          antigravity: { provider: "antigravity", model: "gemini-2.5-pro", promptCaching: false }
        },
        unity: {}
      },
      repos: {
        tasks: {
          async getTaskById() {
            if (dbGetTaskThrows) {
              throw new Error("DB unreachable");
            }
            return dbTaskAfterThrow;
          }
        }
      },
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
        async markResourceLeaseRecoveryBlocked(token) {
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
        },
        async rollbackFailedTaskUnderFencedLease(input) {
          // Simulate Phase C pure-DB transaction calling resolveTask with tx + deferAuditEvent=true
          // which tentatively stages Ready / canRetry=true inside the uncommitted tx!
          const staged = await input.resolveTask({
            rollbackClean: true,
            rollbackReason: "tentative clean",
            preservedDiffPath: "C:/fake/.recovery-diffs/t01.patch",
            preservedManifestPath: "C:/fake/.recovery-diffs/t01.json",
            diffSha256: "c".repeat(64),
            manifestSha256: "d".repeat(64),
            tx: { async query() { return { rowCount: 0, rows: [] }; } },
            deferAuditEvent: true
          });
          assert.equal(staged.finalTaskState, "Ready");
          assert.equal(staged.canRetry, true);

          if (rollbackBehavior === "throw_after_stage") {
            throw new Error("Simulated Phase C COMMIT failure after staging Ready");
          }
          if (rollbackBehavior === "recovery_blocked_failed") {
            // T7/T9 failed -> transaction rolled back -> durable DB state is still Failed!
            return {
              status: "recovery_blocked",
              slotId: "slot-1",
              worktreePath: "C:/fake-worktree/slot-1",
              restoredRef: BEFORE_REF,
              preservedDiffPath: "C:/fake/.recovery-diffs/t01.patch",
              preservedManifestPath: "C:/fake/.recovery-diffs/t01.json",
              diffSha256: "c".repeat(64),
              manifestSha256: "d".repeat(64),
              unityLibraryPreserved: true,
              leasesReleased: false,
              leasesBlockedForRecovery: true,
              recoveryQuarantineConfirmed: true,
              finalTaskState: "Failed",
              idempotentNoOp: false,
              errorCode: "WT_PHASE_C_TX_FAILED",
              reason: "Phase C rolled back on T9 audit failure",
              supervisedGitOutcomes: []
            };
          }
          if (rollbackBehavior === "recovery_unconfirmed_null") {
            // DB unreachable after Phase C error -> finalTaskState is honestly null!
            return {
              status: "recovery_unconfirmed",
              slotId: "slot-1",
              worktreePath: "C:/fake-worktree/slot-1",
              restoredRef: BEFORE_REF,
              preservedDiffPath: "C:/fake/.recovery-diffs/t01.patch",
              preservedManifestPath: "C:/fake/.recovery-diffs/t01.json",
              diffSha256: "c".repeat(64),
              manifestSha256: "d".repeat(64),
              unityLibraryPreserved: true,
              leasesReleased: false,
              leasesBlockedForRecovery: false,
              recoveryQuarantineConfirmed: false,
              finalTaskState: null,
              idempotentNoOp: false,
              errorCode: "WT_PHASE_C_TX_FAILED",
              reason: "TCP reset during COMMIT",
              supervisedGitOutcomes: []
            };
          }
          return {
            status: "rolled_back_clean",
            slotId: "slot-1",
            worktreePath: "C:/fake-worktree/slot-1",
            restoredRef: BEFORE_REF,
            preservedDiffPath: "C:/fake/.recovery-diffs/t01.patch",
            preservedManifestPath: "C:/fake/.recovery-diffs/t01.json",
            diffSha256: "c".repeat(64),
            manifestSha256: "d".repeat(64),
            unityLibraryPreserved: true,
            leasesReleased: true,
            leasesBlockedForRecovery: false,
            recoveryQuarantineConfirmed: false,
            finalTaskState: "Ready",
            idempotentNoOp: false,
            errorCode: null,
            reason: "Phase C committed cleanly",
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
        async resolveFailedAttemptWithBudgetInTransaction() {
          return {
            classification: { category: "compile_error", recoverable: true },
            usage: { totalTokens: 150, turns: 1, estimatedCostUsd: 0.01 },
            cycle: { cycleStartAttemptId: ATTEMPT1_ID, compileRetriesUsedInCycle: 0 },
            taskLifetimeUsage: { totalTokens: 150, turns: 1, estimatedCostUsd: 0.01 },
            workflowResult: {
              decision: { canRetry: true, targetState: "Ready", reason: "Tentative in-tx Ready" },
              task: { currentState: "Ready" },
              deferredAuditEvent: {
                projectId: PROJECT_ID,
                featureRecordId: FEATURE_ID,
                specRevisionId: REV1_ID,
                taskId: TASK1_ID,
                attemptId: ATTEMPT1_ID,
                eventType: "task.transition.ready",
                actor: "worker",
                payload: {}
              }
            }
          };
        },
        async resolveFailedAttemptWithBudget() {
          if (fallbackResolveThrows) {
            throw new Error("DB unreachable during fallback resolution");
          }
          return {
            workflowResult: {
              task: { currentState: "Blocked" },
              decision: { canRetry: false, reason: "Fallback blocked" }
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
            summary: "Compile failed",
            errorCode: "CDX_EXECUTION_FAILED",
            failureCategory: "compile_error",
            diagnostics: "CS1002",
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

    return { worker, getReleaseCalls: () => releaseCalls };
  };

  // Case 1: Phase C stages Ready, then rolls back -> recovery_blocked with durable Failed
  const f1 = buildPhaseCFixture({ rollbackBehavior: "recovery_blocked_failed" });
  const r1 = await f1.worker.executeClaimedTask({
    claim: makeClaim(),
    featureId: "market-stall",
    actor: "worker",
    unityEditorVersion: "6000.3.28f1"
  });
  assert.equal(r1.status, "BLOCKED");
  assert.equal(r1.finalTaskState, "Failed", "MUST NOT leak uncommitted Ready into finalTaskState!");
  assert.equal(r1.finalTaskStateConfirmed, true);
  assert.equal(r1.retryResolution, null, "MUST NOT leak uncommitted canRetry=true retryResolution!");
  assert.equal(r1.leaseReleased, false);
  assert.equal(r1.leaseRetainedForRecovery, true);
  assert.equal(f1.getReleaseCalls(), 0);

  // Case 2: Phase C stages Ready, then DB drops -> recovery_unconfirmed with null finalTaskState
  const f2 = buildPhaseCFixture({ rollbackBehavior: "recovery_unconfirmed_null" });
  const r2 = await f2.worker.executeClaimedTask({
    claim: makeClaim(),
    featureId: "market-stall",
    actor: "worker",
    unityEditorVersion: "6000.3.28f1"
  });
  assert.equal(r2.status, "BLOCKED");
  assert.equal(r2.finalTaskState, null, "MUST return null (unknown) rather than stale/uncommitted Ready!");
  assert.equal(r2.finalTaskStateConfirmed, false);
  assert.equal(r2.retryResolution, null);
  assert.equal(r2.leaseReleased, false);
  assert.equal(r2.leaseRetainedForRecovery, true);

  // Case 3: Phase C stages Ready, then throws AND fallback + DB read fail -> null finalTaskState & null retryResolution
  const f3 = buildPhaseCFixture({
    rollbackBehavior: "throw_after_stage",
    fallbackResolveThrows: true,
    dbGetTaskThrows: true
  });
  const r3 = await f3.worker.executeClaimedTask({
    claim: makeClaim(),
    featureId: "market-stall",
    actor: "worker",
    unityEditorVersion: "6000.3.28f1"
  });
  assert.equal(r3.status, "BLOCKED");
  assert.equal(r3.finalTaskState, null);
  assert.equal(r3.finalTaskStateConfirmed, false);
  assert.equal(r3.retryResolution, null);
  assert.equal(r3.leaseReleased, false);
  assert.equal(r3.leaseRetainedForRecovery, true);

  // Case 4: Positive control — Phase C actually commits -> Ready & retryResolution promoted cleanly!
  const f4 = buildPhaseCFixture({ rollbackBehavior: "rolled_back_clean" });
  const r4 = await f4.worker.executeClaimedTask({
    claim: makeClaim(),
    featureId: "market-stall",
    actor: "worker",
    unityEditorVersion: "6000.3.28f1"
  });
  assert.equal(r4.status, "RETRY_SCHEDULED");
  assert.equal(r4.finalTaskState, "Ready");
  assert.equal(r4.finalTaskStateConfirmed, true);
  assert.equal(r4.retryResolution?.workflowResult.decision.canRetry, true);
  assert.equal(r4.leaseReleased, true);
});
