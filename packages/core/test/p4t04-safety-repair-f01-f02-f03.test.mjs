import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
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
  extractExplicitAbsoluteGitTargetPaths,
  formatFeatureBranchLeaseKey,
  processIdentitiesMatch,
  restoreRecoveryEvidenceBundle,
  toLeaseClaimToken,
  toResourceLeaseToken
} from "../dist/index.js";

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
            active_spec_revision_id: REV1_ID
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
          activeSpecRevisionId: REV1_ID,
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
            decision: "approved",
            actor: "human-owner",
            note: "Approved",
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
    const textRel = "Assets/Scripts/Nested Dir/Player 日本語 [draft].cs";
    const binRel = "Assets/Scripts/Nested Dir/Deep/payload.bin";
    const textBytes = Buffer.from("// UTF-8 日本語 text with CRLF\r\npublic class Draft {}\r\n", "utf8");
    const binBytes = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x42, 0x00, 0xde, 0xad, 0xbe, 0xef]);

    mkdirSync(join(sandbox.slot1Path, "Assets", "Scripts", "Nested Dir", "Deep"), { recursive: true });
    writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// edited tracked\n", "utf8");
    writeFileSync(join(sandbox.slot1Path, textRel), textBytes);
    writeFileSync(join(sandbox.slot1Path, binRel), binBytes);

    const lease = await leaseManager.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-f01", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-f01"
    });

    const fencedRes = await manager.rollbackFailedTaskUnderFencedLease({
      slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-f01", confirmNoUserChanges: true,
      taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true }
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

    // 2. Offline rollback follows the EXACT same lossless scoped contract!
    const offlineBinRel = "Assets/Scripts/Offline/blob.bin";
    const offlineBinBytes = Buffer.from([0x10, 0x00, 0xaa, 0xbb, 0xcc, 0xff]);
    mkdirSync(join(sandbox.slot1Path, "Assets", "Scripts", "Offline"), { recursive: true });
    writeFileSync(join(sandbox.slot1Path, offlineBinRel), offlineBinBytes);

    const offlineRes = await manager.rollbackFailedTaskToBeforeRef({
      projectId: PROJECT_ID, featureRecordId: FEATURE_ID, specRevisionId: REV1_ID,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "human-op", confirmNoUserChanges: true,
      taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true }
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
      writeFileSync(targetFile, "// task content\n", "utf8");
      const rt = createTransactionalSafetyRuntime({ initialTaskState: "Failed" });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-chk", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-chk"
      });
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-chk", confirmNoUserChanges: true,
        taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true },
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
    }

    // 2. Archive write failure (A7): recoveryDiffsDir points to an existing regular file so mkdir/write fails!
    {
      const blockingFile = join(sandbox.root, "not-a-directory-blocker");
      writeFileSync(blockingFile, "block-mkdir", "utf8");
      const targetFile = join(sandbox.slot1Path, "Assets", "Scripts", "NewTaskFile.cs");
      writeFileSync(targetFile, "// survive write failure\n", "utf8");
      const rt = createTransactionalSafetyRuntime({ initialTaskState: "Failed" });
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
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-wf", confirmNoUserChanges: true,
        taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true }
      });
      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.leasesReleased, false);
      assert.equal(readFileSync(targetFile, "utf8"), "// survive write failure\n");
    }

    // 3. Inventory drift between archive capture and deletion (A8): new file appears before deletion!
    {
      const targetFile = join(sandbox.slot1Path, "Assets", "Scripts", "NewTaskFile.cs");
      const surpriseFile = join(sandbox.slot1Path, "Assets", "Scripts", "SurpriseLateFile.cs");
      writeFileSync(targetFile, "// archived content\n", "utf8");
      const rt = createTransactionalSafetyRuntime({ initialTaskState: "Failed" });
      const lm = new ResourceLeaseManager(rt.db, rt.repos);
      const mgr = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager: lm, leaseGuard: lm, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await lm.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-drift", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-drift"
      });
      const res = await mgr.rollbackFailedTaskUnderFencedLease({
        slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/safety-repair", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w-drift", confirmNoUserChanges: true,
        taskProvenance: { authorizedScope: ["Assets/Scripts/**"], cleanBeforeTaskStart: true },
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
    const nodeRunner = new SupervisedGitProcessRunner({
      gitExecutable: process.execPath
    });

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
