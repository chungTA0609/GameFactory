import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  CANONICAL_LOCK_TIERS,
  ChildProcessGitRunner,
  DagScheduler,
  FeatureBranchHandoffCoordinator,
  FixedWorktreeManager,
  RepositoryError,
  ResourceLeaseManager,
  SchedulerError,
  WorkflowEngine,
  WorkflowError,
  WorktreeCheckoutInspector,
  WorktreeError,
  findPerTaskUnapprovedExposureTasks,
  formatFeatureBranchLeaseKey,
  toResourceLeaseToken
} from "../dist/index.js";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const FEATURE_A_ID = "22222222-2222-4222-8222-222222222221";
const FEATURE_B_ID = "22222222-2222-4222-8222-222222222222";
const REV1_ID = "33333333-3333-4333-8333-333333333331";
const REV2_ID = "33333333-3333-4333-8333-333333333332";
const TASK1_ID = "44444444-4444-4444-8444-444444444441";
const TASK2_ID = "44444444-4444-4444-8444-444444444442";
const TASK3_ID = "44444444-4444-4444-8444-444444444443";
const SNAP_HASH = "a".repeat(64);
const COMMIT_C1 = "1".repeat(40);

const IDLE_UNITY_DETECTOR = {
  async findActiveUnityProcesses() {
    return { probeReliable: true, activeProcesses: [] };
  }
};

const IDLE_GIT_DETECTOR = {
  async findActiveGitProcesses() {
    return { probeReliable: true, activeProcesses: [] };
  }
};

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function createIsolatedGitSandbox({ branches = [], createSlots = ["slot-1", "slot-2"] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gf-p4t03-"));
  const repoRoot = join(root, "repo");
  const worktreesRoot = join(root, "worktrees");
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(worktreesRoot, { recursive: true });

  runGit(repoRoot, ["init", "-b", "main"]);
  runGit(repoRoot, ["config", "user.name", "GameFactory Test"]);
  runGit(repoRoot, ["config", "user.email", "test@gamefactory.local"]);

  mkdirSync(join(repoRoot, "Assets", "Scripts"), { recursive: true });
  mkdirSync(join(repoRoot, "ProjectSettings"), { recursive: true });
  writeFileSync(join(repoRoot, "Assets", "Scripts", "Bootstrap.cs"), "public class Bootstrap {}\n", "utf8");
  writeFileSync(join(repoRoot, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.28f1\n", "utf8");
  writeFileSync(join(repoRoot, ".gitignore"), "Library/\nTemp/\nObj/\n", "utf8");
  runGit(repoRoot, ["add", "."]);
  runGit(repoRoot, ["commit", "-m", "initial commit"]);

  const mainCommitSha = runGit(repoRoot, ["rev-parse", "HEAD"]);
  const mainTreeSha = runGit(repoRoot, ["rev-parse", "HEAD^{tree}"]);

  for (const branch of branches) {
    runGit(repoRoot, ["branch", branch, mainCommitSha]);
  }

  for (const slotId of createSlots) {
    const slotPath = join(worktreesRoot, slotId);
    runGit(repoRoot, ["worktree", "add", "--detach", slotPath, "main"]);
    mkdirSync(join(slotPath, "Library"), { recursive: true });
    writeFileSync(join(slotPath, "Library", "cache-marker.txt"), `warm-${slotId}\n`, "utf8");
  }

  return {
    root,
    repoRoot,
    worktreesRoot,
    mainCommitSha,
    mainTreeSha,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function classifyLockAcquisitionTier(sql) {
  const s = sql.replace(/\s+/g, " ").trim();
  if (s === "-- T4B_HOOK") return CANONICAL_LOCK_TIERS.T4B_SPEC_REVISION_SOURCE_BASELINES;
  if (/pg_advisory_xact_lock/i.test(s)) return CANONICAL_LOCK_TIERS.T1_GLOBAL_CONCURRENCY_ADVISORY;
  if (/^SELECT .* FROM features\b.*FOR (UPDATE|SHARE)/i.test(s)) return CANONICAL_LOCK_TIERS.T2_FEATURES;
  if (/^SELECT .* FROM spec_revisions\b.*FOR (UPDATE|SHARE)/i.test(s)) return CANONICAL_LOCK_TIERS.T3_SPEC_REVISIONS;
  if (/^SELECT .* FROM spec_approvals\b.*FOR (UPDATE|SHARE)/i.test(s) || /^INSERT INTO spec_approvals\b/i.test(s)) {
    return CANONICAL_LOCK_TIERS.T4A_SPEC_APPROVALS;
  }
  if (/^SELECT .* FROM tasks\b.*FOR (UPDATE|SHARE)/i.test(s)) return CANONICAL_LOCK_TIERS.T5_TASKS;
  if (
    /^SELECT .* FROM (task_runs|task_attempts|review_actions)\b.*FOR (UPDATE|SHARE)/i.test(s) ||
    /^INSERT INTO (task_runs|task_attempts|review_actions)\b/i.test(s)
  ) {
    return CANONICAL_LOCK_TIERS.T6_TASK_EXECUTION_AND_REVIEWS;
  }
  if (/^SELECT .* FROM resource_leases\b.*FOR (UPDATE|SHARE)/i.test(s) || /^INSERT INTO resource_leases\b/i.test(s)) {
    return CANONICAL_LOCK_TIERS.T7_RESOURCE_LEASES;
  }
  if (/^INSERT INTO audit_events\b/i.test(s)) return CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS;
  return null;
}

function assertStrictlyNonDecreasingTiers(sqlTrace, label) {
  const tiers = [];
  for (const sql of sqlTrace) {
    const tier = classifyLockAcquisitionTier(sql);
    if (tier !== null) {
      tiers.push({ tier, sql });
    }
  }
  assert.ok(tiers.length > 0, `${label}: expected at least one classified lock/write tier`);
  for (let i = 1; i < tiers.length; i += 1) {
    assert.ok(
      tiers[i].tier >= tiers[i - 1].tier,
      `${label}: lock-order inversion at step ${i}: tier ${tiers[i - 1].tier} (${tiers[i - 1].sql}) -> tier ${tiers[i].tier} (${tiers[i].sql})`
    );
  }
  return tiers.map((t) => t.tier);
}

/**
 * In-memory transactional lease & audit store with atomic rollback semantics for Tier A tests.
 * Tracks peak simultaneous holding lease counts per resource_type and exact acquisition order.
 */
function createMockLeaseRuntime({ features = [], specRevisions = [], approvals = [] } = {}) {
  let leases = [];
  let auditEvents = [];
  let nextLeaseSeq = 1;
  let nextTokenByResource = new Map();
  const acquiredResourceKeysOrder = [];
  const peakHoldingByType = new Map();
  const sqlTrace = [];
  let injectNextAcquireConflict = null;
  let injectNextSwapConflictForSlot = null;

  function recordPeaks(currentLeases) {
    for (const rt of ["unity_editor", "worktree_slot", "feature_branch"]) {
      const count = currentLeases.filter(
        (l) => l.resourceType === rt && (l.status === "active" || l.status === "recovery_blocked")
      ).length;
      const prev = peakHoldingByType.get(rt) ?? 0;
      if (count > prev) {
        peakHoldingByType.set(rt, count);
      }
    }
  }

  const featureMap = new Map(features.map((f) => [f.id, { ...f }]));
  const revisionMap = new Map(specRevisions.map((r) => [r.id, { ...r }]));
  const approvalMap = new Map();
  for (const a of approvals) {
    const arr = approvalMap.get(a.specRevisionId) ?? [];
    arr.push(a);
    approvalMap.set(a.specRevisionId, arr);
  }

  function cloneState() {
    return {
      leases: leases.map((l) => ({ ...l })),
      auditEvents: auditEvents.map((e) => ({ ...e })),
      nextLeaseSeq,
      nextTokenByResource: new Map(nextTokenByResource)
    };
  }

  function restoreState(snapshot) {
    leases = snapshot.leases;
    auditEvents = snapshot.auditEvents;
    nextLeaseSeq = snapshot.nextLeaseSeq;
    nextTokenByResource = snapshot.nextTokenByResource;
  }

  const db = {
    async query(sql, params = []) {
      sqlTrace.push(sql.replace(/\s+/g, " ").trim());
      return { rowCount: 0, rows: [] };
    },
    async withTransaction(fn) {
      const snap = cloneState();
      try {
        const tx = {
          async query(sql, params = []) {
            sqlTrace.push(sql.replace(/\s+/g, " ").trim());
            return { rowCount: 0, rows: [] };
          }
        };
        const result = await fn(tx);
        return result;
      } catch (error) {
        restoreState(snap);
        throw error;
      }
    },
    async withReadOnlySnapshotTransaction(fn) {
      return fn({
        async query(sql) {
          sqlTrace.push(sql.replace(/\s+/g, " ").trim());
          return { rowCount: 0, rows: [] };
        }
      });
    },
    async close() {}
  };

  const repos = {
    projects: {
      async getFeatureById(id) {
        const f = featureMap.get(id);
        return f ? { ...f } : undefined;
      }
    },
    specRevisions: {
      async getSpecRevisionById(id) {
        return revisionMap.get(id);
      },
      async listSpecDecisionsByRevision(revId) {
        return approvalMap.get(revId) ?? [];
      },
      async getApprovedSpecRevision(revId) {
        return (approvalMap.get(revId) ?? []).find((a) => a.decision === "approved");
      }
    },
    telemetryLeases: {
      async acquireLease(input) {
        if (injectNextAcquireConflict !== null) {
          const err = injectNextAcquireConflict;
          injectNextAcquireConflict = null;
          throw err;
        }
        if (
          injectNextSwapConflictForSlot !== null &&
          input.slotId === injectNextSwapConflictForSlot
        ) {
          injectNextSwapConflictForSlot = null;
          throw new RepositoryError(
            "DB_LEASE_CONFLICT",
            `Injected concurrent claim conflict on slot "${input.slotId}".`
          );
        }
        const existingHolding = leases.find(
          (l) =>
            l.projectId === input.projectId &&
            l.resourceType === input.resourceType &&
            l.resourceKey === input.resourceKey &&
            (l.status === "active" || l.status === "recovery_blocked")
        );
        if (existingHolding !== undefined) {
          throw new RepositoryError(
            "DB_LEASE_CONFLICT",
            `Resource "${input.resourceKey}" (${input.resourceType}) already held.`
          );
        }
        const tokenKey = `${input.projectId}:${input.resourceType}:${input.slotId}`;
        const fencingToken = (nextTokenByResource.get(tokenKey) ?? 0) + 1;
        nextTokenByResource.set(tokenKey, fencingToken);

        const now = Date.now();
        const lease = {
          id: `lease-${String(nextLeaseSeq++).padStart(4, "0")}`,
          projectId: input.projectId,
          resourceType: input.resourceType,
          resourceKey: input.resourceKey,
          slotId: input.slotId,
          holderId: input.holderId,
          fencingToken,
          taskId: input.taskId ?? null,
          attemptId: input.attemptId ?? null,
          ownerPid: input.ownerPid ?? null,
          ownerHostname: input.ownerHostname ?? null,
          status: "active",
          acquiredAt: new Date(now).toISOString(),
          heartbeatAt: new Date(now).toISOString(),
          expiresAt: new Date(now + input.ttlMs).toISOString(),
          releasedAt: null,
          recoveredBy: null,
          recoveryReason: null,
          recoveredAt: null
        };
        leases.push(lease);
        acquiredResourceKeysOrder.push(`${lease.resourceType}:${lease.resourceKey}`);
        recordPeaks(leases);
        sqlTrace.push(`INSERT INTO resource_leases (${lease.resourceType}, ${lease.resourceKey})`);
        return { ...lease };
      },
      async verifyActiveLease(input) {
        sqlTrace.push(`SELECT * FROM resource_leases WHERE id = $1 FOR SHARE`);
        const found = leases.find((l) => l.id === input.leaseId);
        if (found === undefined) return undefined;
        if (found.status !== "active") return undefined;
        if (Date.parse(found.expiresAt) <= Date.now()) return undefined;
        if (found.holderId !== input.holderId || found.fencingToken !== input.fencingToken) {
          return undefined;
        }
        if (input.projectId !== undefined && found.projectId !== input.projectId) return undefined;
        if (input.resourceType !== undefined && found.resourceType !== input.resourceType) return undefined;
        if (input.resourceKey !== undefined && found.resourceKey !== input.resourceKey) return undefined;
        if (input.slotId !== undefined && found.slotId !== input.slotId) return undefined;
        if (input.taskId !== undefined && input.taskId !== null && found.taskId !== input.taskId) return undefined;
        if (input.attemptId !== undefined && input.attemptId !== null && found.attemptId !== input.attemptId) {
          return undefined;
        }
        return { ...found };
      },
      async getLeaseById(leaseId) {
        const found = leases.find((l) => l.id === leaseId);
        return found ? { ...found } : undefined;
      },
      async releaseLease(leaseId, holderId, _tx, expectedFencingToken) {
        const found = leases.find(
          (l) =>
            l.id === leaseId &&
            l.holderId === holderId &&
            l.status === "active" &&
            (expectedFencingToken === undefined || l.fencingToken === expectedFencingToken)
        );
        if (found === undefined) {
          throw new RepositoryError("DB_NOT_FOUND", `Active lease "${leaseId}" not found.`);
        }
        found.status = "released";
        found.releasedAt = new Date().toISOString();
        return { ...found };
      },
      async markLeaseRecoveryBlocked(leaseId, holderId, expectedFencingToken, reason) {
        const found = leases.find(
          (l) =>
            l.id === leaseId &&
            l.holderId === holderId &&
            l.fencingToken === expectedFencingToken &&
            l.status === "active"
        );
        if (found === undefined) return undefined;
        found.status = "recovery_blocked";
        found.recoveryReason = reason;
        return { ...found };
      },
      async blockExpiredLeasesForRecovery(projectId, reason) {
        const now = Date.now();
        const blocked = [];
        for (const l of leases) {
          if (l.projectId === projectId && l.status === "active" && Date.parse(l.expiresAt) <= now) {
            l.status = "recovery_blocked";
            l.recoveryReason = reason;
            blocked.push({ ...l });
          }
        }
        return blocked;
      },
      async completeLeaseRecovery(input) {
        const found = leases.find(
          (l) =>
            l.id === input.leaseId &&
            l.fencingToken === input.expectedFencingToken &&
            l.status === "recovery_blocked"
        );
        if (found === undefined) {
          throw new RepositoryError("DB_NOT_FOUND", `Recovery-blocked lease "${input.leaseId}" not found.`);
        }
        found.status = "expired";
        found.recoveredBy = input.recoveredBy;
        found.recoveryReason = input.recoveryReason;
        found.recoveredAt = new Date().toISOString();
        return { ...found };
      },
      async listHoldingLeases(projectId, resourceType) {
        return leases
          .filter(
            (l) =>
              l.projectId === projectId &&
              (l.status === "active" || l.status === "recovery_blocked") &&
              (resourceType === undefined || l.resourceType === resourceType)
          )
          .map((l) => ({ ...l }));
      },
      async listAllHoldingLeases(resourceType) {
        return leases
          .filter(
            (l) =>
              (l.status === "active" || l.status === "recovery_blocked") &&
              (resourceType === undefined || l.resourceType === resourceType)
          )
          .map((l) => ({ ...l }));
      },
      async appendAuditEvent(input) {
        sqlTrace.push(`INSERT INTO audit_events (${input.eventType})`);
        const evt = {
          id: `audit-${auditEvents.length + 1}`,
          projectId: input.projectId,
          featureRecordId: input.featureRecordId ?? null,
          specRevisionId: input.specRevisionId ?? null,
          taskId: input.taskId ?? null,
          attemptId: input.attemptId ?? null,
          reviewActionId: input.reviewActionId ?? null,
          eventType: input.eventType,
          actor: input.actor,
          payload: input.payload ?? {},
          createdAt: new Date().toISOString()
        };
        auditEvents.push(evt);
        return evt;
      }
    }
  };

  return {
    db,
    repos,
    sqlTrace,
    acquiredResourceKeysOrder,
    peakHoldingByType,
    getLeases: () => leases.map((l) => ({ ...l })),
    getAuditEvents: () => auditEvents.map((e) => ({ ...e })),
    expireLease(leaseId) {
      const found = leases.find((l) => l.id === leaseId);
      if (found) {
        found.expiresAt = new Date(Date.now() - 10_000).toISOString();
      }
    },
    seedLease(record) {
      leases.push({ ...record });
      recordPeaks(leases);
    },
    setNextAcquireConflict(err) {
      injectNextAcquireConflict = err;
    },
    setNextSwapConflictForSlot(slotId) {
      injectNextSwapConflictForSlot = slotId;
    }
  };
}

function makeTasksDocument(taskKeys) {
  return {
    schema_version: "1.0",
    feature_id: "interactive-market-stall",
    spec_revision: "rev-0001",
    tasks: taskKeys.map((taskKey, idx) => ({
      id: taskKey,
      title: `Task ${taskKey}`,
      kind: "code_scene",
      complexity: "core_complex",
      handler: "codex",
      depends_on: idx === 1 ? [taskKeys[0]] : [],
      scope: [`Assets/Scripts/${taskKey}.cs`],
      acceptance: [`${taskKey} compiles cleanly`],
      max_tokens: 4000,
      max_turns: 4,
      compile_retries: 1,
      priority: idx + 1,
      milestone: idx === taskKeys.length - 1,
      end_of_feature: idx === taskKeys.length - 1,
      requires_human_review: true
    }))
  };
}

function makeTaskRecord({
  id,
  taskKey,
  currentState = "Created",
  staticCheckStatus = null,
  latestCommitSha = null,
  priority = 1,
  isMilestone = false,
  isEndOfFeature = false
}) {
  return {
    id,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_A_ID,
    specRevisionId: REV1_ID,
    taskKey,
    title: `Task ${taskKey}`,
    kind: "code_scene",
    complexity: "core_complex",
    handler: "codex",
    scope: [`Assets/Scripts/${taskKey}.cs`],
    acceptance: ["Compiles"],
    outputs: null,
    maxTokens: 4000,
    maxTurns: 4,
    compileRetries: 1,
    priority,
    isMilestone,
    isEndOfFeature,
    requiresHumanReview: true,
    currentState,
    staticCheckStatus,
    latestCommitSha,
    createdAt: "2026-11-23T10:00:00.000Z",
    updatedAt: "2026-11-23T10:00:00.000Z"
  };
}

// ============================================================================
// GROUP A: TRANSACTIONAL DAG SAFETY
// ============================================================================

test("P4-T03 (A1): markTaskReady locks direct upstreams + target in ascending ORDER BY id ASC and rejects stale dependency state inside mutation tx", async () => {
  const sqlTrace = [];
  const tasksMap = new Map([
    [
      TASK1_ID,
      makeTaskRecord({
        id: TASK1_ID,
        taskKey: "T01",
        currentState: "Completed",
        staticCheckStatus: "pass",
        latestCommitSha: COMMIT_C1,
        priority: 1
      })
    ],
    [
      TASK2_ID,
      makeTaskRecord({
        id: TASK2_ID,
        taskKey: "T02",
        currentState: "Created",
        priority: 2
      })
    ],
    [
      TASK3_ID,
      makeTaskRecord({
        id: TASK3_ID,
        taskKey: "T03",
        currentState: "Completed",
        staticCheckStatus: "pass",
        latestCommitSha: COMMIT_C1,
        priority: 1
      })
    ]
  ]);
  // TASK2 depends on BOTH TASK1 (< TASK2) and TASK3 (> TASK2) to test strict ascending ID locking!
  const deps = [
    { specRevisionId: REV1_ID, taskId: TASK2_ID, dependsOnTaskId: TASK1_ID, createdAt: "2026-11-23T10:00:00.000Z" },
    { specRevisionId: REV1_ID, taskId: TASK2_ID, dependsOnTaskId: TASK3_ID, createdAt: "2026-11-23T10:00:00.000Z" }
  ];
  let createdRuns = 0;
  let activeSpecRevisionId = REV1_ID;
  const reviewGateMode = "per_task";

  const mockDb = {
    async query(sql) {
      sqlTrace.push(sql.replace(/\s+/g, " ").trim());
      return { rowCount: 0, rows: [] };
    },
    async withTransaction(fn) {
      return fn({
        async query(sql, params = []) {
          const s = sql.replace(/\s+/g, " ").trim();
          sqlTrace.push(s);
          if (s.includes("FROM task_dependencies")) {
            const matching = deps
              .filter((d) => d.specRevisionId === params[0] && d.taskId === params[1])
              .map((d) => ({ depends_on_task_id: d.dependsOnTaskId }));
            return { rowCount: matching.length, rows: matching };
          }
          if (s.startsWith("UPDATE tasks SET current_state = 'Ready'")) {
            const t = tasksMap.get(params[0]);
            if (t) t.currentState = "Ready";
            return { rowCount: 1, rows: [] };
          }
          return { rowCount: 0, rows: [] };
        }
      });
    },
    async close() {}
  };

  const mockRepos = {
    projects: {
      async getFeatureById() {
        return {
          id: FEATURE_A_ID,
          projectId: PROJECT_ID,
          featureId: "interactive-market-stall",
          title: "Interactive Market Stall",
          reviewGateMode,
          gitBranch: "feat/interactive-market-stall",
          status: "spec_approved",
          activeSpecRevisionId,
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z"
        };
      }
    },
    specRevisions: {
      async getSpecRevisionById() {
        return {
          id: REV1_ID,
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_A_ID,
          specRevision: "rev-0001",
          snapshotHash: SNAP_HASH,
          tasksDocument: makeTasksDocument(["T01", "T02", "T03"])
        };
      },
      async listSpecDecisionsByRevision() {
        return [
          {
            id: "appr-1",
            projectId: PROJECT_ID,
            featureRecordId: FEATURE_A_ID,
            specRevisionId: REV1_ID,
            specRevision: "rev-0001",
            snapshotHash: SNAP_HASH,
            decision: "approved",
            actor: "human-owner",
            note: null,
            idempotencyKey: "k1",
            decidedAt: "2026-11-23T10:00:00.000Z"
          }
        ];
      }
    },
    tasks: {
      async getTaskById(id) {
        const t = tasksMap.get(id);
        return t ? { ...t } : undefined;
      },
      async listTasksBySpecRevision() {
        return [...tasksMap.values()].map((t) => ({ ...t }));
      },
      async listDependenciesBySpecRevision() {
        return deps;
      },
      async createTaskRun(input, tx) {
        createdRuns += 1;
        assert.equal(input.taskAlreadyLockedInTx, true, "markTaskReady must pass taskAlreadyLockedInTx=true");
        await tx.query("INSERT INTO task_runs (id) VALUES ($1)", ["run-1"]);
        return { id: "run-1", ...input, runNumber: 1, status: "ready", createdAt: "2026-11-23T10:00:00.000Z", updatedAt: "2026-11-23T10:00:00.000Z" };
      },
      async createTaskAttempt(input, tx) {
        assert.equal(input.taskAlreadyLockedInTx, true, "markTaskReady must pass taskAlreadyLockedInTx=true");
        await tx.query("INSERT INTO task_attempts (id) VALUES ($1)", ["att-1"]);
        return { id: "att-1", ...input, attemptNumber: 1, createdAt: "2026-11-23T10:00:00.000Z", updatedAt: "2026-11-23T10:00:00.000Z" };
      }
    },
    telemetryLeases: {
      async appendAuditEvent(input, tx) {
        await tx.query("INSERT INTO audit_events (event_type) VALUES ($1)", [input.eventType]);
        return { id: "aud-1", ...input, createdAt: "2026-11-23T10:00:00.000Z" };
      }
    }
  };

  const engine = new WorkflowEngine(mockDb, mockRepos);

  // 1. Stale dependency check: upstream TASK3 is still in Human Review under per_task -> MUST fail closed!
  tasksMap.get(TASK3_ID).currentState = "Human Review";
  await assert.rejects(
    () =>
      engine.markTaskReady({
        taskId: TASK2_ID,
        expectedSpecRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP_HASH,
        actor: "scheduler",
        runIdempotencyKey: "r1",
        attemptIdempotencyKey: "a1"
      }),
    (err) =>
      err instanceof WorkflowError &&
      err.code === "WF_DEPENDENCY_NOT_READY" &&
      err.details.blockingTaskIds?.includes(TASK3_ID)
  );
  assert.equal(createdRuns, 0, "Zero task_runs created when upstream dependency is unmet");
  assert.equal(tasksMap.get(TASK2_ID).currentState, "Created");

  // 2. Satisfy TASK3 -> markTaskReady succeeds in strict T2 -> T3 -> T4a -> T4b -> T5(before < target < after) -> T6 -> T9!
  tasksMap.get(TASK3_ID).currentState = "Completed";
  sqlTrace.length = 0;
  const promoted = await engine.markTaskReady({
    taskId: TASK2_ID,
    expectedSpecRevisionId: REV1_ID,
    expectedSpecRevision: "rev-0001",
    expectedSnapshotHash: SNAP_HASH,
    actor: "scheduler",
    runIdempotencyKey: "r1",
    attemptIdempotencyKey: "a1",
    tier4bLockHook: async () => {
      sqlTrace.push("-- T4B_HOOK");
    }
  });
  assert.equal(promoted.task.currentState, "Ready");
  const tiers = assertStrictlyNonDecreasingTiers(sqlTrace, "markTaskReady-with-upstreams");
  assert.equal(tiers[0], CANONICAL_LOCK_TIERS.T2_FEATURES);
  assert.ok(tiers.includes(CANONICAL_LOCK_TIERS.T4B_SPEC_REVISION_SOURCE_BASELINES));
  assert.equal(tiers[tiers.length - 1], CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS);

  const taskLockQueries = sqlTrace.filter((s) => /^SELECT id FROM tasks\b.*FOR (UPDATE|SHARE)/i.test(s));
  assert.equal(taskLockQueries.length, 3, "Expected upstreamsBefore(S) -> target(U) -> upstreamsAfter(S)");
  assert.match(taskLockQueries[0], /FOR SHARE/);
  assert.match(taskLockQueries[1], /FOR UPDATE/);
  assert.match(taskLockQueries[2], /FOR SHARE/);

  // 3. Superseded active spec revision fails closed (F03).
  tasksMap.get(TASK2_ID).currentState = "Created";
  activeSpecRevisionId = REV2_ID;
  await assert.rejects(
    () =>
      engine.markTaskReady({
        taskId: TASK2_ID,
        expectedSpecRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP_HASH,
        actor: "scheduler",
        runIdempotencyKey: "r2",
        attemptIdempotencyKey: "a2"
      }),
    (err) => err instanceof WorkflowError && err.code === "WF_SPEC_REVISION_SUPERSEDED"
  );
});

test("P4-T03 (A2): scheduleNextTask locks ALL revision tasks ORDER BY id ASC, revalidates dependencies & active revision in tx, and prevents duplicate claims", async () => {
  const runtime = createMockLeaseRuntime({
    features: [
      {
        id: FEATURE_A_ID,
        projectId: PROJECT_ID,
        featureId: "interactive-market-stall",
        title: "Interactive Market Stall",
        reviewGateMode: "per_task",
        gitBranch: "feat/interactive-market-stall",
        status: "spec_approved",
        activeSpecRevisionId: REV1_ID,
        createdAt: "2026-11-23T10:00:00.000Z",
        updatedAt: "2026-11-23T10:00:00.000Z"
      }
    ],
    specRevisions: [
      {
        id: REV1_ID,
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_A_ID,
        specRevision: "rev-0001",
        snapshotHash: SNAP_HASH,
        tasksDocument: makeTasksDocument(["T01", "T02"])
      }
    ],
    approvals: [
      {
        id: "appr-1",
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_A_ID,
        specRevisionId: REV1_ID,
        specRevision: "rev-0001",
        snapshotHash: SNAP_HASH,
        decision: "approved",
        actor: "human-owner",
        note: null,
        idempotencyKey: "k1",
        decidedAt: "2026-11-23T10:00:00.000Z"
      }
    ]
  });

  const task1 = makeTaskRecord({
    id: TASK1_ID,
    taskKey: "T01",
    currentState: "Completed",
    staticCheckStatus: "pass",
    latestCommitSha: COMMIT_C1,
    priority: 1
  });
  const task2 = makeTaskRecord({
    id: TASK2_ID,
    taskKey: "T02",
    currentState: "Ready",
    priority: 2,
    isMilestone: true,
    isEndOfFeature: true
  });
  const deps = [
    { specRevisionId: REV1_ID, taskId: TASK2_ID, dependsOnTaskId: TASK1_ID, createdAt: "2026-11-23T10:00:00.000Z" }
  ];
  let mutateUpstreamBeforeInTxRead = false;
  let inTxListCount = 0;

  runtime.repos.tasks = {
    async getTaskById(id) {
      return id === TASK1_ID ? { ...task1 } : id === TASK2_ID ? { ...task2 } : undefined;
    },
    async listTasksBySpecRevision(_revId, executor) {
      if (executor !== undefined && mutateUpstreamBeforeInTxRead) {
        inTxListCount += 1;
        // Upstream silently reverted to Failed before in-tx lock read!
        return [{ ...task1, currentState: "Failed" }, { ...task2 }];
      }
      return [{ ...task1 }, { ...task2 }];
    },
    async listDependenciesBySpecRevision() {
      return deps;
    },
    async getLatestAttemptForTask(taskId) {
      return {
        id: `att-${taskId}`,
        taskRunId: `run-${taskId}`,
        taskId,
        specRevisionId: REV1_ID,
        attemptNumber: 1,
        attemptKind: "initial",
        state: "Ready",
        idempotencyKey: `ik-${taskId}`,
        humanFeedback: null,
        sourceReviewActionId: null,
        errorSlice: null,
        beforeTaskRef: null,
        commitSha: null,
        startedAt: null,
        finishedAt: null,
        createdAt: "2026-11-23T10:00:00.000Z",
        updatedAt: "2026-11-23T10:00:00.000Z"
      };
    }
  };

  const workflow = new WorkflowEngine(runtime.db, runtime.repos);
  const scheduler = new DagScheduler(runtime.db, runtime.repos, workflow, {
    maxConcurrency: 2,
    globalMaxConcurrency: 2,
    slotIds: ["slot-1", "slot-2"]
  });

  // 1. Upstream dependency changes between pre-read and claim transaction -> MUST refuse claim!
  mutateUpstreamBeforeInTxRead = true;
  const staleRes = await scheduler.scheduleNextTask({
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_A_ID,
    specRevisionId: REV1_ID,
    expectedSpecRevision: "rev-0001",
    expectedSnapshotHash: SNAP_HASH,
    holderId: "sched-1",
    actor: "scheduler"
  });
  assert.notEqual(staleRes.status, "claimed", "Stale pre-tx dependency state must never authorize claim");
  assert.equal(inTxListCount, 1);
  assert.equal(runtime.getLeases().length, 0);

  // 2. Valid claim with acquireFeatureBranchLease=true -> strict T1 -> T2..T4b -> T5(ALL rev tasks ORDER BY id ASC) -> T6 -> T7 -> T9!
  mutateUpstreamBeforeInTxRead = false;
  runtime.sqlTrace.length = 0;
  const claim1 = await scheduler.scheduleNextTask({
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_A_ID,
    specRevisionId: REV1_ID,
    expectedSpecRevision: "rev-0001",
    expectedSnapshotHash: SNAP_HASH,
    holderId: "sched-1",
    actor: "scheduler",
    preferredSlotId: "slot-2",
    acquireFeatureBranchLease: true,
    tier4bLockHook: async () => {
      runtime.sqlTrace.push("-- T4B_HOOK");
    }
  });
  assert.equal(claim1.status, "claimed");
  assert.equal(claim1.slot.slotId, "slot-2", "preferredSlotId sticky affinity honored");
  assert.ok(claim1.slot.branchLease !== undefined, "feature_branch lease acquired atomically");
  const allRevLockQuery = runtime.sqlTrace.find((s) =>
    /SELECT id FROM tasks WHERE spec_revision_id = \$1 ORDER BY id ASC FOR SHARE/i.test(s)
  );
  assert.ok(allRevLockQuery, "scheduleNextTask MUST lock all revision tasks in ORDER BY id ASC FOR SHARE");
  // Inspect only claim tx trace (from first pg_advisory_xact_lock onwards)
  const claimTxStart = runtime.sqlTrace.findIndex((s) => /pg_advisory_xact_lock/i.test(s));
  assert.ok(claimTxStart >= 0);
  const claimTiers = assertStrictlyNonDecreasingTiers(
    runtime.sqlTrace.slice(claimTxStart),
    "scheduleNextTask-claim-tx"
  );
  assert.equal(claimTiers[0], CANONICAL_LOCK_TIERS.T1_GLOBAL_CONCURRENCY_ADVISORY);
  assert.equal(claimTiers[claimTiers.length - 1], CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS);

  // 3. Second concurrent scheduler poll cannot duplicate-claim the same Ready task!
  const claim2 = await scheduler.scheduleNextTask({
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_A_ID,
    specRevisionId: REV1_ID,
    expectedSpecRevision: "rev-0001",
    expectedSnapshotHash: SNAP_HASH,
    holderId: "sched-2",
    actor: "scheduler",
    acquireFeatureBranchLease: true
  });
  assert.notEqual(claim2.status, "claimed", "Second concurrent poll must never double-claim task");
});

test("P4-T03 (A3): P4-DEC-004 Option A per_task blocks DAG-independent task on unapproved same-feature commit while milestone_only allows non-milestone progression", async () => {
  const t1HumanReview = makeTaskRecord({
    id: TASK1_ID,
    taskKey: "T01",
    currentState: "Human Review",
    staticCheckStatus: "pass",
    latestCommitSha: COMMIT_C1,
    priority: 1,
    isMilestone: false
  });
  const t2IndependentReady = makeTaskRecord({
    id: TASK2_ID,
    taskKey: "T02",
    currentState: "Ready",
    priority: 2,
    isMilestone: false
  });

  // Pure helper assertions:
  const perTaskBlockers = findPerTaskUnapprovedExposureTasks(
    [t1HumanReview, t2IndependentReady],
    TASK2_ID,
    "per_task"
  );
  assert.equal(perTaskBlockers.length, 1);
  assert.equal(perTaskBlockers[0].taskKey, "T01");

  // Self-remediation exception: T01 reworking its OWN commit does not self-block!
  const selfBlockers = findPerTaskUnapprovedExposureTasks(
    [{ ...t1HumanReview, currentState: "Ready" }, t2IndependentReady],
    TASK1_ID,
    "per_task"
  );
  assert.equal(selfBlockers.length, 0, "Reworking task itself is not blocked by its own commit");

  // Under milestone_only, non-milestone T01 in Human Review does not block independent T02.
  const milestoneOnlyBlockers = findPerTaskUnapprovedExposureTasks(
    [t1HumanReview, t2IndependentReady],
    TASK2_ID,
    "milestone_only"
  );
  assert.equal(milestoneOnlyBlockers.length, 0);

  // Full DagScheduler test under per_task: T02 (depends_on: []) MUST remain idle/blocked!
  const makeEnv = (reviewGateMode) => {
    const runtime = createMockLeaseRuntime({
      features: [
        {
          id: FEATURE_A_ID,
          projectId: PROJECT_ID,
          featureId: "interactive-market-stall",
          title: "Interactive Market Stall",
          reviewGateMode,
          gitBranch: "feat/interactive-market-stall",
          status: "spec_approved",
          activeSpecRevisionId: REV1_ID,
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z"
        }
      ],
      specRevisions: [
        {
          id: REV1_ID,
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_A_ID,
          specRevision: "rev-0001",
          snapshotHash: SNAP_HASH,
          tasksDocument: {
            schema_version: "1.0",
            feature_id: "interactive-market-stall",
            spec_revision: "rev-0001",
            tasks: [
              {
                id: "T01",
                title: "Task T01",
                kind: "code_scene",
                complexity: "core_complex",
                handler: "codex",
                depends_on: [],
                scope: ["Assets/Scripts/T01.cs"],
                acceptance: ["T01 compiles"],
                max_tokens: 4000,
                max_turns: 4,
                compile_retries: 1,
                priority: 1,
                milestone: false,
                end_of_feature: false,
                requires_human_review: true
              },
              {
                id: "T02",
                title: "Task T02",
                kind: "code_scene",
                complexity: "core_complex",
                handler: "codex",
                depends_on: [],
                scope: ["Assets/Scripts/T02.cs"],
                acceptance: ["T02 compiles"],
                max_tokens: 4000,
                max_turns: 4,
                compile_retries: 1,
                priority: 2,
                milestone: false,
                end_of_feature: false,
                requires_human_review: true
              },
              {
                id: "T03",
                title: "Task T03 Milestone",
                kind: "code_scene",
                complexity: "core_complex",
                handler: "codex",
                depends_on: ["T01", "T02"],
                scope: ["Assets/Scripts/T03.cs"],
                acceptance: ["T03 compiles"],
                max_tokens: 4000,
                max_turns: 4,
                compile_retries: 1,
                priority: 3,
                milestone: true,
                end_of_feature: true,
                requires_human_review: true
              }
            ]
          }
        }
      ],
      approvals: [
        {
          id: "appr-1",
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_A_ID,
          specRevisionId: REV1_ID,
          specRevision: "rev-0001",
          snapshotHash: SNAP_HASH,
          decision: "approved",
          actor: "human-owner",
          note: null,
          idempotencyKey: "k1",
          decidedAt: "2026-11-23T10:00:00.000Z"
        }
      ]
    });
    runtime.repos.tasks = {
      async listTasksBySpecRevision() {
        return [
          { ...t1HumanReview },
          { ...t2IndependentReady },
          makeTaskRecord({
            id: TASK3_ID,
            taskKey: "T03",
            currentState: "Created",
            priority: 3,
            isMilestone: true,
            isEndOfFeature: true
          })
        ];
      },
      async listDependenciesBySpecRevision() {
        return [
          { specRevisionId: REV1_ID, taskId: TASK3_ID, dependsOnTaskId: TASK1_ID, createdAt: "2026-11-23T10:00:00.000Z" },
          { specRevisionId: REV1_ID, taskId: TASK3_ID, dependsOnTaskId: TASK2_ID, createdAt: "2026-11-23T10:00:00.000Z" }
        ];
      },
      async getLatestAttemptForTask(taskId) {
        return {
          id: `att-${taskId}`,
          taskRunId: `run-${taskId}`,
          taskId,
          specRevisionId: REV1_ID,
          attemptNumber: 1,
          attemptKind: "initial",
          state: "Ready",
          idempotencyKey: `ik-${taskId}`,
          humanFeedback: null,
          sourceReviewActionId: null,
          errorSlice: null,
          beforeTaskRef: null,
          commitSha: null,
          startedAt: null,
          finishedAt: null,
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z"
        };
      },
      async listReviewActionsBySpecRevision() {
        return [];
      }
    };
    const wf = new WorkflowEngine(runtime.db, runtime.repos);
    return new DagScheduler(runtime.db, runtime.repos, wf, { maxConcurrency: 1 });
  };

  const perTaskResult = await makeEnv("per_task").scheduleNextTask({
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_A_ID,
    specRevisionId: REV1_ID,
    expectedSpecRevision: "rev-0001",
    expectedSnapshotHash: SNAP_HASH,
    holderId: "sched-1",
    actor: "scheduler"
  });
  assert.equal(perTaskResult.status, "idle");
  assert.match(perTaskResult.reason, /per_task/);
  assert.match(perTaskResult.reason, /T01/);

  const milestoneResult = await makeEnv("milestone_only").scheduleNextTask({
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_A_ID,
    specRevisionId: REV1_ID,
    expectedSpecRevision: "rev-0001",
    expectedSnapshotHash: SNAP_HASH,
    holderId: "sched-1",
    actor: "scheduler"
  });
  assert.equal(milestoneResult.status, "claimed");
  assert.equal(milestoneResult.task.taskKey, "T02");
});

// ============================================================================
// GROUP B: LIVE WORKTREE AFFINITY & INSPECTOR
// ============================================================================

test("P4-T03 (B1): WorktreeCheckoutInspector parses live porcelain, resolves sticky affinity preserving Library/, and detects primary/unmanaged checkout conflicts", async () => {
  const sandbox = createIsolatedGitSandbox({ branches: ["feat/alpha", "feat/beta"] });
  try {
    const slot1 = join(sandbox.worktreesRoot, "slot-1");
    runGit(slot1, ["switch", "feat/alpha"]);

    const runtime = createMockLeaseRuntime();
    const inspector = new WorktreeCheckoutInspector(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, slotIds: ["slot-1", "slot-2"] },
      {
        repos: runtime.repos,
        git: new ChildProcessGitRunner(),
        unityDetector: IDLE_UNITY_DETECTOR,
        gitProcessDetector: IDLE_GIT_DETECTOR
      }
    );

    const cluster = await inspector.inspectCluster(PROJECT_ID);
    assert.equal(cluster.primaryCheckout?.currentBranch, "main");
    assert.equal(cluster.slots.length, 2);
    assert.equal(cluster.slots[0].slotId, "slot-1");
    assert.equal(cluster.slots[0].currentBranch, "feat/alpha");
    assert.equal(cluster.slots[0].isSafeIdle, true);
    assert.equal(cluster.slots[1].slotId, "slot-2");
    assert.equal(cluster.slots[1].detached, true);
    assert.equal(cluster.slots[1].isSafeIdle, true);

    const sticky = inspector.resolveStickyAffinity(cluster, "feat/alpha");
    assert.equal(sticky.status, "sticky_slot");
    assert.equal(sticky.slot.slotId, "slot-1");
    assert.equal(readFileSync(join(slot1, "Library", "cache-marker.txt"), "utf8"), "warm-slot-1\n");

    const unowned = inspector.resolveStickyAffinity(cluster, "feat/beta");
    assert.equal(unowned.status, "unowned");

    // Checkout feat/beta in primary repository -> primary_repo_conflict!
    runGit(sandbox.repoRoot, ["switch", "feat/beta"]);
    const clusterPrimary = await inspector.inspectCluster(PROJECT_ID);
    const primaryRes = inspector.resolveStickyAffinity(clusterPrimary, "feat/beta");
    assert.equal(primaryRes.status, "primary_repo_conflict");
    runGit(sandbox.repoRoot, ["switch", "main"]);

    // Add an unmanaged third worktree holding feat/beta -> ownership_conflict!
    const roguePath = join(sandbox.root, "rogue-wt");
    runGit(sandbox.repoRoot, ["worktree", "add", roguePath, "feat/beta"]);
    const clusterRogue = await inspector.inspectCluster(PROJECT_ID);
    assert.equal(clusterRogue.unmanagedWorktrees.length, 1);
    const rogueRes = inspector.resolveStickyAffinity(clusterRogue, "feat/beta");
    assert.equal(rogueRes.status, "ownership_conflict");
  } finally {
    sandbox.cleanup();
  }
});

test("P4-T03 (B2): WorktreeCheckoutInspector rejects dirty worktrees, active Unity, live Git processes, active leases, and recovery_blocked leases", async () => {
  const sandbox = createIsolatedGitSandbox({ branches: ["feat/alpha"] });
  try {
    const slot1 = join(sandbox.worktreesRoot, "slot-1");
    runGit(slot1, ["switch", "feat/alpha"]);

    const runtime = createMockLeaseRuntime();
    let unityActive = false;
    let gitActive = false;
    const inspector = new WorktreeCheckoutInspector(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, slotIds: ["slot-1"] },
      {
        repos: runtime.repos,
        git: new ChildProcessGitRunner(),
        unityDetector: {
          async findActiveUnityProcesses() {
            return {
              probeReliable: true,
              activeProcesses: unityActive ? [{ pid: 9999, name: "Unity.exe", commandLine: slot1 }] : []
            };
          }
        },
        gitProcessDetector: {
          async findActiveGitProcesses() {
            return {
              probeReliable: true,
              activeProcesses: gitActive ? [{ pid: 8888, name: "git.exe", commandLine: slot1 }] : []
            };
          }
        }
      }
    );

    // 1. Dirty worktree -> unsafe_slot
    writeFileSync(join(slot1, "Assets", "Scripts", "Dirty.cs"), "// dirty\n", "utf8");
    let res = inspector.resolveStickyAffinity(await inspector.inspectCluster(PROJECT_ID), "feat/alpha");
    assert.equal(res.status, "unsafe_slot");
    rmSync(join(slot1, "Assets", "Scripts", "Dirty.cs"));

    // 2. Active Unity -> unsafe_slot
    unityActive = true;
    res = inspector.resolveStickyAffinity(await inspector.inspectCluster(PROJECT_ID), "feat/alpha");
    assert.equal(res.status, "unsafe_slot");
    unityActive = false;

    // 3. Live Git process -> unsafe_slot
    gitActive = true;
    res = inspector.resolveStickyAffinity(await inspector.inspectCluster(PROJECT_ID), "feat/alpha");
    assert.equal(res.status, "unsafe_slot");
    gitActive = false;

    // 4. Active slot lease -> slots_busy
    runtime.seedLease({
      id: "l-active",
      projectId: PROJECT_ID,
      resourceType: "unity_editor",
      resourceKey: `${PROJECT_ID}:slot-1`,
      slotId: "slot-1",
      holderId: "other",
      fencingToken: 1,
      taskId: TASK1_ID,
      attemptId: "att-1",
      ownerPid: 1234,
      ownerHostname: "host",
      status: "active",
      acquiredAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      releasedAt: null,
      recoveredBy: null,
      recoveryReason: null,
      recoveredAt: null
    });
    res = inspector.resolveStickyAffinity(await inspector.inspectCluster(PROJECT_ID), "feat/alpha");
    assert.equal(res.status, "slots_busy");

    // 5. recovery_blocked lease -> blocked_for_recovery
    runtime.expireLease("l-active");
    await runtime.repos.telemetryLeases.blockExpiredLeasesForRecovery(PROJECT_ID, "expired");
    res = inspector.resolveStickyAffinity(await inspector.inspectCluster(PROJECT_ID), "feat/alpha");
    assert.equal(res.status, "blocked_for_recovery");
  } finally {
    sandbox.cleanup();
  }
});

// ============================================================================
// GROUP C: CONCURRENCY-AWARE HANDOFF (ALL 15 SCENARIOS, LIMITS 1 & 2)
// ============================================================================

test("P4-T03 (C1): Rules 1, 2, 3 & 4A at globalMaxConcurrency = 1 and 2 (primary block, sticky affinity, detached slot, continuous L_branch transfer with peak=1)", async () => {
  const sandbox = createIsolatedGitSandbox({ branches: ["feat/alpha", "feat/beta"] });
  try {
    const slot1 = join(sandbox.worktreesRoot, "slot-1");
    const slot2 = join(sandbox.worktreesRoot, "slot-2");

    // Rule 1: Primary repo checkout blocked at BOTH limit=1 and limit=2 (primary checkout untouched).
    runGit(sandbox.repoRoot, ["switch", "feat/alpha"]);
    for (const limit of [1, 2]) {
      const rt = createMockLeaseRuntime();
      const coord = new FeatureBranchHandoffCoordinator(
        {
          repoRoot: sandbox.repoRoot,
          worktreesRoot: sandbox.worktreesRoot,
          slotIds: ["slot-1", "slot-2"],
          globalMaxConcurrency: limit
        },
        {
          db: rt.db,
          repos: rt.repos,
          git: new ChildProcessGitRunner(),
          unityDetector: IDLE_UNITY_DETECTOR,
          gitProcessDetector: IDLE_GIT_DETECTOR
        }
      );
      await assert.rejects(
        () =>
          coord.acquireFeatureBranchOnSlot({
            projectId: PROJECT_ID,
            featureRecordId: FEATURE_A_ID,
            featureBranch: "feat/alpha",
            holderId: "h1",
            actor: "scheduler"
          }),
        (err) => err instanceof WorktreeError && err.code === "WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO"
      );
      assert.equal(runGit(sandbox.repoRoot, ["branch", "--show-current"]), "feat/alpha");
      assert.equal(rt.getLeases().length, 0);
    }
    runGit(sandbox.repoRoot, ["switch", "main"]);

    // Rule 3: Unowned feat/alpha -> free detached slot-1 at limit=1
    const rt = createMockLeaseRuntime();
    const coord1 = new FeatureBranchHandoffCoordinator(
      {
        repoRoot: sandbox.repoRoot,
        worktreesRoot: sandbox.worktreesRoot,
        slotIds: ["slot-1", "slot-2"],
        globalMaxConcurrency: 1
      },
      {
        db: rt.db,
        repos: rt.repos,
        git: new ChildProcessGitRunner(),
        unityDetector: IDLE_UNITY_DETECTOR,
        gitProcessDetector: IDLE_GIT_DETECTOR
      }
    );
    const rule3 = await coord1.acquireFeatureBranchOnSlot({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_A_ID,
      featureBranch: "feat/alpha",
      holderId: "h-rule3",
      actor: "scheduler"
    });
    assert.equal(rule3.status, "acquired");
    assert.equal(rule3.rule, "rule_3_unowned_to_detached");
    assert.equal(rule3.slotId, "slot-1");
    assert.equal(rule3.libraryPreserved, true);
    assert.equal(runGit(slot1, ["branch", "--show-current"]), "feat/alpha");
    await coord1.leaseManager.releaseResourceLease(rule3.slotLeaseToken, "scheduler");
    await coord1.leaseManager.releaseResourceLease(rule3.branchLeaseToken, "scheduler");

    // Rule 2: Sticky affinity reuses slot-1 (1/1 slot, 1/1 branch, warm Library/ preserved)
    const rule2 = await coord1.acquireFeatureBranchOnSlot({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_A_ID,
      featureBranch: "feat/alpha",
      holderId: "h-rule2",
      actor: "scheduler"
    });
    assert.equal(rule2.status, "acquired");
    assert.equal(rule2.rule, "rule_2_sticky_affinity");
    assert.equal(rule2.slotId, "slot-1");
    assert.equal(readFileSync(join(slot1, "Library", "cache-marker.txt"), "utf8"), "warm-slot-1\n");

    // Competing scheduler while slot-1 is active -> slots_busy
    const busy = await coord1.acquireFeatureBranchOnSlot({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_A_ID,
      featureBranch: "feat/alpha",
      holderId: "h-competing",
      actor: "scheduler"
    });
    assert.equal(busy.status, "slots_busy");
    await coord1.leaseManager.releaseResourceLease(rule2.slotLeaseToken, "scheduler");
    await coord1.leaseManager.releaseResourceLease(rule2.branchLeaseToken, "scheduler");

    // Rule 4A: Detached transfer slot-1 -> detached slot-2 at globalMaxConcurrency = 1!
    // Must preserve continuous L_branch ownership (peak=1 branch, peak=1 slot) and block competing claims mid-handoff!
    let branchLeaseIdBeforeSwap = null;
    let competingStatusDuringHandoff = null;
    const rule4a = await coord1.acquireFeatureBranchOnSlot({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_A_ID,
      featureBranch: "feat/alpha",
      holderId: "h-rule4a",
      actor: "scheduler",
      preferredSlotId: "slot-2",
      hooks: {
        async afterDetachBeforeSwap({ heldLeases }) {
          const bLease = heldLeases.find((l) => l.resourceType === "feature_branch");
          assert.ok(bLease, "L_branch MUST remain continuously held after detach and before Tx 2 swap");
          branchLeaseIdBeforeSwap = bLease.leaseId;
          // Competing scheduler attempting to claim feat/alpha during handoff MUST get slots_busy!
          const competitor = await coord1.acquireFeatureBranchOnSlot({
            projectId: PROJECT_ID,
            featureRecordId: FEATURE_A_ID,
            featureBranch: "feat/alpha",
            holderId: "h-racer",
            actor: "scheduler"
          });
          competingStatusDuringHandoff = competitor.status;
        }
      }
    });
    assert.equal(rule4a.status, "acquired");
    assert.equal(rule4a.rule, "rule_4a_detached_transfer");
    assert.equal(rule4a.slotId, "slot-2");
    assert.equal(rule4a.detachedFromSlotId, "slot-1");
    assert.equal(
      rule4a.branchLease.id,
      branchLeaseIdBeforeSwap,
      "L_branch must be the EXACT same continuously active lease across detach and swap (zero ownership gap)"
    );
    assert.equal(competingStatusDuringHandoff, "slots_busy");
    assert.equal(rt.peakHoldingByType.get("feature_branch"), 1, "Peak feature_branch leases MUST stay 1 at limit=1");
    assert.equal(rt.peakHoldingByType.get("unity_editor"), 1, "Peak slot leases MUST stay 1 at limit=1");
    assert.equal(runGit(slot1, ["branch", "--show-current"]), "", "slot-1 must be detached");
    assert.equal(runGit(slot2, ["branch", "--show-current"]), "feat/alpha", "slot-2 must own feat/alpha");
  } finally {
    sandbox.cleanup();
  }
});

test("P4-T03 (C2): Rule 4B sequential unowned branch displacement at globalMaxConcurrency = 1 never overlaps two feature_branch leases", async () => {
  const sandbox = createIsolatedGitSandbox({ branches: ["feat/other", "feat/target"], createSlots: ["slot-1"] });
  try {
    const slot1 = join(sandbox.worktreesRoot, "slot-1");
    runGit(slot1, ["switch", "feat/other"]);

    const rt = createMockLeaseRuntime();
    const coord = new FeatureBranchHandoffCoordinator(
      {
        repoRoot: sandbox.repoRoot,
        worktreesRoot: sandbox.worktreesRoot,
        slotIds: ["slot-1"],
        globalMaxConcurrency: 1
      },
      {
        db: rt.db,
        repos: rt.repos,
        git: new ChildProcessGitRunner(),
        unityDetector: IDLE_UNITY_DETECTOR,
        gitProcessDetector: IDLE_GIT_DETECTOR
      }
    );

    let slotLeaseIdBeforeSwap = null;
    const res = await coord.acquireFeatureBranchOnSlot({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_A_ID,
      featureBranch: "feat/target",
      holderId: "h-rule4b",
      actor: "scheduler",
      hooks: {
        async afterDetachBeforeSwap({ heldLeases }) {
          const sLease = heldLeases.find((l) => l.resourceType === "unity_editor");
          slotLeaseIdBeforeSwap = sLease?.leaseId ?? null;
        }
      }
    });

    assert.equal(res.status, "acquired");
    assert.equal(res.rule, "rule_4b_sequential_unowned_displacement");
    assert.equal(res.slotId, "slot-1");
    assert.equal(res.displacedBranch, "feat/other");
    assert.equal(res.slotLease.id, slotLeaseIdBeforeSwap, "L_slot_k must stay continuously held");
    assert.equal(rt.peakHoldingByType.get("feature_branch"), 1, "NEVER hold 2 feature_branch leases at limit=1");
    assert.equal(rt.peakHoldingByType.get("unity_editor"), 1);
    assert.equal(runGit(slot1, ["branch", "--show-current"]), "feat/target");
  } finally {
    sandbox.cleanup();
  }
});

test("P4-T03 (C3): Rule 4C refused deterministically at globalMaxConcurrency = 1, permitted at limit = 2 in ORDER BY resource_key ASC, and 2-slot cross-feature parallelism", async () => {
  const sandbox = createIsolatedGitSandbox({ branches: ["feat/alpha", "feat/beta"] });
  try {
    const slot1 = join(sandbox.worktreesRoot, "slot-1");
    const slot2 = join(sandbox.worktreesRoot, "slot-2");
    runGit(slot1, ["switch", "feat/alpha"]);
    runGit(slot2, ["switch", "feat/beta"]);

    // 1. At globalMaxConcurrency = 1: Rule 4C MUST fail deterministically with SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT!
    const rt1 = createMockLeaseRuntime();
    const coord1 = new FeatureBranchHandoffCoordinator(
      {
        repoRoot: sandbox.repoRoot,
        worktreesRoot: sandbox.worktreesRoot,
        slotIds: ["slot-1", "slot-2"],
        globalMaxConcurrency: 1
      },
      {
        db: rt1.db,
        repos: rt1.repos,
        git: new ChildProcessGitRunner(),
        unityDetector: IDLE_UNITY_DETECTOR,
        gitProcessDetector: IDLE_GIT_DETECTOR
      }
    );
    await assert.rejects(
      () =>
        coord1.acquireFeatureBranchOnSlot({
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_A_ID,
          featureBranch: "feat/alpha",
          holderId: "h-4c-1",
          actor: "scheduler",
          preferredSlotId: "slot-2"
        }),
      (err) => err instanceof SchedulerError && err.code === "SCH_HANDOFF_BLOCKED_BY_CONCURRENCY_LIMIT"
    );
    assert.equal(rt1.getLeases().length, 0, "Zero leases acquired on Rule 4C refusal");
    assert.equal(runGit(slot1, ["branch", "--show-current"]), "feat/alpha");
    assert.equal(runGit(slot2, ["branch", "--show-current"]), "feat/beta");

    // 2. At globalMaxConcurrency = 2: Two independent features execute concurrently on slot-1 and slot-2 (2/2 each)!
    const rt2 = createMockLeaseRuntime();
    const coord2 = new FeatureBranchHandoffCoordinator(
      {
        repoRoot: sandbox.repoRoot,
        worktreesRoot: sandbox.worktreesRoot,
        slotIds: ["slot-1", "slot-2"],
        globalMaxConcurrency: 2
      },
      {
        db: rt2.db,
        repos: rt2.repos,
        git: new ChildProcessGitRunner(),
        unityDetector: IDLE_UNITY_DETECTOR,
        gitProcessDetector: IDLE_GIT_DETECTOR
      }
    );
    const parA = await coord2.acquireFeatureBranchOnSlot({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_A_ID,
      featureBranch: "feat/alpha",
      holderId: "h-par-a",
      actor: "scheduler"
    });
    const parB = await coord2.acquireFeatureBranchOnSlot({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_B_ID,
      featureBranch: "feat/beta",
      holderId: "h-par-b",
      actor: "scheduler"
    });
    assert.equal(parA.status, "acquired");
    assert.equal(parB.status, "acquired");
    assert.equal(parA.slotId, "slot-1");
    assert.equal(parB.slotId, "slot-2");
    assert.equal(rt2.peakHoldingByType.get("feature_branch"), 2);
    assert.equal(rt2.peakHoldingByType.get("unity_editor"), 2);
    await coord2.leaseManager.releaseResourceLease(parA.slotLeaseToken, "scheduler");
    await coord2.leaseManager.releaseResourceLease(parA.branchLeaseToken, "scheduler");
    await coord2.leaseManager.releaseResourceLease(parB.slotLeaseToken, "scheduler");
    await coord2.leaseManager.releaseResourceLease(parB.branchLeaseToken, "scheduler");

    // 3. At globalMaxConcurrency = 2: Rule 4C permitted with ORDER BY resource_key ASC!
    rt2.acquiredResourceKeysOrder.length = 0;
    const rule4c = await coord2.acquireFeatureBranchOnSlot({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_B_ID, // Use lexicographically larger key to verify sorting!
      featureBranch: "feat/alpha",
      holderId: "h-4c-2",
      actor: "scheduler",
      preferredSlotId: "slot-2",
      resolveBranchResourceKey: () => formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_A_ID)
    });
    assert.equal(rule4c.status, "acquired");
    assert.equal(rule4c.rule, "rule_4c_two_branch_displacement");
    assert.equal(rule4c.slotId, "slot-2");
    assert.equal(rule4c.detachedFromSlotId, "slot-1");
    assert.equal(rule4c.displacedBranch, "feat/beta");
    // Verify ORDER BY resource_key ASC for both feature_branch acquisitions!
    const branchAcquires = rt2.acquiredResourceKeysOrder.filter((k) => k.startsWith("feature_branch:"));
    assert.equal(branchAcquires.length, 2);
    assert.ok(branchAcquires[0] < branchAcquires[1], `Expected ORDER BY resource_key ASC, got ${branchAcquires.join(", ")}`);
    // Verify displaced branch & old slot leases were released cleanly, leaving only (slot-2, feat/alpha) active!
    const activeAfter = rt2.getLeases().filter((l) => l.status === "active");
    assert.equal(activeAfter.length, 2);
    assert.equal(runGit(slot1, ["branch", "--show-current"]), "");
    assert.equal(runGit(slot2, ["branch", "--show-current"]), "feat/alpha");
  } finally {
    sandbox.cleanup();
  }
});

test("P4-T03 (C4): Handoff failure paths (Tx 1 rollback, Tx 2 conflict clean release, mid-handoff lease expiry -> recovery_blocked, dirty/Unity/Git/switch failure)", async () => {
  const sandbox = createIsolatedGitSandbox({ branches: ["feat/alpha"] });
  try {
    const slot1 = join(sandbox.worktreesRoot, "slot-1");
    const slot2 = join(sandbox.worktreesRoot, "slot-2");
    runGit(slot1, ["switch", "feat/alpha"]);

    // 1. Tx 1 admission denial -> zero leaked leases!
    const rt1 = createMockLeaseRuntime();
    rt1.setNextAcquireConflict(new RepositoryError("DB_LEASE_CONFLICT", "branch conflict"));
    const coord1 = new FeatureBranchHandoffCoordinator(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, slotIds: ["slot-1", "slot-2"], globalMaxConcurrency: 1 },
      { db: rt1.db, repos: rt1.repos, git: new ChildProcessGitRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const denied = await coord1.acquireFeatureBranchOnSlot({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_A_ID,
      featureBranch: "feat/alpha",
      holderId: "h-deny",
      actor: "scheduler"
    });
    assert.equal(denied.status, "slots_busy");
    assert.equal(rt1.getLeases().length, 0, "Atomic Tx 1 rollback must leak zero leases");

    // 2. Tx 2 swap conflict (slot-2 claimed concurrently) -> Tx 2 rolls back, verified clean detached slot-1 releases L_slot_1 + L_branch cleanly, returns slots_busy!
    const rt2 = createMockLeaseRuntime();
    rt2.setNextSwapConflictForSlot("slot-2");
    const coord2 = new FeatureBranchHandoffCoordinator(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, slotIds: ["slot-1", "slot-2"], globalMaxConcurrency: 1 },
      { db: rt2.db, repos: rt2.repos, git: new ChildProcessGitRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const swapConflict = await coord2.acquireFeatureBranchOnSlot({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_A_ID,
      featureBranch: "feat/alpha",
      holderId: "h-swap-fail",
      actor: "scheduler",
      preferredSlotId: "slot-2"
    });
    assert.equal(swapConflict.status, "slots_busy");
    assert.equal(
      rt2.getLeases().filter((l) => l.status === "active" || l.status === "recovery_blocked").length,
      0,
      "After verified detach + Tx 2 slot conflict, L_slot_old & L_branch are released cleanly"
    );

    // 3. Mid-handoff lease expiry during detach -> uncertain leases MUST stay recovery_blocked (never released in finally!)
    runGit(slot1, ["switch", "feat/alpha"]);
    const rt3 = createMockLeaseRuntime();
    const coord3 = new FeatureBranchHandoffCoordinator(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, slotIds: ["slot-1", "slot-2"], globalMaxConcurrency: 1 },
      { db: rt3.db, repos: rt3.repos, git: new ChildProcessGitRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    await assert.rejects(
      () =>
        coord3.acquireFeatureBranchOnSlot({
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_A_ID,
          featureBranch: "feat/alpha",
          holderId: "h-expire",
          actor: "scheduler",
          preferredSlotId: "slot-2",
          hooks: {
            async afterDetachBeforeSwap({ heldLeases }) {
              // Expire L_branch mid-handoff before Tx 2 swap!
              const b = heldLeases.find((l) => l.resourceType === "feature_branch");
              rt3.expireLease(b.leaseId);
            }
          }
        }),
      (err) => err instanceof SchedulerError && (err.code === "SCH_STALE_LEASE_FENCING" || err.code === "SCH_LEASE_EXPIRED")
    );
    const blockedAfterExpiry = rt3.getLeases().filter((l) => l.status === "recovery_blocked");
    assert.ok(blockedAfterExpiry.length >= 1, "Uncertain active lease MUST transition to recovery_blocked on mid-handoff expiry");
    assert.equal(
      rt3.getLeases().filter((l) => l.status === "released").length,
      0,
      "MUST NEVER release uncertain leases in finally"
    );

    // 4. Dirty destination refuses Rule 4A without detaching source slot-1!
    runGit(slot1, ["switch", "feat/alpha"]);
    writeFileSync(join(slot2, "Assets", "Scripts", "DirtyDest.cs"), "// dirty\n", "utf8");
    const rt4 = createMockLeaseRuntime();
    const coord4 = new FeatureBranchHandoffCoordinator(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, slotIds: ["slot-1", "slot-2"], globalMaxConcurrency: 1 },
      { db: rt4.db, repos: rt4.repos, git: new ChildProcessGitRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    await assert.rejects(
      () =>
        coord4.acquireFeatureBranchOnSlot({
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_A_ID,
          featureBranch: "feat/alpha",
          holderId: "h-dirty-dest",
          actor: "scheduler",
          preferredSlotId: "slot-2"
        }),
      (err) => err instanceof WorktreeError && err.code === "WT_DIRTY_WORKING_TREE"
    );
    assert.equal(runGit(slot1, ["branch", "--show-current"]), "feat/alpha", "Source slot-1 must not be detached if destination is dirty");
    rmSync(join(slot2, "Assets", "Scripts", "DirtyDest.cs"));
  } finally {
    sandbox.cleanup();
  }
});

// ============================================================================
// GROUP D: PRE-EXECUTION FEATURE BRANCH BOOTSTRAP (ALL 12 SCENARIOS)
// ============================================================================

function makeBootstrapEnv(sandbox, { globalMaxConcurrency = 1, unityDetector = IDLE_UNITY_DETECTOR, gitProcessDetector = IDLE_GIT_DETECTOR } = {}) {
  const runtime = createMockLeaseRuntime({
    features: [
      {
        id: FEATURE_A_ID,
        projectId: PROJECT_ID,
        featureId: "market-stall",
        title: "Interactive Market Stall",
        reviewGateMode: "per_task",
        gitBranch: "feat/market-stall",
        status: "spec_approved",
        activeSpecRevisionId: REV1_ID,
        createdAt: "2026-11-23T10:00:00.000Z",
        updatedAt: "2026-11-23T10:00:00.000Z"
      }
    ],
    specRevisions: [
      {
        id: REV1_ID,
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_A_ID,
        specRevision: "rev-0001",
        snapshotHash: SNAP_HASH,
        tasksDocument: makeTasksDocument(["T01"])
      }
    ],
    approvals: [
      {
        id: "appr-1",
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_A_ID,
        specRevisionId: REV1_ID,
        specRevision: "rev-0001",
        snapshotHash: SNAP_HASH,
        decision: "approved",
        actor: "human-owner",
        note: null,
        idempotencyKey: "k1",
        decidedAt: "2026-11-23T10:00:00.000Z"
      }
    ]
  });

  const leaseManager = new ResourceLeaseManager(runtime.db, runtime.repos, {
    defaultGlobalMaxConcurrency: globalMaxConcurrency
  });
  const workflow = new WorkflowEngine(runtime.db, runtime.repos);
  const manager = new FixedWorktreeManager(
    {
      repoRoot: sandbox.repoRoot,
      worktreesRoot: sandbox.worktreesRoot,
      baseBranch: "main",
      slotId: "slot-1"
    },
    {
      db: runtime.db,
      repos: runtime.repos,
      workflow,
      leaseManager,
      leaseGuard: leaseManager,
      git: new ChildProcessGitRunner(),
      unityDetector,
      gitProcessDetector
    }
  );

  return { runtime, leaseManager, workflow, manager };
}

test("P4-T03 (D1): Bootstrap scenarios #1-#5, #7-#8 (fresh pure git branch, idempotent existing match, diverged refusal, primary conflict, secondary safety)", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    const { runtime, manager } = makeBootstrapEnv(sandbox);
    const baseInput = {
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_A_ID,
      featureId: "market-stall",
      specRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP_HASH,
      actor: "human-operator"
    };

    // Scenario #1: Fresh rev-0001 branch creation via pure `git branch` (zero worker/Unity, primary untouched!)
    const first = await manager.bootstrapFeatureBranchForBaseline(baseInput);
    assert.equal(first.created, true);
    assert.equal(first.matchedExisting, false);
    assert.equal(first.idempotentReplay, false);
    assert.equal(first.featureBranch, "feat/market-stall");
    assert.equal(first.originCommitSha, sandbox.mainCommitSha);
    assert.equal(first.originTreeSha, sandbox.mainTreeSha);
    assert.equal(first.baselineCommitSha, sandbox.mainCommitSha);
    assert.equal(first.baselineTreeSha, sandbox.mainTreeSha);
    assert.equal(first.baselineVerificationStatus, "UNVERIFIED_BASELINE");
    assert.equal(runGit(sandbox.repoRoot, ["branch", "--show-current"]), "main", "Primary repo checkout MUST stay on main");
    assert.equal(runGit(sandbox.repoRoot, ["rev-parse", "refs/heads/feat/market-stall"]), sandbox.mainCommitSha);
    // Verify temporary lease had nullable taskId/attemptId and was released cleanly after completion!
    const leases = runtime.getLeases();
    assert.equal(leases.length, 1);
    assert.equal(leases[0].resourceType, "feature_branch");
    assert.equal(leases[0].taskId, null);
    assert.equal(leases[0].attemptId, null);
    assert.equal(leases[0].status, "released");
    assert.ok(runtime.getAuditEvents().some((e) => e.eventType === "worktree.feature_branch_bootstrapped"));

    // Scenarios #2 & #7: Existing matching branch / idempotent retry
    const second = await manager.bootstrapFeatureBranchForBaseline(baseInput);
    assert.equal(second.created, false);
    assert.equal(second.matchedExisting, true);
    assert.equal(second.idempotentReplay, true);
    assert.equal(second.baselineCommitSha, first.baselineCommitSha);
    assert.equal(second.baselineTreeSha, first.baselineTreeSha);
    assert.equal(second.baselineVerificationStatus, "UNVERIFIED_BASELINE");

    // Scenario #8: Retry with conflicting expected origin SHA -> fails closed WT_BOOTSTRAP_BRANCH_DIVERGED
    await assert.rejects(
      () =>
        manager.bootstrapFeatureBranchForBaseline({
          ...baseInput,
          expectedOriginCommitSha: "f".repeat(40)
        }),
      (err) => err instanceof WorktreeError && err.code === "WT_BOOTSTRAP_BRANCH_DIVERGED"
    );

    // Scenario #4: Feature branch checked out in primary repo -> WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO
    runGit(sandbox.repoRoot, ["switch", "feat/market-stall"]);
    await assert.rejects(
      () => manager.bootstrapFeatureBranchForBaseline(baseInput),
      (err) => err instanceof WorktreeError && err.code === "WT_BRANCH_CHECKED_OUT_IN_PRIMARY_REPO"
    );
    assert.equal(runGit(sandbox.repoRoot, ["branch", "--show-current"]), "feat/market-stall");
    runGit(sandbox.repoRoot, ["switch", "main"]);

    // Scenario #5: Checked out in secondary slot-1 (clean -> succeeds; dirty -> fails closed WT_DIRTY_WORKING_TREE)
    const slot1 = join(sandbox.worktreesRoot, "slot-1");
    runGit(slot1, ["switch", "feat/market-stall"]);
    const onSecondaryClean = await manager.bootstrapFeatureBranchForBaseline(baseInput);
    assert.equal(onSecondaryClean.matchedExisting, true);
    assert.ok(onSecondaryClean.evidenceBundle.checkedOutWorktreePath !== null);

    writeFileSync(join(slot1, "Assets", "Scripts", "Uncommitted.cs"), "// dirty\n", "utf8");
    await assert.rejects(
      () => manager.bootstrapFeatureBranchForBaseline(baseInput),
      (err) => err instanceof WorktreeError && err.code === "WT_DIRTY_WORKING_TREE"
    );
    rmSync(join(slot1, "Assets", "Scripts", "Uncommitted.cs"));

    // Scenario #3: Diverged existing branch -> fails closed WT_BOOTSTRAP_BRANCH_DIVERGED (NEVER overwritten!)
    writeFileSync(join(slot1, "Assets", "Scripts", "Diverged.cs"), "public class Diverged {}\n", "utf8");
    runGit(slot1, ["add", "."]);
    runGit(slot1, ["commit", "-m", "diverged commit"]);
    const divergedSha = runGit(slot1, ["rev-parse", "HEAD"]);
    await assert.rejects(
      () => manager.bootstrapFeatureBranchForBaseline(baseInput),
      (err) => err instanceof WorktreeError && err.code === "WT_BOOTSTRAP_BRANCH_DIVERGED"
    );
    assert.equal(
      runGit(sandbox.repoRoot, ["rev-parse", "refs/heads/feat/market-stall"]),
      divergedSha,
      "Bootstrap MUST NEVER reset, rebase, or overwrite an existing diverged branch"
    );
  } finally {
    sandbox.cleanup();
  }
});

test("P4-T03 (D2): Bootstrap scenarios #6, #11, #12 (crash after ref creation -> recovery_blocked + idempotent retry, concurrent serialization, capacity/recovery refusal)", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    const { runtime, leaseManager, manager } = makeBootstrapEnv(sandbox, { globalMaxConcurrency: 1 });
    const baseInput = {
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_A_ID,
      featureId: "market-stall",
      specRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP_HASH,
      actor: "human-operator"
    };

    // Scenario #6: Crash after `git branch` creation before lease release -> lease becomes recovery_blocked!
    let crashedLeaseToken = null;
    await assert.rejects(
      () =>
        manager.bootstrapFeatureBranchForBaseline({
          ...baseInput,
          async afterBranchCreateHook({ created, leaseToken }) {
            assert.equal(created, true);
            crashedLeaseToken = leaseToken;
            throw new Error("Simulated process crash right after git branch creation");
          }
        }),
      /Simulated process crash/
    );
    const blockedLease = await runtime.repos.telemetryLeases.getLeaseById(crashedLeaseToken.leaseId);
    assert.equal(blockedLease?.status, "recovery_blocked", "Crash after ref creation MUST leave lease recovery_blocked");

    // Scenario #12a: Retry while recovery_blocked fails closed (SCH_SLOT_RECOVERY_BLOCKED) without clearing!
    await assert.rejects(
      () => manager.bootstrapFeatureBranchForBaseline(baseInput),
      (err) => err instanceof SchedulerError && err.code === "SCH_SLOT_RECOVERY_BLOCKED"
    );

    // Operator/recovery clears blocked lease -> identical retry converges idempotently!
    await leaseManager.clearBlockedLeaseByOperator(
      blockedLease.id,
      blockedLease.fencingToken,
      "human-operator",
      "Verified crashed bootstrap PID exited"
    );
    const recoveredRetry = await manager.bootstrapFeatureBranchForBaseline(baseInput);
    assert.equal(recoveredRetry.created, false);
    assert.equal(recoveredRetry.matchedExisting, true);
    assert.equal(recoveredRetry.idempotentReplay, true);

    // Scenario #11: Two concurrent bootstrap attempts for the same feature serialize via exclusive feature_branch lease!
    let concurrentLoserError = null;
    const winner = await manager.bootstrapFeatureBranchForBaseline({
      ...baseInput,
      async afterBranchCreateHook() {
        try {
          await manager.bootstrapFeatureBranchForBaseline({
            ...baseInput,
            holderId: "bootstrap-racer"
          });
        } catch (err) {
          concurrentLoserError = err;
        }
      }
    });
    assert.equal(winner.matchedExisting, true);
    assert.ok(
      concurrentLoserError instanceof SchedulerError &&
        concurrentLoserError.code === "SCH_SLOT_CONFLICT",
      "Concurrent second bootstrap must receive deterministic SCH_SLOT_CONFLICT"
    );

    // Scenario #12b: Blocked by globalMaxConcurrency ceiling (another feature holds the only feature_branch slot at limit=1)!
    const otherLease = await leaseManager.acquireResourceLease({
      projectId: PROJECT_ID,
      slotId: "feat/other-feature",
      resourceType: "feature_branch",
      resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_B_ID),
      holderId: "other-holder",
      taskId: null,
      attemptId: null,
      ttlMs: 60_000,
      actor: "scheduler"
    });
    await assert.rejects(
      () => manager.bootstrapFeatureBranchForBaseline(baseInput),
      (err) => err instanceof SchedulerError && err.code === "SCH_SLOT_CONFLICT"
    );
    await leaseManager.releaseResourceLease(toResourceLeaseToken(otherLease), "scheduler");
  } finally {
    sandbox.cleanup();
  }
});

test("P4-T03 (D3): Bootstrap scenarios #9 & #10 (rejected proposal keeps unverified, accepted baseline handoff evidence contract) and zero skipBaselineVerification flag in production source", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    const { runtime, manager } = makeBootstrapEnv(sandbox);
    const res = await manager.bootstrapFeatureBranchForBaseline({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_A_ID,
      featureId: "market-stall",
      specRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP_HASH,
      actor: "human-operator"
    });

    // Scenario #9: Bootstrap never fabricates baseline approval; human rejection leaves it UNVERIFIED_BASELINE.
    assert.equal(res.baselineVerificationStatus, "UNVERIFIED_BASELINE");
    await runtime.repos.telemetryLeases.appendAuditEvent({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_A_ID,
      specRevisionId: REV1_ID,
      eventType: "spec_revision.source_baseline_rejected",
      actor: "human-owner",
      payload: {
        baseline_commit_sha: res.baselineCommitSha,
        baseline_tree_sha: res.baselineTreeSha,
        reason: "Needs manual cleanup before baseline approval"
      }
    });
    assert.equal(res.baselineVerificationStatus, "UNVERIFIED_BASELINE");

    // Scenario #10: Evidence bundle contains all deterministic handoff fields required for future P4-T05 human verification.
    const bundle = res.evidenceBundle;
    assert.equal(bundle.projectId, PROJECT_ID);
    assert.equal(bundle.featureRecordId, FEATURE_A_ID);
    assert.equal(bundle.featureId, "market-stall");
    assert.equal(bundle.specRevisionId, REV1_ID);
    assert.equal(bundle.specRevision, "rev-0001");
    assert.equal(bundle.snapshotHash, SNAP_HASH);
    assert.equal(bundle.featureBranch, "feat/market-stall");
    assert.equal(bundle.originBaseRef, "main");
    assert.match(bundle.originCommitSha, /^[a-f0-9]{40}$/);
    assert.match(bundle.originTreeSha, /^[a-f0-9]{40}$/);
    assert.equal(bundle.baselineCommitSha, bundle.originCommitSha);
    assert.equal(bundle.baselineTreeSha, bundle.originTreeSha);
    assert.ok(bundle.unitySourceFileCount >= 1);
    assert.deepEqual(bundle.diffFromOriginPaths, []);

    // Negative invariant: ZERO generic `skipBaselineVerification` flag anywhere in packages/core/src!
    const coreSrcDir = resolve(import.meta.dirname, "..", "src");
    const stack = [coreSrcDir];
    while (stack.length > 0) {
      const dir = stack.pop();
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          stack.push(full);
        } else if (full.endsWith(".ts")) {
          const content = readFileSync(full, "utf8");
          assert.equal(
            /skipBaselineVerification/i.test(content),
            false,
            `Forbidden generic bypass flag "skipBaselineVerification" found in ${full}`
          );
        }
      }
    }
  } finally {
    sandbox.cleanup();
  }
});
