import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ALLOWED_TASK_TRANSITIONS,
  ChildProcessGitRunner,
  FixedWorktreeManager,
  RepositoryError,
  ResourceLeaseManager,
  RuleBasedTaskDispatcher,
  SchedulerError,
  SupervisedGitProcessRunner,
  WorkflowEngine,
  WorktreeError,
  classifyP3I003WindowsLockError,
  executeWithP3I003WindowsRetry,
  formatFeatureBranchLeaseKey,
  toLeaseClaimToken,
  toResourceLeaseToken
} from "../dist/index.js";
import { executeInWindowsJobObjectForTest } from "../dist/worktrees/win32-job-host.js";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const FEATURE_ID = "22222222-2222-4222-8222-222222222222";
const REV1_ID = "33333333-3333-4333-8333-333333333331";
const TASK1_ID = "44444444-4444-4444-8444-444444444441";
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

function createIsolatedGitSandbox({ checkoutFeatureBranch = "feat/market-stall" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gf-p4t04-"));
  const repoRoot = join(root, "repo");
  const worktreesRoot = join(root, "worktrees");
  const siblingExternalFile = join(root, "unrelated-operator-note.txt");
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(worktreesRoot, { recursive: true });
  writeFileSync(siblingExternalFile, "do-not-touch\n", "utf8");

  runGit(repoRoot, ["init", "-b", "main"]);
  runGit(repoRoot, ["config", "user.name", "GameFactory Test"]);
  runGit(repoRoot, ["config", "user.email", "test@gamefactory.local"]);

  mkdirSync(join(repoRoot, "Assets", "Scripts"), { recursive: true });
  mkdirSync(join(repoRoot, "ProjectSettings"), { recursive: true });
  writeFileSync(join(repoRoot, "Assets", "Scripts", "Player.cs"), "public class Player { public int Hp = 10; }\n", "utf8");
  writeFileSync(join(repoRoot, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.28f1\n", "utf8");
  writeFileSync(join(repoRoot, ".gitignore"), "Library/\nTemp/\nObj/\n", "utf8");
  runGit(repoRoot, ["add", "."]);
  runGit(repoRoot, ["commit", "-m", "initial"]);

  const beforeRef = runGit(repoRoot, ["rev-parse", "HEAD"]);
  runGit(repoRoot, ["branch", checkoutFeatureBranch, beforeRef]);

  const slot1Path = join(worktreesRoot, "slot-1");
  runGit(repoRoot, ["worktree", "add", slot1Path, checkoutFeatureBranch]);
  mkdirSync(join(slot1Path, "Library"), { recursive: true });
  writeFileSync(join(slot1Path, "Library", "cache.dat"), "warm-library-cache\n", "utf8");

  return {
    root,
    repoRoot,
    worktreesRoot,
    slot1Path,
    beforeRef,
    siblingExternalFile,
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

function createMockRollbackRuntime({
  initialTaskState = "Failed",
  taskScope = ["Assets/Scripts/Player.cs"]
} = {}) {
  let leases = [];
  let auditEvents = [];
  let nextLeaseSeq = 1;
  let nextToken = 1;
  let taskState = initialTaskState;

  const db = {
    async query() {
      return { rowCount: 0, rows: [] };
    },
    async withTransaction(fn) {
      const snapLeases = leases.map((l) => ({ ...l }));
      const snapAudits = auditEvents.map((e) => ({ ...e }));
      try {
        return await fn({
          async query(sql) {
            if (/^UPDATE task_(runs|attempts)\b/i.test(sql.trim())) {
              return { rowCount: 1, rows: [{ id: "updated-row" }] };
            }
            return { rowCount: 0, rows: [] };
          }
        });
      } catch (err) {
        leases = snapLeases;
        auditEvents = snapAudits;
        throw err;
      }
    },
    async close() {}
  };

  const repos = {
    tasks: {
      async getTaskById(id) {
        if (id !== TASK1_ID) return undefined;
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
          compileRetries: 1,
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
      },
      async getAttemptById(id) {
        if (id !== ATTEMPT1_ID) return undefined;
        return {
          id: ATTEMPT1_ID,
          taskRunId: "run-1",
          taskId: TASK1_ID,
          specRevisionId: REV1_ID,
          attemptNumber: 1,
          attemptKind: "initial",
          state: taskState,
          idempotencyKey: "ik-1",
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
    },
    telemetryLeases: {
      async acquireLease(input) {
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
      async verifyActiveLease(input) {
        const l = leases.find((row) => row.id === input.leaseId);
        if (!l || l.status !== "active") return undefined;
        if (Date.parse(l.expiresAt) <= Date.now()) return undefined;
        if (l.holderId !== input.holderId || l.fencingToken !== input.fencingToken) return undefined;
        return { ...l };
      },
      async getLeaseById(id) {
        const l = leases.find((row) => row.id === id);
        return l ? { ...l } : undefined;
      },
      async releaseLease(id, holderId, _tx, token) {
        const l = leases.find(
          (row) => row.id === id && row.holderId === holderId && row.status === "active" && (token === undefined || row.fencingToken === token)
        );
        if (!l) throw new RepositoryError("DB_NOT_FOUND", `Active lease ${id} not found`);
        l.status = "released";
        l.releasedAt = new Date().toISOString();
        return { ...l };
      },
      async markLeaseRecoveryBlocked(id, holderId, token, reason) {
        const l = leases.find(
          (row) => row.id === id && row.holderId === holderId && row.fencingToken === token && row.status === "active"
        );
        if (!l) return undefined;
        l.status = "recovery_blocked";
        l.recoveryReason = reason;
        return { ...l };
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
    setTaskState(next) {
      taskState = next;
    },
    expireLease(leaseId) {
      const found = leases.find((l) => l.id === leaseId);
      if (found) found.expiresAt = new Date(Date.now() - 5_000).toISOString();
    }
  };
}

// ============================================================================
// GROUP A — PROCESS SUPERVISION (Scenarios 1–9)
// ============================================================================

test("P4-T04 (A1): SupervisedGitProcessRunner handles success, nonzero exit, and real child timeout + Windows process-tree termination & verified exit (Scenarios 1, 2, 3, 6, 7)", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    const runner = new SupervisedGitProcessRunner();

    // Scenario 1: Git subprocess exits successfully
    const okRes = await runner.execSupervised({
      args: ["rev-parse", "HEAD"],
      cwd: sandbox.slot1Path
    });
    assert.equal(okRes.outcome, "completed");
    assert.equal(okRes.exitCode, 0);
    assert.equal(okRes.pidExitConfirmed, true);
    assert.equal(okRes.uncertain, false);
    assert.ok(typeof okRes.childPid === "number" && okRes.childPid > 0);
    assert.equal(okRes.stdout.trim(), sandbox.beforeRef);

    // Scenario 2: Git subprocess exits with nonzero error
    const errRes = await runner.execSupervised({
      args: ["rev-parse", "--verify", "refs/heads/does-not-exist-p4t04"],
      cwd: sandbox.slot1Path
    });
    assert.equal(errRes.outcome, "nonzero_exit");
    assert.notEqual(errRes.exitCode, 0);
    assert.equal(errRes.pidExitConfirmed, true);
    assert.equal(errRes.uncertain, false);

    // Scenarios 3, 6, 7: Controlled test-owned child process exceeds timeout -> real taskkill /PID <pid> /T /F + verified PID exit!
    let spawnedPid = null;
    const nodeSleepRunner = new SupervisedGitProcessRunner({
      gitExecutable: process.execPath,
      executeInJobObject: (input) =>
        executeInWindowsJobObjectForTest({
          ...input,
          allowNonGitExecutableInTest: true
        })
    });
    const timeoutRes = await nodeSleepRunner.execSupervised({
      args: ["-e", "setTimeout(() => {}, 30000)"],
      cwd: sandbox.root,
      timeoutMs: 120,
      killVerifyTimeoutMs: 5_000,
      onProcessSpawned(pid) {
        spawnedPid = pid;
      }
    });
    assert.ok(spawnedPid !== null && spawnedPid > 0);
    assert.equal(timeoutRes.outcome, "timeout");
    assert.equal(timeoutRes.childPid, spawnedPid);
    assert.equal(timeoutRes.terminationRequested, true);
    assert.equal(timeoutRes.pidExitConfirmed, true);
    assert.equal(timeoutRes.uncertain, true);
  } finally {
    sandbox.cleanup();
  }
});

test("P4-T04 (A2): SupervisedGitProcessRunner AbortSignal, mid-Git lease expiry, lingering PID still alive, termination failure, and unknown PID state fail closed (Scenarios 4, 5, 6, 8, 9)", async () => {
  // Scenario 4 & 6 & 7: AbortSignal during active child -> requests kill on exact PID & verifies exit
  {
    const child = createFakeChild(51001);
    const killedPids = [];
    let alive = true;
    const runner = new SupervisedGitProcessRunner({
      spawnProcess: () => child,
      terminateProcessTree: async (pid) => {
        killedPids.push(pid);
        alive = false;
        return { requested: true, ok: true, detail: `taskkill /PID ${pid} /T /F` };
      },
      isPidAlive: async () => (alive ? "alive" : "exited"),
      sleep: async () => {}
    });

    const ac = new AbortController();
    const pending = runner.execSupervised({
      args: ["reset", "--hard", "HEAD"],
      cwd: process.cwd(),
      abortSignal: ac.signal,
      timeoutMs: 10_000
    });
    setTimeout(() => ac.abort(new Error("heartbeat lost")), 10);
    const res = await pending;
    assert.equal(res.outcome, "aborted");
    assert.deepEqual(killedPids, [51001]);
    assert.equal(res.terminationRequested, true);
    assert.equal(res.pidExitConfirmed, true);
    assert.equal(res.uncertain, true);
  }

  // Scenario 5: Lease expires while Git is active -> lease_expired + supervised termination
  {
    const child = createFakeChild(51002);
    const killedPids = [];
    let checks = 0;
    let alive = true;
    const runner = new SupervisedGitProcessRunner({
      spawnProcess: () => child,
      terminateProcessTree: async (pid) => {
        killedPids.push(pid);
        alive = false;
        return { requested: true, ok: true, detail: "killed" };
      },
      isPidAlive: async () => (alive ? "alive" : "exited"),
      sleep: async () => {}
    });

    const res = await runner.execSupervised({
      args: ["reset", "--hard", "HEAD"],
      cwd: process.cwd(),
      timeoutMs: 10_000,
      leaseCheckIntervalMs: 15,
      verifyLeaseStillValid: async () => {
        checks += 1;
        return checks < 2; // Valid pre-spawn, expires on first in-flight check!
      }
    });
    assert.equal(res.outcome, "lease_expired");
    assert.deepEqual(killedPids, [51002]);
    assert.equal(res.terminationRequested, true);
    assert.equal(res.pidExitConfirmed, true);
    assert.equal(res.uncertain, true);
  }

  // Scenario 8: Child PID remains alive after termination request -> pid_still_alive (fail closed!)
  {
    const child = createFakeChild(51003);
    const runner = new SupervisedGitProcessRunner({
      spawnProcess: () => child,
      terminateProcessTree: async () => ({ requested: true, ok: true, detail: "sent taskkill" }),
      isPidAlive: async () => "alive",
      sleep: async () => {}
    });

    const ac = new AbortController();
    const pending = runner.execSupervised({
      args: ["clean", "-fd"],
      cwd: process.cwd(),
      abortSignal: ac.signal,
      killVerifyTimeoutMs: 5,
      killPollIntervalMs: 1
    });
    setTimeout(() => ac.abort(), 5);
    const res = await pending;
    assert.equal(res.outcome, "pid_still_alive");
    assert.equal(res.pidExitConfirmed, false);
    assert.equal(res.uncertain, true);
  }

  // Termination command failure + lingering PID -> termination_failed
  {
    const child = createFakeChild(51004);
    const runner = new SupervisedGitProcessRunner({
      spawnProcess: () => child,
      terminateProcessTree: async () => ({ requested: true, ok: false, detail: "access denied" }),
      isPidAlive: async () => "alive",
      sleep: async () => {}
    });

    const ac = new AbortController();
    const pending = runner.execSupervised({
      args: ["clean", "-fd"],
      cwd: process.cwd(),
      abortSignal: ac.signal,
      killVerifyTimeoutMs: 5,
      killPollIntervalMs: 1
    });
    setTimeout(() => ac.abort(), 5);
    const res = await pending;
    assert.equal(res.outcome, "termination_failed");
    assert.equal(res.pidExitConfirmed, false);
    assert.equal(res.uncertain, true);
  }

  // Scenario 9: Unknown process state fails closed -> pid_state_unknown
  {
    const child = createFakeChild(51005);
    const runner = new SupervisedGitProcessRunner({
      spawnProcess: () => child,
      terminateProcessTree: async () => ({ requested: true, ok: true, detail: "sent" }),
      isPidAlive: async () => "unknown",
      sleep: async () => {}
    });

    const ac = new AbortController();
    const pending = runner.execSupervised({
      args: ["reset", "--hard", "HEAD"],
      cwd: process.cwd(),
      abortSignal: ac.signal,
      killVerifyTimeoutMs: 5
    });
    setTimeout(() => ac.abort(), 5);
    const res = await pending;
    assert.equal(res.outcome, "pid_state_unknown");
    assert.equal(res.pidExitConfirmed, false);
    assert.equal(res.uncertain, true);
  }
});

// ============================================================================
// GROUP B — FENCED ROLLBACK & CONDITIONAL LEASE DISPOSITION (Scenarios 10–18)
// ============================================================================

test("P4-T04 (B1): Clean fenced rollback blocks competing scheduler during cleanup, preserves Library/ + external evidence, resolves task before releasing leases, and duplicate recovery is idempotent (Scenarios 10, 11, 18, 24, 25)", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    const rt = createMockRollbackRuntime({
      initialTaskState: "Failed",
      taskScope: ["Assets/Scripts/Player.cs", "Assets/Scripts/TempBroken.cs"]
    });
    const leaseManager = new ResourceLeaseManager(rt.db, rt.repos, { defaultGlobalMaxConcurrency: 1 });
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

    const slotLease = await leaseManager.acquireSlotLease({
      projectId: PROJECT_ID,
      slotId: "slot-1",
      holderId: "worker-1",
      taskId: TASK1_ID,
      attemptId: ATTEMPT1_ID,
      ttlMs: 60_000,
      actor: "worker"
    });
    const branchLease = await leaseManager.acquireResourceLease({
      projectId: PROJECT_ID,
      slotId: "feat/market-stall",
      resourceType: "feature_branch",
      resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_ID),
      holderId: "worker-1",
      taskId: TASK1_ID,
      attemptId: ATTEMPT1_ID,
      ttlMs: 60_000,
      actor: "worker"
    });

    const slotBinding = {
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      gitBranch: "feat/market-stall",
      slotId: "slot-1",
      lease: toLeaseClaimToken(slotLease),
      branchLease: toResourceLeaseToken(branchLease)
    };

    // Establish authentic Control-Plane pre-task baseline lockfile before dirtying the slot.
    await manager.prepareTaskOnFeatureBranch({
      slot: slotBinding,
      featureId: "market-stall",
      taskRunId: "run-1",
      actor: "worker"
    });

    // Dirty tracked + exact-scope untracked files in isolated slot-1
    writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// broken edit\n", "utf8");
    writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "TempBroken.cs"), "// untracked\n", "utf8");

    let competingErrorCode = null;
    let leaseStillActiveAtResolve = false;

    const result = await manager.rollbackFailedTaskUnderFencedLease({
      slot: slotBinding,
      specRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID,
      taskKey: "T01",
      attemptId: ATTEMPT1_ID,
      beforeTaskRef: sandbox.beforeRef,
      actor: "worker",
      confirmNoUserChanges: true,
      hooks: {
        async beforeReset() {
          // Scenario 11: Competing scheduler attempting to claim slot-1 during cleanup gets SCH_SLOT_CONFLICT (slots_busy)!
          try {
            await leaseManager.acquireSlotLease({
              projectId: PROJECT_ID,
              slotId: "slot-1",
              holderId: "competing-sched",
              taskId: TASK1_ID,
              attemptId: ATTEMPT1_ID,
              ttlMs: 60_000,
              actor: "scheduler"
            });
          } catch (err) {
            competingErrorCode = err instanceof SchedulerError ? err.code : "OTHER";
          }
        }
      },
      async resolveTask({ rollbackClean }) {
        assert.equal(rollbackClean, true);
        // Leases MUST still be active during task resolution (released strictly AFTER persistence)!
        const currentSlot = await rt.repos.telemetryLeases.getLeaseById(slotLease.id);
        leaseStillActiveAtResolve = currentSlot?.status === "active";
        rt.setTaskState("Ready");
        return { finalTaskState: "Ready", canRetry: true };
      }
    });

    assert.equal(result.status, "rolled_back_clean");
    assert.equal(result.leasesReleased, true);
    assert.equal(result.leasesBlockedForRecovery, false);
    assert.equal(result.finalTaskState, "Ready");
    assert.equal(result.idempotentNoOp, false);
    assert.equal(result.unityLibraryPreserved, true);
    assert.equal(competingErrorCode, "SCH_SLOT_CONFLICT");
    assert.equal(leaseStillActiveAtResolve, true);

    // Verify worktree restored, Library/ & unrelated sibling file preserved, external evidence survived git clean!
    assert.equal(runGit(sandbox.slot1Path, ["status", "--porcelain"]), "");
    assert.equal(runGit(sandbox.slot1Path, ["rev-parse", "HEAD"]), sandbox.beforeRef);
    assert.equal(readFileSync(join(sandbox.slot1Path, "Library", "cache.dat"), "utf8"), "warm-library-cache\n");
    assert.equal(readFileSync(sandbox.siblingExternalFile, "utf8"), "do-not-touch\n");
    assert.ok(result.preservedDiffPath && existsSync(result.preservedDiffPath));
    assert.ok(result.preservedManifestPath && existsSync(result.preservedManifestPath));
    assert.equal(
      createHash("sha256").update(readFileSync(result.preservedDiffPath)).digest("hex"),
      result.diffSha256
    );
    assert.equal(
      rt.getLeases().every((l) => l.status === "released"),
      true
    );

    // Scenario 18: Duplicate safe recovery on already-clean worktree is idempotent & preserves Library/!
    rt.setTaskState("Failed");
    const slotLease2 = await leaseManager.acquireSlotLease({
      projectId: PROJECT_ID,
      slotId: "slot-1",
      holderId: "recovery-2",
      taskId: TASK1_ID,
      attemptId: ATTEMPT1_ID,
      ttlMs: 60_000,
      actor: "recovery"
    });
    const dupRes = await manager.rollbackFailedTaskUnderFencedLease({
      slot: {
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        gitBranch: "feat/market-stall",
        slotId: "slot-1",
        lease: toLeaseClaimToken(slotLease2)
      },
      specRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID,
      taskKey: "T01",
      attemptId: ATTEMPT1_ID,
      beforeTaskRef: sandbox.beforeRef,
      actor: "recovery",
      confirmNoUserChanges: true
    });
    assert.equal(dupRes.status, "rolled_back_clean");
    assert.equal(dupRes.idempotentNoOp, true);
    assert.equal(dupRes.supervisedGitOutcomes.length, 0);
    assert.equal(dupRes.unityLibraryPreserved, true);
    assert.equal(readFileSync(join(sandbox.slot1Path, "Library", "cache.dat"), "utf8"), "warm-library-cache\n");
  } finally {
    sandbox.cleanup();
  }
});

test("P4-T04 (B2): Lease expiry BEFORE cleanup, DURING git reset --hard, and BETWEEN git reset & git clean keeps leases recovery_blocked and stops further destructive commands (Scenarios 12, 13, 14, 31, 32)", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    // Scenario 12: Lease already expired before cleanup begins -> fails closed immediately!
    {
      const rt = createMockRollbackRuntime({ initialTaskState: "Failed" });
      const leaseManager = new ResourceLeaseManager(rt.db, rt.repos);
      const manager = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager, leaseGuard: leaseManager, git: new ChildProcessGitRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const lease = await leaseManager.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w1", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w1"
      });
      rt.expireLease(lease.id);
      await assert.rejects(
        () =>
          manager.rollbackFailedTaskUnderFencedLease({
            slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/market-stall", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
            specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
            taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef, actor: "w1", confirmNoUserChanges: true
          }),
        (err) => err instanceof SchedulerError && (err.code === "SCH_STALE_LEASE_FENCING" || err.code === "SCH_LEASE_EXPIRED")
      );
    }

    // Scenario 13: Lease expires DURING `git reset --hard` -> cancels reset, NEVER runs `git clean`, retains `recovery_blocked`, resolves `Failed -> Blocked`!
    {
      writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// dirty for mid-reset\n", "utf8");
      const rt = createMockRollbackRuntime({ initialTaskState: "Failed" });
      const leaseManager = new ResourceLeaseManager(rt.db, rt.repos);
      const spawnedCommands = [];
      const child = createFakeChild(61001);
      let alive = true;
      let slotLeaseIdToExpire = null;
      const supervisedGit = new SupervisedGitProcessRunner({
        spawnProcess: (_cmd, args) => {
          spawnedCommands.push(args.join(" "));
          // Deterministically expire the slot lease AFTER `git reset --hard` has actually spawned!
          if (slotLeaseIdToExpire !== null) {
            setTimeout(() => rt.expireLease(slotLeaseIdToExpire), 5);
          }
          return child;
        },
        terminateProcessTree: async () => {
          alive = false;
          return { requested: true, ok: true, detail: "killed" };
        },
        isPidAlive: async () => (alive ? "alive" : "exited"),
        sleep: async () => {}
      });
      const manager = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager, leaseGuard: leaseManager, git: new ChildProcessGitRunner(), supervisedGit, unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const slotLease = await leaseManager.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w2", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w2"
      });
      slotLeaseIdToExpire = slotLease.id;
      const branchLease = await leaseManager.acquireResourceLease({
        projectId: PROJECT_ID, slotId: "feat/market-stall", resourceType: "feature_branch", resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_ID),
        holderId: "w2", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w2"
      });

      let resolvedCleanFlag = null;
      const res = await manager.rollbackFailedTaskUnderFencedLease({
        slot: {
          projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/market-stall", slotId: "slot-1",
          lease: toLeaseClaimToken(slotLease), branchLease: toResourceLeaseToken(branchLease)
        },
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w2", confirmNoUserChanges: true, leaseCheckIntervalMs: 10,
        async resolveTask({ rollbackClean }) {
          resolvedCleanFlag = rollbackClean;
          rt.setTaskState("Blocked");
          return { finalTaskState: "Blocked", canRetry: false };
        }
      });

      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.leasesReleased, false);
      assert.equal(res.leasesBlockedForRecovery, true);
      assert.equal(res.finalTaskState, "Blocked");
      assert.equal(resolvedCleanFlag, false);
      assert.equal(spawnedCommands.length, 1, "git clean MUST NOT launch after mid-reset lease loss");
      assert.match(spawnedCommands[0], /^reset --hard/);
      const branchAfter = await rt.repos.telemetryLeases.getLeaseById(branchLease.id);
      assert.equal(branchAfter?.status, "recovery_blocked", "Still-active companion lease MUST transition to recovery_blocked");
      // Scenario 31: Competing claim against recovery_blocked branch fails closed!
      await assert.rejects(
        () =>
          leaseManager.acquireResourceLease({
            projectId: PROJECT_ID, slotId: "feat/market-stall", resourceType: "feature_branch",
            resourceKey: formatFeatureBranchLeaseKey(PROJECT_ID, FEATURE_ID),
            holderId: "competitor", taskId: null, attemptId: null, ttlMs: 60_000, actor: "scheduler"
          }),
        (err) => err instanceof SchedulerError && err.code === "SCH_SLOT_RECOVERY_BLOCKED"
      );
    }

    // Scenario 14: Lease expires BETWEEN `git reset` and `git clean` -> `git clean` MUST NOT launch!
    {
      runGit(sandbox.slot1Path, ["reset", "--hard", sandbox.beforeRef]);
      const rt = createMockRollbackRuntime({
        initialTaskState: "Failed",
        taskScope: ["Assets/Scripts/Player.cs", "Assets/Scripts/Untracked.cs"]
      });
      const leaseManager = new ResourceLeaseManager(rt.db, rt.repos);
      const manager = new FixedWorktreeManager(
        { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
        { db: rt.db, repos: rt.repos, leaseManager, leaseGuard: leaseManager, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );
      const slotLease = await leaseManager.acquireSlotLease({
        projectId: PROJECT_ID, slotId: "slot-1", holderId: "w3", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w3"
      });
      const slotBinding3 = {
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        gitBranch: "feat/market-stall",
        slotId: "slot-1",
        lease: toLeaseClaimToken(slotLease)
      };
      await manager.prepareTaskOnFeatureBranch({
        slot: slotBinding3,
        featureId: "market-stall",
        taskRunId: "run-1",
        actor: "w3"
      });
      writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// dirty before clean\n", "utf8");
      writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Untracked.cs"), "// untracked\n", "utf8");
      const res = await manager.rollbackFailedTaskUnderFencedLease({
        slot: slotBinding3,
        specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
        taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
        actor: "w3", confirmNoUserChanges: true,
        hooks: {
          async betweenResetAndClean() {
            rt.expireLease(slotLease.id);
          }
        },
        async resolveTask({ rollbackClean }) {
          assert.equal(rollbackClean, false);
          return { finalTaskState: "Blocked", canRetry: false };
        }
      });

      assert.equal(res.status, "recovery_blocked");
      assert.equal(res.leasesReleased, false);
      assert.equal(res.supervisedGitOutcomes.length, 1, "Only git reset ran; git clean MUST NOT start");
      assert.equal(existsSync(join(sandbox.slot1Path, "Assets", "Scripts", "Untracked.cs")), true, "Untracked file untouched because git clean did not start");
    }
  } finally {
    sandbox.cleanup();
  }
});

test("P4-T04 (B3): Failed Git command, failed task-resolution persistence, and unconfirmed dirty user worktree fail closed without releasing leases (Scenarios 15, 16, 17)", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// user dirty edit\n", "utf8");
    const rt = createMockRollbackRuntime({ initialTaskState: "Failed" });
    const leaseManager = new ResourceLeaseManager(rt.db, rt.repos);
    const manager = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt.db, repos: rt.repos, leaseManager, leaseGuard: leaseManager, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const lease1 = await leaseManager.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w1", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w1"
    });

    // Scenario 17: confirmNoUserChanges=false refuses without destroying dirty worktree
    await assert.rejects(
      () =>
        manager.rollbackFailedTaskUnderFencedLease({
          slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/market-stall", slotId: "slot-1", lease: toLeaseClaimToken(lease1) },
          specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
          taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
          actor: "w1", confirmNoUserChanges: false
        }),
      (err) => err instanceof WorktreeError && err.code === "WT_ROLLBACK_PRECONDITION_FAILED"
    );
    assert.equal(readFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "utf8"), "// user dirty edit\n");

    // Scenario 16: Failed task-resolution persistence MUST NOT produce false success or release lease!
    const resPersistFail = await manager.rollbackFailedTaskUnderFencedLease({
      slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/market-stall", slotId: "slot-1", lease: toLeaseClaimToken(lease1) },
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w1", confirmNoUserChanges: true,
      async resolveTask() {
        throw new Error("Simulated PostgreSQL failure persisting resolveFailedTask");
      }
    });
    assert.equal(resPersistFail.status, "recovery_blocked");
    assert.equal(resPersistFail.leasesReleased, false);
    assert.equal(resPersistFail.leasesBlockedForRecovery, true);
    assert.equal((await rt.repos.telemetryLeases.getLeaseById(lease1.id))?.status, "recovery_blocked");

    // Scenario 15: Failed Git command leaves protected lease recovery_blocked
    writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// dirty again\n", "utf8");
    const rt2 = createMockRollbackRuntime({ initialTaskState: "Failed" });
    const lm2 = new ResourceLeaseManager(rt2.db, rt2.repos);
    const failGitRunner = new SupervisedGitProcessRunner({
      spawnProcess: () => {
        const c = createFakeChild(62001);
        setTimeout(() => {
          c.stderr.emit("data", Buffer.from("fatal: unable to unlink file"));
          c.emit("close", 128, null);
        }, 5);
        return c;
      },
      isPidAlive: async () => "exited"
    });
    const mgr2 = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt2.db, repos: rt2.repos, leaseManager: lm2, leaseGuard: lm2, git: new ChildProcessGitRunner(), supervisedGit: failGitRunner, unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const lease2 = await lm2.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w2", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w2"
    });
    const failRes = await mgr2.rollbackFailedTaskUnderFencedLease({
      slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/market-stall", slotId: "slot-1", lease: toLeaseClaimToken(lease2) },
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w2", confirmNoUserChanges: true
    });
    assert.equal(failRes.status, "recovery_blocked");
    assert.equal(failRes.leasesReleased, false);
    assert.equal((await rt2.repos.telemetryLeases.getLeaseById(lease2.id))?.status, "recovery_blocked");
  } finally {
    sandbox.cleanup();
  }
});

// ============================================================================
// GROUP C — EXTERNAL RECOVERY EVIDENCE CONFINEMENT & DURABILITY (Scenarios 19–25)
// ============================================================================

test("P4-T04 (C1): Constructor rejects recoveryDiffsDir overlapping repo, slots, equivalent Windows paths, or junction/symlink inside worktree (Scenarios 19, 20, 21)", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    const rt = createMockRollbackRuntime();
    const makeMgr = (recoveryDiffsDir) =>
      new FixedWorktreeManager(
        {
          repoRoot: sandbox.repoRoot,
          worktreesRoot: sandbox.worktreesRoot,
          baseBranch: "main",
          slotId: "slot-1",
          ...(recoveryDiffsDir !== undefined ? { recoveryDiffsDir } : {})
        },
        { db: rt.db, repos: rt.repos, unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
      );

    // Scenario 19: Default `<worktreesRoot>/.recovery-diffs` is strictly external
    const valid = makeMgr(undefined);
    assert.equal(valid.recoveryDiffsDir, join(sandbox.worktreesRoot, ".recovery-diffs"));

    // Scenario 20: Inside primary repo, inside slot-1, inside slot-2, or parent worktreesRoot containing slots
    const forbiddenPaths = [
      join(sandbox.repoRoot, ".recovery-diffs"),
      sandbox.repoRoot,
      join(sandbox.slot1Path, ".recovery-diffs"),
      sandbox.slot1Path,
      join(sandbox.worktreesRoot, "slot-2", "diffs"),
      sandbox.worktreesRoot
    ];
    for (const bad of forbiddenPaths) {
      assert.throws(
        () => makeMgr(bad),
        (err) => err instanceof WorktreeError && err.code === "WT_RECOVERY_DIR_INSIDE_WORKTREE",
        `Expected WT_RECOVERY_DIR_INSIDE_WORKTREE for "${bad}"`
      );
    }

    // Scenario 21: Equivalent Windows separator/casing & directory junction pointing inside slot-1 cannot bypass confinement!
    const mixedCaseSlashes = `${sandbox.slot1Path.replaceAll("\\", "/").toUpperCase()}/sub/../.recovery-diffs`;
    assert.throws(
      () => makeMgr(mixedCaseSlashes),
      (err) => err instanceof WorktreeError && err.code === "WT_RECOVERY_DIR_INSIDE_WORKTREE"
    );

    const junctionTarget = join(sandbox.slot1Path, "inside-target");
    mkdirSync(junctionTarget, { recursive: true });
    const junctionLink = join(sandbox.root, "sneaky-junction");
    symlinkSync(junctionTarget, junctionLink, "junction");
    assert.throws(
      () => makeMgr(junctionLink),
      (err) => err instanceof WorktreeError && err.code === "WT_RECOVERY_DIR_INSIDE_WORKTREE",
      "Windows junction pointing inside slot-1 MUST be rejected at construction"
    );
  } finally {
    sandbox.cleanup();
  }
});

test("P4-T04 (C2): Recovery evidence SHA-256 mismatch aborts BEFORE destructive Git commands and keeps lease recovery_blocked (Scenarios 22, 23)", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// precious dirty state\n", "utf8");
    const rt = createMockRollbackRuntime({ initialTaskState: "Failed" });
    const leaseManager = new ResourceLeaseManager(rt.db, rt.repos);
    const manager = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt.db, repos: rt.repos, leaseManager, leaseGuard: leaseManager, git: new ChildProcessGitRunner(), supervisedGit: new SupervisedGitProcessRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );
    const lease = await leaseManager.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "w-tamper", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "w-tamper"
    });

    const res = await manager.rollbackFailedTaskUnderFencedLease({
      slot: { projectId: PROJECT_ID, featureRecordId: FEATURE_ID, gitBranch: "feat/market-stall", slotId: "slot-1", lease: toLeaseClaimToken(lease) },
      specRevisionId: REV1_ID, expectedSpecRevision: "rev-0001", expectedSnapshotHash: SNAP_HASH,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "w-tamper", confirmNoUserChanges: true,
      hooks: {
        async beforeEvidenceVerify({ preservedDiffPath }) {
          // Corrupt on-disk diff file right before SHA-256 verification!
          writeFileSync(preservedDiffPath, "CORRUPTED-BYTES", "utf8");
        }
      }
    });

    assert.equal(res.status, "recovery_blocked");
    assert.equal(res.errorCode, "WT_RECOVERY_EVIDENCE_FAILED");
    assert.equal(res.supervisedGitOutcomes.length, 0, "ZERO destructive Git commands may run when evidence verification fails");
    assert.equal(readFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "utf8"), "// precious dirty state\n");
    assert.equal((await rt.repos.telemetryLeases.getLeaseById(lease.id))?.status, "recovery_blocked");
  } finally {
    sandbox.cleanup();
  }
});

// ============================================================================
// GROUP D — COMPATIBILITY, OFFLINE ROLLBACK & P3I-003 RETRIES (Scenarios 26–32)
// ============================================================================

test("P4-T04 (D1): Offline rollbackFailedTaskToBeforeRef preserves unleased guard, external SHA-256 evidence, and Library/ protection (Scenarios 26, 27)", async () => {
  const sandbox = createIsolatedGitSandbox();
  try {
    writeFileSync(join(sandbox.slot1Path, "Assets", "Scripts", "Player.cs"), "// offline dirty\n", "utf8");
    const rt = createMockRollbackRuntime({ initialTaskState: "Failed" });
    const leaseManager = new ResourceLeaseManager(rt.db, rt.repos);
    const manager = new FixedWorktreeManager(
      { repoRoot: sandbox.repoRoot, worktreesRoot: sandbox.worktreesRoot, baseBranch: "main", slotId: "slot-1" },
      { db: rt.db, repos: rt.repos, leaseManager, leaseGuard: leaseManager, git: new ChildProcessGitRunner(), unityDetector: IDLE_UNITY_DETECTOR, gitProcessDetector: IDLE_GIT_DETECTOR }
    );

    // Scenario 26: Offline rollback MUST reject while any holding lease exists!
    const activeLease = await leaseManager.acquireSlotLease({
      projectId: PROJECT_ID, slotId: "slot-1", holderId: "h1", taskId: TASK1_ID, attemptId: ATTEMPT1_ID, ttlMs: 60_000, actor: "h1"
    });
    await assert.rejects(
      () =>
        manager.rollbackFailedTaskToBeforeRef({
          projectId: PROJECT_ID, featureRecordId: FEATURE_ID, specRevisionId: REV1_ID,
          taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
          actor: "human-op", confirmNoUserChanges: true
        }),
      (err) => err instanceof WorktreeError && err.code === "WT_ACTIVE_LEASE_BLOCKS_OP"
    );

    // Release lease -> offline rollback succeeds with durable external SHA-256 evidence & intact Library/!
    await leaseManager.releaseClaimedLease(toLeaseClaimToken(activeLease), "h1");
    const offlineRes = await manager.rollbackFailedTaskToBeforeRef({
      projectId: PROJECT_ID, featureRecordId: FEATURE_ID, specRevisionId: REV1_ID,
      taskId: TASK1_ID, taskKey: "T01", attemptId: ATTEMPT1_ID, beforeTaskRef: sandbox.beforeRef,
      actor: "human-op", confirmNoUserChanges: true
    });
    assert.equal(offlineRes.restoredRef, sandbox.beforeRef);
    assert.equal(offlineRes.unityLibraryPreserved, true);
    assert.match(offlineRes.diffSha256 ?? "", /^[a-f0-9]{64}$/);
    assert.match(offlineRes.manifestSha256 ?? "", /^[a-f0-9]{64}$/);
    assert.equal(runGit(sandbox.slot1Path, ["status", "--porcelain"]), "");
    assert.equal(readFileSync(join(sandbox.slot1Path, "Library", "cache.dat"), "utf8"), "warm-library-cache\n");
  } finally {
    sandbox.cleanup();
  }
});

test("P4-T04 (D2): P3I-003 bounded Windows lock retry succeeds within limits, rejects non-retryable & uncertain Git outcomes immediately, and respects pre-retry fencing gate (Scenarios 28, 29, 30)", async () => {
  // Scenario 28: Transient EBUSY/EPERM succeeds within bounded retry limits
  const retryEvents = [];
  let calls = 0;
  const value = await executeWithP3I003WindowsRetry(
    () => {
      calls += 1;
      if (calls === 1) {
        const err = new Error("busy");
        err.code = "EBUSY";
        throw err;
      }
      if (calls === 2) {
        const err = new Error("perm");
        err.code = "EPERM";
        throw err;
      }
      return "persisted-ok";
    },
    {
      operation: "write_evidence",
      maxRetries: 3,
      baseDelayMs: 50,
      maxDelayMs: 200,
      sleep: async () => {},
      onRetry: (evt) => retryEvents.push(evt)
    }
  );
  assert.equal(value, "persisted-ok");
  assert.equal(calls, 3);
  assert.deepEqual(
    retryEvents.map((e) => [e.attempt, e.errorCode, e.delayMs]),
    [
      [1, "EBUSY", 50],
      [2, "EPERM", 100]
    ]
  );

  // Scenario 29: Non-retryable ENOENT fails immediately on attempt 0
  let nonRetryCalls = 0;
  await assert.rejects(
    () =>
      executeWithP3I003WindowsRetry(
        () => {
          nonRetryCalls += 1;
          const err = new Error("missing");
          err.code = "ENOENT";
          throw err;
        },
        { sleep: async () => {} }
      ),
    /missing/
  );
  assert.equal(nonRetryCalls, 1);

  // Scenario 30: Uncertain Git outcome is NEVER retried even if tagged EBUSY!
  const uncertainClass = classifyP3I003WindowsLockError({ code: "EBUSY", uncertain: true });
  assert.equal(uncertainClass.retryable, false);
  let uncertainCalls = 0;
  await assert.rejects(
    () =>
      executeWithP3I003WindowsRetry(
        () => {
          uncertainCalls += 1;
          throw { code: "EBUSY", uncertain: true, message: "uncertain git" };
        },
        { sleep: async () => {} }
      )
  );
  assert.equal(uncertainCalls, 1);

  // Fencing gate lost before retry -> stops immediately without retrying!
  let fencedCalls = 0;
  await assert.rejects(
    () =>
      executeWithP3I003WindowsRetry(
        () => {
          fencedCalls += 1;
          const err = new Error("busy");
          err.code = "EBUSY";
          throw err;
        },
        {
          canRetryBeforeAttempt: async () => ({ allowed: false, reason: "lease expired" }),
          sleep: async () => {}
        }
      ),
    /busy/
  );
  assert.equal(fencedCalls, 1);
});

test("P4-T04 (D3): RuleBasedTaskDispatcher respects leaseRetainedForRecovery (never releases recovery_blocked lease) and preserves lawful task state transitions (Scenarios 31, 32)", async () => {
  // Scenario 32: Approved state machine strictly preserves Blocked: [] and Completed: []
  assert.deepEqual(ALLOWED_TASK_TRANSITIONS.Blocked, []);
  assert.deepEqual(ALLOWED_TASK_TRANSITIONS.Completed, []);

  // Scenario 31: Dispatcher never calls releaseClaimedLease when handler port sets leaseRetainedForRecovery=true!
  let releaseCalls = 0;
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
    attempt: { id: ATTEMPT1_ID, taskRunId: "run-1" },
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

  const dispatcher = new RuleBasedTaskDispatcher({
    repos: {
      telemetryLeases: {
        async appendAuditEvent() {
          return { id: "aud-1" };
        }
      },
      tasks: {}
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
      }
    },
    ports: {
      codexWorker: {
        async executeCoreComplexTask() {
          return {
            status: "BLOCKED",
            finalTaskState: "Blocked",
            summary: "Rollback uncertain; lease retained as recovery_blocked.",
            errorCode: "WT_GIT_PROCESS_UNCERTAIN",
            leaseAlreadyReleased: false,
            leaseRetainedForRecovery: true,
            humanReviewCompleted: false
          };
        }
      }
    }
  });

  const dispatchRes = await dispatcher.dispatchNextTask({
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    featureId: "market-stall",
    specRevisionId: REV1_ID,
    expectedSpecRevision: "rev-0001",
    expectedSnapshotHash: SNAP_HASH,
    holderId: "disp-1",
    actor: "dispatcher"
  });

  assert.equal(dispatchRes.status, "dispatched");
  assert.equal(dispatchRes.leaseReleased, false);
  assert.equal(releaseCalls, 0, "Dispatcher MUST NOT release a lease retained for recovery");
});
