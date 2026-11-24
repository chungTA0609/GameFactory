import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CANONICAL_LOCK_TIERS,
  ChildProcessGitRunner,
  FixedWorktreeManager,
  ResourceLeaseManager,
  RuleBasedTaskDispatcher,
  SOURCE_BASELINE_AUDIT_EVENT_TYPES,
  SourceBaselineRepository,
  SourceBaselineVerificationService,
  WindowsWorktreeLivenessVerifier,
  WorkflowEngine,
  WorkflowError,
  WorkflowRecoveryService,
  WorktreeError,
  formatFeatureBranchLeaseKey,
  toLeaseClaimToken,
  toResourceLeaseToken
} from "../dist/index.js";

const PROJECT_ID = "16000000-0000-4000-8000-000000000001";
const FEATURE_ID = "26000000-0000-4000-8000-000000000001";
const REV1_ID = "36000000-0000-4000-8000-000000000001";
const TASK1_ID = "46000000-0000-4000-8000-000000000001";
const RUN1_ID = "56000000-0000-4000-8000-000000000001";
const ATTEMPT1_ID = "66000000-0000-4000-8000-000000000001";
const SNAP1 = "a".repeat(64);
const LOCAL_HOST = hostname();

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

function createDisposableWorktreeSandbox({ featureBranch = "feat/p4t06-recovery", createBranch = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gf-p4t06-"));
  const repoRoot = join(root, "repo");
  const worktreesRoot = join(root, "worktrees");
  const recoveryDir = join(root, "recovery-diffs");
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(worktreesRoot, { recursive: true });
  mkdirSync(recoveryDir, { recursive: true });

  runGit(repoRoot, ["init", "-b", "main"]);
  runGit(repoRoot, ["config", "user.name", "P4-T06 Test"]);
  runGit(repoRoot, ["config", "user.email", "p4t06@gamefactory.local"]);

  mkdirSync(join(repoRoot, "Assets", "Scripts"), { recursive: true });
  writeFileSync(join(repoRoot, "Assets", "Scripts", "Base.cs"), "public class Base {}\n", "utf8");
  writeFileSync(join(repoRoot, ".gitignore"), "Library/\nTemp/\nObj/\n", "utf8");
  runGit(repoRoot, ["add", "."]);
  runGit(repoRoot, ["commit", "-m", "initial base"]);

  const baseCommitSha = runGit(repoRoot, ["rev-parse", "HEAD"]);
  const baseTreeSha = runGit(repoRoot, ["rev-parse", "HEAD^{tree}"]);

  if (createBranch) {
    runGit(repoRoot, ["branch", featureBranch, baseCommitSha]);
  }

  const slot1Path = join(worktreesRoot, "slot-1");
  const slot2Path = join(worktreesRoot, "slot-2");
  if (createBranch) {
    runGit(repoRoot, ["worktree", "add", slot1Path, featureBranch]);
  } else {
    runGit(repoRoot, ["worktree", "add", "--detach", slot1Path, baseCommitSha]);
  }
  runGit(repoRoot, ["worktree", "add", "--detach", slot2Path, baseCommitSha]);
  mkdirSync(join(slot1Path, "Library"), { recursive: true });
  writeFileSync(join(slot1Path, "Library", "warm.bin"), "warm-cache\n", "utf8");

  return {
    root,
    repoRoot,
    worktreesRoot,
    recoveryDir,
    slot1Path,
    slot2Path,
    baseCommitSha,
    baseTreeSha,
    featureBranch,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

/**
 * Deterministic Tier A in-memory DB & repositories double for P4-T06 recovery tests.
 * Tracks SQL lock tiers, tasks, runs, attempts, leases, baselines, and audit_events.
 */
function createP4T06MockRuntime(options = {}) {
  const sqlLog = [];
  const state = {
    project: {
      id: PROJECT_ID,
      projectKey: "unity-mvp",
      name: "Unity MVP",
      repoRoot: options.repoRoot ?? "D:/repo",
      unityProjectPath: `${options.repoRoot ?? "D:/repo"}/unity`,
      unityEditorVersion: "6000.3.28f1",
      defaultReviewGateMode: "per_task",
      createdAt: "2026-11-24T00:00:00.000Z",
      updatedAt: "2026-11-24T00:00:00.000Z"
    },
    feature: {
      id: FEATURE_ID,
      projectId: PROJECT_ID,
      featureId: "p4t06-recovery",
      title: "P4-T06 Recovery",
      reviewGateMode: "per_task",
      gitBranch: options.featureBranch ?? "feat/p4t06-recovery",
      status: "spec_approved",
      activeSpecRevisionId: REV1_ID,
      createdAt: "2026-11-24T00:00:00.000Z",
      updatedAt: "2026-11-24T00:00:00.000Z"
    },
    revision: {
      id: REV1_ID,
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevision: "rev-0001",
      snapshotHash: SNAP1
    },
    task: {
      id: TASK1_ID,
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      taskKey: "T01",
      title: "Combat Loop",
      kind: "code_scene",
      complexity: "core_complex",
      handler: "codex",
      scope: ["Assets/Scripts/Base.cs", "Assets/Scripts/New.cs"],
      acceptance: ["Compiles cleanly"],
      outputs: null,
      maxTokens: 4000,
      maxTurns: 4,
      compileRetries: 1,
      priority: 1,
      isMilestone: false,
      isEndOfFeature: false,
      requiresHumanReview: true,
      currentState: options.initialTaskState ?? "Running",
      staticCheckStatus: options.initialStaticCheckStatus ?? null,
      latestCommitSha: null,
      createdAt: "2026-11-24T00:00:00.000Z",
      updatedAt: "2026-11-24T00:00:00.000Z"
    },
    run: {
      id: RUN1_ID,
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      taskId: TASK1_ID,
      runNumber: 1,
      idempotencyKey: "run-1",
      status: options.initialRunStatus ?? "running",
      beforeTaskRef: options.beforeTaskRef ?? null,
      commitSha: null,
      startedAt: "2026-11-24T00:01:00.000Z",
      finishedAt: null,
      createdAt: "2026-11-24T00:00:00.000Z",
      updatedAt: "2026-11-24T00:01:00.000Z"
    },
    attempts: [
      {
        id: ATTEMPT1_ID,
        taskRunId: RUN1_ID,
        taskId: TASK1_ID,
        specRevisionId: REV1_ID,
        attemptNumber: 1,
        attemptKind: "initial",
        state: options.initialTaskState ?? "Running",
        idempotencyKey: "att-1",
        humanFeedback: null,
        sourceReviewActionId: null,
        errorSlice: null,
        beforeTaskRef: options.beforeTaskRef ?? null,
        commitSha: options.initialCommitSha ?? null,
        startedAt: "2026-11-24T00:01:00.000Z",
        finishedAt: null,
        createdAt: "2026-11-24T00:00:00.000Z",
        updatedAt: "2026-11-24T00:01:00.000Z"
      }
    ],
    leases: new Map(),
    baselines: [],
    auditEvents: []
  };

  function addLease(partial) {
    const lease = {
      id: partial.id ?? randomUUID(),
      projectId: partial.projectId ?? PROJECT_ID,
      resourceType: partial.resourceType ?? "unity_editor",
      resourceKey: partial.resourceKey ?? `${PROJECT_ID}:slot-1`,
      slotId: partial.slotId ?? "slot-1",
      holderId: partial.holderId ?? "worker-1",
      fencingToken: partial.fencingToken ?? 1,
      taskId: partial.taskId !== undefined ? partial.taskId : TASK1_ID,
      attemptId: partial.attemptId !== undefined ? partial.attemptId : ATTEMPT1_ID,
      ownerPid: partial.ownerPid !== undefined ? partial.ownerPid : 999999,
      ownerHostname: partial.ownerHostname !== undefined ? partial.ownerHostname : LOCAL_HOST,
      status: partial.status ?? "active",
      acquiredAt: "2026-11-24T00:00:00.000Z",
      heartbeatAt: "2026-11-24T00:01:00.000Z",
      expiresAt: partial.expiresAt ?? new Date(Date.now() + 120_000).toISOString(),
      releasedAt: partial.releasedAt ?? null,
      recoveryReason: partial.recoveryReason ?? null,
      recoveredBy: partial.recoveredBy ?? null,
      recoveredAt: partial.recoveredAt ?? null
    };
    state.leases.set(lease.id, lease);
    return lease;
  }

  const executor = {
    async query(sql, params = []) {
      const compact = sql.replace(/\s+/g, " ").trim();
      sqlLog.push(compact);

      if (compact.startsWith("SELECT id, project_id, active_spec_revision_id FROM features")) {
        return {
          rows: [
            {
              id: state.feature.id,
              project_id: state.feature.projectId,
              active_spec_revision_id: state.feature.activeSpecRevisionId
            }
          ],
          rowCount: 1
        };
      }
      if (compact.startsWith("SELECT id FROM spec_revisions")) {
        return { rows: [{ id: state.revision.id }], rowCount: 1 };
      }
      if (compact.startsWith("SELECT id FROM spec_approvals")) {
        return { rows: [{ id: "appr-1" }], rowCount: 1 };
      }
      if (compact.startsWith("SELECT id FROM spec_revision_source_baselines")) {
        const rows = state.baselines
          .filter((b) => b.spec_revision_id === params[0])
          .map((b) => ({ id: b.id }));
        return { rows, rowCount: rows.length };
      }
      if (compact.startsWith("SELECT * FROM spec_revision_source_baselines") || compact.includes("FROM spec_revision_source_baselines")) {
        const rows = state.baselines.filter((b) => b.spec_revision_id === params[0]);
        return { rows, rowCount: rows.length };
      }
      if (compact.startsWith("SELECT id FROM tasks WHERE id = $1 FOR UPDATE")) {
        return { rows: state.task.id === params[0] ? [{ id: state.task.id }] : [], rowCount: 1 };
      }
      if (compact.startsWith("SELECT id FROM task_runs WHERE id = $1 FOR UPDATE")) {
        return { rows: state.run.id === params[0] ? [{ id: state.run.id }] : [], rowCount: 1 };
      }
      if (compact.startsWith("SELECT id FROM task_attempts WHERE id = $1 FOR UPDATE")) {
        const found = state.attempts.find((a) => a.id === params[0]);
        return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
      }
      if (compact.startsWith("UPDATE tasks SET latest_commit_sha = $1")) {
        state.task.latestCommitSha = params[0];
        return { rows: [], rowCount: 1 };
      }
      if (compact.startsWith("UPDATE task_runs SET commit_sha = $1")) {
        state.run.commitSha = params[0];
        return { rows: [], rowCount: 1 };
      }
      if (compact.startsWith("UPDATE task_attempts SET commit_sha = $1")) {
        const att = state.attempts.find((a) => a.id === params[1]);
        if (att) att.commitSha = params[0];
        return { rows: [], rowCount: att ? 1 : 0 };
      }
      if (compact.startsWith("UPDATE tasks SET current_state = $1")) {
        state.task.currentState = params[0];
        return { rows: [], rowCount: 1 };
      }
      if (compact.startsWith("UPDATE tasks SET current_state = 'Blocked'")) {
        state.task.currentState = "Blocked";
        return { rows: [], rowCount: 1 };
      }
      if (compact.startsWith("UPDATE task_runs SET status =")) {
        return { rows: [], rowCount: 1 };
      }
      if (compact.startsWith("UPDATE task_attempts SET state =")) {
        return { rows: [], rowCount: 1 };
      }
      if (compact.includes("FROM audit_events") && compact.startsWith("SELECT")) {
        const rows = state.auditEvents
          .filter((e) => e.specRevisionId === params[0] && e.eventType === params[1])
          .map((e) => ({
            id: e.id,
            project_id: e.projectId,
            feature_record_id: e.featureRecordId,
            spec_revision_id: e.specRevisionId,
            task_id: e.taskId,
            attempt_id: e.attemptId,
            review_action_id: e.reviewActionId,
            event_type: e.eventType,
            actor: e.actor,
            payload_json: e.payload,
            created_at: e.createdAt
          }));
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    }
  };

  const db = {
    query: executor.query,
    async withTransaction(fn) {
      const snapTask = structuredClone(state.task);
      const snapRun = structuredClone(state.run);
      const snapAttempts = structuredClone(state.attempts);
      const snapLeases = new Map(structuredClone([...state.leases.entries()]));
      const snapAudits = structuredClone(state.auditEvents);
      try {
        return await fn(executor);
      } catch (err) {
        state.task = snapTask;
        state.run = snapRun;
        state.attempts = snapAttempts;
        state.leases = snapLeases;
        state.auditEvents = snapAudits;
        throw err;
      }
    },
    async close() {}
  };

  const sourceBaselines = new SourceBaselineRepository(db);

  const repos = {
    projects: {
      async getProjectById(id) {
        return id === PROJECT_ID ? state.project : undefined;
      },
      async getFeatureById(id) {
        return id === FEATURE_ID ? state.feature : undefined;
      },
      async getFeatureByKey(pid, fkey) {
        return pid === PROJECT_ID && fkey === state.feature.featureId ? state.feature : undefined;
      }
    },
    specRevisions: {
      async getSpecRevisionById(id) {
        return id === REV1_ID ? state.revision : undefined;
      },
      async getApprovedSpecRevision(id) {
        return id === REV1_ID
          ? {
              id: "appr-1",
              projectId: PROJECT_ID,
              featureRecordId: FEATURE_ID,
              specRevisionId: REV1_ID,
              specRevision: "rev-0001",
              snapshotHash: SNAP1,
              decision: "approved",
              actor: "human-owner",
              note: null,
              idempotencyKey: "spec-appr-1",
              decidedAt: "2026-11-24T00:00:00.000Z"
            }
          : undefined;
      }
    },
    sourceBaselines,
    tasks: {
      async getTaskById(id) {
        return id === state.task.id ? { ...state.task } : undefined;
      },
      async getAttemptById(id) {
        const found = state.attempts.find((a) => a.id === id);
        return found ? { ...found } : undefined;
      },
      async getLatestAttemptForTask(taskId) {
        if (taskId !== state.task.id) return undefined;
        return { ...state.attempts[state.attempts.length - 1] };
      },
      async listAttemptsByTask(taskId) {
        return taskId === state.task.id ? state.attempts.map((a) => ({ ...a })) : [];
      }
    },
    telemetryLeases: {
      async appendAuditEvent(evt) {
        const record = {
          id: evt.id ?? randomUUID(),
          projectId: evt.projectId,
          featureRecordId: evt.featureRecordId ?? null,
          specRevisionId: evt.specRevisionId ?? null,
          taskId: evt.taskId ?? null,
          attemptId: evt.attemptId ?? null,
          reviewActionId: evt.reviewActionId ?? null,
          eventType: evt.eventType,
          actor: evt.actor,
          payload: evt.payload ?? {},
          createdAt: new Date().toISOString()
        };
        state.auditEvents.push(record);
        return record;
      },
      async getLeaseById(id) {
        const lease = state.leases.get(id);
        return lease ? { ...lease } : undefined;
      },
      async listAllHoldingLeases(resourceType) {
        return [...state.leases.values()]
          .filter(
            (l) =>
              l.resourceType === resourceType &&
              (l.status === "active" || l.status === "recovery_blocked")
          )
          .map((l) => ({ ...l }));
      },
      async listHoldingLeasesForSlot(projectId, slotId) {
        return [...state.leases.values()]
          .filter(
            (l) =>
              l.projectId === projectId &&
              l.slotId === slotId &&
              (l.status === "active" || l.status === "recovery_blocked")
          )
          .map((l) => ({ ...l }));
      },
      async verifyActiveLease(input) {
        const lease = state.leases.get(input.leaseId);
        if (!lease) return undefined;
        if (
          lease.status !== "active" ||
          lease.holderId !== input.holderId ||
          lease.fencingToken !== input.fencingToken ||
          lease.slotId !== input.slotId ||
          lease.taskId !== input.taskId ||
          lease.attemptId !== input.attemptId ||
          Date.parse(lease.expiresAt) <= Date.now()
        ) {
          return undefined;
        }
        return { ...lease };
      },
      async markLeaseRecoveryBlocked(leaseId, holderId, fencingToken, reason) {
        const lease = state.leases.get(leaseId);
        if (!lease) return undefined;
        if (lease.holderId !== holderId || lease.fencingToken !== fencingToken) return undefined;
        if (lease.status === "active" || lease.status === "recovery_blocked") {
          lease.status = "recovery_blocked";
          lease.recoveryReason = reason;
          return { ...lease };
        }
        return undefined;
      },
      async releaseLease(leaseId, holderId, _tx, fencingToken) {
        const lease = state.leases.get(leaseId);
        if (!lease || lease.holderId !== holderId || lease.fencingToken !== fencingToken) {
          throw new Error("releaseLease fencing mismatch");
        }
        lease.status = "released";
        lease.releasedAt = new Date().toISOString();
        return { ...lease };
      },
      async completeLeaseRecovery(input) {
        const lease = state.leases.get(input.leaseId);
        if (
          !lease ||
          lease.status !== "recovery_blocked" ||
          lease.fencingToken !== input.expectedFencingToken
        ) {
          throw new Error("completeLeaseRecovery precondition failed");
        }
        lease.status = "released";
        lease.recoveredBy = input.recoveredBy;
        lease.recoveryReason = input.recoveryReason;
        lease.recoveredAt = new Date().toISOString();
        return { ...lease };
      }
    }
  };

  const leaseManager = new ResourceLeaseManager(db, repos, { defaultGlobalMaxConcurrency: 2 });

  // Lightweight deterministic workflow stub implementing exact lawful state transitions
  const workflow = {
    async assertSpecRevisionApproved() {
      return await repos.specRevisions.getApprovedSpecRevision(REV1_ID);
    },
    async startTaskAttempt(input) {
      assert.equal(state.task.currentState, "Ready");
      state.task.currentState = "Running";
      state.attempts[state.attempts.length - 1].state = "Running";
      state.run.status = "running";
      return { task: { ...state.task }, attempt: { ...state.attempts[state.attempts.length - 1] } };
    },
    async recordFailure(input) {
      assert.equal(state.task.currentState, input.expectedFromState);
      state.task.currentState = "Failed";
      state.attempts[state.attempts.length - 1].state = "Failed";
      state.run.status = "failed";
      return { task: { ...state.task }, attempt: { ...state.attempts[state.attempts.length - 1] } };
    },
    async resolveFailedTask(input) {
      assert.equal(state.task.currentState, "Failed");
      if (input.recoverable === false || input.forceBlockReason) {
        state.task.currentState = "Blocked";
        state.run.status = "blocked";
        return {
          decision: { action: "block", canRetry: false, reason: input.forceBlockReason ?? "blocked" },
          task: { ...state.task },
          auditEvent: await repos.telemetryLeases.appendAuditEvent({
            projectId: PROJECT_ID,
            featureRecordId: FEATURE_ID,
            specRevisionId: REV1_ID,
            taskId: TASK1_ID,
            attemptId: input.failedAttemptId,
            eventType: "task.transition.blocked",
            actor: input.actor,
            payload: { reason: input.forceBlockReason ?? "blocked" }
          })
        };
      }
      state.task.currentState = "Ready";
      return {
        decision: { action: "retry", canRetry: true, reason: "retry" },
        task: { ...state.task }
      };
    },
    async resolveFailedTaskInTransaction(input, tx) {
      const res = await this.resolveFailedTask(input);
      return {
        decision: res.decision,
        task: res.task,
        deferredAuditEvent: {
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_ID,
          specRevisionId: REV1_ID,
          taskId: TASK1_ID,
          attemptId: input.failedAttemptId,
          eventType:
            res.task.currentState === "Blocked" ? "task.transition.blocked" : "task.transition.retry_ready",
          actor: input.actor,
          payload: { reason: res.decision.reason }
        }
      };
    }
  };

  function seedQuarantinedBaseline(baselineId = "base-1") {
    state.baselines.push({
      id: baselineId,
      project_id: PROJECT_ID,
      feature_record_id: FEATURE_ID,
      spec_revision_id: REV1_ID,
      spec_revision: "rev-0001",
      snapshot_hash: SNAP1,
      feature_branch: state.feature.gitBranch,
      baseline_commit_sha: "1".repeat(40),
      baseline_tree_sha: "2".repeat(40),
      verification_method: "verified_clean_base",
      remediation_summary: null,
      resolved_invalidation_ids_json: [],
      actor: "human-owner",
      idempotency_key: "idem-base-1",
      verified_at: "2026-11-24T00:00:00.000Z"
    });
    state.auditEvents.push({
      id: "quar-evt-1",
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      taskId: null,
      attemptId: null,
      reviewActionId: null,
      eventType: SOURCE_BASELINE_AUDIT_EVENT_TYPES.INVALIDATED,
      actor: "human-owner",
      payload: {
        baseline_id: baselineId,
        reason: "Compromised prefab in baseline",
        idempotency_key: "idem-quar-1",
        quarantined_at: "2026-11-24T00:05:00.000Z"
      },
      createdAt: "2026-11-24T00:05:00.000Z"
    });
  }

  return { db, repos, state, sqlLog, leaseManager, workflow, addLease, seedQuarantinedBaseline };
}

// =============================================================================
// TEST 1: Hardened RuleBasedTaskDispatcher (No Stranding, No Dirty Release, No False Ready)
// =============================================================================
test("P4-T06 #1: RuleBasedTaskDispatcher drives stranded Ready/Running task to terminal Blocked on unhandled port throw OR uncertain/false-Ready outcome, quarantining protected leases without releasing", async () => {
  // (a) Unhandled port throw from Ready state -> quarantines BOTH leases + drives task Ready -> Running -> Failed -> Blocked!
  {
    const rt = createP4T06MockRuntime({ initialTaskState: "Ready", initialRunStatus: "ready" });
    const slotLease = rt.addLease({ id: "lease-slot-a", resourceType: "unity_editor", slotId: "slot-1", fencingToken: 1 });
    const branchLease = rt.addLease({
      id: "lease-branch-a",
      resourceType: "feature_branch",
      resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_ID),
      slotId: "slot-1",
      fencingToken: 2
    });
    const claim = {
      status: "claimed",
      task: { ...rt.state.task },
      attempt: { ...rt.state.attempts[0] },
      lease: slotLease,
      branchLeaseRecord: branchLease,
      slot: {
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        gitBranch: rt.state.feature.gitBranch,
        slotId: "slot-1",
        lease: toLeaseClaimToken(slotLease),
        branchLease: toResourceLeaseToken(branchLease)
      },
      specRevision: "rev-0001",
      snapshotHash: SNAP1,
      reviewGateMode: "per_task",
      promotedTaskIds: [],
      evaluation: {}
    };

    const dispatcher = new RuleBasedTaskDispatcher({
      repos: rt.repos,
      workflow: rt.workflow,
      scheduler: { async scheduleNextTask() { return claim; } },
      leaseManager: rt.leaseManager,
      ports: {
        codexWorker: {
          async executeCoreComplexTask() {
            throw new Error("Simulated provider SDK crash mid-execution");
          }
        }
      }
    });

    const res = await dispatcher.dispatchNextTask({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      featureId: "p4t06-recovery",
      specRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP1,
      holderId: "worker-1",
      actor: "dispatcher"
    });

    assert.equal(res.status, "blocked");
    assert.equal(res.finalTaskState, "Blocked");
    assert.equal(res.finalTaskStateConfirmed, true);
    assert.equal(res.taskTransitionAttempted, true);
    assert.equal(res.leaseReleased, false);
    assert.equal(res.leaseQuarantineConfirmed, true);
    assert.equal(rt.state.task.currentState, "Blocked");
    assert.equal(rt.state.leases.get("lease-slot-a").status, "recovery_blocked");
    assert.equal(rt.state.leases.get("lease-branch-a").status, "recovery_blocked");
  }

  // (b) Port returns unconfirmed Ready/RETRY_SCHEDULED -> NEVER releases dirty lease, NEVER returns Ready!
  {
    const rt = createP4T06MockRuntime({ initialTaskState: "Running", initialRunStatus: "running" });
    const slotLease = rt.addLease({ id: "lease-slot-b", resourceType: "unity_editor", slotId: "slot-1", fencingToken: 3 });
    const claim = {
      status: "claimed",
      task: { ...rt.state.task },
      attempt: { ...rt.state.attempts[0] },
      lease: slotLease,
      slot: {
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        gitBranch: rt.state.feature.gitBranch,
        slotId: "slot-1",
        lease: toLeaseClaimToken(slotLease)
      },
      specRevision: "rev-0001",
      snapshotHash: SNAP1,
      reviewGateMode: "per_task",
      promotedTaskIds: [],
      evaluation: {}
    };

    const dispatcher = new RuleBasedTaskDispatcher({
      repos: rt.repos,
      workflow: rt.workflow,
      scheduler: { async scheduleNextTask() { return claim; } },
      leaseManager: rt.leaseManager,
      ports: {
        codexWorker: {
          async executeCoreComplexTask() {
            return {
              status: "RETRY_SCHEDULED",
              finalTaskState: "Ready",
              finalTaskStateConfirmed: false,
              summary: "Unconfirmed retry claim",
              humanReviewCompleted: false
            };
          }
        }
      }
    });

    const res = await dispatcher.dispatchNextTask({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      featureId: "p4t06-recovery",
      specRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP1,
      holderId: "worker-1",
      actor: "dispatcher"
    });

    assert.equal(res.status, "blocked");
    assert.equal(res.finalTaskState, "Blocked");
    assert.equal(res.leaseReleased, false);
    assert.equal(rt.state.leases.get("lease-slot-b").status, "recovery_blocked");
  }
});

// =============================================================================
// TESTS 2, 3, 17, 19: R1 Crashed Worker Recovery (Dead vs Unknown vs Dirty vs Idempotent)
// =============================================================================
test("P4-T06 #2, #3, #17, #19: R1 recoverCrashedWorker recovers clean+dead crash to Blocked idempotently, and retains recovery_blocked on unknown liveness or dirty worktree", async () => {
  const sb = createDisposableWorktreeSandbox();
  try {
    // Case A: Unknown process liveness -> MUST retain recovery_blocked!
    {
      const rt = createP4T06MockRuntime({ repoRoot: sb.repoRoot, initialTaskState: "Running" });
      const lease = rt.addLease({ id: "lease-r1-unk", status: "recovery_blocked", ownerPid: 55555 });
      const verifier = new WindowsWorktreeLivenessVerifier(() => sb.slot1Path, IDLE_UNITY_DETECTOR, LOCAL_HOST, {
        gitDetector: IDLE_GIT_DETECTOR,
        primaryRepoRoot: sb.repoRoot,
        probePidLiveness: async () => "unknown"
      });
      const svc = new WorkflowRecoveryService({
        db: rt.db,
        repos: rt.repos,
        workflow: rt.workflow,
        leaseManager: rt.leaseManager,
        livenessVerifier: verifier,
        repoRoot: sb.repoRoot
      });

      const res = await svc.recoverCrashedWorker({
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        taskId: TASK1_ID,
        attemptId: ATTEMPT1_ID,
        slotId: "slot-1",
        worktreePath: sb.slot1Path,
        leaseIds: [lease.id],
        actor: "recovery"
      });
      assert.equal(res.status, "retained_recovery_blocked");
      assert.equal(res.llmTokensUsedForRecovery, 0);
      assert.equal(res.livenessConfirmedDead, false);
      assert.equal(res.leaseCleared, false);
      assert.equal(rt.state.leases.get(lease.id).status, "recovery_blocked");
    }

    // Case B: Dirty worktree even when process dead -> MUST retain recovery_blocked!
    writeFileSync(join(sb.slot1Path, "Assets", "Scripts", "Dirty.cs"), "class Dirty {}\n", "utf8");
    {
      const rt = createP4T06MockRuntime({ repoRoot: sb.repoRoot, initialTaskState: "Running" });
      const lease = rt.addLease({ id: "lease-r1-dirty", status: "recovery_blocked", ownerPid: 55556 });
      const verifier = new WindowsWorktreeLivenessVerifier(() => sb.slot1Path, IDLE_UNITY_DETECTOR, LOCAL_HOST, {
        gitDetector: IDLE_GIT_DETECTOR,
        primaryRepoRoot: sb.repoRoot,
        probePidLiveness: async () => "exited"
      });
      const svc = new WorkflowRecoveryService({
        db: rt.db,
        repos: rt.repos,
        workflow: rt.workflow,
        leaseManager: rt.leaseManager,
        livenessVerifier: verifier,
        repoRoot: sb.repoRoot
      });

      const res = await svc.recoverCrashedWorker({
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        taskId: TASK1_ID,
        attemptId: ATTEMPT1_ID,
        slotId: "slot-1",
        worktreePath: sb.slot1Path,
        leaseIds: [lease.id],
        actor: "recovery"
      });
      assert.equal(res.status, "retained_recovery_blocked");
      assert.equal(res.worktreeClean, false);
      assert.equal(res.leaseCleared, false);
      assert.equal(rt.state.leases.get(lease.id).status, "recovery_blocked");
    }

    // Clean up dirty file for Case C: confirmed-dead + clean worktree -> Blocked + lease cleared + idempotent repeat!
    rmSync(join(sb.slot1Path, "Assets", "Scripts", "Dirty.cs"), { force: true });
    {
      const rt = createP4T06MockRuntime({ repoRoot: sb.repoRoot, initialTaskState: "Running" });
      const lease = rt.addLease({ id: "lease-r1-clean", status: "active", ownerPid: 55557 });
      const verifier = new WindowsWorktreeLivenessVerifier(() => sb.slot1Path, IDLE_UNITY_DETECTOR, LOCAL_HOST, {
        gitDetector: IDLE_GIT_DETECTOR,
        primaryRepoRoot: sb.repoRoot,
        probePidLiveness: async () => "exited"
      });
      const svc = new WorkflowRecoveryService({
        db: rt.db,
        repos: rt.repos,
        workflow: rt.workflow,
        leaseManager: rt.leaseManager,
        livenessVerifier: verifier,
        repoRoot: sb.repoRoot
      });

      const first = await svc.recoverCrashedWorker({
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        taskId: TASK1_ID,
        attemptId: ATTEMPT1_ID,
        slotId: "slot-1",
        worktreePath: sb.slot1Path,
        leaseIds: [lease.id],
        actor: "recovery"
      });
      assert.equal(first.status, "recovered");
      assert.equal(first.finalTaskState, "Blocked");
      assert.equal(first.leaseCleared, true);
      assert.equal(rt.state.task.currentState, "Blocked");
      assert.equal(rt.state.leases.get(lease.id).status, "released");

      // Repeated call converges idempotently!
      const second = await svc.recoverCrashedWorker({
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        taskId: TASK1_ID,
        attemptId: ATTEMPT1_ID,
        slotId: "slot-1",
        worktreePath: sb.slot1Path,
        leaseIds: [lease.id],
        actor: "recovery"
      });
      assert.equal(second.status, "already_recovered");
      assert.equal(second.idempotentNoop, true);
    }
  } finally {
    sb.cleanup();
  }
});

// =============================================================================
// TESTS 4, 5, 6, 7, 8, 9: R2 Post-Quarantine Recovery (Operation A + Operation B)
// =============================================================================
test("P4-T06 #4, #5, #6, #7, #8, #9: R2 Post-Quarantine enforces Static Check boundary WF_BASELINE_INVALIDATED, survives Op B cancel failure & timeout, blocks on live Unity or Git process, and recovers cleanly once dead & clean", async () => {
  const sb = createDisposableWorktreeSandbox();
  try {
    // (a) #5 Quarantine during Static Check boundary -> throws WF_BASELINE_INVALIDATED & quarantines leases
    {
      const rt = createP4T06MockRuntime({
        repoRoot: sb.repoRoot,
        initialTaskState: "Static Check",
        initialStaticCheckStatus: "pass"
      });
      rt.seedQuarantinedBaseline("base-q1");
      const lease = rt.addLease({ id: "lease-q-sc", status: "active", ownerPid: 66001 });
      const verifier = new WindowsWorktreeLivenessVerifier(() => sb.slot1Path, IDLE_UNITY_DETECTOR, LOCAL_HOST, {
        gitDetector: IDLE_GIT_DETECTOR,
        probePidLiveness: async () => "exited"
      });
      const svc = new WorkflowRecoveryService({
        db: rt.db,
        repos: rt.repos,
        workflow: rt.workflow,
        leaseManager: rt.leaseManager,
        livenessVerifier: verifier,
        repoRoot: sb.repoRoot
      });

      await assert.rejects(
        () =>
          svc.enforceQuarantineAtBoundary({
            projectId: PROJECT_ID,
            featureRecordId: FEATURE_ID,
            specRevisionId: REV1_ID,
            taskId: TASK1_ID,
            attemptId: ATTEMPT1_ID,
            protectedLeases: [toResourceLeaseToken(lease)],
            boundaryName: "completeStaticCheckPass",
            actor: "worker"
          }),
        (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_INVALIDATED"
      );
      assert.equal(rt.state.leases.get(lease.id).status, "recovery_blocked");
      assert.equal(rt.state.baselines.length, 1, "Operation A baseline row remains immutable");
    }

    // (b) #6 & #8 Operation B cancellation throws + live Unity process -> Operation A intact, leases retained recovery_blocked!
    {
      const rt = createP4T06MockRuntime({ repoRoot: sb.repoRoot, initialTaskState: "Running" });
      rt.seedQuarantinedBaseline("base-q2");
      const lease = rt.addLease({ id: "lease-q-unity", status: "active", ownerPid: 66002 });
      const activeUnity = {
        async findActiveUnityProcesses() {
          return {
            probeReliable: true,
            activeProcesses: [{ pid: 7777, name: "Unity.exe", commandLine: `-projectPath ${sb.slot1Path}` }]
          };
        }
      };
      const verifier = new WindowsWorktreeLivenessVerifier(() => sb.slot1Path, activeUnity, LOCAL_HOST, {
        gitDetector: IDLE_GIT_DETECTOR,
        probePidLiveness: async () => "exited"
      });
      const svc = new WorkflowRecoveryService({
        db: rt.db,
        repos: rt.repos,
        workflow: rt.workflow,
        leaseManager: rt.leaseManager,
        livenessVerifier: verifier,
        repoRoot: sb.repoRoot,
        async signalWorkerCancellation() {
          throw new Error("Simulated IPC transport failure");
        }
      });

      const res = await svc.executePostQuarantineRecovery({
        projectId: PROJECT_ID,
        featureId: "p4t06-recovery",
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        baselineId: "base-q2",
        taskId: TASK1_ID,
        attemptId: ATTEMPT1_ID,
        slotId: "slot-1",
        worktreePath: sb.slot1Path,
        leaseIds: [lease.id],
        actor: "recovery",
        reason: "Quarantined baseline"
      });
      assert.equal(res.status, "retained_recovery_blocked");
      assert.equal(res.baselineQuarantinedConfirmed, true);
      assert.equal(res.cancellationSignalStatus, "failed");
      assert.equal(res.livenessConfirmedDead, false);
      assert.equal(res.leaseCleared, false);
      assert.equal(rt.state.leases.get(lease.id).status, "recovery_blocked");
    }

    // (c) #7 & #9 Operation B cancellation timeout + live Git subprocess -> timed_out, zero unhandledRejection, leases stay recovery_blocked!
    {
      const rt = createP4T06MockRuntime({ repoRoot: sb.repoRoot, initialTaskState: "Running" });
      rt.seedQuarantinedBaseline("base-q3");
      const lease = rt.addLease({ id: "lease-q-git", status: "active", ownerPid: 66003 });
      const activeGit = {
        async findActiveGitProcesses() {
          return {
            probeReliable: true,
            activeProcesses: [{ pid: 8888, name: "git.exe", commandLine: `git -C ${sb.slot1Path} commit` }]
          };
        }
      };
      const verifier = new WindowsWorktreeLivenessVerifier(() => sb.slot1Path, IDLE_UNITY_DETECTOR, LOCAL_HOST, {
        gitDetector: activeGit,
        primaryRepoRoot: sb.repoRoot,
        probePidLiveness: async () => "exited"
      });
      let unhandled = false;
      const onUnhandled = () => {
        unhandled = true;
      };
      process.once("unhandledRejection", onUnhandled);
      try {
        const svc = new WorkflowRecoveryService({
          db: rt.db,
          repos: rt.repos,
          workflow: rt.workflow,
          leaseManager: rt.leaseManager,
          livenessVerifier: verifier,
          repoRoot: sb.repoRoot,
          cancellationTimeoutMs: 25,
          async signalWorkerCancellation() {
            await new Promise((r) => setTimeout(r, 70));
            throw new Error("late rejection after timeout");
          }
        });
        const res = await svc.executePostQuarantineRecovery({
          projectId: PROJECT_ID,
          featureId: "p4t06-recovery",
          featureRecordId: FEATURE_ID,
          specRevisionId: REV1_ID,
          expectedSpecRevision: "rev-0001",
          expectedSnapshotHash: SNAP1,
          baselineId: "base-q3",
          taskId: TASK1_ID,
          attemptId: ATTEMPT1_ID,
          slotId: "slot-1",
          worktreePath: sb.slot1Path,
          leaseIds: [lease.id],
          actor: "recovery",
          reason: "Quarantined baseline"
        });
        assert.equal(res.status, "retained_recovery_blocked");
        assert.equal(res.cancellationSignalStatus, "timed_out");
        assert.equal(res.livenessConfirmedDead, false);
        assert.equal(res.leaseCleared, false);
        assert.equal(rt.state.leases.get(lease.id).status, "recovery_blocked");
        await new Promise((r) => setTimeout(r, 90));
        assert.equal(unhandled, false);
      } finally {
        process.removeListener("unhandledRejection", onUnhandled);
      }
    }

    // (d) #4 Clean recovery once processes dead & worktree clean -> task Blocked, leases cleared, idempotent repeat!
    {
      const rt = createP4T06MockRuntime({ repoRoot: sb.repoRoot, initialTaskState: "Running" });
      rt.seedQuarantinedBaseline("base-q4");
      const lease = rt.addLease({ id: "lease-q-ok", status: "active", ownerPid: 66004 });
      let cancelCalled = false;
      const verifier = new WindowsWorktreeLivenessVerifier(() => sb.slot1Path, IDLE_UNITY_DETECTOR, LOCAL_HOST, {
        gitDetector: IDLE_GIT_DETECTOR,
        probePidLiveness: async () => "exited"
      });
      const svc = new WorkflowRecoveryService({
        db: rt.db,
        repos: rt.repos,
        workflow: rt.workflow,
        leaseManager: rt.leaseManager,
        livenessVerifier: verifier,
        repoRoot: sb.repoRoot,
        async signalWorkerCancellation() {
          cancelCalled = true;
        }
      });

      const res = await svc.executePostQuarantineRecovery({
        projectId: PROJECT_ID,
        featureId: "p4t06-recovery",
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        baselineId: "base-q4",
        taskId: TASK1_ID,
        attemptId: ATTEMPT1_ID,
        slotId: "slot-1",
        worktreePath: sb.slot1Path,
        leaseIds: [lease.id],
        actor: "recovery",
        reason: "Emergency recall"
      });
      assert.equal(cancelCalled, true);
      assert.equal(res.status, "quarantine_recovered");
      assert.equal(res.cancellationSignalStatus, "signaled");
      assert.equal(res.finalTaskState, "Blocked");
      assert.equal(res.leaseCleared, true);
      assert.equal(rt.state.leases.get(lease.id).status, "released");

      const repeat = await svc.executePostQuarantineRecovery({
        projectId: PROJECT_ID,
        featureId: "p4t06-recovery",
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        baselineId: "base-q4",
        taskId: TASK1_ID,
        attemptId: ATTEMPT1_ID,
        slotId: "slot-1",
        worktreePath: sb.slot1Path,
        leaseIds: [lease.id],
        actor: "recovery",
        reason: "Emergency recall"
      });
      assert.equal(repeat.status, "already_recovered");
      assert.equal(repeat.idempotentNoop, true);
    }
  } finally {
    sb.cleanup();
  }
});

// =============================================================================
// TESTS 10, 11, 12: R3 Crashed Feature Branch Bootstrap Recovery (P4-CLOSE-F01)
// =============================================================================
test("P4-T06 #10, #11, #12: R3 recoverCrashedFeatureBranchBootstrap clears absent-branch crash, converges matching-branch replay idempotently, and refuses diverged branch without rewriting Git", async () => {
  // #10: Crash before branch creation
  {
    const sb = createDisposableWorktreeSandbox({ featureBranch: "feat/boot-absent", createBranch: false });
    try {
      const rt = createP4T06MockRuntime({ repoRoot: sb.repoRoot, featureBranch: "feat/boot-absent" });
      const lease = rt.addLease({
        id: "lease-boot-10",
        resourceType: "feature_branch",
        resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_ID),
        slotId: "feat/boot-absent",
        holderId: "bootstrap-uuid-10",
        taskId: null,
        attemptId: null,
        status: "active",
        fencingToken: 7,
        ownerPid: 70010
      });
      const verifier = new WindowsWorktreeLivenessVerifier(() => sb.slot1Path, IDLE_UNITY_DETECTOR, LOCAL_HOST, {
        gitDetector: IDLE_GIT_DETECTOR,
        probePidLiveness: async () => "exited"
      });
      const svc = new WorkflowRecoveryService({
        db: rt.db,
        repos: rt.repos,
        workflow: rt.workflow,
        leaseManager: rt.leaseManager,
        livenessVerifier: verifier,
        repoRoot: sb.repoRoot
      });

      const res = await svc.recoverCrashedFeatureBranchBootstrap({
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        featureBranch: "feat/boot-absent",
        expectedOriginCommitSha: sb.baseCommitSha,
        expectedOriginTreeSha: sb.baseTreeSha,
        leaseId: lease.id,
        expectedFencingToken: 7,
        actor: "recovery"
      });
      assert.equal(res.status, "recovered_branch_absent");
      assert.equal(res.branchExists, false);
      assert.equal(res.leaseCleared, true);
      assert.equal(rt.state.leases.get(lease.id).status, "released");
    } finally {
      sb.cleanup();
    }
  }

  // #11 & #12: Matching branch replay vs Diverged branch refusal
  {
    const sb = createDisposableWorktreeSandbox({ featureBranch: "feat/boot-match", createBranch: true });
    try {
      const rt = createP4T06MockRuntime({ repoRoot: sb.repoRoot, featureBranch: "feat/boot-match" });
      const lease = rt.addLease({
        id: "lease-boot-11",
        resourceType: "feature_branch",
        resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_ID),
        slotId: "feat/boot-match",
        holderId: "bootstrap-uuid-11",
        taskId: null,
        attemptId: null,
        status: "recovery_blocked",
        fencingToken: 8,
        ownerPid: 70011
      });
      const verifier = new WindowsWorktreeLivenessVerifier(() => sb.slot1Path, IDLE_UNITY_DETECTOR, LOCAL_HOST, {
        gitDetector: IDLE_GIT_DETECTOR,
        probePidLiveness: async () => "exited"
      });
      const svc = new WorkflowRecoveryService({
        db: rt.db,
        repos: rt.repos,
        workflow: rt.workflow,
        leaseManager: rt.leaseManager,
        livenessVerifier: verifier,
        repoRoot: sb.repoRoot
      });

      const matchRes = await svc.recoverCrashedFeatureBranchBootstrap({
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        featureBranch: "feat/boot-match",
        expectedOriginCommitSha: sb.baseCommitSha,
        expectedOriginTreeSha: sb.baseTreeSha,
        leaseId: lease.id,
        expectedFencingToken: 8,
        actor: "recovery"
      });
      assert.equal(matchRes.status, "recovered_branch_matched");
      assert.equal(matchRes.branchMatchedExpectedOrigin, true);
      assert.equal(matchRes.leaseCleared, true);

      // Idempotent replay
      const replayRes = await svc.recoverCrashedFeatureBranchBootstrap({
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        featureBranch: "feat/boot-match",
        expectedOriginCommitSha: sb.baseCommitSha,
        expectedOriginTreeSha: sb.baseTreeSha,
        leaseId: lease.id,
        expectedFencingToken: 8,
        actor: "recovery"
      });
      assert.equal(replayRes.status, "already_recovered");
      assert.equal(replayRes.idempotentNoop, true);

      // Now diverge feat/boot-match with a new commit and try recovery with a new crashed bootstrap lease -> MUST REFUSE!
      writeFileSync(join(sb.slot1Path, "Assets", "Scripts", "Diverged.cs"), "class Diverged {}\n", "utf8");
      runGit(sb.slot1Path, ["add", "."]);
      runGit(sb.slot1Path, ["commit", "-m", "diverged branch commit"]);
      const divergedSha = runGit(sb.slot1Path, ["rev-parse", "HEAD"]);

      const divLease = rt.addLease({
        id: "lease-boot-12",
        resourceType: "feature_branch",
        resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_ID),
        slotId: "feat/boot-match",
        holderId: "bootstrap-uuid-12",
        taskId: null,
        attemptId: null,
        status: "recovery_blocked",
        fencingToken: 9,
        ownerPid: 70012
      });
      const divRes = await svc.recoverCrashedFeatureBranchBootstrap({
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        featureBranch: "feat/boot-match",
        expectedOriginCommitSha: sb.baseCommitSha,
        expectedOriginTreeSha: sb.baseTreeSha,
        leaseId: divLease.id,
        expectedFencingToken: 9,
        actor: "recovery"
      });
      assert.equal(divRes.status, "blocked_branch_diverged");
      assert.equal(divRes.errorCode, "WT_BOOTSTRAP_BRANCH_DIVERGED");
      assert.equal(divRes.leaseCleared, false);
      assert.equal(rt.state.leases.get(divLease.id).status, "recovery_blocked");
      assert.equal(runGit(sb.slot1Path, ["rev-parse", "HEAD"]), divergedSha, "Diverged branch MUST NOT be reset!");
    } finally {
      sb.cleanup();
    }
  }
});

// =============================================================================
// TESTS 13 & 14: R4 Interrupted Worktree Handoff & R5 Failed Tx 2 Swap Recovery
// =============================================================================
test("P4-T06 #13 & #14: R4 interrupted handoff & R5 failed Tx 2 lease swap retain recovery_blocked while dirty/live, never manufacture a swap, and converge cleanly once dead & clean", async () => {
  const sb = createDisposableWorktreeSandbox();
  try {
    // Detach slot-1 to simulate crash after slot-old detach before slot-new switch
    runGit(sb.slot1Path, ["switch", "--detach", "HEAD"]);

    // R4 Interrupted Handoff: dirty slot-2 retains recovery_blocked; clean slot-1 & slot-2 clears cleanly!
    writeFileSync(join(sb.slot2Path, "Assets", "Scripts", "TempDirty.cs"), "class TempDirty {}\n", "utf8");
    const rt = createP4T06MockRuntime({ repoRoot: sb.repoRoot });
    const lBranch = rt.addLease({
      id: "lease-hf-branch",
      resourceType: "feature_branch",
      resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_ID),
      slotId: "slot-1",
      taskId: null,
      attemptId: null,
      status: "recovery_blocked",
      ownerPid: 71001
    });
    const lSlot1 = rt.addLease({
      id: "lease-hf-slot1",
      resourceType: "unity_editor",
      resourceKey: `${PROJECT_ID}:slot-1`,
      slotId: "slot-1",
      taskId: null,
      attemptId: null,
      status: "recovery_blocked",
      ownerPid: 71001
    });

    const verifier = new WindowsWorktreeLivenessVerifier(
      (sid) => (sid === "slot-2" ? sb.slot2Path : sb.slot1Path),
      IDLE_UNITY_DETECTOR,
      LOCAL_HOST,
      { gitDetector: IDLE_GIT_DETECTOR, probePidLiveness: async () => "exited" }
    );
    const svc = new WorkflowRecoveryService({
      db: rt.db,
      repos: rt.repos,
      workflow: rt.workflow,
      leaseManager: rt.leaseManager,
      livenessVerifier: verifier,
      repoRoot: sb.repoRoot,
      unityDetector: IDLE_UNITY_DETECTOR,
      gitProcessDetector: IDLE_GIT_DETECTOR,
      slotPathResolver: (sid) => (sid === "slot-2" ? sb.slot2Path : sb.slot1Path)
    });

    const dirtyHandoff = await svc.recoverInterruptedWorktreeHandoff({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      featureBranch: sb.featureBranch,
      involvedSlotIds: ["slot-1", "slot-2"],
      leaseIds: [lBranch.id, lSlot1.id],
      globalMaxConcurrency: 1,
      actor: "recovery"
    });
    assert.equal(dirtyHandoff.status, "retained_recovery_blocked");
    assert.equal(dirtyHandoff.allInvolvedSlotsClean, false);
    assert.equal(dirtyHandoff.leaseCleared, false);

    // Clean slot-2 -> handoff recovery clears cleanly and converges idempotently
    rmSync(join(sb.slot2Path, "Assets", "Scripts", "TempDirty.cs"), { force: true });
    const cleanHandoff = await svc.recoverInterruptedWorktreeHandoff({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      featureBranch: sb.featureBranch,
      involvedSlotIds: ["slot-1", "slot-2"],
      leaseIds: [lBranch.id, lSlot1.id],
      globalMaxConcurrency: 1,
      actor: "recovery"
    });
    assert.equal(cleanHandoff.status, "recovered");
    assert.equal(cleanHandoff.leaseCleared, true);

    const repeatHandoff = await svc.recoverInterruptedWorktreeHandoff({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      featureBranch: sb.featureBranch,
      involvedSlotIds: ["slot-1", "slot-2"],
      leaseIds: [lBranch.id, lSlot1.id],
      globalMaxConcurrency: 1,
      actor: "recovery"
    });
    assert.equal(repeatHandoff.status, "already_recovered");
    assert.equal(repeatHandoff.idempotentNoop, true);

    // R5 Failed Tx 2 Swap: aborted swap recovers without manufacturing a swap; committed swap reports truthfully!
    const anchor = rt.addLease({
      id: "lease-tx2-anchor",
      resourceType: "feature_branch",
      resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_ID),
      slotId: "slot-1",
      taskId: null,
      attemptId: null,
      status: "active",
      ownerPid: 72001
    });
    const oldSlot = rt.addLease({
      id: "lease-tx2-old",
      resourceType: "unity_editor",
      resourceKey: `${PROJECT_ID}:slot-1`,
      slotId: "slot-1",
      taskId: null,
      attemptId: null,
      status: "recovery_blocked",
      ownerPid: 72001
    });
    const tx2Aborted = await svc.recoverFailedTransactionSwap({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      featureBranch: sb.featureBranch,
      anchorLeaseId: anchor.id,
      oldLeaseId: oldSlot.id,
      targetLeaseId: null,
      involvedSlotIds: ["slot-1", "slot-2"],
      actor: "recovery"
    });
    assert.equal(tx2Aborted.status, "recovered_swap_aborted");
    assert.equal(tx2Aborted.manufacturedSwap, false);
    assert.equal(tx2Aborted.leaseCleared, true);

    // Already-committed Tx 2 swap -> swap_already_committed, zero mutation!
    const anchorCommitted = rt.addLease({ id: "lease-tx2c-anchor", status: "active", ownerPid: 72002 });
    const oldCommitted = rt.addLease({ id: "lease-tx2c-old", status: "released", ownerPid: 72002 });
    const targetCommitted = rt.addLease({ id: "lease-tx2c-target", slotId: "slot-2", status: "active", ownerPid: 72002 });
    const tx2Committed = await svc.recoverFailedTransactionSwap({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      featureBranch: sb.featureBranch,
      anchorLeaseId: anchorCommitted.id,
      oldLeaseId: oldCommitted.id,
      targetLeaseId: targetCommitted.id,
      involvedSlotIds: ["slot-1", "slot-2"],
      actor: "recovery"
    });
    assert.equal(tx2Committed.status, "swap_already_committed");
    assert.equal(tx2Committed.manufacturedSwap, false);
    assert.equal(tx2Committed.idempotentNoop, true);
    assert.equal(rt.state.leases.get(targetCommitted.id).status, "active");
  } finally {
    sb.cleanup();
  }
});

// =============================================================================
// TESTS 15 & 16: R6 Committed Git SHA Reconciliation (Canonical Lock Order & Provenance Refusal)
// =============================================================================
test("P4-T06 #15 & #16: R6 reconcileCommittedTaskSha verifies trailers/branch/ancestry/non-quarantined baseline in canonical T2..T9 order, replays idempotently, and refuses conflicting/forged provenance", async () => {
  const sb = createDisposableWorktreeSandbox();
  try {
    // (a) Commit WITHOUT authoritative trailers -> MUST REFUSE!
    writeFileSync(join(sb.slot1Path, "Assets", "Scripts", "NoTrailer.cs"), "class NoTrailer {}\n", "utf8");
    runGit(sb.slot1Path, ["add", "."]);
    runGit(sb.slot1Path, ["commit", "-m", "looks matching but lacks trailers"]);

    const rtBad = createP4T06MockRuntime({
      repoRoot: sb.repoRoot,
      initialTaskState: "Static Check",
      initialStaticCheckStatus: "pass",
      beforeTaskRef: sb.baseCommitSha
    });
    const leaseBad = rtBad.addLease({ id: "lease-r6-bad", status: "active", ownerPid: 73001 });
    const verifier = new WindowsWorktreeLivenessVerifier(() => sb.slot1Path, IDLE_UNITY_DETECTOR, LOCAL_HOST, {
      gitDetector: IDLE_GIT_DETECTOR,
      probePidLiveness: async () => "exited"
    });
    const svcBad = new WorkflowRecoveryService({
      db: rtBad.db,
      repos: rtBad.repos,
      workflow: rtBad.workflow,
      leaseManager: rtBad.leaseManager,
      livenessVerifier: verifier,
      repoRoot: sb.repoRoot,
      unityDetector: IDLE_UNITY_DETECTOR,
      gitProcessDetector: IDLE_GIT_DETECTOR,
      slotPathResolver: () => sb.slot1Path
    });

    await assert.rejects(
      () =>
        svcBad.reconcileCommittedTaskSha({
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_ID,
          featureBranch: sb.featureBranch,
          specRevisionId: REV1_ID,
          specRevision: "rev-0001",
          taskId: TASK1_ID,
          taskKey: "T01",
          taskRunId: RUN1_ID,
          attemptId: ATTEMPT1_ID,
          worktreePath: sb.slot1Path,
          slotId: "slot-1",
          activeLease: toResourceLeaseToken(leaseBad),
          actor: "recovery"
        }),
      (err) => err instanceof WorktreeError && err.code === "WT_INVALID_INPUT"
    );

    // (b) Commit WITH exact authoritative trailers -> succeeds in canonical T2..T9 order & replays idempotently!
    writeFileSync(join(sb.slot1Path, "Assets", "Scripts", "New.cs"), "public class New {}\n", "utf8");
    runGit(sb.slot1Path, ["add", "."]);
    runGit(sb.slot1Path, [
      "commit",
      "-m",
      [
        "feat(T01): verified combat script",
        "",
        `Task-Id: ${TASK1_ID}`,
        "Task-Key: T01",
        `Attempt-Id: ${ATTEMPT1_ID}`,
        "Spec-Revision: rev-0001"
      ].join("\n")
    ]);
    const committedSha = runGit(sb.slot1Path, ["rev-parse", "HEAD"]);

    const rtOk = createP4T06MockRuntime({
      repoRoot: sb.repoRoot,
      initialTaskState: "Static Check",
      initialStaticCheckStatus: "pass",
      beforeTaskRef: sb.baseCommitSha
    });
    const leaseOk = rtOk.addLease({ id: "lease-r6-ok", status: "active", ownerPid: 73002 });
    const svcOk = new WorkflowRecoveryService({
      db: rtOk.db,
      repos: rtOk.repos,
      workflow: rtOk.workflow,
      leaseManager: rtOk.leaseManager,
      livenessVerifier: verifier,
      repoRoot: sb.repoRoot,
      unityDetector: IDLE_UNITY_DETECTOR,
      gitProcessDetector: IDLE_GIT_DETECTOR,
      slotPathResolver: () => sb.slot1Path
    });

    const reconciled = await svcOk.reconcileCommittedTaskSha({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      featureBranch: sb.featureBranch,
      specRevisionId: REV1_ID,
      specRevision: "rev-0001",
      taskId: TASK1_ID,
      taskKey: "T01",
      taskRunId: RUN1_ID,
      attemptId: ATTEMPT1_ID,
      worktreePath: sb.slot1Path,
      slotId: "slot-1",
      activeLease: toResourceLeaseToken(leaseOk),
      expectedCommitSha: committedSha,
      actor: "recovery"
    });
    assert.equal(reconciled.status, "reconciled");
    assert.equal(reconciled.idempotentReplay, false);
    assert.equal(reconciled.commitSha, committedSha);
    assert.equal(rtOk.state.task.latestCommitSha, committedSha);
    assert.equal(rtOk.state.attempts[0].commitSha, committedSha);

    // Verify strict ascending SQL lock order inside reconciliation tx (T2 -> T3 -> T4a -> T4b -> T5 -> T6)
    const idxT2 = rtOk.sqlLog.findIndex((s) => s.includes("FROM features") && s.includes("FOR SHARE"));
    const idxT3 = rtOk.sqlLog.findIndex((s) => s.includes("FROM spec_revisions") && s.includes("FOR SHARE"));
    const idxT4a = rtOk.sqlLog.findIndex((s) => s.includes("FROM spec_approvals") && s.includes("FOR SHARE"));
    const idxT4b = rtOk.sqlLog.findIndex((s) => s.includes("FROM spec_revision_source_baselines") && s.includes("FOR SHARE"));
    const idxT5 = rtOk.sqlLog.findIndex((s) => s.includes("FROM tasks") && s.includes("FOR UPDATE"));
    const idxT6 = rtOk.sqlLog.findIndex((s) => s.includes("FROM task_attempts") && s.includes("FOR UPDATE"));
    assert.ok(
      idxT2 >= 0 && idxT3 > idxT2 && idxT4a > idxT3 && idxT4b > idxT4a && idxT5 > idxT4b && idxT6 > idxT5,
      `Expected canonical ascending lock tiers T2->T3->T4a->T4b->T5->T6, got indices: ${JSON.stringify({ idxT2, idxT3, idxT4a, idxT4b, idxT5, idxT6 })}`
    );

    // Idempotent replay
    const replay = await svcOk.reconcileCommittedTaskSha({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      featureBranch: sb.featureBranch,
      specRevisionId: REV1_ID,
      specRevision: "rev-0001",
      taskId: TASK1_ID,
      taskKey: "T01",
      taskRunId: RUN1_ID,
      attemptId: ATTEMPT1_ID,
      worktreePath: sb.slot1Path,
      slotId: "slot-1",
      activeLease: toResourceLeaseToken(leaseOk),
      actor: "recovery"
    });
    assert.equal(replay.status, "already_reconciled");
    assert.equal(replay.idempotentReplay, true);

    // Conflicting already-persisted SHA -> WT_DUPLICATE_COMMIT!
    rtOk.state.attempts[0].commitSha = "9".repeat(40);
    await assert.rejects(
      () =>
        svcOk.reconcileCommittedTaskSha({
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_ID,
          featureBranch: sb.featureBranch,
          specRevisionId: REV1_ID,
          specRevision: "rev-0001",
          taskId: TASK1_ID,
          taskKey: "T01",
          taskRunId: RUN1_ID,
          attemptId: ATTEMPT1_ID,
          worktreePath: sb.slot1Path,
          slotId: "slot-1",
          activeLease: toResourceLeaseToken(leaseOk),
          actor: "recovery"
        }),
      (err) => err instanceof WorktreeError && err.code === "WT_DUPLICATE_COMMIT"
    );

    // Quarantined baseline -> WF_BASELINE_INVALIDATED (never promote/reconcile under invalidated baseline!)
    rtOk.state.attempts[0].commitSha = null;
    rtOk.seedQuarantinedBaseline("base-r6-q");
    await assert.rejects(
      () =>
        svcOk.reconcileCommittedTaskSha({
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_ID,
          featureBranch: sb.featureBranch,
          specRevisionId: REV1_ID,
          specRevision: "rev-0001",
          taskId: TASK1_ID,
          taskKey: "T01",
          taskRunId: RUN1_ID,
          attemptId: ATTEMPT1_ID,
          worktreePath: sb.slot1Path,
          slotId: "slot-1",
          activeLease: toResourceLeaseToken(leaseOk),
          actor: "recovery"
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_INVALIDATED"
    );
  } finally {
    sb.cleanup();
  }
});

// =============================================================================
// TEST 18: R7 Fenced Rollback Orchestration (Reuses P4-T04 + Forces Blocked Under Quarantine)
// =============================================================================
test("P4-T06 #18: R7 recoverWithFencedRollback delegates to approved P4-T04 rollback, preserves Library/ & external .recovery-diffs/, refuses active Git, and forces Blocked under quarantined baseline", async () => {
  const sb = createDisposableWorktreeSandbox();
  try {
    const rt = createP4T06MockRuntime({
      repoRoot: sb.repoRoot,
      initialTaskState: "Failed",
      initialRunStatus: "failed",
      beforeTaskRef: sb.baseCommitSha
    });
    const lease = rt.addLease({ id: "lease-r7-1", status: "active", ownerPid: 74001 });
    const gitRunner = new ChildProcessGitRunner();

    const wtm = new FixedWorktreeManager(
      {
        repoRoot: sb.repoRoot,
        worktreesRoot: sb.worktreesRoot,
        recoveryDiffsDir: sb.recoveryDir,
        baseBranch: "main",
        slotId: "slot-1"
      },
      {
        db: rt.db,
        repos: rt.repos,
        workflow: rt.workflow,
        leaseManager: rt.leaseManager,
        git: gitRunner,
        unityDetector: IDLE_UNITY_DETECTOR,
        gitProcessDetector: IDLE_GIT_DETECTOR
      }
    );

    const slotBinding = {
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      gitBranch: sb.featureBranch,
      slotId: "slot-1",
      lease: toLeaseClaimToken(lease)
    };

    // Modify tracked in-scope file so rollback captures external .recovery-diffs/ evidence
    writeFileSync(join(sb.slot1Path, "Assets", "Scripts", "Base.cs"), "public class Base { int dirty = 1; }\n", "utf8");

    // Seed quarantined baseline so even if caller passed recoverable=true, R7 forces Blocked!
    rt.seedQuarantinedBaseline("base-r7-q");

    const verifier = new WindowsWorktreeLivenessVerifier(() => sb.slot1Path, IDLE_UNITY_DETECTOR, LOCAL_HOST, {
      gitDetector: IDLE_GIT_DETECTOR,
      probePidLiveness: async () => "exited"
    });
    const svc = new WorkflowRecoveryService({
      db: rt.db,
      repos: rt.repos,
      workflow: rt.workflow,
      leaseManager: rt.leaseManager,
      livenessVerifier: verifier,
      repoRoot: sb.repoRoot,
      unityDetector: IDLE_UNITY_DETECTOR,
      gitProcessDetector: IDLE_GIT_DETECTOR,
      worktreeManagersBySlot: { "slot-1": wtm }
    });

    // First verify R7 refuses rollback and quarantines lease when an active git.exe is detected!
    const activeGitLease = rt.addLease({ id: "lease-r7-git-active", status: "active", ownerPid: 74000 });
    const svcActiveGit = new WorkflowRecoveryService({
      db: rt.db,
      repos: rt.repos,
      workflow: rt.workflow,
      leaseManager: rt.leaseManager,
      livenessVerifier: verifier,
      repoRoot: sb.repoRoot,
      unityDetector: IDLE_UNITY_DETECTOR,
      gitProcessDetector: {
        async findActiveGitProcesses() {
          return {
            probeReliable: true,
            activeProcesses: [{ pid: 9018, name: "git.exe", commandLine: "git reset --hard" }]
          };
        }
      },
      worktreeManagersBySlot: { "slot-1": wtm }
    });
    const blockedByGit = await svcActiveGit.recoverWithFencedRollback({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      worktreePath: sb.slot1Path,
      rollback: {
        slot: { ...slotBinding, lease: toLeaseClaimToken(activeGitLease) },
        specRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        taskId: TASK1_ID,
        taskKey: "T01",
        attemptId: ATTEMPT1_ID,
        beforeTaskRef: sb.baseCommitSha,
        actor: "recovery",
        confirmNoUserChanges: true
      }
    });
    assert.equal(blockedByGit.status, "retained_recovery_blocked");
    assert.equal(blockedByGit.leasesReleased, false);
    assert.equal(rt.state.leases.get(activeGitLease.id).status, "recovery_blocked");

    const res = await svc.recoverWithFencedRollback({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      worktreePath: sb.slot1Path,
      rollback: {
        slot: slotBinding,
        specRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        taskId: TASK1_ID,
        taskKey: "T01",
        attemptId: ATTEMPT1_ID,
        beforeTaskRef: sb.baseCommitSha,
        actor: "recovery",
        confirmNoUserChanges: true,
        resolveTask: async (ctx) => {
          // Even though the caller passes rollbackClean as retryable when clean,
          // R7 MUST force rollbackClean=false when baseline is quarantined so task resolves to Blocked!
          const resolved = await rt.workflow.resolveFailedTask({
            projectId: PROJECT_ID,
            featureRecordId: FEATURE_ID,
            specRevisionId: REV1_ID,
            expectedSpecRevision: "rev-0001",
            expectedSnapshotHash: SNAP1,
            taskId: TASK1_ID,
            recoverable: ctx.rollbackClean,
            actor: "recovery",
            reason: ctx.rollbackReason,
            tx: ctx.tx,
            deferAuditEvent: ctx.deferAuditEvent
          });
          return {
            finalTaskState: resolved.task.currentState,
            canRetry: resolved.task.currentState === "Ready",
            deferredAuditEvents: resolved.deferredAuditEvent ? [resolved.deferredAuditEvent] : []
          };
        }
      }
    });

    assert.equal(res.status, "rolled_back_clean");
    assert.equal(res.baselineQuarantined, true);
    assert.equal(res.finalTaskState, "Blocked");
    assert.equal(res.finalTaskStateConfirmed, true);
    assert.equal(res.leasesReleased, true);
    assert.equal(existsSync(join(sb.slot1Path, "Library", "warm.bin")), true, "Library/ MUST be preserved!");
    assert.ok(
      res.rollbackResult?.preservedManifestPath && existsSync(res.rollbackResult.preservedManifestPath),
      "External .recovery-diffs/ manifest MUST exist!"
    );
  } finally {
    sb.cleanup();
  }
});

// =============================================================================
// TEST 20: Extended WindowsWorktreeLivenessVerifier (Git Children, Unknown Probe & PID Reuse)
// =============================================================================
test("P4-T06 #20: WindowsWorktreeLivenessVerifier blocks on active git.exe, unreliable git probe, unknown PID, or live PID without complete reuse proof, and never bypasses Unity/Git checks on PID reuse", async () => {
  const lease = {
    id: "lease-liveness-1",
    projectId: PROJECT_ID,
    resourceType: "unity_editor",
    resourceKey: `${PROJECT_ID}:slot-1`,
    slotId: "slot-1",
    holderId: "w1",
    fencingToken: 5,
    taskId: TASK1_ID,
    attemptId: ATTEMPT1_ID,
    ownerPid: 4242,
    ownerHostname: LOCAL_HOST,
    status: "recovery_blocked",
    acquiredAt: "2026-11-24T00:00:00.000Z",
    heartbeatAt: "2026-11-24T00:00:00.000Z",
    expiresAt: "2026-11-24T00:05:00.000Z",
    releasedAt: null,
    recoveryReason: "expired",
    recoveredBy: null,
    recoveredAt: null
  };

  // 1. Active git.exe -> FAIL CLOSED
  const vActiveGit = new WindowsWorktreeLivenessVerifier(() => "D:/wt/slot-1", IDLE_UNITY_DETECTOR, LOCAL_HOST, {
    gitDetector: {
      async findActiveGitProcesses() {
        return {
          probeReliable: true,
          activeProcesses: [{ pid: 9001, name: "git.exe", commandLine: "git -C D:/wt/slot-1 reset --hard" }]
        };
      }
    },
    probePidLiveness: async () => "exited"
  });
  const rActiveGit = await vActiveGit.verifyOwnerTerminated(lease);
  assert.equal(rActiveGit.safeToRecover, false);
  assert.match(rActiveGit.reason, /Active Git process/);

  // 2. Unreliable git probe -> FAIL CLOSED
  const vUnreliableGit = new WindowsWorktreeLivenessVerifier(() => "D:/wt/slot-1", IDLE_UNITY_DETECTOR, LOCAL_HOST, {
    gitDetector: {
      async findActiveGitProcesses() {
        return { probeReliable: false, activeProcesses: [], reason: "CIM access denied" };
      }
    },
    probePidLiveness: async () => "exited"
  });
  assert.equal((await vUnreliableGit.verifyOwnerTerminated(lease)).safeToRecover, false);

  // 3. Unknown PID state -> FAIL CLOSED
  const vUnknownPid = new WindowsWorktreeLivenessVerifier(() => "D:/wt/slot-1", IDLE_UNITY_DETECTOR, LOCAL_HOST, {
    gitDetector: IDLE_GIT_DETECTOR,
    probePidLiveness: async () => "unknown"
  });
  assert.equal((await vUnknownPid.verifyOwnerTerminated(lease)).safeToRecover, false);

  // 4. Alive PID with missing/partial identity -> FAIL CLOSED (cannot distinguish PID reuse!)
  const vPartialReuse = new WindowsWorktreeLivenessVerifier(() => "D:/wt/slot-1", IDLE_UNITY_DETECTOR, LOCAL_HOST, {
    gitDetector: IDLE_GIT_DETECTOR,
    probePidLiveness: async () => "alive",
    resolveExpectedOwnerIdentity: () => ({
      pid: 4242,
      parentPid: null,
      imageName: "node.exe",
      creationTimeMs: null, // MISSING creationTimeMs -> must fail closed!
      commandLine: null
    }),
    readProcessIdentity: async () => ({
      pid: 4242,
      parentPid: null,
      imageName: "notepad.exe",
      creationTimeMs: Date.now(),
      commandLine: "notepad.exe"
    })
  });
  assert.equal((await vPartialReuse.verifyOwnerTerminated(lease)).safeToRecover, false);

  // 5. Alive PID positively proven reused by unrelated process STILL blocks if active git.exe exists!
  const vReuseWithGit = new WindowsWorktreeLivenessVerifier(() => "D:/wt/slot-1", IDLE_UNITY_DETECTOR, LOCAL_HOST, {
    gitDetector: {
      async findActiveGitProcesses() {
        return {
          probeReliable: true,
          activeProcesses: [{ pid: 9002, name: "git.exe", commandLine: "git status" }]
        };
      }
    },
    probePidLiveness: async () => "alive",
    resolveExpectedOwnerIdentity: () => ({
      pid: 4242,
      parentPid: 100,
      imageName: "node.exe",
      creationTimeMs: 1_700_000_000_000,
      commandLine: "node worker.js"
    }),
    readProcessIdentity: async () => ({
      pid: 4242,
      parentPid: 200,
      imageName: "notepad.exe",
      creationTimeMs: 1_700_000_100_000,
      commandLine: "notepad.exe"
    })
  });
  assert.equal((await vReuseWithGit.verifyOwnerTerminated(lease)).safeToRecover, false);

  // 6. Alive PID positively proven reused by unrelated process + 0 Unity + 0 Git -> safeToRecover: true (without killing notepad.exe!)
  const vReuseClean = new WindowsWorktreeLivenessVerifier(() => "D:/wt/slot-1", IDLE_UNITY_DETECTOR, LOCAL_HOST, {
    gitDetector: IDLE_GIT_DETECTOR,
    probePidLiveness: async () => "alive",
    resolveExpectedOwnerIdentity: () => ({
      pid: 4242,
      parentPid: 100,
      imageName: "node.exe",
      creationTimeMs: 1_700_000_000_000,
      commandLine: "node worker.js"
    }),
    readProcessIdentity: async () => ({
      pid: 4242,
      parentPid: 200,
      imageName: "notepad.exe",
      creationTimeMs: 1_700_000_100_000,
      commandLine: "notepad.exe"
    })
  });
  const okRes = await vReuseClean.verifyOwnerTerminated(lease);
  assert.equal(okRes.safeToRecover, true);
  assert.match(okRes.reason, /reused by unrelated process/);
});
