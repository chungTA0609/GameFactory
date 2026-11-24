import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CANONICAL_LOCK_TIERS,
  ChildProcessGitRunner,
  FixedWorktreeManager,
  RepositoryError,
  ResourceLeaseManager,
  RuleBasedTaskDispatcher,
  SchedulerError,
  SupervisedGitProcessRunner,
  WindowsGitProcessDetector,
  WorkflowEngine,
  WorktreeError,
  analyzeGitCommandWorktreeAttribution,
  executeGitInWindowsJobObject,
  extractExplicitAbsoluteGitTargetPaths,
  formatFeatureBranchLeaseKey,
  probeLocalPidLiveness,
  processIdentitiesMatch,
  resolveApprovedGitExecutablePath,
  restoreRecoveryEvidenceBundle,
  terminateOwnedProcessTree,
  toLeaseClaimToken,
  toResourceLeaseToken
} from "../dist/index.js";
import { executeInWindowsJobObjectForTest } from "../dist/worktrees/win32-job-host.js";

function createTestNodeJobRunner() {
  return new SupervisedGitProcessRunner({
    gitExecutable: process.execPath,
    executeInJobObject: (input) =>
      executeInWindowsJobObjectForTest({
        ...input,
        allowNonGitExecutableInTest: true
      })
  });
}

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const FEATURE_ID = "22222222-2222-4222-8222-222222222222";
const REV1_ID = "33333333-3333-4333-8333-333333333331";
const TASK1_ID = "44444444-4444-4444-8444-444444444441";
const RUN1_ID = "55555555-5555-4555-8555-555555555551";
const ATTEMPT1_ID = "66666666-6666-4666-8666-666666666661";
const SNAP_HASH = "a".repeat(64);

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

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function createIsolatedGitSandbox({ checkoutFeatureBranch = "feat/safety-repair" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gf-p4t04-repair-"));
  const repoRoot = join(root, "repo");
  const worktreesRoot = join(root, "worktrees");
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(worktreesRoot, { recursive: true });

  runGit(repoRoot, ["init", "-b", "main"]);
  runGit(repoRoot, ["config", "user.name", "GameFactory Safety Test"]);
  runGit(repoRoot, ["config", "user.email", "safety@gamefactory.local"]);

  mkdirSync(join(repoRoot, "Assets", "Scripts"), { recursive: true });
  mkdirSync(join(repoRoot, "Assets", "Other"), { recursive: true });
  mkdirSync(join(repoRoot, "ProjectSettings"), { recursive: true });
  writeFileSync(
    join(repoRoot, "Assets", "Scripts", "Player.cs"),
    "public class Player { public int Hp = 10; }\n",
    "utf8"
  );
  writeFileSync(
    join(repoRoot, "Assets", "Other", "Untouched.cs"),
    "public class Untouched { }\n",
    "utf8"
  );
  writeFileSync(
    join(repoRoot, "ProjectSettings", "ProjectVersion.txt"),
    "m_EditorVersion: 6000.3.28f1\n",
    "utf8"
  );
  writeFileSync(join(repoRoot, ".gitignore"), "Library/\nTemp/\nObj/\n", "utf8");
  runGit(repoRoot, ["add", "."]);
  runGit(repoRoot, ["commit", "-m", "initial"]);

  const beforeRef = runGit(repoRoot, ["rev-parse", "HEAD"]);
  runGit(repoRoot, ["branch", checkoutFeatureBranch, beforeRef]);

  const slot1Path = join(worktreesRoot, "slot-1");
  runGit(repoRoot, ["worktree", "add", slot1Path, checkoutFeatureBranch]);
  mkdirSync(join(slot1Path, "Library"), { recursive: true });
  writeFileSync(join(slot1Path, "Library", "cache.dat"), "warm-library-cache\n", "utf8");
  mkdirSync(join(slot1Path, "Assets", "Sub", "Library"), { recursive: true });
  writeFileSync(join(slot1Path, "Assets", "Sub", "Library", "nested.dat"), "nested-library\n", "utf8");

  return {
    root,
    repoRoot,
    worktreesRoot,
    slot1Path,
    beforeRef,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function createFakeChild(pid = 424242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
}

/**
 * Full transactional in-memory DB & repositories runtime with SQL tier tracing,
 * atomic transaction rollback across tasks + attempts + leases + audit_events,
 * and configurable failure injection for F03 atomic Phase C testing.
 */
function createTransactionalSafetyRuntime({
  initialTaskState = "Failed",
  taskScope = ["Assets/Scripts/**"],
  activeSpecRevisionId = REV1_ID,
  specDecision = "approved",
  failAuditEventType = null,
  failSecondReleaseLeaseId = null,
  failMarkRecoveryBlocked = false,
  returnUndefinedOnRecoveryBlocked = false,
  dbUnreachableAfterPhaseC = false
} = {}) {
  let leases = [];
  let auditEvents = [];
  let taskState = initialTaskState;
  let attempts = [
    {
      id: ATTEMPT1_ID,
      taskRunId: RUN1_ID,
      taskId: TASK1_ID,
      specRevisionId: REV1_ID,
      attemptNumber: 1,
      attemptKind: "initial",
      state: initialTaskState,
      idempotencyKey: "ik-1",
      humanFeedback: null,
      sourceReviewActionId: null,
      errorSlice: "CS1002 ; expected",
      beforeTaskRef: null,
      commitSha: null,
      startedAt: null,
      finishedAt: null,
      createdAt: "2026-11-23T10:00:00.000Z",
      updatedAt: "2026-11-23T10:00:00.000Z"
    }
  ];
  let nextLeaseSeq = 1;
  let nextToken = 1;
  let transactionCount = 0;
  let committedTransactions = 0;
  let rolledBackTransactions = 0;
  let dbDown = false;
  const externalFencingBumps = new Map();
  const sqlTrace = [];

  function classifySqlTier(sql) {
    const s = sql.replace(/\s+/g, " ").trim();
    if (/pg_advisory_xact_lock/i.test(s)) return CANONICAL_LOCK_TIERS.T1_GLOBAL_CONCURRENCY_ADVISORY;
    if (/^SELECT .* FROM features\b.*FOR (UPDATE|SHARE)/i.test(s)) return CANONICAL_LOCK_TIERS.T2_FEATURES;
    if (/^SELECT .* FROM spec_revisions\b.*FOR (UPDATE|SHARE)/i.test(s)) return CANONICAL_LOCK_TIERS.T3_SPEC_REVISIONS;
    if (/^SELECT .* FROM spec_approvals\b.*FOR (UPDATE|SHARE)/i.test(s) || /^INSERT INTO spec_approvals\b/i.test(s)) {
      return CANONICAL_LOCK_TIERS.T4A_SPEC_APPROVALS;
    }
    if (/spec_revision_source_baselines/i.test(s) && /FOR (UPDATE|SHARE)|INSERT|UPDATE/i.test(s)) {
      return CANONICAL_LOCK_TIERS.T4B_SPEC_REVISION_SOURCE_BASELINES;
    }
    if (/^SELECT .* FROM tasks\b.*FOR (UPDATE|SHARE)/i.test(s) || /^UPDATE tasks\b/i.test(s)) {
      return CANONICAL_LOCK_TIERS.T5_TASKS;
    }
    if (
      /^SELECT .* FROM (task_runs|task_attempts|review_actions)\b.*FOR (UPDATE|SHARE)/i.test(s) ||
      /^(INSERT INTO|UPDATE) (task_runs|task_attempts|review_actions)\b/i.test(s)
    ) {
      return CANONICAL_LOCK_TIERS.T6_TASK_EXECUTION_AND_REVIEWS;
    }
    if (
      /^SELECT .* FROM resource_leases\b.*FOR (UPDATE|SHARE)/i.test(s) ||
      /^(INSERT INTO|UPDATE) resource_leases\b/i.test(s)
    ) {
      return CANONICAL_LOCK_TIERS.T7_RESOURCE_LEASES;
    }
    if (/^INSERT INTO audit_events\b/i.test(s)) return CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS;
    return null;
  }

  function recordSql(sql, inTx) {
    const tier = classifySqlTier(sql);
    sqlTrace.push({ sql: sql.replace(/\s+/g, " ").trim(), tier, inTx });
  }

  function buildTaskRecord() {
    return {
      id: TASK1_ID,
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      taskKey: "T01",
      title: "Player Movement",
      kind: "code_scene",
      complexity: "core_complex",
      handler: "codex",
      scope: [...taskScope],
      acceptance: ["Compiles"],
      outputs: null,
      maxTokens: 4000,
      maxTurns: 4,
      compileRetries: 2,
      priority: 1,
      isMilestone: false,
      isEndOfFeature: false,
      requiresHumanReview: true,
      currentState: taskState,
      staticCheckStatus: "fail",
      latestCommitSha: null,
      createdAt: "2026-11-23T10:00:00.000Z",
      updatedAt: "2026-11-23T10:00:00.000Z"
    };
  }

  async function runQuery(sql, params = [], inTx = false) {
    if (dbDown) {
      throw new Error("Simulated PostgreSQL connection lost");
    }
    recordSql(sql, inTx);
    const s = sql.replace(/\s+/g, " ").trim().toLowerCase();
    if (s.startsWith("update task_runs set before_task_ref")) {
      return { rowCount: 1, rows: [{ id: RUN1_ID }] };
    }
    if (s.startsWith("update task_attempts set before_task_ref")) {
      return { rowCount: 1, rows: [{ id: ATTEMPT1_ID }] };
    }
    if (s.startsWith("update tasks set current_state = 'ready'")) {
      taskState = "Ready";
      return { rowCount: 1, rows: [{ id: TASK1_ID }] };
    }
    if (s.startsWith("update tasks set current_state = 'blocked'")) {
      taskState = "Blocked";
      return { rowCount: 1, rows: [{ id: TASK1_ID }] };
    }
    if (s.includes("from tool_usage_records")) {
      return { rowCount: 1, rows: [{ unattributed_count: 0 }] };
    }
    if (s.includes("from features")) {
      return {
        rowCount: 1,
        rows: [
          {
            id: FEATURE_ID,
            project_id: PROJECT_ID,
            active_spec_revision_id: activeSpecRevisionId
          }
        ]
      };
    }
    return { rowCount: 0, rows: [] };
  }

  const db = {
    async query(sql, params) {
      return runQuery(sql, params, false);
    },
    async withTransaction(fn) {
      if (dbDown) {
        throw new Error("Simulated PostgreSQL connection lost");
      }
      transactionCount += 1;
      const snapLeases = leases.map((l) => ({ ...l }));
      const snapAudits = auditEvents.map((e) => ({ ...e }));
      const snapTaskState = taskState;
      const snapAttempts = attempts.map((a) => ({ ...a }));
      const txExecutor = {
        __inTx: true,
        async query(sql, params) {
          return runQuery(sql, params, true);
        }
      };
      try {
        const result = await fn(txExecutor);
        committedTransactions += 1;
        return result;
      } catch (err) {
        leases = snapLeases.map((l) => {
          const bumped = externalFencingBumps.get(l.id);
          return bumped !== undefined ? { ...l, fencingToken: bumped } : l;
        });
        auditEvents = snapAudits;
        taskState = snapTaskState;
        attempts = snapAttempts;
        rolledBackTransactions += 1;
        if (dbUnreachableAfterPhaseC) {
          dbDown = true;
        }
        throw err;
      }
    },
    async close() {}
  };

  const repos = {
    projects: {
      async getFeatureById(id, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("SELECT * FROM features WHERE id = $1", Boolean(tx?.__inTx));
        if (id !== FEATURE_ID) return undefined;
        return {
          id: FEATURE_ID,
          projectId: PROJECT_ID,
          featureId: "safety-repair",
          title: "Safety Repair",
          activeSpecRevisionId,
          reviewGateMode: "per_task",
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z"
        };
      }
    },
    specRevisions: {
      async getSpecRevisionById(id, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("SELECT * FROM spec_revisions WHERE id = $1", Boolean(tx?.__inTx));
        if (id !== REV1_ID) return undefined;
        return {
          id: REV1_ID,
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_ID,
          specRevision: "rev-0001",
          snapshotHash: SNAP_HASH,
          specMarkdownPath: "SPEC.md",
          tasksJsonPath: "TASKS.json",
          assetManifestPath: "ASSET_MANIFEST.json",
          createdBy: "planner",
          createdAt: "2026-11-23T10:00:00.000Z"
        };
      },
      async listSpecDecisionsByRevision(revId, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("SELECT * FROM spec_approvals WHERE spec_revision_id = $1", Boolean(tx?.__inTx));
        if (revId !== REV1_ID) return [];
        return [
          {
            id: "appr-1",
            projectId: PROJECT_ID,
            featureRecordId: FEATURE_ID,
            specRevisionId: REV1_ID,
            specRevision: "rev-0001",
            snapshotHash: SNAP_HASH,
            decision: specDecision,
            actor: "human-owner",
            note: specDecision === "rejected" ? "Rejected by human owner" : "Approved",
            decidedAt: "2026-11-23T10:00:00.000Z"
          }
        ];
      }
    },
    tasks: {
      async getTaskById(id, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("SELECT * FROM tasks WHERE id = $1", Boolean(tx?.__inTx));
        if (id !== TASK1_ID) return undefined;
        return buildTaskRecord();
      },
      async getAttemptById(id, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("SELECT * FROM task_attempts WHERE id = $1", Boolean(tx?.__inTx));
        const found = attempts.find((a) => a.id === id);
        return found ? { ...found } : undefined;
      },
      async getLatestAttemptForTask(taskId, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("SELECT * FROM task_attempts WHERE task_id = $1 ORDER BY attempt_number DESC", Boolean(tx?.__inTx));
        const matching = attempts.filter((a) => a.taskId === taskId).sort((a, b) => b.attemptNumber - a.attemptNumber);
        return matching[0] ? { ...matching[0] } : undefined;
      },
      async listAttemptsByTask(taskId, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("SELECT * FROM task_attempts WHERE task_id = $1 ORDER BY attempt_number ASC", Boolean(tx?.__inTx));
        return attempts.filter((a) => a.taskId === taskId).map((a) => ({ ...a }));
      },
      async createTaskAttempt(input, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("INSERT INTO task_attempts VALUES (...)", Boolean(tx?.__inTx));
        const nextNum = attempts.length + 1;
        const created = {
          id: `66666666-6666-4666-8666-66666666666${nextNum}`,
          taskRunId: input.taskRunId,
          taskId: input.taskId,
          specRevisionId: input.specRevisionId,
          attemptNumber: nextNum,
          attemptKind: input.attemptKind,
          state: input.state,
          idempotencyKey: input.idempotencyKey,
          humanFeedback: null,
          sourceReviewActionId: null,
          errorSlice: input.errorSlice ?? null,
          beforeTaskRef: input.beforeTaskRef ?? null,
          commitSha: null,
          startedAt: null,
          finishedAt: null,
          createdAt: "2026-11-23T10:05:00.000Z",
          updatedAt: "2026-11-23T10:05:00.000Z"
        };
        attempts.push(created);
        return { ...created };
      }
    },
    telemetryLeases: {
      async listToolUsageByAttemptIds(_ids, tx) {
        recordSql("SELECT * FROM tool_usage_records WHERE attempt_id = ANY($1)", Boolean(tx?.__inTx));
        return [];
      },
      async listToolUsageByTask(_taskId, tx) {
        recordSql("SELECT * FROM tool_usage_records WHERE task_id = $1", Boolean(tx?.__inTx));
        return [];
      },
      async acquireLease(input, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("INSERT INTO resource_leases VALUES (...)", Boolean(tx?.__inTx));
        const conflict = leases.find(
          (l) =>
            l.projectId === input.projectId &&
            l.resourceType === input.resourceType &&
            l.resourceKey === input.resourceKey &&
            (l.status === "active" || l.status === "recovery_blocked")
        );
        if (conflict) {
          throw new RepositoryError("DB_LEASE_CONFLICT", `Lease conflict on ${input.resourceKey}`);
        }
        const now = Date.now();
        const lease = {
          id: `lease-${String(nextLeaseSeq++).padStart(4, "0")}`,
          projectId: input.projectId,
          resourceType: input.resourceType,
          resourceKey: input.resourceKey,
          slotId: input.slotId,
          holderId: input.holderId,
          fencingToken: nextToken++,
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
        return { ...lease };
      },
      async verifyActiveLease(input, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("SELECT * FROM resource_leases WHERE id = $1 FOR SHARE", Boolean(tx?.__inTx));
        const l = leases.find((row) => row.id === input.leaseId);
        if (!l || l.status !== "active") return undefined;
        if (Date.parse(l.expiresAt) <= Date.now()) return undefined;
        if (l.holderId !== input.holderId || l.fencingToken !== input.fencingToken) return undefined;
        return { ...l };
      },
      async getLeaseById(id, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("SELECT * FROM resource_leases WHERE id = $1", Boolean(tx?.__inTx));
        const l = leases.find((row) => row.id === id);
        return l ? { ...l } : undefined;
      },
      async releaseLease(id, holderId, tx, token) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("UPDATE resource_leases SET status = 'released' WHERE id = $1", Boolean(tx?.__inTx));
        if (failSecondReleaseLeaseId !== null && id === failSecondReleaseLeaseId) {
          throw new RepositoryError("DB_QUERY_FAILED", `Simulated release failure for second lease ${id}`);
        }
        const l = leases.find(
          (row) =>
            row.id === id &&
            row.holderId === holderId &&
            row.status === "active" &&
            (token === undefined || row.fencingToken === token)
        );
        if (!l) throw new RepositoryError("DB_NOT_FOUND", `Active lease ${id} not found`);
        l.status = "released";
        l.releasedAt = new Date().toISOString();
        return { ...l };
      },
      async markLeaseRecoveryBlocked(id, holderId, token, reason, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("UPDATE resource_leases SET status = 'recovery_blocked' WHERE id = $1", Boolean(tx?.__inTx));
        if (failMarkRecoveryBlocked) {
          throw new Error(`Simulated DB write failure marking ${id} recovery_blocked`);
        }
        if (returnUndefinedOnRecoveryBlocked) {
          return undefined;
        }
        const l = leases.find(
          (row) =>
            row.id === id &&
            row.holderId === holderId &&
            row.fencingToken === token &&
            row.status === "active"
        );
        if (!l) return undefined;
        l.status = "recovery_blocked";
        l.recoveryReason = reason;
        return { ...l };
      },
      async listHoldingLeases(projectId, resourceType, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("SELECT * FROM resource_leases WHERE project_id = $1", Boolean(tx?.__inTx));
        return leases
          .filter(
            (l) =>
              l.projectId === projectId &&
              (l.status === "active" || l.status === "recovery_blocked") &&
              (resourceType === undefined || l.resourceType === resourceType)
          )
          .map((l) => ({ ...l }));
      },
      async listAllHoldingLeases(resourceType, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("SELECT * FROM resource_leases WHERE status IN ('active', 'recovery_blocked')", Boolean(tx?.__inTx));
        return leases
          .filter(
            (l) =>
              (l.status === "active" || l.status === "recovery_blocked") &&
              (resourceType === undefined || l.resourceType === resourceType)
          )
          .map((l) => ({ ...l }));
      },
      async appendAuditEvent(input, tx) {
        if (dbDown) throw new Error("Simulated PostgreSQL connection lost");
        recordSql("INSERT INTO audit_events VALUES (...)", Boolean(tx?.__inTx));
        if (failAuditEventType !== null && input.eventType === failAuditEventType) {
          throw new Error(`Simulated audit insert failure for ${input.eventType}`);
        }
        const evt = {
          id: `audit-${auditEvents.length + 1}`,
          ...input,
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
    getLeases: () => leases.map((l) => ({ ...l })),
    getAudits: () => auditEvents.map((e) => ({ ...e })),
    getTaskState: () => taskState,
    getAttempts: () => attempts.map((a) => ({ ...a })),
    getTxStats: () => ({ transactionCount, committedTransactions, rolledBackTransactions }),
    getSqlTrace: () => [...sqlTrace],
    clearSqlTrace: () => {
      sqlTrace.length = 0;
    },
    setTaskState(next) {
      taskState = next;
    },
    setDbDown(flag) {
      dbDown = flag;
    },
    expireLease(leaseId) {
      const found = leases.find((l) => l.id === leaseId);
      if (found) found.expiresAt = new Date(Date.now() - 5_000).toISOString();
    },
    bumpFencingToken(leaseId) {
      const found = leases.find((l) => l.id === leaseId);
      if (found) {
        found.fencingToken += 1;
        externalFencingBumps.set(leaseId, found.fencingToken);
      }
    },
    forceLeaseStatus(leaseId, status) {
      const found = leases.find((l) => l.id === leaseId);
      if (found) found.status = status;
    }
  };
}

// ============================================================================
// PART A — F01 REPAIR: UNTRACKED FILE DATA SAFETY & SCOPED LOSSLESS ROLLBACK
// ============================================================================

test("F01 (A1-A2-A9-A10): Lossless recovery bundle archives & byte-for-byte restores untracked text, Unicode/spaces, and nested binary files across BOTH fenced and offline rollback while preserving Library/", async () => {
  const sandbox = createIsolatedGitSandbox();
  const restoreDir = mkdtempSync(join(tmpdir(), "gf-p4t04-restore-"));
  try {
    const rt = createTransactionalSafetyRuntime({
      initialTaskState: "Failed",
      taskScope: ["Assets/Scripts/**"]
    });
    const leaseManager = new ResourceLeaseManager(rt.db, rt.repos);
    const manager = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      {
        db: rt.db,
        repos: rt.repos,
        workflow: new WorkflowEngine(rt.db, rt.repos),
        leaseManager,
        leaseGuard: leaseManager,
        git: new ChildProcessGitRunner(),
        supervisedGit: new SupervisedGitProcessRunner(),
        unityDetector: IDLE_UNITY_DETECTOR,
        gitProcessDetector: IDLE_GIT_DETECTOR
      }
    );

    // 1. Fenced rollback with text file (spaces + Unicode) and nested binary file
    // Establish authentic Control-Plane pre-task baseline lockfile + recorded task-owned paths!
    const textRel = "Assets/Scripts/Nested Dir/Player 日本語 [draft].cs";
    const binRel = "Assets/Scripts/Nested Dir/Deep/payload.bin";
    const textBytes = Buffer.from("// UTF-8 日本語 text with CRLF\r\npublic class Draft {}\r\n", "utf8");
    const binBytes = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x42, 0x00, 0xde, 0xad, 0xbe, 0xef]);

    const lease = await leaseManager.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-f01", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-f01"
    });
    const slotBinding = {
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      gitBranch: "feat/safety-repair",
      slotId: "slot-1",
      lease: toLeaseClaimToken(lease)
    };
    await manager.prepareTaskOnFeatureBranch({
      slot: slotBinding,
      featureId: "safety-repair",
      taskRunId: RUN1_ID,
      actor: "w-f01"
    });

    writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// edited tracked\n", "utf8");
    await manager.createControlPlaneTaskOwnedFile({
      slot: slotBinding,
      repoRelativePath: textRel,
      content: textBytes
    });
    await manager.createControlPlaneTaskOwnedFile({
      slot: slotBinding,
      repoRelativePath: binRel,
      content: binBytes
    });

    const fencedRes = await manager.rollbackFailedTaskUnderFencedLease({
      slot: slotBinding,
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-f01", confirmNoUserChanges: true
    });

    assert.equal(fencedRes.status, "rolled_back_clean");
    assert.equal(fencedRes.archivedUntrackedCount, 2);
    assert.equal(fencedRes.unityLibraryPreserved, true);
    assert.equal(runGit(sandbox.slot1Path, ["status", "--porcelain"]), "");
    assert.equal(readFileSync(join(sandbox.slot1Path, "Library", "cache.dat"), "utf8"), "warm-library-cache\n");
    assert.equal(readFileSync(join(sandbox.slot1Path, "Assets", "Sub", "Library", "nested.dat"), "utf8"), "nested-library\n");
    assert.ok(fencedRes.preservedManifestPath && existsSync(fencedRes.preservedManifestPath));

    // Byte-for-byte deterministic restoration into an isolated directory!
    const restored = await restoreRecoveryEvidenceBundle({
      manifestPath: fencedRes.preservedManifestPath,
      targetWorktreePath: restoreDir
    });
    assert.equal(restored.restoredUntrackedFiles.length, 2);
    assert.deepEqual(readFileSync(join(restoreDir, textRel)), textBytes);
    assert.deepEqual(readFileSync(join(restoreDir, binRel)), binBytes);
    assert.equal(sha256Buffer(readFileSync(join(restoreDir, binRel))), sha256Buffer(binBytes));

    // Restoration MUST NOT automatically overwrite existing operator files!
    writeFileSync(join(restoreDir, textRel), "operator-edited-version", "utf8");
    await assert.rejects(
      () =>
        restoreRecoveryEvidenceBundle({
          manifestPath: fencedRes.preservedManifestPath,
          targetWorktreePath: restoreDir
        }),
      (err) => err instanceof WorktreeError && err.code === "WT_RESTORE_CONFLICT"
    );
    assert.equal(readFileSync(join(restoreDir, textRel), "utf8"), "operator-edited-version");

    // 2. Offline rollback follows the EXACT same lossless scoped contract with authentic Control-Plane lockfile!
    const offlineBinRel = "Assets/Scripts/Offline/blob.bin";
    const offlineBinBytes = Buffer.from([0x10, 0x00, 0xaa, 0xbb, 0xcc, 0xff]);
    const leaseOff = await leaseManager.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-off", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-off"
    });
    const offSlot = {
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      gitBranch: "feat/safety-repair",
      slotId: "slot-1",
      lease: toLeaseClaimToken(leaseOff)
    };
    await manager.prepareTaskOnFeatureBranch({
      slot: offSlot,
      featureId: "safety-repair",
      taskRunId: RUN1_ID,
      actor: "w-off"
    });
    await manager.createControlPlaneTaskOwnedFile({
      slot: offSlot,
      repoRelativePath: offlineBinRel,
      content: offlineBinBytes
    });
    // Release lease so offline operator rollback runs unleased while retaining pre-task Control-Plane lockfile.
    await leaseManager.releaseClaimedLease(toLeaseClaimToken(leaseOff), "w-off");

    const offlineRes = await manager.rollbackFailedTaskToBeforeRef({
      projectId: PROJECT_ID, featureRecordId: FEATURE_ID, specRevisionId: REV1_ID,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "human-op", confirmNoUserChanges: true
    });
    assert.equal(offlineRes.archivedUntrackedCount, 1);
    assert.equal(offlineRes.unityLibraryPreserved, true);
    assert.equal(existsSync(join(sandbox.slot1Path, offlineBinRel)), false);
    assert.equal(readFileSync(join(sandbox.slot1Path, "Library", "cache.dat"), "utf8"), "warm-library-cache\n");

    const restoreOfflineDir = mkdtempSync(join(tmpdir(), "gf-p4t04-restore-off-"));
    try {
      await restoreRecoveryEvidenceBundle({
        manifestPath: offlineRes.preservedManifestPath,
        targetWorktreePath: restoreOfflineDir
      });
      assert.deepEqual(readFileSync(join(restoreOfflineDir, offlineBinRel)), offlineBinBytes);
    } finally {
      rmSync(restoreOfflineDir, { recursive: true, force: true });
    }
  } finally {
    sandbox.cleanup();
    rmSync(restoreDir, { recursive: true, force: true });
  }
});

test("F01 (A3-A4-A5): Unrelated operator untracked file, out-of-scope tracked/untracked edits, pre-existing untracked file, and symlinks are REFUSED without deletion", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    const rt = createTransactionalSafetyRuntime({
      initialTaskState: "Failed",
      taskScope: ["Assets/Scripts/**"]
    });
    const leaseManager = new ResourceLeaseManager(rt.db, rt.repos);
    const manager = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      {
        db: rt.db,
        repos: rt.repos,
        leaseManager,
        leaseGuard: leaseManager,
        git: new ChildProcessGitRunner(),
        supervisedGit: new SupervisedGitProcessRunner(),
        unityDetector: IDLE_UNITY_DETECTOR,
        gitProcessDetector: IDLE_GIT_DETECTOR
      }
    );

    // 1. Unrelated operator untracked file outside scope -> preserved (fenced & offline!)
    const operatorFile = join(sandbox.slot1Path, "OperatorNotes.txt");
    writeFileSync(operatorFile, "precious operator note\n", "utf8");

    const lease1 = await leaseManager.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-op", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-op"
    });
    const resOp = await manager.rollbackFailedTaskUnderFencedLease({
      slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease1) },
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-op", confirmNoUserChanges: true,
      taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true }
    });
    assert.equal(resOp.status, "recovery_blocked");
    assert.equal(resOp.errorCode, "WT_ROLLBACK_SCOPE_VIOLATION");
    assert.equal(resOp.leasesReleased, false);
    assert.equal(resOp.supervisedGitOutcomes.length, 0);
    assert.equal(readFileSync(operatorFile, "utf8"), "precious operator note\n", "Operator file MUST be preserved!");

    // Offline rollback also refuses deleting the out-of-scope operator file!
    rt.forceLeaseStatus(lease1.id, "released");
    await assert.rejects(
      () =>
        manager.rollbackFailedTaskToBeforeRef({
          projectId: PROJECT_ID, featureRecordId: FEATURE_ID, specRevisionId: REV1_ID,
          taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
          actor: "human-op", confirmNoUserChanges: true,
          taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true }
        }),
      (err) => err instanceof WorktreeError && err.code === "WT_ROLLBACK_SCOPE_VIOLATION"
    );
    assert.equal(readFileSync(operatorFile, "utf8"), "precious operator note\n");
    rmSync(operatorFile);

    // 2. Out-of-scope TRACKED edit refused BEFORE git reset --hard!
    const otherTracked = join(sandbox.slot1Path, "Assets", "Other", "Untouched.cs");
    writeFileSync(otherTracked, "// manual tracked edit outside task scope\n", "utf8");
    const lease2 = await leaseManager.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-trk", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-trk"
    });
    const resTracked = await manager.rollbackFailedTaskUnderFencedLease({
      slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease2) },
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-trk", confirmNoUserChanges: true,
      taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true }
    });
    assert.equal(resTracked.status, "recovery_blocked");
    assert.equal(resTracked.errorCode, "WT_ROLLBACK_SCOPE_VIOLATION");
    assert.equal(resTracked.supervisedGitOutcomes.length, 0);
    assert.equal(readFileSync(otherTracked, "utf8"), "// manual tracked edit outside task scope\n");
    runGit(sandbox.slot1Path, ["checkout", "--", "Assets/Other/Untouched.cs"]);
    rt.forceLeaseStatus(lease2.id, "released");

    // 3. In-scope PRE-EXISTING untracked file rejected when ownership is NOT proven (confirmNoUserChanges=true is NOT proof!)
    const preExistingFile = join(sandbox.slot1Path, "Assets", "Scripts", "PreExistingDraft.cs");
    writeFileSync(preExistingFile, "// pre-existing operator draft\n", "utf8");
    const olderDate = new Date(Date.now() - 60_000);
    utimesSync(preExistingFile, olderDate, olderDate);

    // 3a: No clean-start provenance -> refused!
    const lease3 = await leaseManager.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-pre1", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-pre1"
    });
    const resNoProv = await manager.rollbackFailedTaskUnderFencedLease({
      slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease3) },
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-pre1", confirmNoUserChanges: true
    });
    assert.equal(resNoProv.status, "recovery_blocked");
    assert.equal(resNoProv.errorCode, "WT_ROLLBACK_PROVENANCE_UNCERTAIN");
    assert.equal(readFileSync(preExistingFile, "utf8"), "// pre-existing operator draft\n");
    rt.forceLeaseStatus(lease3.id, "released");

    // 3b: Listed in preExistingUntrackedPaths OR mtime older than taskStartedAtMs -> refused!
    const lease4 = await leaseManager.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-pre2", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-pre2"
    });
    const resPre = await manager.rollbackFailedTaskUnderFencedLease({
      slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease4) },
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-pre2", confirmNoUserChanges: true,
      taskProvenance: {
        authorizedScope: ["Assets/Scripts/**"],
        cleanBeforeTaskStart: true,
        taskStartedAtMs: Date.now()
      }
    });
    assert.equal(resPre.status, "recovery_blocked");
    assert.equal(resPre.errorCode, "WT_ROLLBACK_PROVENANCE_UNCERTAIN");
    assert.equal(readFileSync(preExistingFile, "utf8"), "// pre-existing operator draft\n");
  } finally {
    sandbox.cleanup();
  }
});

test("F01 (A6-A7-A8): Archive checksum mismatch, archive write failure, and pre-deletion inventory drift ALL prevent untracked cleanup", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    // 1. Archive checksum mismatch (A6)
    {
      const targetFile = join(sandbox.slot1Path, "Assets", "Scripts", "NewTaskFile.cs");
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        taskScope: ["Assets/Scripts/NewTaskFile.cs"]
      });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-chk", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-chk"
      });
      const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
      await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-chk" });
      writeFileSync(targetFile, "// task content\n", "utf8");
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot,
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-chk", confirmNoUserChanges: true,
        hooks: {
          async beforeEvidenceVerify({ archivedUntrackedFiles }) {
            // Corrupt archived untracked bytes before verification!
            writeFileSync(archivedUntrackedFiles[0].archiveFilePath, "CORRUPTED-ARCHIVE");
          }
        }
      });
      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.errorCode, "WT_RECOVERY_EVIDENCE_FAILED");
      assert.equal(res.leasesReleased, false);
      assert.equal(existsSync(targetFile), true, "Untracked file MUST NOT be deleted when archive checksum fails");
      rmSync(targetFile);
    }

    // 2. Archive write failure (A7): recoveryDiffsDir points to an existing regular file so mkdir/write fails!
    {
      const blockingFile = join(sandbox.root, "not-a-directory-blocker");
      writeFileSync(blockingFile, "block-mkdir", "utf8");
      const targetFile = join(sandbox.slot1Path, "Assets", "Scripts", "NewTaskFile.cs");
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        taskScope: ["Assets/Scripts/NewTaskFile.cs"]
      });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        {
          repoRoot: sandbox.repoRoot,
          worktreesRoot: sandbox.worktreesRoot,
          baseBranch: "main",
          slotId: "slot-1",
          recoveryDiffsDir: blockingFile
        },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-wf", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-wf"
      });
      const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
      await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-wf" });
      writeFileSync(targetFile, "// survive write failure\n", "utf8");
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot,
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-wf", confirmNoUserChanges: true
      });
      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.leasesReleased, false);
      assert.equal(readFileSync(targetFile, "utf8"), "// survive write failure\n");
      rmSync(targetFile);
    }

    // 3. Inventory drift between archive capture and deletion (A8): new file appears before deletion!
    {
      const targetFile = join(sandbox.slot1Path, "Assets", "Scripts", "NewTaskFile.cs");
      const surpriseFile = join(sandbox.slot1Path, "Assets", "Scripts", "SurpriseLateFile.cs");
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        taskScope: ["Assets/Scripts/NewTaskFile.cs"]
      });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-drift", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-drift"
      });
      const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
      await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-drift" });
      writeFileSync(targetFile, "// archived content\n", "utf8");
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot,
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-drift", confirmNoUserChanges: true,
        hooks: {
          async beforeUntrackedDelete() {
            writeFileSync(surpriseFile, "// appeared after archive!\n", "utf8");
          }
        }
      });
      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.errorCode, "WT_ROLLBACK_INVENTORY_DRIFT");
      assert.equal(res.leasesReleased, false);
      assert.equal(existsSync(targetFile), true, "Original file MUST NOT be deleted on inventory drift");
      assert.equal(existsSync(surpriseFile), true, "Newly appeared file MUST NOT be deleted");
    }
  } finally {
    sandbox.cleanup();
  }
});

// ============================================================================
// PART B — F02 REPAIR: PROCESS-TREE SUPERVISION & ACTIVE GIT DETECTION
// ============================================================================

test("F02 (B1-B2-B10 Windows OS): Real parent exiting with live descendant fails closed AND owned parent+descendant tree terminates completely on timeout", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "gf-p4t04-f02-"));
  const pidFile = join(scratch, "descendant.pid");
  const createdPids = [];

  try {
    const nodeRunner = createTestNodeJobRunner();

    // B1: Parent spawns a detached long-lived descendant and exits cleanly (code 0) while descendant stays alive!
    // Parent PID exit MUST NOT falsely report clean completion while descendant is alive!
    const parentScript = `
      const { spawn } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      const d = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
        detached: true,
        windowsHide: true
      });
      writeFileSync(${JSON.stringify(pidFile)}, String(d.pid), "utf8");
      d.unref();
      setTimeout(() => process.exit(0), 100);
    `;

    const orphanRes = await nodeRunner.execSupervised({
      args: ["-e", parentScript],
      cwd: scratch,
      timeoutMs: 10_000,
      killVerifyTimeoutMs: 200,
      killPollIntervalMs: 40
    });

    if (existsSync(pidFile)) {
      const descPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
      if (Number.isInteger(descPid) && descPid > 0) {
        createdPids.push(descPid);
      }
    }

    assert.equal(orphanRes.outcome, "pid_still_alive", "Surviving descendant after parent exit MUST fail closed as pid_still_alive");
    assert.equal(orphanRes.pidExitConfirmed, false);
    assert.equal(orphanRes.uncertain, true);
    assert.equal(orphanRes.terminationRequested, true);
    assert.ok((orphanRes.survivingDescendantPids?.length ?? 0) >= 1, "Must report surviving descendant PID(s)");

    // B2: Owned parent+child process tree exceeding timeout -> terminates BOTH parent and child cleanly!
    const pidFile2 = join(scratch, "descendant2.pid");
    const treeScript = `
      const { spawn } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      const d = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
      writeFileSync(${JSON.stringify(pidFile2)}, String(d.pid), "utf8");
      setTimeout(() => {}, 30000);
    `;
    const treeRes = await nodeRunner.execSupervised({
      args: ["-e", treeScript],
      cwd: scratch,
      timeoutMs: 450,
      killVerifyTimeoutMs: 5_000,
      killPollIntervalMs: 50
    });
    if (existsSync(pidFile2)) {
      const descPid2 = Number.parseInt(readFileSync(pidFile2, "utf8").trim(), 10);
      if (Number.isInteger(descPid2) && descPid2 > 0) {
        createdPids.push(descPid2);
      }
    }
    assert.equal(treeRes.outcome, "timeout");
    assert.equal(treeRes.terminationRequested, true);
    assert.equal(treeRes.pidExitConfirmed, true);
    assert.equal(treeRes.uncertain, true);
    assert.deepEqual(treeRes.survivingDescendantPids, []);
  } finally {
    // Guaranteed cleanup of any test-owned spawned PIDs.
    for (const pid of createdPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already terminated by supervisor.
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("F02 (B3-B4-B5-B8-B9): Termination failure, unknown descendant liveness, PID-reuse identity mismatch (never kills unrelated process), and lease release denial", async () => {
  // Pure identity comparison test (PID reuse guard)
  assert.equal(
    processIdentitiesMatch(
      { pid: 9001, parentPid: 100, imageName: "git.exe", creationTimeMs: 1_700_000_000_000 },
      { pid: 9001, parentPid: 555, imageName: "notepad.exe", creationTimeMs: 1_700_000_010_000 }
    ),
    false,
    "Different image/creation time on same numeric PID MUST be flagged as PID reuse"
  );

  // B5 & B9: PID reuse / identity mismatch during interrupt -> refuses to kill unrelated PID & fails closed!
  {
    const child = createFakeChild(71001);
    const killedUnrelatedPids = [];
    const runner = new SupervisedGitProcessRunner({
      spawnProcess: () => child,
      readProcessIdentity: async (pid) => ({
        pid,
        parentPid: process.pid,
        imageName: "git.exe",
        creationTimeMs: 1_700_000_000_000
      }),
      terminateProcessTree: async (pid, identity) => {
        // Simulate OS PID reuse detected before issuing kill: refuse to kill unrelated process!
        assert.equal(identity?.imageName, "git.exe");
        return {
          requested: false,
          ok: false,
          identityMismatch: true,
          detail: `PID ${pid} reused by unrelated process; refused kill.`
        };
      },
      inspectProcessTree: async () => ({
        reliable: true,
        rootAlive: false,
        rootIdentityMatched: false,
        survivingDescendants: []
      }),
      sleep: async () => {}
    });

    const ac = new AbortController();
    const pending = runner.execSupervised({
      args: ["reset", "--hard", "HEAD"],
      cwd: process.cwd(),
      abortSignal: ac.signal,
      timeoutMs: 10_000
    });
    setTimeout(() => ac.abort(), 5);
    const res = await pending;
    assert.equal(res.outcome, "termination_failed");
    assert.equal(res.identityMismatchDetected, true);
    assert.equal(res.pidExitConfirmed, false);
    assert.equal(res.uncertain, true);
    assert.equal(killedUnrelatedPids.length, 0);
  }

  // B4: Unknown descendant liveness -> pid_state_unknown (fail closed)
  {
    const child = createFakeChild(71002);
    const runner = new SupervisedGitProcessRunner({
      spawnProcess: () => child,
      inspectProcessTree: async () => ({
        reliable: false,
        rootAlive: false,
        rootIdentityMatched: false,
        survivingDescendants: [],
        reason: "CIM descendant query denied"
      }),
      sleep: async () => {}
    });
    setTimeout(() => child.emit("close", 0, null), 5);
    const res = await runner.execSupervised({
      args: ["reset", "--hard", "HEAD"],
      cwd: process.cwd()
    });
    assert.equal(res.outcome, "pid_state_unknown");
    assert.equal(res.pidExitConfirmed, false);
    assert.equal(res.uncertain, true);
  }

  // B3 & B8: Surviving descendant + rollback lease release denied!
  const sandbox = createIsolatedGitSandbox();
  try {
    writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// dirty\n", "utf8");
    const rt = createTransactionalSafetyRuntime({ initialTaskState: "Failed" });
    const lm = new ResourceLeaseManager(rt.db, rt.repos);
    const failingTreeRunner = new SupervisedGitProcessRunner({
      spawnProcess: () => {
        const c = createFakeChild(71003);
        setTimeout(() => c.emit("close", 0, null), 5);
        return c;
      },
      terminateProcessTree: async () => ({ requested: true, ok: false, detail: "access denied on descendant" }),
      inspectProcessTree: async () => ({
        reliable: true,
        rootAlive: false,
        rootIdentityMatched: true,
        survivingDescendants: [
          { pid: 71099, parentPid: 71003, imageName: "git-lfs.exe", creationTimeMs: Date.now() }
        ]
      }),
      sleep: async () => {}
    });

    const mgr = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: failingTreeRunner, unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const lease = await lm.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-f02", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-f02"
    });
    const res = await mgr.rollbackFailedTaskUnderFencedLease({
      slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-f02", confirmNoUserChanges: true,
      taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true }
    });
    assert.equal(res.status, "recovery_blocked");
    assert.equal(res.leasesReleased, false, "Lease MUST NOT be released while descendant process state is uncertain");
    assert.equal(res.leasesBlockedForRecovery, true);
    assert.equal((await rt.repos.telemetryLeases.getLeaseById(lease.id))?.status, "recovery_blocked");
  } finally {
    sandbox.cleanup();
  }
});

test("F02 (B6-B7-B10): WindowsGitProcessDetector fails closed on cwd-scoped git without -C and unknown external git, while allowing positively disjoint -C targets", async () => {
  const targetSlot = "D:\\worktrees\\slot-1";
  const otherSlot = "D:\\worktrees\\slot-2";

  // Verify explicit -C extraction
  assert.deepEqual(
    extractExplicitAbsoluteGitTargetPaths(`"git.exe" -C "${otherSlot}" status --porcelain`),
    [otherSlot]
  );

  // B6: cwd-scoped git.exe WITHOUT -C in command line -> MUST FAIL CLOSED (`probeReliable: false`)!
  const cwdScopedDetector = new WindowsGitProcessDetector({
    platform: "win32",
    listGitProcesses: async () => [
      { pid: 8801, name: "git.exe", commandLine: "git.exe reset --hard abcdef1234567890" }
    ]
  });
  const cwdProbe = await cwdScopedDetector.findActiveGitProcesses(targetSlot);
  assert.equal(cwdProbe.probeReliable, false, "cwd-scoped git without -C MUST NOT produce false negative");
  assert.equal(cwdProbe.activeProcesses.length, 1);

  // B7: External git.exe with empty or relative command line -> MUST FAIL CLOSED (`probeReliable: false`)!
  const unknownTargetDetector = new WindowsGitProcessDetector({
    platform: "win32",
    listGitProcesses: async () => [
      { pid: 8802, name: "git.exe", commandLine: "git -C . fetch origin" }
    ]
  });
  const unknownProbe = await unknownTargetDetector.findActiveGitProcesses(targetSlot);
  assert.equal(unknownProbe.probeReliable, false);
  assert.equal(unknownProbe.activeProcesses.length, 1);

  // Positively disjoint explicit absolute -C target -> safe (`probeReliable: true, activeProcesses: []`)!
  const disjointDetector = new WindowsGitProcessDetector({
    platform: "win32",
    listGitProcesses: async () => [
      { pid: 8803, name: "git.exe", commandLine: `"git.exe" -C "${otherSlot}" status` }
    ]
  });
  const disjointProbe = await disjointDetector.findActiveGitProcesses(targetSlot);
  assert.equal(disjointProbe.probeReliable, true);
  assert.deepEqual(disjointProbe.activeProcesses, []);

  // Explicit -C matching targetSlot -> actively detected (`activeProcesses.length === 1`)!
  const matchingDetector = new WindowsGitProcessDetector({
    platform: "win32",
    listGitProcesses: async () => [
      { pid: 8804, name: "git.exe", commandLine: `"git.exe" -C "${targetSlot}" reset --hard HEAD` }
    ]
  });
  const matchingProbe = await matchingDetector.findActiveGitProcesses(targetSlot);
  assert.equal(matchingProbe.probeReliable, true);
  assert.equal(matchingProbe.activeProcesses.length, 1);

  // Rollback using cwdScopedDetector refuses to release lease!
  const sandbox = createIsolatedGitSandbox();
  try {
    const rt = createTransactionalSafetyRuntime({ initialTaskState: "Failed" });
    const lm = new ResourceLeaseManager(rt.db, rt.repos);
    const mgr = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: cwdScopedDetector }
    );
    const lease = await lm.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-gitprobe", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-gitprobe"
    });
    const res = await mgr.rollbackFailedTaskUnderFencedLease({
      slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-gitprobe", confirmNoUserChanges: true
    });
    assert.equal(res.status, "recovery_blocked");
    assert.equal(res.errorCode, "WT_GIT_PROBE_UNCERTAIN");
    assert.equal(res.leasesReleased, false);
  } finally {
    sandbox.cleanup();
  }
});

// ============================================================================
// PART C — F03 REPAIR: ATOMIC PHASE C, T1..T9 LOCK ORDER & HONEST DISPOSITIONS
// ============================================================================

test("F03 (C1-C2-C3-C4-C12): Single atomic Phase C commits task+leases+audit together in strict T2..T9 order, and rolls back ALL on T9 audit failure, 2nd lease failure, or late T7 fencing conflict", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    // 1. C4 & C12: Successful atomic Phase C executes in ONE transaction with strict non-decreasing T2..T9 lock order!
    {
      writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// dirty for atomic C\n", "utf8");
      const rt = createTransactionalSafetyRuntime({ initialTaskState: "Failed" });
      const workflow = new WorkflowEngine(rt.db, rt.repos);
      const lm = new ResourceLeaseManager(rt.db, rt.repos, { defaultGlobalMaxConcurrency: 1 });
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, workflow, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const slotLease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-c", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-c"
      });
      const branchLease = await lm.acquireResourceLease({
        projectId: PROJECT_ID, slotId: "feat/safety-repair", resourceType: "feature_branch",
        resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_ID),
        holderId: "w-c", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-c"
      });

      const txBefore = rt.getTxStats().transactionCount;
      rt.clearSqlTrace();

      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot: {
          projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1",
          lease: toLeaseClaimToken(slotLease), branchLease: toResourceLeaseToken(branchLease)
        },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-c", confirmNoUserChanges: true,
        taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true },
        async resolveTask({ tx, deferAuditEvent }) {
          assert.ok(tx !== undefined, "resolveTask MUST receive active Phase C tx");
          assert.equal(deferAuditEvent, true, "resolveTask MUST defer T9 audit until after T7 lease release");
          const inTx = await workflow.resolveFailedTaskInTransaction(
            {
              taskId: TASK1_ID,
              failedAttemptId: ATTEMPT1_ID,
              expectedSpecRevisionId: REV1_ID,
              expectedSpecRevision: "rev-0001",
              expectedSnapshotHash: SNAP_HASH,
              actor: "w-c",
              recoverable: true,
              retryAttemptIdempotencyKey: "retry-c12",
              beforeTaskRef: sandbox.beforeRef
            },
            tx
          );
          return {
            finalTaskState: inTx.task.currentState,
            canRetry: inTx.decision.canRetry,
            deferredAuditEvents: [inTx.deferredAuditEvent]
          };
        }
      });

      assert.equal(res.status, "rolled_back_clean");
      assert.equal(res.leasesReleased, true);
      assert.equal(res.finalTaskState, "Ready");
      assert.equal(rt.getTaskState(), "Ready");
      assert.equal(rt.getLeases().every((l) => l.status === "released"), true);
      // Exactly ONE Phase C transaction committed all of T2..T9!
      assert.equal(rt.getTxStats().transactionCount - txBefore, 1, "Phase C MUST execute in a single atomic transaction");

      // C12: Verify strict non-decreasing canonical T1..T9 tier ordering inside Phase C transaction!
      const inTxTiers = rt
        .getSqlTrace()
        .filter((e) => e.inTx && e.tier !== null)
        .map((e) => ({ tier: e.tier, sql: e.sql }));
      assert.ok(inTxTiers.length >= 6, "Expected multi-tier SQL trace inside Phase C transaction");
      for (let i = 1; i < inTxTiers.length; i += 1) {
        assert.ok(
          inTxTiers[i].tier >= inTxTiers[i - 1].tier,
          `Canonical T1..T9 lock-order inversion detected: tier ${inTxTiers[i - 1].tier} (${inTxTiers[i - 1].sql}) -> tier ${inTxTiers[i].tier} (${inTxTiers[i].sql})`
        );
      }
      const tierSet = new Set(inTxTiers.map((t) => t.tier));
      assert.ok(tierSet.has(CANONICAL_LOCK_TIERS.T5_TASKS));
      assert.ok(tierSet.has(CANONICAL_LOCK_TIERS.T7_RESOURCE_LEASES));
      assert.ok(tierSet.has(CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS));
    }

    // 2. C1: Audit insertion failure at T9 rolls back T5/T6 task resolution AND ALL T7 lease releases!
    {
      writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// dirty audit fail\n", "utf8");
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        failAuditEventType: "worktree.fenced_rollback_completed"
      });
      const workflow = new WorkflowEngine(rt.db, rt.repos);
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, workflow, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const slotLease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-aud", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-aud"
      });
      const branchLease = await lm.acquireResourceLease({
        projectId: PROJECT_ID, slotId: "feat/safety-repair", resourceType: "feature_branch",
        resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_ID),
        holderId: "w-aud", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-aud"
      });

      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot: {
          projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1",
          lease: toLeaseClaimToken(slotLease), branchLease: toResourceLeaseToken(branchLease)
        },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-aud", confirmNoUserChanges: true,
        taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true },
        async resolveTask({ tx }) {
          const inTx = await workflow.resolveFailedTaskInTransaction(
            {
              taskId: TASK1_ID, failedAttemptId: ATTEMPT1_ID, expectedSpecRevisionId: REV1_ID,
              expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH, actor: "w-aud",
              recoverable: true, retryAttemptIdempotencyKey: "retry-aud-fail", beforeTaskRef: sandbox.beforeRef
            },
            tx
          );
          return { finalTaskState: inTx.task.currentState, canRetry: true, deferredAuditEvents: [inTx.deferredAuditEvent] };
        }
      });

      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.leasesReleased, false);
      assert.equal(res.leasesBlockedForRecovery, true);
      assert.equal(rt.getTaskState(), "Failed", "T9 audit failure MUST roll back T5 task state from Ready -> Failed!");
      assert.equal(rt.getAttempts().length, 1, "T9 audit failure MUST roll back T6 retry attempt creation!");
      assert.equal(
        rt.getLeases().every((l) => l.status === "recovery_blocked"),
        true,
        "T9 audit failure MUST roll back ALL T7 lease releases and quarantine both leases!"
      );
    }

    // 3. C2: Second lease release failure rolls back FIRST lease release AND T5/T6 task resolution!
    {
      writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// dirty 2nd lease fail\n", "utf8");
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        failSecondReleaseLeaseId: "lease-0002"
      });
      const workflow = new WorkflowEngine(rt.db, rt.repos);
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, workflow, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const slotLease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-split", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-split"
      });
      const branchLease = await lm.acquireResourceLease({
        projectId: PROJECT_ID, slotId: "feat/safety-repair", resourceType: "feature_branch",
        resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_ID),
        holderId: "w-split", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-split"
      });

      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot: {
          projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1",
          lease: toLeaseClaimToken(slotLease), branchLease: toResourceLeaseToken(branchLease)
        },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-split", confirmNoUserChanges: true,
        taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true },
        async resolveTask({ tx }) {
          const inTx = await workflow.resolveFailedTaskInTransaction(
            {
              taskId: TASK1_ID, failedAttemptId: ATTEMPT1_ID, expectedSpecRevisionId: REV1_ID,
              expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH, actor: "w-split",
              recoverable: true, retryAttemptIdempotencyKey: "retry-split-fail", beforeTaskRef: sandbox.beforeRef
            },
            tx
          );
          return { finalTaskState: inTx.task.currentState, canRetry: true, deferredAuditEvents: [inTx.deferredAuditEvent] };
        }
      });

      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.leasesReleased, false);
      assert.equal(rt.getTaskState(), "Failed", "Second lease release failure MUST roll back T5 task state!");
      const firstAfter = await rt.repos.telemetryLeases.getLeaseById(slotLease.id);
      const secondAfter = await rt.repos.telemetryLeases.getLeaseById(branchLease.id);
      assert.equal(firstAfter?.status, "recovery_blocked", "First lease release MUST roll back (NOT remain released!)");
      assert.equal(secondAfter?.status, "recovery_blocked");
    }

    // 4. C3: Late T7 fencing conflict after T5/T6 resolution rolls back earlier T5/T6 changes!
    {
      writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// dirty late T7\n", "utf8");
      const rt = createTransactionalSafetyRuntime({ initialTaskState: "Failed" });
      const workflow = new WorkflowEngine(rt.db, rt.repos);
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, workflow, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const slotLease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-t7", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-t7"
      });
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot: {
          projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1",
          lease: toLeaseClaimToken(slotLease)
        },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-t7", confirmNoUserChanges: true,
        taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true },
        hooks: {
          async afterResolveBeforeLeaseRelease() {
            // Simulate concurrent fencing-token change right before T7 verification!
            rt.bumpFencingToken(slotLease.id);
          }
        },
        async resolveTask({ tx }) {
          const inTx = await workflow.resolveFailedTaskInTransaction(
            {
              taskId: TASK1_ID, failedAttemptId: ATTEMPT1_ID, expectedSpecRevisionId: REV1_ID,
              expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH, actor: "w-t7",
              recoverable: true, retryAttemptIdempotencyKey: "retry-t7-conflict", beforeTaskRef: sandbox.beforeRef
            },
            tx
          );
          return { finalTaskState: inTx.task.currentState, canRetry: true, deferredAuditEvents: [inTx.deferredAuditEvent] };
        }
      });
      // Because fencing token changed, quarantine of old token cannot succeed -> honest recovery_unconfirmed!
      assert.equal(res.status, "recovery_unconfirmed");
      assert.equal(res.leasesReleased, false);
      assert.equal(res.leasesBlockedForRecovery, false);
      assert.equal(rt.getTaskState(), "Failed", "Late T7 fencing conflict MUST roll back T5/T6 task transition!");
      assert.equal(rt.getAttempts().length, 1);
    }
  } finally {
    sandbox.cleanup();
  }
});

test("F03 (C5-C6-C7-C10-C11): Honest recovery_unconfirmed when markRecoveryBlocked throws or returns undefined, duplicate post-crash rollback convergence, and DB commit uncertainty", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    // C5 & C7: markResourceLeaseRecoveryBlocked throws -> NEVER claims leasesBlockedForRecovery=true!
    {
      writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// dirty throw\n", "utf8");
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        failMarkRecoveryBlocked: true
      });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-err", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-err"
      });
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-err", confirmNoUserChanges: true,
        async resolveTask() {
          throw new Error("Simulated Phase C failure");
        }
      });
      assert.equal(res.status, "recovery_unconfirmed");
      assert.equal(res.leasesReleased, false);
      assert.equal(res.leasesBlockedForRecovery, false, "MUST NOT claim leasesBlockedForRecovery=true when quarantine write threw!");
      assert.equal(res.recoveryQuarantineConfirmed, false);
      assert.equal(res.leaseDispositions?.[0]?.observedStatus, "unknown");
      assert.equal(res.leaseDispositions?.[0]?.confirmedQuarantined, false);
    }

    // C6 & C7: markResourceLeaseRecoveryBlocked returns undefined (no matching row; lease still active) -> honest recovery_unconfirmed!
    {
      writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// dirty undef\n", "utf8");
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        returnUndefinedOnRecoveryBlocked: true
      });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-undef", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-undef"
      });
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-undef", confirmNoUserChanges: true,
        async resolveTask() {
          throw new Error("Simulated Phase C failure");
        }
      });
      assert.equal(res.status, "recovery_unconfirmed");
      assert.equal(res.leasesReleased, false);
      assert.equal(res.leasesBlockedForRecovery, false);
      assert.equal(res.leaseDispositions?.[0]?.observedStatus, "active");
      assert.equal(res.leaseDispositions?.[0]?.confirmedQuarantined, false);
    }

    // C10a: Duplicate rollback after simulated crash where task ALREADY became Ready and leases ALREADY released -> converges idempotently!
    {
      runGit(sandbox.slot1Path, ["reset", "--hard", sandbox.beforeRef]);
      const rt = createTransactionalSafetyRuntime({ initialTaskState: "Ready" });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-dup", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-dup"
      });
      await lm.releaseClaimedLease(toLeaseClaimToken(lease), "w-dup");

      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const dupRes = await mgr.rollbackFailedTaskUnderFencedLease({
        slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-dup", confirmNoUserChanges: true
      });
      assert.equal(dupRes.status, "rolled_back_clean");
      assert.equal(dupRes.idempotentNoOp, true);
      assert.equal(dupRes.supervisedGitOutcomes.length, 0);
      assert.equal(dupRes.finalTaskState, "Ready");
    }

    // C10b: Duplicate rollback where task already became Ready but lease is STILL active -> fails closed & quarantines active lease without repeating Git!
    {
      const rt = createTransactionalSafetyRuntime({ initialTaskState: "Ready" });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-dup2", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-dup2"
      });
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      let resolveCalls = 0;
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-dup2", confirmNoUserChanges: true,
        async resolveTask() {
          resolveCalls += 1;
          return { finalTaskState: "Blocked", canRetry: false };
        }
      });
      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.leasesReleased, false);
      assert.equal(res.leasesBlockedForRecovery, true);
      assert.equal(res.supervisedGitOutcomes.length, 0);
      assert.equal(resolveCalls, 0, "MUST NOT invoke resolveTask a second time when task is already Ready");
      assert.equal((await rt.repos.telemetryLeases.getLeaseById(lease.id))?.status, "recovery_blocked");
    }

    // C11: DB commit uncertainty (DB becomes unreachable during Phase C error) -> honest recovery_unconfirmed, finalTaskState=null, external evidence preserved!
    {
      writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// dirty db drop\n", "utf8");
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        dbUnreachableAfterPhaseC: true
      });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-drop", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-drop"
      });
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-drop", confirmNoUserChanges: true,
        async resolveTask() {
          throw new Error("Simulated TCP reset during COMMIT");
        }
      });
      assert.equal(res.status, "recovery_unconfirmed");
      assert.equal(res.leasesReleased, false);
      assert.equal(res.leasesBlockedForRecovery, false);
      assert.equal(res.recoveryQuarantineConfirmed, false);
      assert.equal(res.finalTaskState, null, "MUST NOT fabricate task state when DB is unreachable!");
      assert.ok(res.preservedDiffPath && existsSync(res.preservedDiffPath), "External evidence MUST remain preserved");
      assert.equal(res.supervisedGitOutcomes.length, 1, "MUST NOT retry destructive Git commands on DB uncertainty");
    }
  } finally {
    sandbox.cleanup();
  }
});

test("F03 (C9): RuleBasedTaskDispatcher unhandled port exception does NOT prematurely release uncertain slot or branch lease", async () => {
  let releaseCalls = 0;
  const blockedLeaseIds = [];
  const auditEvents = [];

  const mockClaim = {
    status: "claimed",
    task: {
      id: TASK1_ID,
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      taskKey: "T01",
      title: "Player Movement",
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
      currentState: "Running",
      staticCheckStatus: null,
      latestCommitSha: null,
      createdAt: "2026-11-23T10:00:00.000Z",
      updatedAt: "2026-11-23T10:00:00.000Z"
    },
    attempt: { id: ATTEMPT1_ID, taskRunId: RUN1_ID },
    lease: { id: "lease-slot-1", fencingToken: 1 },
    slot: {
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      gitBranch: "feat/safety-repair",
      slotId: "slot-1",
      lease: {
        leaseId: "lease-slot-1",
        projectId: PROJECT_ID,
        resourceType: "unity_editor",
        resourceKey: `${PROJECT_ID}:slot-1`,
        slotId: "slot-1",
        holderId: "w1",
        fencingToken: 1,
        taskId: TASK1_ID,
        attemptId: ATTEMPT1_ID,
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      },
      branchLease: {
        leaseId: "lease-branch-1",
        projectId: PROJECT_ID,
        resourceType: "feature_branch",
        resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_ID),
        slotId: "feat/safety-repair",
        holderId: "w1",
        fencingToken: 2,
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

  const dispatcher = new RuleBasedTaskDispatcher({
    repos: {
      telemetryLeases: {
        async appendAuditEvent(evt) {
          auditEvents.push(evt);
          return { id: `aud-${auditEvents.length}` };
        }
      },
      tasks: {
        async getTaskById() {
          return mockClaim.task;
        }
      }
    },
    workflow: {
      async assertSpecRevisionApproved() {
        return { decision: "approved" };
      }
    },
    scheduler: {
      async scheduleNextTask() {
        return mockClaim;
      }
    },
    leaseManager: {
      async releaseClaimedLease() {
        releaseCalls += 1;
        return { alreadyReleased: false };
      },
      async markResourceLeaseRecoveryBlocked(token) {
        blockedLeaseIds.push(token.leaseId);
        return { id: token.leaseId, status: "recovery_blocked", fencingToken: token.fencingToken };
      }
    },
    ports: {
      codexWorker: {
        async executeCoreComplexTask() {
          throw new Error("Simulated abrupt unhandled worker crash");
        }
      }
    }
  });

  const res = await dispatcher.dispatchNextTask({
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    featureId: "safety-repair",
    specRevisionId: REV1_ID,
    expectedSpecRevision: "rev-0001",
    expectedSnapshotHash: SNAP_HASH,
    holderId: "disp-1",
    actor: "dispatcher"
  });

  assert.equal(res.status, "blocked");
  assert.equal(res.leaseReleased, false, "Dispatcher MUST NOT release uncertain slot lease after unhandled port error");
  assert.equal(releaseCalls, 0);
  assert.deepEqual(blockedLeaseIds, ["lease-branch-1", "lease-slot-1"], "Both branch and slot leases MUST be quarantined in sorted leaseId order");
  const portErrAudit = auditEvents.find((e) => e.eventType === "dispatcher.port_error");
  assert.ok(portErrAudit);
  assert.equal(portErrAudit.payload.lease_released, false);
  assert.equal(portErrAudit.payload.lease_quarantine_confirmed, true);
});

// ============================================================================
// PART D — P4-T04-SAFETY-REPAIR-002 NEGATIVE REGRESSION TESTS (ALL 9 FINDINGS)
// ============================================================================

test("REAUDIT-F01-01: Persisted task.scope is authoritative ceiling; caller provenance cannot widen scope, bypass Control-Plane lockfile, or delete concurrent operator files inside wildcards", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    // 1. Scope widening rejected: persisted task.scope=["Assets/Scripts/Player.cs"], caller attempts authorizedScope=["Assets/Scripts/**"]!
    {
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        taskScope: ["Assets/Scripts/Player.cs"]
      });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-widen", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-widen"
      });
      const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
      await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-widen" });

      const extraFile = join(sandbox.slot1Path, "Assets", "Scripts", "OperatorExtra.cs");
      writeFileSync(extraFile, "// outside persisted task.scope\n", "utf8");
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot,
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-widen", confirmNoUserChanges: true,
        taskProvenance: {
          authorizedScope: ["Assets/Scripts/**"],
          cleanBeforeTaskStart: true,
          knownTaskOwnedPaths: ["Assets/Scripts/OperatorExtra.cs"]
        }
      });
      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.errorCode, "WT_ROLLBACK_SCOPE_VIOLATION");
      assert.equal(res.leasesReleased, false);
      assert.equal(readFileSync(extraFile, "utf8"), "// outside persisted task.scope\n", "Scope widening MUST NOT delete file!");
      rmSync(extraFile);
    }

    // 2. Empty persisted task.scope refused even when caller supplies authorizedScope!
    {
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        taskScope: []
      });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-empty", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-empty"
      });
      const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
      await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-empty" });
      writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// modified\n", "utf8");
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot,
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-empty", confirmNoUserChanges: true,
        taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true }
      });
      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.errorCode, "WT_ROLLBACK_SCOPE_VIOLATION");
      runGit(sandbox.slot1Path, ["checkout", "--", "Assets/Scripts/Player.cs"]);
    }

    // 3. Caller narrowing (intersection) is honored: persisted=["Assets/Scripts/**"], caller=["Assets/Scripts/Player.cs"] -> blocks Other.cs!
    {
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        taskScope: ["Assets/Scripts/**"]
      });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-narrow", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-narrow"
      });
      const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
      await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-narrow" });
      const otherInWildcard = join(sandbox.slot1Path, "Assets", "Scripts", "NarrowBlocked.cs");
      await mgr.createControlPlaneTaskOwnedFile({
        slot,
        repoRelativePath: "Assets/Scripts/NarrowBlocked.cs",
        content: "// narrow\n"
      });
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot,
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-narrow", confirmNoUserChanges: true,
        taskProvenance: { authorizedScope: ["Assets/Scripts/Player.cs"] }
      });
      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.errorCode, "WT_ROLLBACK_SCOPE_VIOLATION");
      assert.equal(existsSync(otherInWildcard), true);
      rmSync(otherInWildcard);
    }

    // 4. Unverified caller provenance WITHOUT Control-Plane lockfile refused (even with cleanBeforeTaskStart + knownTaskOwnedPaths)!
    {
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        taskScope: ["Assets/Scripts/NoLockFile.cs"]
      });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      // Ensure NO lockfile exists!
      const lockPath = join(sandbox.worktreesRoot, ".locks", "slot-1.lock.json");
      if (existsSync(lockPath)) rmSync(lockPath);
      const f = join(sandbox.slot1Path, "Assets", "Scripts", "NoLockFile.cs");
      writeFileSync(f, "// no lockfile\n", "utf8");
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-nolock", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-nolock"
      });
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-nolock", confirmNoUserChanges: true,
        taskProvenance: {
          cleanBeforeTaskStart: true,
          knownTaskOwnedPaths: ["Assets/Scripts/NoLockFile.cs"],
          taskStartedAtMs: Date.now() - 5_000
        }
      });
      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.errorCode, "WT_ROLLBACK_PROVENANCE_UNCERTAIN");
      assert.equal(readFileSync(f, "utf8"), "// no lockfile\n");
      rmSync(f);
    }

    // 5. Concurrent operator-created untracked file inside wildcard directory (`Assets/Scripts/**`) AFTER prepareTaskOnFeatureBranch
    //    (fresh mtime!) when NOT in Control-Plane recordedTaskOwnedPaths -> REFUSED & preserved!
    {
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        taskScope: ["Assets/Scripts/**"]
      });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-conc", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-conc"
      });
      const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
      await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-conc" });
      const concurrentOperatorFile = join(sandbox.slot1Path, "Assets", "Scripts", "ConcurrentHumanNote.cs");
      writeFileSync(concurrentOperatorFile, "// human created concurrently inside wildcard scope\n", "utf8");

      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot,
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-conc", confirmNoUserChanges: true,
        // Even if caller claims knownTaskOwnedPaths, it is NOT trusted without Control-Plane lockfile recording!
        taskProvenance: {
          cleanBeforeTaskStart: true,
          knownTaskOwnedPaths: ["Assets/Scripts/ConcurrentHumanNote.cs"]
        }
      });
      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.errorCode, "WT_ROLLBACK_PROVENANCE_UNCERTAIN");
      assert.equal(
        readFileSync(concurrentOperatorFile, "utf8"),
        "// human created concurrently inside wildcard scope\n",
        "Concurrent operator file inside wildcard scope MUST be preserved!"
      );
      rmSync(concurrentOperatorFile);
    }
  } finally {
    sandbox.cleanup();
  }
});

test("REAUDIT-F01-02 & F01-03: Restore bundle enforces strict archive confinement, rejects Windows junctions/broken symlinks BEFORE any mkdir, and deletion fails closed on TOCTOU tamper", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "gf-p4t04-restore-sec-"));
  const sandbox = createIsolatedGitSandbox();
  try {
    // Create a genuine valid recovery bundle first via fenced rollback
    const rt = createTransactionalSafetyRuntime({
      initialTaskState: "Failed",
      taskScope: ["Assets/Scripts/Nested/Target.cs"]
    });
    const lm = new ResourceLeaseManager(rt.db, rt.repos);
    const mgr = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const lease = await lm.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-sec", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-sec"
    });
    const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
    await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-sec" });
    mkdirSync(join(sandbox.slot1Path, "Assets", "Scripts", "Nested"), { recursive: true });
    writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Nested", "Target.cs"), "// valid archived bytes\n", "utf8");
    const rb = await mgr.rollbackFailedTaskUnderFencedLease({
      slot,
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-sec", confirmNoUserChanges: true
    });
    assert.equal(rb.status, "rolled_back_clean");
    const manifestObj = JSON.parse(readFileSync(rb.preservedManifestPath, "utf8"));

    // 1. Tampered manifest pointing archiveFilePath to an external host file -> REFUSED (no arbitrary file read!)
    const externalSecret = join(scratch, "host-secret.txt");
    writeFileSync(externalSecret, "TOP-SECRET-HOST-FILE", "utf8");
    const secretSha = sha256Buffer(Buffer.from("TOP-SECRET-HOST-FILE", "utf8"));
    const tamperedManifest1Path = join(scratch, "tampered-ext.manifest.json");
    const tamperedManifest1 = {
      ...manifestObj,
      archivedUntrackedFiles: [
        {
          ...manifestObj.archivedUntrackedFiles[0],
          archiveFilePath: externalSecret,
          sha256: secretSha,
          byteLength: "TOP-SECRET-HOST-FILE".length
        }
      ]
    };
    writeFileSync(tamperedManifest1Path, JSON.stringify(tamperedManifest1, null, 2), "utf8");
    const restoreOut1 = join(scratch, "restore-1");
    mkdirSync(restoreOut1, { recursive: true });
    await assert.rejects(
      () => restoreRecoveryEvidenceBundle({ manifestPath: tamperedManifest1Path, targetWorktreePath: restoreOut1 }),
      (err) => err instanceof WorktreeError && err.code === "WT_RECOVERY_EVIDENCE_FAILED"
    );
    assert.equal(existsSync(join(restoreOut1, "Assets", "Scripts", "Nested", "Target.cs")), false);

    // 2. Tampered archiveFileName with traversal (`../host-secret.txt`) -> REFUSED!
    const tamperedManifest2Path = join(scratch, "tampered-trav.manifest.json");
    writeFileSync(
      tamperedManifest2Path,
      JSON.stringify({
        ...manifestObj,
        archivedUntrackedFiles: [
          { ...manifestObj.archivedUntrackedFiles[0], archiveFileName: "../host-secret.txt" }
        ]
      }),
      "utf8"
    );
    await assert.rejects(
      () => restoreRecoveryEvidenceBundle({ manifestPath: tamperedManifest2Path, targetWorktreePath: restoreOut1 }),
      (err) => err instanceof WorktreeError && err.code === "WT_RECOVERY_EVIDENCE_FAILED"
    );

    // 3. Intermediate directory is a Windows JUNCTION pointing OUTSIDE targetWorktreePath ->
    //    REFUSED BEFORE any mkdirSync so ZERO directories or files are created outside targetWorktreePath!
    const outsideVictimDir = join(scratch, "outside-victim");
    mkdirSync(outsideVictimDir, { recursive: true });
    const restoreJunctionRoot = join(scratch, "restore-junction");
    mkdirSync(join(restoreJunctionRoot, "Assets"), { recursive: true });
    symlinkSync(outsideVictimDir, join(restoreJunctionRoot, "Assets", "Scripts"), "junction");
    await assert.rejects(
      () => restoreRecoveryEvidenceBundle({ manifestPath: rb.preservedManifestPath, targetWorktreePath: restoreJunctionRoot }),
      (err) => err instanceof WorktreeError && err.code === "WT_ROLLBACK_PROVENANCE_UNCERTAIN"
    );
    assert.equal(
      existsSync(join(outsideVictimDir, "Nested")),
      false,
      "MUST NOT create subdirectories outside targetWorktreePath through a junction!"
    );

    // 4. Target path is a broken/dangling symlink (existsSync === false, lstatSync.isSymbolicLink() === true!) ->
    //    REFUSED without writing through symlink to external target!
    const restoreSymlinkRoot = join(scratch, "restore-symlink");
    mkdirSync(join(restoreSymlinkRoot, "Assets", "Scripts", "Nested"), { recursive: true });
    const externalNonExistentTarget = join(scratch, "should-never-be-created.txt");
    let symlinkCreated = false;
    try {
      symlinkSync(externalNonExistentTarget, join(restoreSymlinkRoot, "Assets", "Scripts", "Nested", "Target.cs"), "file");
      symlinkCreated = true;
    } catch {
      // Fallback on Windows hosts without SeCreateSymbolicLinkPrivilege: use directory junction at final target path.
      const dirOutside = join(scratch, "outside-final-target");
      mkdirSync(dirOutside, { recursive: true });
      symlinkSync(dirOutside, join(restoreSymlinkRoot, "Assets", "Scripts", "Nested", "Target.cs"), "junction");
      symlinkCreated = true;
    }
    assert.equal(symlinkCreated, true);
    await assert.rejects(
      () => restoreRecoveryEvidenceBundle({ manifestPath: rb.preservedManifestPath, targetWorktreePath: restoreSymlinkRoot }),
      (err) => err instanceof WorktreeError && err.code === "WT_ROLLBACK_PROVENANCE_UNCERTAIN"
    );
    assert.equal(existsSync(externalNonExistentTarget), false, "MUST NEVER write through dangling symlink!");

    // 5. REAUDIT-F01-03: Same-length content tamper between archive capture and unlink fails closed (file preserved)!
    const rtTamper = createTransactionalSafetyRuntime({
      initialTaskState: "Failed",
      taskScope: ["Assets/Scripts/Toctou.cs"]
    });
    const lmTamper = new ResourceLeaseManager(rtTamper.db, rtTamper.repos);
    const mgrTamper = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rtTamper.db, repos: rtTamper.repos, leaseManager: lmTamper, leaseGuard: lmTamper, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const leaseT = await lmTamper.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-toctou", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-toctou"
    });
    const slotT = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(leaseT) };
    await mgrTamper.prepareTaskOnFeatureBranch({ slot: slotT, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-toctou" });
    const toctouFile = join(sandbox.slot1Path, "Assets", "Scripts", "Toctou.cs");
    writeFileSync(toctouFile, "AAAA-ORIGINAL", "utf8");
    const resToctou = await mgrTamper.rollbackFailedTaskUnderFencedLease({
      slot: slotT,
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-toctou", confirmNoUserChanges: true,
      hooks: {
        async beforeUntrackedDelete() {
          // Overwrite with exact same byte length ("BBBB-TAMPERED") right before deletion!
          writeFileSync(toctouFile, "BBBB-TAMPERED", "utf8");
        }
      }
    });
    assert.equal(resToctou.status, "recovery_blocked");
    assert.equal(resToctou.errorCode, "WT_ROLLBACK_INVENTORY_DRIFT");
    assert.equal(readFileSync(toctouFile, "utf8"), "BBBB-TAMPERED", "Modified file MUST NOT be unlinked!");
    rmSync(toctouFile);
  } finally {
    sandbox.cleanup();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("REAUDIT-F02-01: Missing or partial process identity ALWAYS fails closed (never matches and never authorizes PID-targeted kill)", async () => {
  const validId = {
    pid: 12345,
    parentPid: 100,
    imageName: "git.exe",
    creationTimeMs: 1_700_000_000_000
  };
  assert.equal(processIdentitiesMatch(null, validId), false);
  assert.equal(processIdentitiesMatch(validId, null), false);
  assert.equal(processIdentitiesMatch(undefined, validId), false);
  assert.equal(processIdentitiesMatch(validId, undefined), false);
  assert.equal(processIdentitiesMatch({ ...validId, creationTimeMs: null }, validId), false);
  assert.equal(processIdentitiesMatch(validId, { ...validId, creationTimeMs: null }), false);
  assert.equal(processIdentitiesMatch({ ...validId, imageName: null }, validId), false);
  assert.equal(processIdentitiesMatch(validId, { ...validId, imageName: "" }), false);
  assert.equal(processIdentitiesMatch(validId, { ...validId }), true);

  // terminateOwnedProcessTree on win32 MUST refuse PID-targeted termination when expectedIdentity is null or partial!
  const termNull = await terminateOwnedProcessTree(999999, "win32", undefined, null);
  assert.equal(termNull.requested, false);
  assert.equal(termNull.ok, false);
  assert.equal(termNull.identityMismatch, true);

  const termPartial = await terminateOwnedProcessTree(999999, "win32", undefined, {
    pid: 999999,
    parentPid: 1,
    imageName: "git.exe",
    creationTimeMs: null
  });
  assert.equal(termPartial.requested, false);
  assert.equal(termPartial.ok, false);
  assert.equal(termPartial.identityMismatch, true);
});

test("REAUDIT-F02-02 (Windows Kernel Job Object): 2-level non-Git grandchild after intermediate parent exit is caught & killed (never writes sentinel), timeout kills full tree, and Job assignment failure fails closed", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "gf-p4t04-job-"));
  const createdPids = [];
  try {
    const nodeRunner = createTestNodeJobRunner();

    // 1. REAL 2-level non-Git grandchild: P -> C -> G where C exits immediately, P exits cleanly (code 0),
    //    and G attempts to write sentinelFile after 450ms!
    //    Windows Kernel Job Object MUST catch G even after C exited, terminate Job Object, fail closed as pid_still_alive,
    //    confirm G is dead, and ensure sentinelFile is NEVER written!
    const gPidFile = join(scratch, "grandchild.pid");
    const sentinelFile = join(scratch, "grandchild-escaped.txt");
    const grandchildScript = `
      setTimeout(() => {
        require("node:fs").writeFileSync(${JSON.stringify(sentinelFile)}, "ESCAPED", "utf8");
      }, 450);
      setTimeout(() => {}, 30000);
    `;
    const childScript = `
      const { spawn } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      const g = spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], {
        stdio: "ignore",
        detached: true,
        windowsHide: true
      });
      writeFileSync(${JSON.stringify(gPidFile)}, String(g.pid), "utf8");
      g.unref();
      process.exit(0);
    `;
    const parentScript = `
      const { spawnSync } = require("node:child_process");
      spawnSync(process.execPath, ["-e", ${JSON.stringify(childScript)}], { stdio: "ignore", windowsHide: true });
      setTimeout(() => process.exit(0), 60);
    `;

    const res2Level = await nodeRunner.execSupervised({
      args: ["-e", parentScript],
      cwd: scratch,
      timeoutMs: 15_000,
      killVerifyTimeoutMs: 5_000
    });

    let gPid = null;
    if (existsSync(gPidFile)) {
      gPid = Number.parseInt(readFileSync(gPidFile, "utf8").trim(), 10);
      if (Number.isInteger(gPid) && gPid > 0) createdPids.push(gPid);
    }

    assert.equal(res2Level.kernelContainmentUsed, true, "Windows rollback runner MUST use Kernel Job Object");
    assert.equal(res2Level.outcome, "pid_still_alive", "Surviving 2-level grandchild MUST fail closed as pid_still_alive");
    assert.equal(res2Level.terminationRequested, true);
    assert.equal(res2Level.pidExitConfirmed, false);
    assert.equal(res2Level.uncertain, true);
    assert.ok(gPid !== null && gPid > 0, "Grandchild PID must have been spawned");
    assert.ok(res2Level.survivingDescendantPids?.includes(gPid), "Job Object must report exact surviving grandchild PID");

    // Verify grandchild was actually killed by TerminateJobObject and NEVER writes sentinelFile!
    assert.equal(await probeLocalPidLiveness(gPid), "exited", "TerminateJobObject MUST have killed 2-level grandchild");
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(existsSync(sentinelFile), false, "Killed grandchild MUST NEVER write sentinel file after containment!");

    // 2. Job Object AssignProcessToJobObject failure fails CLOSED — child is terminated BEFORE ResumeThread and never runs!
    const blockedSentinel = join(scratch, "assign-fail-ran.txt");
    const assignFailRunner = new SupervisedGitProcessRunner({
      gitExecutable: process.execPath,
      executeInJobObject: (input) =>
        executeInWindowsJobObjectForTest({
          ...input,
          allowNonGitExecutableInTest: true,
          simulateAssignFailureInTest: true
        })
    });
    const assignRes = await assignFailRunner.execSupervised({
      args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(blockedSentinel)}, "RAN")`],
      cwd: scratch,
      timeoutMs: 10_000
    });
    assert.equal(assignRes.outcome, "spawn_error");
    assert.equal(assignRes.uncertain, true);
    assert.equal(assignRes.pidExitConfirmed, false);
    assert.equal(assignRes.kernelContainmentUsed, false);
    assert.equal(existsSync(blockedSentinel), false, "Suspended process MUST NOT execute when AssignProcessToJobObject fails!");
  } finally {
    for (const pid of createdPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already killed by Job Object.
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("REAUDIT-F02-03: WindowsGitProcessDetector fails closed on bare --git-dir, chained -C targeting slot, relative --work-tree, -c core.worktree, unclosed quotes, and env overrides", async () => {
  const targetSlot = "D:\\worktrees\\slot-1";

  // 1. Bare --git-dir=<abs-other> is NEVER sufficient to prove disjointness!
  const bareGitDirDetector = new WindowsGitProcessDetector({
    platform: "win32",
    listGitProcesses: async () => [
      { pid: 9101, name: "git.exe", commandLine: `"git.exe" --git-dir=D:\\other\\.git checkout -- .` }
    ]
  });
  const bareProbe = await bareGitDirDetector.findActiveGitProcesses(targetSlot);
  assert.equal(bareProbe.probeReliable, false, "Bare --git-dir without worktree MUST fail closed!");
  assert.equal(bareProbe.activeProcesses.length, 1);

  // 2. Chained `-C D:\worktrees\slot-2 -C ..\slot-1 status` resolves sequentially to targetSlot -> ACTIVE CONFLICT!
  const chainedConflictDetector = new WindowsGitProcessDetector({
    platform: "win32",
    listGitProcesses: async () => [
      { pid: 9102, name: "git.exe", commandLine: `"git.exe" -C D:\\worktrees\\slot-2 -C ..\\slot-1 status` }
    ]
  });
  const chainedConflictProbe = await chainedConflictDetector.findActiveGitProcesses(targetSlot);
  assert.equal(chainedConflictProbe.probeReliable, true);
  assert.equal(chainedConflictProbe.activeProcesses.length, 1, "Chained -C targeting slot-1 MUST be detected as active conflict!");

  // 3. Leading relative `-C ..\slot-1 -C D:\other` -> unresolved relative -C -> MUST FAIL CLOSED!
  const leadingRelDetector = new WindowsGitProcessDetector({
    platform: "win32",
    listGitProcesses: async () => [
      { pid: 9103, name: "git.exe", commandLine: `"git.exe" -C ..\\slot-1 -C D:\\other status` }
    ]
  });
  const leadingRelProbe = await leadingRelDetector.findActiveGitProcesses(targetSlot);
  assert.equal(leadingRelProbe.probeReliable, false);

  // 4. `-c core.worktree=D:\worktrees\slot-1` with `-C D:\other` -> ACTIVE CONFLICT!
  const cfgWorktreeDetector = new WindowsGitProcessDetector({
    platform: "win32",
    listGitProcesses: async () => [
      { pid: 9104, name: "git.exe", commandLine: `"git.exe" -C D:\\other -c core.worktree=D:\\worktrees\\slot-1 status` }
    ]
  });
  const cfgProbe = await cfgWorktreeDetector.findActiveGitProcesses(targetSlot);
  assert.equal(cfgProbe.activeProcesses.length, 1);

  // 5. Unclosed quote in command line -> MUST FAIL CLOSED!
  const unclosedQuoteDetector = new WindowsGitProcessDetector({
    platform: "win32",
    listGitProcesses: async () => [
      { pid: 9105, name: "git.exe", commandLine: `"git.exe" -C "D:\\other status` }
    ]
  });
  const quoteProbe = await unclosedQuoteDetector.findActiveGitProcesses(targetSlot);
  assert.equal(quoteProbe.probeReliable, false);

  // 6. Relative `--work-tree=..\slot-1` without `-C` -> MUST FAIL CLOSED!
  const relWorkTreeDetector = new WindowsGitProcessDetector({
    platform: "win32",
    listGitProcesses: async () => [
      { pid: 9106, name: "git.exe", commandLine: `"git.exe" --git-dir=D:\\other\\.git --work-tree=..\\slot-1 checkout` }
    ]
  });
  const relWtProbe = await relWorkTreeDetector.findActiveGitProcesses(targetSlot);
  assert.equal(relWtProbe.probeReliable, false);

  // 7. `GIT_WORK_TREE` env override targeting slot-1 -> detected; relative GIT_WORK_TREE -> fails closed!
  const envConflictAnalysis = analyzeGitCommandWorktreeAttribution(
    `"git.exe" -C D:\\other status`,
    { GIT_WORK_TREE: targetSlot }
  );
  assert.equal(envConflictAnalysis.resolvedWorkTreePath?.toLowerCase(), targetSlot.toLowerCase());
  const envRelAnalysis = analyzeGitCommandWorktreeAttribution(
    `"git.exe" status`,
    { GIT_WORK_TREE: ".\\sub" }
  );
  assert.equal(envRelAnalysis.hasUnresolvedTarget, true);
  assert.equal(envRelAnalysis.resolvedWorkTreePath, null);
});

test("REAUDIT-F03-02: WorkflowEngine.resolveFailedTaskInTransaction has ZERO T4a->T2 lock-order inversion on superseded or rejected spec revisions", async () => {
  for (const scenario of [
    {
      name: "superseded",
      activeSpecRevisionId: "33333333-3333-4333-8333-333333333399",
      specDecision: "approved",
      expectedRetryErrorCode: "WF_SPEC_REVISION_SUPERSEDED"
    },
    {
      name: "rejected",
      activeSpecRevisionId: REV1_ID,
      specDecision: "rejected",
      expectedRetryErrorCode: "WF_SPEC_REVISION_REJECTED"
    }
  ]) {
    // 1. Non-recoverable resolution (`Failed -> Blocked`) succeeds on superseded/rejected spec with ZERO T4a->T2 inversion!
    {
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        activeSpecRevisionId: scenario.activeSpecRevisionId,
        specDecision: scenario.specDecision
      });
      const workflow = new WorkflowEngine(rt.db, rt.repos);
      rt.clearSqlTrace();

      const resolved = await rt.db.withTransaction(async (tx) =>
        workflow.resolveFailedTaskInTransaction(
          {
            taskId: TASK1_ID,
            failedAttemptId: ATTEMPT1_ID,
            expectedSpecRevisionId: REV1_ID,
            expectedSpecRevision: "rev-0001",
            expectedSnapshotHash: SNAP_HASH,
            actor: "worker",
            recoverable: false,
            retryAttemptIdempotencyKey: `retry-${scenario.name}-block`,
            beforeTaskRef: "b".repeat(40)
          },
          tx
        )
      );

      assert.equal(resolved.task.currentState, "Blocked", `${scenario.name} non-recoverable MUST resolve task to Blocked`);
      assert.equal(resolved.decision.canRetry, false);

      const tiers = rt
        .getSqlTrace()
        .filter((e) => e.inTx && e.tier !== null)
        .map((e) => ({ tier: e.tier, sql: e.sql }));
      assert.ok(tiers.length >= 5, `Expected T2..T6 lock trace for ${scenario.name}`);
      for (let i = 1; i < tiers.length; i += 1) {
        assert.ok(
          tiers[i].tier >= tiers[i - 1].tier,
          `REAUDIT-F03-02 lock-order inversion in ${scenario.name} (block): tier ${tiers[i - 1].tier} (${tiers[i - 1].sql}) -> tier ${tiers[i].tier} (${tiers[i].sql})`
        );
      }
    }

    // 2. Recoverable retry attempt on superseded/rejected spec refuses retry AND still has ZERO T4a->T2 lock inversion!
    {
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        activeSpecRevisionId: scenario.activeSpecRevisionId,
        specDecision: scenario.specDecision
      });
      const workflow = new WorkflowEngine(rt.db, rt.repos);
      rt.clearSqlTrace();

      await assert.rejects(
        () =>
          rt.db.withTransaction(async (tx) =>
            workflow.resolveFailedTaskInTransaction(
              {
                taskId: TASK1_ID,
                failedAttemptId: ATTEMPT1_ID,
                expectedSpecRevisionId: REV1_ID,
                expectedSpecRevision: "rev-0001",
                expectedSnapshotHash: SNAP_HASH,
                actor: "worker",
                recoverable: true,
                retryAttemptIdempotencyKey: `retry-${scenario.name}-refuse`,
                beforeTaskRef: "b".repeat(40)
              },
              tx
            )
          ),
        (err) => err?.code === scenario.expectedRetryErrorCode
      );

      const tiers = rt
        .getSqlTrace()
        .filter((e) => e.inTx && e.tier !== null)
        .map((e) => ({ tier: e.tier, sql: e.sql }));
      assert.ok(tiers.length >= 4, `Expected T2..T5 lock trace for ${scenario.name} retry refusal`);
      for (let i = 1; i < tiers.length; i += 1) {
        assert.ok(
          tiers[i].tier >= tiers[i - 1].tier,
          `REAUDIT-F03-02 lock-order inversion in ${scenario.name} (retry refusal): tier ${tiers[i - 1].tier} (${tiers[i - 1].sql}) -> tier ${tiers[i].tier} (${tiers[i].sql})`
        );
      }
    }
  }
});

test("REAUDIT-F03-03: RuleBasedTaskDispatcher port-error catch handles getTaskById DB failure without throwing or fabricating stale claim.task.currentState", async () => {
  let releaseCalls = 0;
  const blockedIds = [];

  const mockClaim = {
    status: "claimed",
    task: {
      id: TASK1_ID,
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      taskKey: "T01",
      title: "Player Movement",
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
    attempt: { id: ATTEMPT1_ID, taskRunId: RUN1_ID },
    lease: { id: "lease-slot-1", fencingToken: 1 },
    slot: {
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      gitBranch: "feat/safety-repair",
      slotId: "slot-1",
      lease: {
        leaseId: "lease-slot-1",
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

  const dispatcher = new RuleBasedTaskDispatcher({
    repos: {
      telemetryLeases: {
        async appendAuditEvent() {
          return { id: "aud-1" };
        }
      },
      tasks: {
        async getTaskById() {
          throw new Error("Simulated PostgreSQL outage during post-error task read");
        }
      }
    },
    workflow: {
      async assertSpecRevisionApproved() {
        return { decision: "approved" };
      }
    },
    scheduler: {
      async scheduleNextTask() {
        return mockClaim;
      }
    },
    leaseManager: {
      async releaseClaimedLease() {
        releaseCalls += 1;
        return { alreadyReleased: false };
      },
      async markResourceLeaseRecoveryBlocked(token) {
        blockedIds.push(token.leaseId);
        return { id: token.leaseId, status: "recovery_blocked", fencingToken: token.fencingToken };
      }
    },
    ports: {
      codexWorker: {
        async executeCoreComplexTask() {
          throw new Error("Simulated unhandled port crash");
        }
      }
    }
  });

  const res = await dispatcher.dispatchNextTask({
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    featureId: "safety-repair",
    specRevisionId: REV1_ID,
    expectedSpecRevision: "rev-0001",
    expectedSnapshotHash: SNAP_HASH,
    holderId: "disp-1",
    actor: "dispatcher"
  });

  assert.equal(res.status, "blocked");
  assert.equal(res.finalTaskState, null, "MUST return null instead of stale claim.task.currentState when DB read fails!");
  assert.equal(res.finalTaskStateConfirmed, false);
  assert.equal(res.leaseReleased, false);
  assert.equal(res.leaseQuarantineConfirmed, true);
  assert.deepEqual(blockedIds, ["lease-slot-1"]);
  assert.equal(releaseCalls, 0);
});

test("REAUDIT3-F01-01 (Part A): Strict mandatory Control-Plane lockfile identity binding & prepareTaskOnFeatureBranch fail-closed pre-mutation checks", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    // 1. prepareTaskOnFeatureBranch MUST reject missing or inconsistent task/project/feature/specRevision BEFORE writing any lockfile or mutating DB!
    {
      const rt = createTransactionalSafetyRuntime({ initialTaskState: "Ready" });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      // Corrupt persisted task's specRevisionId to empty string / mismatched projectId
      const origGetTaskById = rt.repos.tasks.getTaskById.bind(rt.repos.tasks);
      let corruptMode = "missing";
      rt.repos.tasks.getTaskById = async (taskId) => {
        if (corruptMode === "missing") return undefined;
        const base = await origGetTaskById(taskId);
        if (!base) return undefined;
        if (corruptMode === "wrong_project") return { ...base, projectId: "99999999-9999-4999-8999-999999999999" };
        if (corruptMode === "empty_spec") return { ...base, specRevisionId: "   " };
        return base;
      };
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-prep", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-prep"
      });
      const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
      const lockPath = join(sandbox.worktreesRoot, ".locks", "slot-1.lock.json");

      for (const mode of ["missing", "wrong_project", "empty_spec"]) {
        corruptMode = mode;
        if (existsSync(lockPath)) rmSync(lockPath);
        await assert.rejects(
          () => mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-prep" }),
          (err) => err instanceof WorktreeError && err.code === "WT_ROLLBACK_PRECONDITION_FAILED"
        );
        assert.equal(existsSync(lockPath), false, `Lockfile MUST NOT be written when persisted task is ${mode}!`);
      }
    }

    // 2. Rollback MUST fail closed if lockfile omits projectId, featureRecordId, specRevisionId, or mismatches taskId/attemptId/fencingToken!
    const mutations = [
      { name: "missing projectId", mutate: (l) => { delete l.projectId; } },
      { name: "missing featureRecordId", mutate: (l) => { delete l.featureRecordId; } },
      { name: "missing specRevisionId", mutate: (l) => { delete l.specRevisionId; } },
      { name: "mismatched taskId", mutate: (l) => { l.taskId = "44444444-4444-4444-8444-444444444499"; } },
      { name: "mismatched attemptId", mutate: (l) => { l.attemptId = "66666666-6666-4666-8666-666666666699"; } },
      { name: "mismatched fencingToken", mutate: (l) => { l.fencingToken = 999; } },
      { name: "preTaskCleanVerified false", mutate: (l) => { l.preTaskCleanVerified = false; } }
    ];

    for (const scenario of mutations) {
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        taskScope: ["Assets/Scripts/ExactFile.cs"]
      });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-lock", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-lock"
      });
      const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
      await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-lock" });

      const exactFile = join(sandbox.slot1Path, "Assets", "Scripts", "ExactFile.cs");
      writeFileSync(exactFile, "// should stay untouched\n", "utf8");

      const lockPath = join(sandbox.worktreesRoot, ".locks", "slot-1.lock.json");
      const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
      scenario.mutate(parsed);
      writeFileSync(lockPath, JSON.stringify(parsed, null, 2), "utf8");

      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot,
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-lock", confirmNoUserChanges: true
      });
      assert.equal(res.status, "recovery_blocked", `Lockfile ${scenario.name} MUST block rollback!`);
      assert.equal(res.errorCode, "WT_ROLLBACK_PROVENANCE_UNCERTAIN", `Lockfile ${scenario.name} MUST fail with WT_ROLLBACK_PROVENANCE_UNCERTAIN!`);
      assert.equal(readFileSync(exactFile, "utf8"), "// should stay untouched\n");
      rmSync(exactFile);
    }

    // 3. Bare legacy `recordedTaskOwnedPaths` WITHOUT verified `recordedTaskOwnedFiles` (digest+receipt) MUST be rejected for wildcard scope!
    {
      const rt = createTransactionalSafetyRuntime({
        initialTaskState: "Failed",
        taskScope: ["Assets/Scripts/**"]
      });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-bare", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-bare"
      });
      const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
      await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-bare" });

      const bareFile = join(sandbox.slot1Path, "Assets", "Scripts", "BareOnly.cs");
      writeFileSync(bareFile, "// bare path only\n", "utf8");

      const lockPath = join(sandbox.worktreesRoot, ".locks", "slot-1.lock.json");
      const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
      parsed.recordedTaskOwnedPaths = ["Assets/Scripts/BareOnly.cs"];
      delete parsed.recordedTaskOwnedFiles;
      writeFileSync(lockPath, JSON.stringify(parsed, null, 2), "utf8");

      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot,
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-bare", confirmNoUserChanges: true
      });
      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.errorCode, "WT_ROLLBACK_PROVENANCE_UNCERTAIN");
      assert.equal(readFileSync(bareFile, "utf8"), "// bare path only\n");
      rmSync(bareFile);
    }
  } finally {
    sandbox.cleanup();
  }
});

test("REAUDIT3-F01-01 (Part B): recordVerifiedTaskOwnedPaths enforces receipt/digest/scope/regular-file/mtime checks and rollback refuses operator-modified verified files", async () => {
  const sandbox = createIsolatedGitSandbox();
  const scratch = mkdtempSync(join(tmpdir(), "gf-p4t04-rec-"));
  try {
    const rt = createTransactionalSafetyRuntime({
      initialTaskState: "Failed",
      taskScope: ["Assets/Scripts/**"]
    });
    const lm = new ResourceLeaseManager(rt.db, rt.repos);
    const mgr = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const lease = await lm.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-rec", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-rec"
    });
    const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
    await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-rec" });

    const validRel = "Assets/Scripts/TaskGen.cs";
    const validBytes = Buffer.from("// generated by task\n", "utf8");
    const validAbs = join(sandbox.slot1Path, validRel);

    // 1. Forged / self-asserted receipts passed to recordVerifiedTaskOwnedPaths ALWAYS rejected (REAUDIT4-F01-01)!
    const existingOpRel = "Assets/Scripts/ExistingOp.cs";
    const existingOpBytes = Buffer.from("// existing operator\n", "utf8");
    const existingOpAbs = join(sandbox.slot1Path, existingOpRel);
    writeFileSync(existingOpAbs, existingOpBytes);
    await assert.rejects(
      () => mgr.recordVerifiedTaskOwnedPaths({ slot, paths: [existingOpRel] }),
      (err) => err instanceof WorktreeError && err.code === "WT_ROLLBACK_PROVENANCE_UNCERTAIN"
    );
    await assert.rejects(
      () =>
        mgr.recordVerifiedTaskOwnedPaths({
          slot,
          paths: [existingOpRel],
          receipt: {
            receiptId: "forged-rcpt-1",
            source: "control_plane_tool",
            issuedBy: "control-plane-fs-tool",
            taskId: slot.lease.taskId,
            attemptId: slot.lease.attemptId,
            fencingToken: slot.lease.fencingToken,
            fileDigests: { [existingOpRel]: sha256Buffer(existingOpBytes) }
          }
        }),
      (err) => err instanceof WorktreeError && err.code === "WT_ROLLBACK_PROVENANCE_UNCERTAIN"
    );
    // createControlPlaneTaskOwnedFile MUST ALSO refuse to overwrite/claim existing operator file (O_EXCL)!
    await assert.rejects(
      () => mgr.createControlPlaneTaskOwnedFile({ slot, repoRelativePath: existingOpRel, content: "// overwrite" }),
      (err) => err instanceof WorktreeError && err.code === "WT_RESTORE_CONFLICT"
    );
    assert.equal(readFileSync(existingOpAbs, "utf8"), "// existing operator\n");
    rmSync(existingOpAbs);

    // 2. Out-of-scope path -> rejected by createControlPlaneTaskOwnedFile
    await assert.rejects(
      () => mgr.createControlPlaneTaskOwnedFile({ slot, repoRelativePath: "Assets/Art/Outside.txt", content: "outside\n" }),
      (err) => err instanceof WorktreeError && err.code === "WT_ROLLBACK_SCOPE_VIOLATION"
    );

    // 3. Protected Library/ path -> rejected even if matching wildcard
    await assert.rejects(
      () => mgr.createControlPlaneTaskOwnedFile({ slot, repoRelativePath: "Assets/Scripts/Library/cache.bin", content: "lib\n" }),
      (err) => err instanceof WorktreeError && err.code === "WT_EXCLUDED_CACHE_PATH"
    );

    // 4. Symlink / junction inside worktree -> rejected before creating file!
    const outsideTarget = join(scratch, "outside-dir");
    mkdirSync(outsideTarget, { recursive: true });
    const junctionDir = join(sandbox.slot1Path, "Assets", "Scripts", "LinkedDir");
    symlinkSync(outsideTarget, junctionDir, "junction");
    await assert.rejects(
      () => mgr.createControlPlaneTaskOwnedFile({ slot, repoRelativePath: "Assets/Scripts/LinkedDir/linked.cs", content: "// outside\n" }),
      (err) => err instanceof WorktreeError && err.code === "WT_ROLLBACK_PROVENANCE_UNCERTAIN"
    );
    assert.equal(existsSync(join(outsideTarget, "linked.cs")), false);
    rmSync(junctionDir, { recursive: true, force: true });

    // 5. Authentic Control-Plane exclusive create -> succeeds; then operator modifies its bytes -> rollback MUST refuse deletion!
    await mgr.createControlPlaneTaskOwnedFile({ slot, repoRelativePath: validRel, content: validBytes });
    writeFileSync(validAbs, "// operator edited this file after recording!\n", "utf8");
    const rbRes = await mgr.rollbackFailedTaskUnderFencedLease({
      slot,
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-rec", confirmNoUserChanges: true
    });
    assert.equal(rbRes.status, "recovery_blocked");
    assert.equal(rbRes.errorCode, "WT_ROLLBACK_PROVENANCE_UNCERTAIN");
    assert.equal(readFileSync(validAbs, "utf8"), "// operator edited this file after recording!\n");
    rmSync(validAbs);
  } finally {
    sandbox.cleanup();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("REAUDIT3-F01-02: Missing recovery archive file throws typed WT_RECOVERY_EVIDENCE_FAILED and O_EXCL conflict throws typed WT_RESTORE_CONFLICT", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "gf-p4t04-errnorm-"));
  const sandbox = createIsolatedGitSandbox();
  try {
    const rt = createTransactionalSafetyRuntime({
      initialTaskState: "Failed",
      taskScope: ["Assets/Scripts/NormTarget.cs"]
    });
    const lm = new ResourceLeaseManager(rt.db, rt.repos);
    const mgr = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const lease = await lm.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-norm", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-norm"
    });
    const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
    await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-norm" });
    writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "NormTarget.cs"), "// norm target\n", "utf8");
    const rb = await mgr.rollbackFailedTaskUnderFencedLease({
      slot,
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-norm", confirmNoUserChanges: true
    });
    assert.equal(rb.status, "rolled_back_clean");

    // 1. Delete archived blob file -> restoreRecoveryEvidenceBundle MUST throw typed WorktreeError("WT_RECOVERY_EVIDENCE_FAILED") (not raw ENOENT!)
    const manifest = JSON.parse(readFileSync(rb.preservedManifestPath, "utf8"));
    const archiveBlobPath = manifest.archivedUntrackedFiles[0].archiveFilePath;
    const savedBlob = readFileSync(archiveBlobPath);
    rmSync(archiveBlobPath);

    const outMissing = join(scratch, "out-missing");
    mkdirSync(outMissing, { recursive: true });
    await assert.rejects(
      () => restoreRecoveryEvidenceBundle({ manifestPath: rb.preservedManifestPath, targetWorktreePath: outMissing }),
      (err) => err instanceof WorktreeError && err.code === "WT_RECOVERY_EVIDENCE_FAILED" && /ENOENT|missing/i.test(err.message)
    );

    // 2. Restore blob, pre-create target file -> MUST throw typed WorktreeError("WT_RESTORE_CONFLICT") (not raw EEXIST!)
    writeFileSync(archiveBlobPath, savedBlob);
    const outConflict = join(scratch, "out-conflict");
    mkdirSync(join(outConflict, "Assets", "Scripts"), { recursive: true });
    writeFileSync(join(outConflict, "Assets", "Scripts", "NormTarget.cs"), "// concurrent operator file\n", "utf8");
    await assert.rejects(
      () => restoreRecoveryEvidenceBundle({ manifestPath: rb.preservedManifestPath, targetWorktreePath: outConflict }),
      (err) => err instanceof WorktreeError && err.code === "WT_RESTORE_CONFLICT"
    );
    assert.equal(readFileSync(join(outConflict, "Assets", "Scripts", "NormTarget.cs"), "utf8"), "// concurrent operator file\n");
  } finally {
    sandbox.cleanup();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("REAUDIT3-F02-01, F02-02 & F02-04 (Windows Job Host): Pre-RESUME abort/lease/timeout/host-crash/protocol-violation/EOF never execute child, executable allowlist enforced, and short-lived non-conhost descendant caught immediately", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "gf-p4t04-re3-job-"));
  const createdPids = [];
  try {
    // 0. Public index.ts MUST NOT export WIN32_JOB_HOST_PS_SCRIPT or executeInWindowsJobObjectForTest!
    const publicExports = await import("../dist/index.js");
    assert.equal("WIN32_JOB_HOST_PS_SCRIPT" in publicExports, false, "WIN32_JOB_HOST_PS_SCRIPT MUST NOT be publicly exported!");
    assert.equal("executeInWindowsJobObject" in publicExports, false, "Unrestricted executeInWindowsJobObject MUST NOT be publicly exported!");
    assert.equal("executeInWindowsJobObjectForTest" in publicExports, false, "Test harness MUST NOT be publicly exported!");

    // 1. REAUDIT3-F02-04: Production executable allowlist rejects non-Git executables unconditionally!
    const disallowRes = await executeGitInWindowsJobObject({
      executable: "cmd.exe",
      args: ["/c", "echo should-not-run"],
      cwd: scratch,
      env: process.env,
      timeoutMs: 5_000,
      killVerifyTimeoutMs: 2_000,
      leaseCheckIntervalMs: 100
    });
    assert.equal(disallowRes.ok, false);
    assert.equal(disallowRes.stage, "executable_not_allowed");
    assert.equal(disallowRes.resumed, false);

    // 2. REAUDIT3-F02-01: Abort BEFORE RESUME (in two-phase handshake) -> child NEVER writes sentinel!
    {
      const sentinel = join(scratch, "pre-resume-abort.txt");
      const ac = new AbortController();
      const res = await executeInWindowsJobObjectForTest({
        executable: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN")`],
        cwd: scratch,
        env: process.env,
        timeoutMs: 15_000,
        killVerifyTimeoutMs: 5_000,
        abortSignal: ac.signal,
        leaseCheckIntervalMs: 100,
        allowNonGitExecutableInTest: true,
        beforeResumeHookInTest: async () => {
          ac.abort();
        }
      });
      assert.equal(res.interruptReason, "aborted");
      assert.equal(res.resumed, false);
      assert.equal(res.jobEmptyConfirmed, true);
      assert.equal(existsSync(sentinel), false, "Suspended child MUST NEVER run when aborted before RESUME!");
    }

    // 3. REAUDIT3-F02-01: Lease expiry BEFORE RESUME -> child NEVER writes sentinel!
    {
      const sentinel = join(scratch, "pre-resume-lease.txt");
      let leaseValid = true;
      const res = await executeInWindowsJobObjectForTest({
        executable: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN")`],
        cwd: scratch,
        env: process.env,
        timeoutMs: 15_000,
        killVerifyTimeoutMs: 5_000,
        verifyLeaseStillValid: async () => leaseValid,
        leaseCheckIntervalMs: 100,
        allowNonGitExecutableInTest: true,
        beforeResumeHookInTest: async () => {
          leaseValid = false;
        }
      });
      assert.equal(res.interruptReason, "lease_expired");
      assert.equal(res.resumed, false);
      assert.equal(res.jobEmptyConfirmed, true);
      assert.equal(existsSync(sentinel), false, "Suspended child MUST NEVER run when lease expires before RESUME!");
    }

    // 4. REAUDIT3-F02-01: Startup-window timeout (100ms < PowerShell Add-Type boot) -> child NEVER executes, returns timeout!
    {
      const sentinel = join(scratch, "startup-timeout.txt");
      const res = await executeInWindowsJobObjectForTest({
        executable: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN")`],
        cwd: scratch,
        env: process.env,
        timeoutMs: 100,
        killVerifyTimeoutMs: 5_000,
        leaseCheckIntervalMs: 100,
        allowNonGitExecutableInTest: true
      });
      assert.equal(res.interruptReason, "timeout");
      assert.equal(res.resumed, false);
      assert.equal(existsSync(sentinel), false, "Child MUST NEVER execute when startup timeout expires before RESUME!");
    }

    // 5. REAUDIT3-F02-01: Host crash before RESUME -> child NEVER executes, fails closed (ok === false)!
    {
      const sentinel = join(scratch, "host-crash.txt");
      const res = await executeInWindowsJobObjectForTest({
        executable: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN")`],
        cwd: scratch,
        env: process.env,
        timeoutMs: 15_000,
        killVerifyTimeoutMs: 5_000,
        leaseCheckIntervalMs: 100,
        allowNonGitExecutableInTest: true,
        beforeResumeHookInTest: async ({ killHost }) => {
          killHost();
          // Give OS a brief beat to tear down host & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
          await new Promise((r) => setTimeout(r, 150));
        }
      });
      assert.equal(res.ok, false);
      assert.equal(res.resumed, false);
      assert.equal(existsSync(sentinel), false, "Suspended child MUST die via KILL_ON_JOB_CLOSE when host crashes before RESUME!");
    }

    // 6. REAUDIT3-F02-01: Invalid/duplicate RESUME control line -> host detects protocolViolation and terminates Job!
    {
      const sentinel = join(scratch, "protocol-violation.txt");
      const res = await executeInWindowsJobObjectForTest({
        executable: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN")`],
        cwd: scratch,
        env: process.env,
        timeoutMs: 15_000,
        killVerifyTimeoutMs: 5_000,
        leaseCheckIntervalMs: 100,
        allowNonGitExecutableInTest: true,
        beforeResumeHookInTest: async ({ sendRawControlLine }) => {
          sendRawControlLine("RESUME wrong-forged-nonce");
          await new Promise((r) => setTimeout(r, 150));
        }
      });
      assert.equal(res.protocolViolation, true);
      assert.equal(res.resumed, false);
      assert.equal(existsSync(sentinel), false, "Invalid RESUME nonce MUST terminate Job without resuming child!");
    }

    // 7. REAUDIT3-F02-02: Stdin EOF before RESUME -> C# controlThread detects EOF, terminates Job immediately, never throws EPIPE!
    {
      const sentinel = join(scratch, "stdin-eof.txt");
      const res = await executeInWindowsJobObjectForTest({
        executable: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN")`],
        cwd: scratch,
        env: process.env,
        timeoutMs: 15_000,
        killVerifyTimeoutMs: 5_000,
        leaseCheckIntervalMs: 100,
        allowNonGitExecutableInTest: true,
        beforeResumeHookInTest: async ({ closeStdin }) => {
          closeStdin();
          await new Promise((r) => setTimeout(r, 150));
        }
      });
      assert.equal(res.supervisorDisconnected, true);
      assert.equal(res.resumed, false);
      assert.equal(existsSync(sentinel), false, "Stdin EOF MUST terminate suspended Job before RESUME!");
    }

    // 8. REAUDIT3-F02-04: Short-lived non-conhost descendant surviving root exit for ~90ms MUST be caught IMMEDIATELY (zero 150ms blind window)!
    {
      const childPidFile = join(scratch, "short-desc.pid");
      const escapedSentinel = join(scratch, "short-desc-escaped.txt");
      const descScript = `
        setTimeout(() => {
          require("node:fs").writeFileSync(${JSON.stringify(escapedSentinel)}, "ESCAPED_90MS", "utf8");
          process.exit(0);
        }, 90);
      `;
      const rootScript = `
        const { spawn } = require("node:child_process");
        const { writeFileSync } = require("node:fs");
        const c = spawn(process.execPath, ["-e", ${JSON.stringify(descScript)}], {
          stdio: "ignore",
          detached: true,
          windowsHide: true
        });
        writeFileSync(${JSON.stringify(childPidFile)}, String(c.pid), "utf8");
        c.unref();
        process.exit(0);
      `;
      const nodeRunner = createTestNodeJobRunner();
      const res = await nodeRunner.execSupervised({
        args: ["-e", rootScript],
        cwd: scratch,
        timeoutMs: 15_000,
        killVerifyTimeoutMs: 5_000
      });
      if (existsSync(childPidFile)) {
        const cpid = Number.parseInt(readFileSync(childPidFile, "utf8").trim(), 10);
        if (Number.isInteger(cpid) && cpid > 0) createdPids.push(cpid);
      }
      assert.equal(res.kernelContainmentUsed, true);
      assert.equal(res.outcome, "pid_still_alive", "Short-lived 90ms non-conhost descendant MUST be caught immediately without a 150ms grace window!");
      assert.equal(res.uncertain, true);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(existsSync(escapedSentinel), false, "90ms non-conhost descendant MUST be killed before writing sentinel!");
    }
  } finally {
    for (const pid of createdPids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already terminated.
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("REAUDIT3-F02-03: Git attribution resolves relative --git-dir after -C, relative -c core.worktree against GIT_DIR, linked worktree/common gitdir, drive-relative paths, and Win32 quote escaping", async () => {
  const targetSlot = "D:\\worktrees\\slot-1";

  // 1. Relative `--git-dir` after `-C`: `-C D:\worktrees\slot-2 --git-dir=..\slot-1\.git` -> ACTIVE CONFLICT (NOT dismissed as disjoint!)
  {
    const detector = new WindowsGitProcessDetector({
      platform: "win32",
      listGitProcesses: async () => [
        { pid: 9301, name: "git.exe", commandLine: `"git.exe" -C D:\\worktrees\\slot-2 --git-dir=..\\slot-1\\.git status` }
      ]
    });
    const probe = await detector.findActiveGitProcesses(targetSlot);
    assert.equal(probe.activeProcesses.length, 1, "Relative --git-dir resolving into slot-1 MUST be detected as active conflict!");
  }

  // 2. Relative `-c core.worktree=..\other` WITHOUT explicit `--git-dir` -> MUST fail closed (probeReliable: false)!
  {
    const detector = new WindowsGitProcessDetector({
      platform: "win32",
      listGitProcesses: async () => [
        { pid: 9302, name: "git.exe", commandLine: `"git.exe" -C D:\\worktrees\\slot-2 -c core.worktree=..\\other status` }
      ]
    });
    const probe = await detector.findActiveGitProcesses(targetSlot);
    assert.equal(probe.probeReliable, false, "Relative -c core.worktree without explicit --git-dir MUST fail closed!");
  }

  // 3. Relative `-c core.worktree=..` WITH `--git-dir=D:\worktrees\slot-1\.git` -> resolves against GIT_DIR to D:\worktrees\slot-1 -> ACTIVE CONFLICT!
  {
    const detector = new WindowsGitProcessDetector({
      platform: "win32",
      listGitProcesses: async () => [
        { pid: 9303, name: "git.exe", commandLine: `"git.exe" -C D:\\other --git-dir=D:\\worktrees\\slot-1\\.git -c core.worktree=.. status` }
      ]
    });
    const probe = await detector.findActiveGitProcesses(targetSlot);
    assert.equal(probe.activeProcesses.length, 1, "Relative -c core.worktree=.. against slot-1 GIT_DIR MUST detect conflict!");
  }

  // 4. Drive-relative path `-C D:slot-1` -> MUST fail closed!
  {
    const detector = new WindowsGitProcessDetector({
      platform: "win32",
      listGitProcesses: async () => [
        { pid: 9304, name: "git.exe", commandLine: `"git.exe" -C D:slot-1 status` }
      ]
    });
    const probe = await detector.findActiveGitProcesses(targetSlot);
    assert.equal(probe.probeReliable, false, "Windows drive-relative path D:slot-1 MUST fail closed!");
  }

  // 5. Real linked worktree `.git` file + `commondir` inspection!
  const sandbox = createIsolatedGitSandbox();
  try {
    const linkedWorktreeGitDir = join(sandbox.repoRoot, ".git", "worktrees", "slot-1");
    const commonGitDir = join(sandbox.repoRoot, ".git");
    assert.equal(existsSync(linkedWorktreeGitDir), true);

    // 5a. Process targeting linked worktreeGitDir (`<repoRoot>\.git\worktrees\slot-1`) even with `-C D:\other` -> ACTIVE CONFLICT!
    const linkedDetector = new WindowsGitProcessDetector({
      platform: "win32",
      listGitProcesses: async () => [
        { pid: 9305, name: "git.exe", commandLine: `"git.exe" -C D:\\completely-other --git-dir="${linkedWorktreeGitDir}" status` }
      ]
    });
    const linkedProbe = await linkedDetector.findActiveGitProcesses(sandbox.slot1Path);
    assert.equal(linkedProbe.activeProcesses.length, 1, "Process targeting linked worktree gitdir MUST be detected as active conflict!");

    // 5b. Process targeting shared commonGitDir (`<repoRoot>\.git`) -> MUST fail closed (probeReliable: false)!
    const commonDetector = new WindowsGitProcessDetector({
      platform: "win32",
      listGitProcesses: async () => [
        { pid: 9306, name: "git.exe", commandLine: `"git.exe" -C D:\\completely-other --git-dir="${commonGitDir}" gc` }
      ]
    });
    const commonProbe = await commonDetector.findActiveGitProcesses(sandbox.slot1Path);
    assert.equal(commonProbe.probeReliable, false, "Process targeting shared commonGitDir MUST fail closed!");
    assert.equal(commonProbe.activeProcesses.length, 1);

    // 5c. Proven-disjoint process targeting unrelated repo + worktree -> passes cleanly!
    const disjointDetector = new WindowsGitProcessDetector({
      platform: "win32",
      listGitProcesses: async () => [
        { pid: 9307, name: "git.exe", commandLine: `"git.exe" -C "C:\\unrelated-repo-xyz" --git-dir="C:\\unrelated-repo-xyz\\.git" status` }
      ]
    });
    const disjointProbe = await disjointDetector.findActiveGitProcesses(sandbox.slot1Path);
    assert.equal(disjointProbe.probeReliable, true);
    assert.equal(disjointProbe.activeProcesses.length, 0);
  } finally {
    sandbox.cleanup();
  }

  // 6. Win32 escaped quotes `\"` parsing doesn't split incorrectly
  const escapedAnalysis = analyzeGitCommandWorktreeAttribution(
    `"git.exe" -C "D:\\other-repo" commit -m "fix \\"quote\\" bug"`
  );
  assert.equal(escapedAnalysis.parseReliable, true);
  assert.equal(escapedAnalysis.resolvedWorkTreePath?.toLowerCase(), "d:\\other-repo");
});

test("REAUDIT4-F01-01: Forged plain-object receipts, matching SHA-256/taskId/fencingToken, lockfile tampering, and process restart fail closed — preserving Assets/Scripts/HumanNotes.cs inside Assets/Scripts/**", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    const rt = createTransactionalSafetyRuntime({
      initialTaskState: "Failed",
      taskScope: ["Assets/Scripts/**"]
    });
    const lm = new ResourceLeaseManager(rt.db, rt.repos);
    const mgr = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const lease = await lm.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-forged", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-forged"
    });
    const slot = {
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      gitBranch: "feat/safety-repair",
      slotId: "slot-1",
      lease: toLeaseClaimToken(lease)
    };
    await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-forged" });

    // Critical regression scenario: operator creates Assets/Scripts/HumanNotes.cs while wildcard task is running!
    const humanRel = "Assets/Scripts/HumanNotes.cs";
    const humanBytes = Buffer.from("// IMPORTANT OPERATOR NOTES — DO NOT DELETE\n", "utf8");
    const humanAbs = join(sandbox.slot1Path, humanRel);
    writeFileSync(humanAbs, humanBytes);
    const humanSha = sha256Buffer(humanBytes);

    const lockPath = join(sandbox.worktreesRoot, ".locks", "slot-1.lock.json");
    const lockBeforeForged = readFileSync(lockPath, "utf8");

    // 1-7. Worker hashes HumanNotes.cs and attempts EVERY forged receipt variant (control_plane_tool, worker_artifact_receipt, matching SHA-256/taskId/attemptId/fencingToken, custom issuedBy) -> ALL REJECTED!
    for (const source of ["control_plane_tool", "worker_artifact_receipt"]) {
      for (const issuedBy of ["control-plane-fs-tool", "FixedWorktreeManager:slot-1", "worker-1"]) {
        await assert.rejects(
          () =>
            mgr.recordVerifiedTaskOwnedPaths({
              slot,
              paths: [humanRel],
              receipt: {
                receiptId: `forged-${source}-${issuedBy}`,
                source,
                issuedBy,
                taskId: slot.lease.taskId,
                attemptId: slot.lease.attemptId,
                fencingToken: slot.lease.fencingToken,
                fileDigests: { [humanRel]: humanSha }
              }
            }),
          (err) => err instanceof WorktreeError && err.code === "WT_ROLLBACK_PROVENANCE_UNCERTAIN",
          `Forged plain-object receipt (source=${source}, issuedBy=${issuedBy}) MUST be rejected!`
        );
      }
    }
    // Lockfile MUST remain completely unmodified by forged receipt attempts!
    assert.equal(readFileSync(lockPath, "utf8"), lockBeforeForged, "Forged receipts MUST NOT modify slot lockfile!");

    // 8. Even calling createControlPlaneTaskOwnedFile on existing HumanNotes.cs MUST refuse via O_EXCL (never overwrites or claims existing operator file)!
    await assert.rejects(
      () => mgr.createControlPlaneTaskOwnedFile({ slot, repoRelativePath: humanRel, content: "// hijacked" }),
      (err) => err instanceof WorktreeError && err.code === "WT_RESTORE_CONFLICT"
    );
    assert.deepEqual(readFileSync(humanAbs), humanBytes, "Existing operator file MUST remain untouched!");

    // 9. Direct on-disk lockfile tampering injecting a fake VerifiedTaskOwnedFileRecord with valid live SHA-256 & forged ownershipMac -> rollback MUST reject & preserve HumanNotes.cs!
    const tamperedLock = JSON.parse(readFileSync(lockPath, "utf8"));
    tamperedLock.recordedTaskOwnedFiles = [
      {
        repoRelativePath: humanRel,
        sha256: humanSha,
        byteLength: humanBytes.length,
        dev: 0,
        ino: 0,
        mtimeMs: Date.now(),
        recordedAtMs: Date.now(),
        provenanceSource: "control_plane_exclusive_create",
        receiptId: "cp-excl-forged-on-disk",
        issuedBy: "FixedWorktreeManager:slot-1",
        ownershipMac: "f".repeat(64)
      }
    ];
    writeFileSync(lockPath, JSON.stringify(tamperedLock, null, 2), "utf8");

    const rbBlocked = await mgr.rollbackFailedTaskUnderFencedLease({
      slot,
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-forged", confirmNoUserChanges: true
    });
    assert.equal(rbBlocked.status, "recovery_blocked", "Rollback MUST fail closed on tampered/unauthenticated ownership!");
    assert.equal(rbBlocked.errorCode, "WT_ROLLBACK_PROVENANCE_UNCERTAIN");
    assert.equal(rbBlocked.leasesReleased, false);
    assert.equal(rbBlocked.leasesBlockedForRecovery, true);
    assert.deepEqual(readFileSync(humanAbs), humanBytes, "HumanNotes.cs MUST NOT be deleted after ownership failure!");
    rmSync(humanAbs);

    // 10. Process restart / new FixedWorktreeManager instance without ephemeral HMAC key fails closed on wildcard file,
    //     while legitimate same-instance Control-Plane exclusive creation succeeds and rolls back losslessly!
    const rt2 = createTransactionalSafetyRuntime({
      initialTaskState: "Failed",
      taskScope: ["Assets/Scripts/**"]
    });
    const lm2 = new ResourceLeaseManager(rt2.db, rt2.repos);
    const mgr2a = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt2.db, repos: rt2.repos, leaseManager: lm2, leaseGuard: lm2, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const lease2 = await lm2.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-auth", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-auth"
    });
    const slot2 = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease2) };
    await mgr2a.prepareTaskOnFeatureBranch({ slot: slot2, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-auth" });

    const createdRel = "Assets/Scripts/AuthGen.cs";
    const createdRec = await mgr2a.createControlPlaneTaskOwnedFile({
      slot: slot2,
      repoRelativePath: createdRel,
      content: "// genuine Control-Plane created file\n"
    });
    assert.equal(createdRec.provenanceSource, "control_plane_exclusive_create");
    assert.match(createdRec.ownershipMac, /^[a-f0-9]{64}$/);

    // Simulated restart: a fresh manager instance lacks mgr2a's private in-memory HMAC key -> fails closed!
    const mgr2Restarted = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt2.db, repos: rt2.repos, leaseManager: lm2, leaseGuard: lm2, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const restartRes = await mgr2Restarted.rollbackFailedTaskUnderFencedLease({
      slot: slot2,
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-restart", confirmNoUserChanges: true
    });
    assert.equal(restartRes.status, "recovery_blocked", "Fresh manager without private HMAC key MUST fail closed!");
    assert.equal(restartRes.errorCode, "WT_ROLLBACK_PROVENANCE_UNCERTAIN");
    assert.equal(existsSync(join(sandbox.slot1Path, createdRel)), true);

    // Same authoritative Control-Plane manager (with a fresh lease/prepare) rolls back its exclusively created file cleanly!
    rmSync(join(sandbox.slot1Path, createdRel));
    const rt3 = createTransactionalSafetyRuntime({
      initialTaskState: "Failed",
      taskScope: ["Assets/Scripts/**"]
    });
    const lm3 = new ResourceLeaseManager(rt3.db, rt3.repos);
    const mgr3 = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt3.db, repos: rt3.repos, leaseManager: lm3, leaseGuard: lm3, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const lease3 = await lm3.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-ok", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-ok"
    });
    const slot3 = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease3) };
    await mgr3.prepareTaskOnFeatureBranch({ slot: slot3, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-ok" });
    await mgr3.createControlPlaneTaskOwnedFile({ slot: slot3, repoRelativePath: createdRel, content: "// genuine ok\n" });
    const okRes = await mgr3.rollbackFailedTaskUnderFencedLease({
      slot: slot3,
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-ok", confirmNoUserChanges: true
    });
    assert.equal(okRes.status, "rolled_back_clean");
    assert.equal(okRes.archivedUntrackedCount, 1);
    assert.equal(existsSync(join(sandbox.slot1Path, createdRel)), false);
  } finally {
    sandbox.cleanup();
  }
});

test("REAUDIT4-F02-01: Primary-repository Git commands (-C <repoRoot> gc/fetch/pack-refs/branch/worktree prune) and sibling worktrees sharing $GIT_COMMON_DIR are NEVER classified as disjoint, and rollback fails closed", async () => {
  const sandbox = createIsolatedGitSandbox();
  const otherRepoDir = mkdtempSync(join(tmpdir(), "gf-p4t04-disjoint-repo-"));
  const slot2Path = join(sandbox.worktreesRoot, "slot-2");
  try {
    // Create a second linked worktree (slot-2) sharing the same $GIT_COMMON_DIR and an unrelated separate repo!
    runGit(sandbox.repoRoot, ["worktree", "add", "-b", "feat/other-slot", slot2Path, "main"]);
    runGit(otherRepoDir, ["init", "-b", "main"]);
    runGit(otherRepoDir, ["config", "user.name", "Test"]);
    runGit(otherRepoDir, ["config", "user.email", "test@example.com"]);
    writeFileSync(join(otherRepoDir, "README.md"), "# unrelated\n", "utf8");
    runGit(otherRepoDir, ["add", "."]);
    runGit(otherRepoDir, ["commit", "-m", "init"]);

    // 1. ALL primary-repo commands targeting `<repoRoot>` (and subdirectory `<repoRoot>/Assets`) MUST NOT return `{ probeReliable: true, activeProcesses: [] }`!
    const sharedMetadataCommands = [
      `"git.exe" -C "${sandbox.repoRoot}" gc`,
      `"git.exe" -C "${sandbox.repoRoot}" fetch`,
      `"git.exe" -C "${sandbox.repoRoot}" pack-refs --all`,
      `"git.exe" -C "${sandbox.repoRoot}" branch -a`,
      `"git.exe" -C "${sandbox.repoRoot}" worktree prune`,
      `"git.exe" -C "${join(sandbox.repoRoot, "Assets")}" fetch`,
      `"git.exe" -C "${slot2Path}" gc`
    ];
    for (const cmd of sharedMetadataCommands) {
      const detector = new WindowsGitProcessDetector({
        platform: "win32",
        listGitProcesses: async () => [{ pid: 9401, name: "git.exe", commandLine: cmd }]
      });
      const probe = await detector.findActiveGitProcesses(sandbox.slot1Path);
      const falselyDisjoint = probe.probeReliable === true && probe.activeProcesses.length === 0;
      assert.equal(falselyDisjoint, false, `Shared-metadata command ${cmd} MUST NEVER be dismissed as disjoint!`);
      assert.equal(probe.probeReliable, false);
      assert.equal(probe.activeProcesses.length, 1);
    }

    // 2. End-to-end rollback caller fails CLOSED (keeps protected lease recovery_blocked) when `git.exe -C <repoRoot> gc` is active!
    const rt = createTransactionalSafetyRuntime({
      initialTaskState: "Failed",
      taskScope: ["Assets/Scripts/Player.cs"]
    });
    const lm = new ResourceLeaseManager(rt.db, rt.repos);
    const primaryGcDetector = new WindowsGitProcessDetector({
      platform: "win32",
      listGitProcesses: async () => [
        { pid: 9402, name: "git.exe", commandLine: `"git.exe" -C "${sandbox.repoRoot}" gc` }
      ]
    });
    const mgr = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: primaryGcDetector }
    );
    const lease = await lm.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-gc", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-gc"
    });
    const slot = { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) };
    await mgr.prepareTaskOnFeatureBranch({ slot, featureId: "safety-repair", taskRunId: RUN1_ID, actor: "w-gc" });
    writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// dirty\n", "utf8");
    const rbRes = await mgr.rollbackFailedTaskUnderFencedLease({
      slot,
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-gc", confirmNoUserChanges: true
    });
    assert.equal(rbRes.status, "recovery_blocked");
    assert.equal(rbRes.errorCode, "WT_GIT_PROBE_UNCERTAIN");
    assert.equal(rbRes.leasesReleased, false);
    assert.equal(rbRes.leasesBlockedForRecovery, true);
    runGit(sandbox.slot1Path, ["checkout", "--", "Assets/Scripts/Player.cs"]);

    // 3. Proven-disjoint Git process in a genuinely separate repository passes cleanly!
    const disjointDetector = new WindowsGitProcessDetector({
      platform: "win32",
      listGitProcesses: async () => [
        { pid: 9403, name: "git.exe", commandLine: `"git.exe" -C "${otherRepoDir}" status` }
      ]
    });
    const disjointProbe = await disjointDetector.findActiveGitProcesses(sandbox.slot1Path);
    assert.equal(disjointProbe.probeReliable, true);
    assert.equal(disjointProbe.activeProcesses.length, 0);
  } finally {
    sandbox.cleanup();
    rmSync(otherRepoDir, { recursive: true, force: true });
  }
});

test("REAUDIT4-F02-02: Production runner & Job Host reject cmd.exe, arbitrary renamed git.exe, and public bypass flags while allowing trusted PATH git.exe", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "gf-p4t04-allowlist-"));
  try {
    // 1. Public exports MUST NOT expose unrestricted Job host or test harness!
    const publicExports = await import("../dist/index.js");
    assert.equal("executeInWindowsJobObject" in publicExports, false);
    assert.equal("executeInWindowsJobObjectForTest" in publicExports, false);
    assert.equal("WIN32_JOB_HOST_PS_SCRIPT" in publicExports, false);

    // 2. Production SupervisedGitProcessRunner rejects cmd.exe (passing gitExecutable MUST NOT bypass allowlist!)
    const cmdRunner = new SupervisedGitProcessRunner({ gitExecutable: "cmd.exe" });
    const cmdRes = await cmdRunner.execSupervised({
      args: ["/c", "echo pwned"],
      cwd: scratch,
      timeoutMs: 5_000
    });
    assert.equal(cmdRes.outcome, "spawn_error");
    assert.equal(cmdRes.uncertain, true);
    assert.match(cmdRes.reason, /executable_not_allowed/i);

    // 3. Arbitrary renamed binary copied to `<scratch>/fake/git.exe` MUST be rejected!
    const fakeDir = join(scratch, "fake");
    mkdirSync(fakeDir, { recursive: true });
    const fakeGitExe = join(fakeDir, "git.exe");
    copyFileSync(process.execPath, fakeGitExe);
    const fakeCheck = resolveApprovedGitExecutablePath(fakeGitExe);
    assert.equal(fakeCheck.ok, false, "Renamed binary merely named git.exe MUST be rejected!");

    const fakeRunner = new SupervisedGitProcessRunner({ gitExecutable: fakeGitExe });
    const fakeRes = await fakeRunner.execSupervised({
      args: ["-e", "process.exit(0)"],
      cwd: scratch,
      timeoutMs: 5_000
    });
    assert.equal(fakeRes.outcome, "spawn_error");
    assert.match(fakeRes.reason, /executable_not_allowed/i);

    // 4. Attempting to smuggle `_testOnlyAllowNonGitExecutable: true` onto public executeGitInWindowsJobObject has ZERO effect!
    const smuggledRes = await executeGitInWindowsJobObject({
      executable: "cmd.exe",
      args: ["/c", "echo nope"],
      cwd: scratch,
      env: process.env,
      timeoutMs: 5_000,
      killVerifyTimeoutMs: 2_000,
      leaseCheckIntervalMs: 100,
      .../** @type {any} */ ({ _testOnlyAllowNonGitExecutable: true })
    });
    assert.equal(smuggledRes.ok, false);
    assert.equal(smuggledRes.stage, "executable_not_allowed");

    // 5. Trusted PATH git executable still resolves and runs cleanly inside real Windows Kernel Job Object!
    const trustedCheck = resolveApprovedGitExecutablePath("git");
    assert.equal(trustedCheck.ok, true);
    const gitRunner = new SupervisedGitProcessRunner();
    const okRes = await gitRunner.execSupervised({
      args: ["--version"],
      cwd: scratch,
      timeoutMs: 10_000
    });
    assert.equal(okRes.outcome, "completed");
    assert.equal(okRes.kernelContainmentUsed, true);
    assert.match(okRes.stdout, /git version/i);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("REAUDIT4-F02-03: Pre-aborted signal short-circuits without spawning PowerShell, Windows double-backslash quoting, trailing --config-env, CLI --git-dir precedence, and safe resumeGate teardown", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "gf-p4t04-re4-p2-"));
  try {
    // E2: Pre-aborted AbortSignal passed directly to executeGitInWindowsJobObject short-circuits immediately (zero PowerShell spawn!)
    const preAborted = new AbortController();
    preAborted.abort();
    const t0 = Date.now();
    const preAbortRes = await executeGitInWindowsJobObject({
      executable: "git",
      args: ["--version"],
      cwd: scratch,
      env: process.env,
      timeoutMs: 10_000,
      killVerifyTimeoutMs: 2_000,
      leaseCheckIntervalMs: 100,
      abortSignal: preAborted.signal
    });
    assert.equal(preAbortRes.ok, false);
    assert.equal(preAbortRes.stage, "aborted_before_spawn");
    assert.equal(preAbortRes.interruptReason, "aborted");
    assert.equal(preAbortRes.resumed, false);
    assert.ok(Date.now() - t0 < 500, "Pre-aborted signal MUST short-circuit without spawning PowerShell!");

    // E3: Windows consecutive backslashes before quote (`"D:\other-repo\\"`) parse accurately per CommandLineToArgvW!
    const dblSlashDisjoint = analyzeGitCommandWorktreeAttribution(
      `"git.exe" -C "D:\\other-repo\\\\" status`
    );
    assert.equal(dblSlashDisjoint.parseReliable, true);
    assert.equal(dblSlashDisjoint.resolvedWorkTreePath?.toLowerCase(), "d:\\other-repo");

    const dblSlashConflictDetector = new WindowsGitProcessDetector({
      platform: "win32",
      listGitProcesses: async () => [
        { pid: 9501, name: "git.exe", commandLine: `"git.exe" -C "D:\\worktrees\\slot-1\\\\" status` }
      ]
    });
    const dblSlashProbe = await dblSlashConflictDetector.findActiveGitProcesses("D:\\worktrees\\slot-1");
    assert.equal(dblSlashProbe.activeProcesses.length, 1);

    // E4: Trailing `--config-env` without argument fails closed (`parseReliable: false`)!
    const trailingCfgEnv = analyzeGitCommandWorktreeAttribution(`"git.exe" -C D:\\other --config-env`);
    assert.equal(trailingCfgEnv.parseReliable, false);
    assert.equal(trailingCfgEnv.hasUnresolvedTarget, true);

    // E5: CLI `--git-dir` takes precedence over env `GIT_DIR` for resolving relative `-c core.worktree=..`,
    //     while env `GIT_DIR` targeting the protected slot STILL triggers conflict detection!
    const cliPrecedence = analyzeGitCommandWorktreeAttribution(
      `"git.exe" --git-dir=D:\\worktrees\\slot-1\\.git -c core.worktree=.. status`,
      { GIT_DIR: "D:\\unrelated\\.git" }
    );
    assert.equal(cliPrecedence.parseReliable, true);
    assert.equal(cliPrecedence.resolvedWorkTreePath?.toLowerCase(), "d:\\worktrees\\slot-1");

    const envStillChecked = analyzeGitCommandWorktreeAttribution(
      `"git.exe" -C D:\\other --git-dir=D:\\other\\.git status`,
      { GIT_DIR: "D:\\worktrees\\slot-1\\.git" }
    );
    assert.ok(
      envStillChecked.explicitGitDirPaths.some((p) => p.toLowerCase() === "d:\\worktrees\\slot-1\\.git"),
      "Env GIT_DIR MUST still be recorded in explicitGitDirPaths to prevent false negatives!"
    );

    // E1: Rapid TERMINATE + EOF before RESUME cleanly finishes with structured result (zero ObjectDisposedException crash!)
    const sentinel = join(scratch, "e1-gate.txt");
    const gateRes = await executeInWindowsJobObjectForTest({
      executable: process.execPath,
      args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN")`],
      cwd: scratch,
      env: process.env,
      timeoutMs: 15_000,
      killVerifyTimeoutMs: 5_000,
      leaseCheckIntervalMs: 100,
      allowNonGitExecutableInTest: true,
      beforeResumeHookInTest: async ({ sendRawControlLine, closeStdin }) => {
        sendRawControlLine("TERMINATE");
        closeStdin();
        await new Promise((r) => setTimeout(r, 150));
      }
    });
    assert.equal(gateRes.resumed, false);
    assert.equal(gateRes.jobEmptyConfirmed, true);
    assert.equal(existsSync(sentinel), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
