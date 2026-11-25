import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ChildProcessGitRunner,
  FixedWorktreeManager,
  SchedulerError,
  WorkflowError,
  WorktreeError
} from "@game-factory/core";
import {
  CliArgError,
  parseCliArgs,
  runCascadeReviewAction,
  runFeatureMergeAction,
  runLeaseClearAction,
  runRecoverAction,
  runSpecVerifyBaselinePreflightAllAction,
  runWorktreeRollbackAction
} from "../dist/index.js";

const SNAP_HASH = "a".repeat(64);
const FINGERPRINT = "b".repeat(64);
const SHA_BASE = "1".repeat(40);
const SHA_TREE = "2".repeat(40);

function makeCapture() {
  let captured = null;
  let renderedText = "";
  const writer = (asJson, payload, textFormatter) => {
    captured = payload;
    renderedText = asJson ? JSON.stringify(payload) : textFormatter();
  };
  return {
    writer,
    getPayload: () => captured,
    getText: () => renderedText
  };
}

function createDisposableMergeRepo(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "gf-p4t14-"));
  const repoDir = join(root, "repo");
  const worktreesRoot = join(root, "worktrees");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(worktreesRoot, { recursive: true });

  const git = (args, cwd = repoDir) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();

  git(["init", "-b", "main"]);
  git(["config", "user.name", "Factory Test"]);
  git(["config", "user.email", "factory-test@example.local"]);
  mkdirSync(join(repoDir, "Assets", "Scripts"), { recursive: true });
  writeFileSync(join(repoDir, ".gitignore"), "Library/\n", "utf8");
  writeFileSync(join(repoDir, "Assets", "Scripts", "Base.cs"), "// base\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "chore: base"]);
  const baseCommitSha = git(["rev-parse", "HEAD"]);
  const baseTreeSha = git(["rev-parse", "HEAD^{tree}"]);

  git(["checkout", "-b", "feat/market-stall"]);
  writeFileSync(join(repoDir, "Assets", "Scripts", "Stall.cs"), "// stall feature\n", "utf8");
  if (options.conflictOnBase === true) {
    writeFileSync(join(repoDir, "Assets", "Scripts", "Base.cs"), "// feature version\n", "utf8");
  }
  git(["add", "."]);
  git(["commit", "-m", "feat(T01): add stall"]);

  git(["checkout", "main"]);
  if (options.conflictOnBase === true) {
    writeFileSync(join(repoDir, "Assets", "Scripts", "Base.cs"), "// main conflicting change\n", "utf8");
    git(["add", "."]);
    git(["commit", "-m", "chore: conflicting main edit"]);
  }

  // Create isolated slot-1 worktree on detached HEAD with Unity Library/
  const slotPath = join(worktreesRoot, "slot-1");
  git(["worktree", "add", "--detach", slotPath, "main"]);
  mkdirSync(join(slotPath, "Library"), { recursive: true });
  writeFileSync(join(slotPath, "Library", "AssetDatabase.db"), "unity-cache", "utf8");

  return {
    root,
    repoDir,
    worktreesRoot,
    slotPath,
    baseCommitSha,
    baseTreeSha,
    git,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  };
}

describe("P4-T14: Advanced Human Operator CLI & Safety Controls", () => {
  it("forbids --cascade-rework at parser level and rejects AI/bot actors across human-only operator commands", async () => {
    assert.throws(
      () => parseCliArgs(["review", "--task", "t1", "--decision", "rework", "--cascade-rework"]),
      (err) => err instanceof CliArgError && err.code === "CLI_UNKNOWN_OPTION"
    );

    // AI actor rejected on review, recover, lease clear, worktree rollback, feature merge
    const aiReviewArgs = parseCliArgs([
      "review",
      "--task",
      "t1",
      "--decision",
      "rework",
      "--actor",
      "codex",
      "--note",
      "Try AI rework"
    ]);
    await assert.rejects(
      () => runCascadeReviewAction(aiReviewArgs, { resolveTaskContext: async () => { throw new Error("should not reach"); }, workflow: {} }),
      (err) => err instanceof WorkflowError && err.code === "WF_UNAUTHORIZED_ACTOR"
    );

    const aiRecoverArgs = parseCliArgs(["recover", "--project", "p1", "--actor", "antigravity"]);
    await assert.rejects(
      () => runRecoverAction(aiRecoverArgs, {}),
      (err) => err instanceof WorkflowError && err.code === "WF_UNAUTHORIZED_ACTOR"
    );

    const aiLeaseArgs = parseCliArgs([
      "lease",
      "clear",
      "--project",
      "p1",
      "--lease",
      "l1",
      "--token",
      "1",
      "--actor",
      "bot",
      "--reason",
      "clear"
    ]);
    await assert.rejects(
      () => runLeaseClearAction(aiLeaseArgs, {}),
      (err) => err instanceof WorkflowError && err.code === "WF_UNAUTHORIZED_ACTOR"
    );

    const aiRollbackArgs = parseCliArgs([
      "worktree",
      "rollback",
      "--project",
      "p1",
      "--slot",
      "slot-1",
      "--task",
      "t1",
      "--attempt",
      "a1",
      "--before-ref",
      SHA_BASE,
      "--actor",
      "codex",
      "--confirm-no-user-changes"
    ]);
    await assert.rejects(
      () => runWorktreeRollbackAction(aiRollbackArgs, {}),
      (err) => err instanceof WorkflowError && err.code === "WF_UNAUTHORIZED_ACTOR"
    );

    const aiMergeArgs = parseCliArgs([
      "feature",
      "merge",
      "--project",
      "p1",
      "--feature",
      "f1",
      "--revision",
      "rev-1",
      "--hash",
      SNAP_HASH,
      "--actor",
      "system"
    ]);
    await assert.rejects(
      () => runFeatureMergeAction(aiMergeArgs, {}),
      (err) => err instanceof WorkflowError && err.code === "WF_UNAUTHORIZED_ACTOR"
    );
  });

  it("A. factory spec verify-baseline --preflight-all reports ready, unverified, quarantined (with recovery guidance), and mismatch with zero auto-approval/backfill", async () => {
    const cap = makeCapture();
    const args = parseCliArgs(["spec", "verify-baseline", "--preflight-all", "--json"]);

    const exitCode = await runSpecVerifyBaselinePreflightAllAction(
      args,
      {
        async listActiveRevisions() {
          return [
            {
              project: { id: "p1", projectKey: "game-a", repoRoot: "D:/repo" },
              feature: { id: "f1", featureId: "feat-ready", gitBranch: "feat/feat-ready" },
              revision: { id: "r1", specRevision: "rev-1", snapshotHash: SNAP_HASH }
            },
            {
              project: { id: "p1", projectKey: "game-a", repoRoot: "D:/repo" },
              feature: { id: "f2", featureId: "feat-unverified", gitBranch: "feat/feat-unverified" },
              revision: { id: "r2", specRevision: "rev-1", snapshotHash: SNAP_HASH }
            },
            {
              project: { id: "p1", projectKey: "game-a", repoRoot: "D:/repo" },
              feature: { id: "f3", featureId: "feat-quarantined", gitBranch: "feat/feat-quarantined" },
              revision: { id: "r3", specRevision: "rev-1", snapshotHash: SNAP_HASH }
            }
          ];
        },
        sourceBaselines: {
          async getVerifiedSourceBaselineByRevision(revId) {
            if (revId === "r1") {
              return {
                id: "b1",
                specRevision: "rev-1",
                snapshotHash: SNAP_HASH,
                featureBranch: "feat/feat-ready",
                baselineCommitSha: SHA_BASE,
                baselineTreeSha: SHA_TREE,
                verificationMethod: "verified_clean_base",
                actor: "human:owner"
              };
            }
            if (revId === "r3") {
              return {
                id: "b3",
                specRevision: "rev-1",
                snapshotHash: SNAP_HASH,
                featureBranch: "feat/feat-quarantined",
                baselineCommitSha: SHA_BASE,
                baselineTreeSha: SHA_TREE,
                verificationMethod: "verified_clean_base",
                actor: "human:owner"
              };
            }
            return undefined;
          },
          async listQuarantineEventsForRevision(revId) {
            if (revId === "r3") {
              return [
                {
                  id: "q-3",
                  baselineId: "b3",
                  actor: "human:owner",
                  reason: "Contaminated pre-existing shader"
                }
              ];
            }
            return [];
          }
        }
      },
      cap.writer
    );

    assert.equal(exitCode, 2);
    const p = cap.getPayload();
    assert.equal(p.autoApprovedCount, 0);
    assert.equal(p.autoBackfilledCount, 0);
    assert.equal(p.llmTokensUsed, 0);
    assert.equal(p.totalActiveRevisions, 3);
    assert.equal(p.readyCount, 1);
    assert.equal(p.unverifiedCount, 1);
    assert.equal(p.quarantinedCount, 1);
    assert.match(p.revisions[2].recoveryGuidance, /verified_remediation_commit/);
    assert.match(p.revisions[2].recoveryGuidance, /factory recover/);
  });

  it("B. factory review enforces Stage 1 read-only preview -> Stage 2 --confirm-cascade-fingerprint Option A confirmation", async () => {
    let rejectCalls = 0;
    let capturedFingerprint = null;

    const deps = {
      async resolveTaskContext() {
        return {
          project: { id: "p1", projectKey: "game-a", repoRoot: "D:/repo" },
          task: { id: "t-u", taskKey: "T01", currentState: "Human Review" },
          revision: { id: "rev-1", specRevision: "rev-001", snapshotHash: SNAP_HASH },
          latestAttempt: { id: "att-1", attemptNumber: 1 }
        };
      },
      workflow: {
        async previewCascadeReworkImpact() {
          return {
            schemaVersion: "1.0",
            targetTaskId: "t-u",
            targetTaskKey: "T01",
            contaminatedTasks: [
              { taskId: "t-d", taskKey: "T02", currentState: "Human Review", disposition: "will_block_terminal" }
            ],
            contaminatedTaskIds: ["t-d"],
            requiresCascadeConfirmation: true,
            canExecuteOptionACascade: true,
            impactFingerprint: FINGERPRINT
          };
        },
        async rejectTaskForRework(input) {
          rejectCalls += 1;
          capturedFingerprint = input.authorizedImpactFingerprint;
          return {
            reviewAction: { id: "ra-1" },
            reworkAttempt: { id: "att-2", attemptNumber: 2, state: "Ready", humanFeedback: input.humanFeedback },
            cascadeApplied: true,
            invalidatedTasks: [{ taskId: "t-d", taskKey: "T02", newState: "Blocked" }],
            impactFingerprint: FINGERPRINT,
            idempotentReplay: false
          };
        }
      }
    };

    // Stage 1: omitted --confirm-cascade-fingerprint -> read-only preview, 0 writes, exit code 2
    const cap1 = makeCapture();
    const args1 = parseCliArgs([
      "review",
      "--project",
      "game-a",
      "--task",
      "t-u",
      "--decision",
      "rework",
      "--actor",
      "human:reviewer",
      "--note",
      "Fix stall collision",
      "--json"
    ]);
    const code1 = await runCascadeReviewAction(args1, deps, cap1.writer);
    assert.equal(code1, 2);
    assert.equal(rejectCalls, 0);
    assert.equal(cap1.getPayload().stage, "STAGE_1_CASCADE_CONFIRMATION_REQUIRED");
    assert.equal(cap1.getPayload().writesPerformed, 0);
    assert.equal(cap1.getPayload().impactPreview.impactFingerprint, FINGERPRINT);

    // Stage 2: fingerprinted confirmation -> executes rejectTaskForRework with exact authorizedImpactFingerprint
    const cap2 = makeCapture();
    const args2 = parseCliArgs([
      "review",
      "--project",
      "game-a",
      "--task",
      "t-u",
      "--decision",
      "rework",
      "--actor",
      "human:reviewer",
      "--note",
      "Fix stall collision",
      "--confirm-cascade-fingerprint",
      FINGERPRINT,
      "--json"
    ]);
    const code2 = await runCascadeReviewAction(args2, deps, cap2.writer);
    assert.equal(code2, 0);
    assert.equal(rejectCalls, 1);
    assert.equal(capturedFingerprint, FINGERPRINT);
    assert.equal(cap2.getPayload().cascadeApplied, true);
  });

  it("C & D. factory recover delegates to WorkflowRecoveryService (retaining recovery_blocked on live process) & factory lease clear enforces exact fencing token", async () => {
    // 1. factory recover retaining recovery_blocked when process is still live/uncertain -> exit code 2
    const recCap = makeCapture();
    const recCode = await runRecoverAction(
      parseCliArgs(["recover", "--project", "game-a", "--actor", "human:op", "--slot", "slot-1", "--json"]),
      {
        async resolveProject() {
          return { id: "p1", projectKey: "game-a" };
        },
        async listProjectHoldingLeases() {
          return [
            {
              id: "lease-1",
              projectId: "p1",
              resourceType: "unity_editor",
              resourceKey: "p1:slot-1",
              slotId: "slot-1",
              fencingToken: 4,
              status: "recovery_blocked",
              taskId: "t1",
              attemptId: "att-1"
            }
          ];
        },
        async resolveTaskAndRevisionByTaskId() {
          return {
            feature: { id: "f1", featureId: "feat-1", gitBranch: "feat/feat-1" },
            revision: { id: "rev-1", specRevision: "rev-001", snapshotHash: SNAP_HASH },
            task: { id: "t1", taskKey: "T01" },
            latestAttempt: { id: "att-1" },
            isBaselineQuarantined: false,
            baselineId: undefined
          };
        },
        async resolveFeatureAndRevisionByFeatureRecordId() {
          throw new Error("unused");
        },
        resolveSlotWorktreePath: () => "D:/worktrees/slot-1",
        recoveryService: {
          async recoverCrashedWorker() {
            return {
              category: "crashed_worker",
              status: "retained_recovery_blocked",
              livenessConfirmedDead: false,
              leaseCleared: false,
              reason: "Unity process still active on slot-1"
            };
          }
        }
      },
      recCap.writer
    );
    assert.equal(recCode, 2);
    assert.equal(recCap.getPayload().retainedCount, 1);

    // 2. factory lease clear: wrong fencing token fails closed with SCH_STALE_FENCING_TOKEN
    let clearedIds = [];
    const leaseDeps = {
      async resolveProject() {
        return { id: "p1", projectKey: "game-a" };
      },
      async getLeaseById() {
        return {
          id: "lease-1",
          projectId: "p1",
          slotId: "slot-1",
          fencingToken: 9,
          status: "recovery_blocked"
        };
      },
      leaseManager: {
        async recoverBlockedLeaseWithVerifier(leaseId, expectedToken) {
          clearedIds.push(leaseId);
          return {
            lease: { id: leaseId, slotId: "slot-1", fencingToken: expectedToken, status: "released" },
            auditEvent: { id: "aud-1" }
          };
        }
      },
      livenessVerifier: {
        async verifyOwnerTerminated() {
          return { safeToRecover: true, reason: "Confirmed dead" };
        }
      }
    };

    await assert.rejects(
      () =>
        runLeaseClearAction(
          parseCliArgs([
            "lease",
            "clear",
            "--project",
            "game-a",
            "--lease",
            "lease-1",
            "--token",
            "8",
            "--actor",
            "human:op",
            "--reason",
            "Wrong token"
          ]),
          leaseDeps
        ),
      (err) => err instanceof SchedulerError && err.code === "SCH_STALE_LEASE_FENCING"
    );
    assert.equal(clearedIds.length, 0);

    // Exact fencing token -> clears strictly that single lease
    const clearCap = makeCapture();
    const clearCode = await runLeaseClearAction(
      parseCliArgs([
        "lease",
        "clear",
        "--project",
        "game-a",
        "--lease",
        "lease-1",
        "--token",
        "9",
        "--actor",
        "human:op",
        "--reason",
        "Confirmed dead",
        "--json"
      ]),
      leaseDeps,
      clearCap.writer
    );
    assert.equal(clearCode, 0);
    assert.deepEqual(clearedIds, ["lease-1"]);
    assert.equal(clearCap.getPayload().fencingToken, 9);
  });

  it("E. factory worktree rollback requires --confirm-no-user-changes and delegates to P4-T04 preserving Library/", async () => {
    // Missing confirmation fails closed
    await assert.rejects(
      () =>
        runWorktreeRollbackAction(
          parseCliArgs([
            "worktree",
            "rollback",
            "--project",
            "game-a",
            "--slot",
            "slot-1",
            "--task",
            "t1",
            "--attempt",
            "a1",
            "--before-ref",
            SHA_BASE,
            "--actor",
            "human:op"
          ]),
          {}
        ),
      (err) => err instanceof WorktreeError && err.code === "WT_INVALID_INPUT"
    );

    // With --confirm-no-user-changes -> calls approved rollbackFailedTaskToBeforeRef
    let calledWith = null;
    const cap = makeCapture();
    const code = await runWorktreeRollbackAction(
      parseCliArgs([
        "worktree",
        "rollback",
        "--project",
        "game-a",
        "--slot",
        "slot-1",
        "--task",
        "t1",
        "--attempt",
        "a1",
        "--before-ref",
        SHA_BASE,
        "--actor",
        "human:op",
        "--confirm-no-user-changes",
        "--json"
      ]),
      {
        async resolveProjectAndTask() {
          return {
            project: { id: "p1", projectKey: "game-a" },
            task: { id: "t1", taskKey: "T01", featureRecordId: "f1", specRevisionId: "r1" }
          };
        },
        getWorktreeManagerForSlot() {
          return {
            async rollbackFailedTaskToBeforeRef(input) {
              calledWith = input;
              return {
                slotId: "slot-1",
                worktreePath: "D:/worktrees/slot-1",
                restoredRef: SHA_BASE,
                preservedDiffPath: "D:/worktrees/.recovery-diffs/diff.patch",
                preservedManifestPath: "D:/worktrees/.recovery-diffs/manifest.json",
                unityLibraryPreserved: true
              };
            }
          };
        }
      },
      cap.writer
    );
    assert.equal(code, 0);
    assert.equal(calledWith.confirmNoUserChanges, true);
    assert.equal(cap.getPayload().unityLibraryPreserved, true);
  });

  it("F. factory feature merge runs real disposable-Git 3-phase fenced merge (success, conflict --abort, and mid-merge quarantine recovery_blocked)", async () => {
    const buildWorktreeManager = (repo, opts = {}) => {
      let quarantined = false;
      const leases = new Map();
      let nextFencing = 1;
      const auditEvents = [];

      const db = {
        async query() {
          return { rows: [] };
        },
        async withTransaction(fn) {
          return await fn({
            async query() {
              return { rows: [] };
            }
          });
        }
      };

      const repos = {
        projects: {
          async getFeatureById() {
            return {
              id: "f1",
              projectId: "p1",
              featureId: "market-stall",
              gitBranch: "feat/market-stall",
              activeSpecRevisionId: "r1"
            };
          }
        },
        telemetryLeases: {
          async listHoldingLeases() {
            return [];
          },
          async listHoldingLeasesByProject() {
            return [];
          },
          async listAllHoldingLeases() {
            return [];
          },
          async acquireLease(arg) {
            const token = nextFencing++;
            const rec = {
              id: `lease-${token}`,
              projectId: arg.projectId,
              resourceType: arg.resourceType,
              resourceKey: arg.resourceKey,
              slotId: arg.slotId,
              holderId: arg.holderId,
              fencingToken: token,
              status: "active",
              taskId: arg.taskId ?? null,
              attemptId: arg.attemptId ?? null,
              expiresAt: "2026-11-25T05:00:00.000Z"
            };
            leases.set(rec.id, rec);
            return rec;
          },
          async getLeaseById(id) {
            return leases.get(id);
          },
          async verifyActiveLease(arg) {
            const rec = leases.get(arg.leaseId);
            if (!rec || rec.status !== "active" || rec.fencingToken !== arg.fencingToken) {
              return undefined;
            }
            return rec;
          },
          async releaseLease(leaseIdOrObj) {
            const id = typeof leaseIdOrObj === "string" ? leaseIdOrObj : leaseIdOrObj.leaseId;
            const rec = leases.get(id);
            if (rec) rec.status = "released";
            return rec;
          },
          async markLeaseRecoveryBlocked(leaseIdOrObj) {
            const id = typeof leaseIdOrObj === "string" ? leaseIdOrObj : leaseIdOrObj.leaseId;
            const rec = leases.get(id);
            if (rec) rec.status = "recovery_blocked";
            return rec;
          },
          async appendAuditEvent(evt) {
            const rec = { id: `aud-${auditEvents.length + 1}`, ...evt, createdAt: "2026-11-25T00:00:00.000Z" };
            auditEvents.push(rec);
            return rec;
          }
        },
        sourceBaselines: {
          createTier4bLockHook() {
            return async () => {};
          },
          async getVerifiedSourceBaselineByRevision() {
            return {
              id: "base-1",
              specRevision: "rev-001",
              snapshotHash: SNAP_HASH,
              featureBranch: "feat/market-stall",
              baselineCommitSha: repo.baseCommitSha,
              baselineTreeSha: repo.baseTreeSha,
              verificationMethod: "verified_clean_base",
              actor: "human:owner"
            };
          },
          async listQuarantineEventsForRevision() {
            return quarantined
              ? [{ id: "q-mid", baselineId: "base-1", actor: "human:owner", reason: "Mid-merge quarantine" }]
              : [];
          }
        }
      };

      const workflow = {
        async checkFeatureCompletionEligibility() {
          return { eligibleForCompletion: true, blockingReasons: [] };
        }
      };

      const mgr = new FixedWorktreeManager(
        {
          repoRoot: repo.repoDir,
          worktreesRoot: repo.worktreesRoot,
          baseBranch: "main",
          slotId: "slot-1"
        },
        {
          db,
          repos,
          workflow,
          git: new ChildProcessGitRunner(),
          unityDetector: {
            async findActiveUnityProcesses() {
              return { probeReliable: true, activeProcesses: [] };
            }
          },
          gitProcessDetector: {
            async findActiveGitProcesses() {
              return { probeReliable: true, activeProcesses: [] };
            }
          }
        }
      );

      return {
        mgr,
        auditEvents,
        leases,
        triggerQuarantine: () => {
          quarantined = true;
        }
      };
    };

    // 1. Happy path 3-phase fenced merge via runFeatureMergeAction
    const repoOk = createDisposableMergeRepo();
    try {
      const env = buildWorktreeManager(repoOk);
      const cap = makeCapture();
      const code = await runFeatureMergeAction(
        parseCliArgs([
          "feature",
          "merge",
          "--project",
          "game-a",
          "--feature",
          "market-stall",
          "--revision",
          "rev-001",
          "--hash",
          SNAP_HASH,
          "--actor",
          "human:op",
          "--json"
        ]),
        {
          async resolveFeatureAndRevision() {
            return {
              project: { id: "p1", projectKey: "game-a", repoRoot: repoOk.repoDir },
              feature: {
                id: "f1",
                featureId: "market-stall",
                gitBranch: "feat/market-stall",
                activeSpecRevisionId: "r1"
              },
              revision: { id: "r1", specRevision: "rev-001", snapshotHash: SNAP_HASH }
            };
          },
          getWorktreeManagerForSlot: () => env.mgr
        },
        cap.writer
      );
      assert.equal(code, 0);
      assert.equal(cap.getPayload().status, "merged");
      assert.equal(existsSync(join(repoOk.repoDir, "Assets", "Scripts", "Stall.cs")), true);
      assert.equal(existsSync(join(repoOk.slotPath, "Library", "AssetDatabase.db")), true);
      assert.equal(env.auditEvents.some((e) => e.eventType === "worktree.feature_merged"), true);
      assert.equal([...env.leases.values()].every((l) => l.status === "released"), true);
    } finally {
      repoOk.cleanup();
    }

    // 2. Merge conflict -> automatic git merge --abort, status=blocked, clean main working tree
    const repoConflict = createDisposableMergeRepo({ conflictOnBase: true });
    try {
      const env = buildWorktreeManager(repoConflict);
      const res = await env.mgr.mergeFeatureBranchIntoBase({
        projectId: "p1",
        featureRecordId: "f1",
        featureId: "market-stall",
        specRevisionId: "r1",
        expectedSpecRevision: "rev-001",
        expectedSnapshotHash: SNAP_HASH,
        actor: "human:op",
        acquireFeatureBranchLease: true,
        requireVerifiedBaseline: true
      });
      assert.equal(res.status, "blocked");
      assert.ok(res.conflictedFiles.includes("Assets/Scripts/Base.cs"));
      assert.equal(repoConflict.git(["status", "--porcelain"]), "");
      assert.equal(readFileSync(join(repoConflict.repoDir, "Assets", "Scripts", "Base.cs"), "utf8").trim(), "// main conflicting change");
      assert.equal([...env.leases.values()].every((l) => l.status === "released"), true);
    } finally {
      repoConflict.cleanup();
    }

    // 3. Quarantine triggered DURING merge (before Phase 3 revalidation) -> fails closed,
    //    retains feature_branch lease as recovery_blocked, explicitly discloses DB rollback did NOT undo Git/FS!
    const repoQuarantine = createDisposableMergeRepo();
    try {
      const env = buildWorktreeManager(repoQuarantine);
      await assert.rejects(
        () =>
          env.mgr.mergeFeatureBranchIntoBase({
            projectId: "p1",
            featureRecordId: "f1",
            featureId: "market-stall",
            specRevisionId: "r1",
            expectedSpecRevision: "rev-001",
            expectedSnapshotHash: SNAP_HASH,
            actor: "human:op",
            acquireFeatureBranchLease: true,
            requireVerifiedBaseline: true,
            beforePhaseCHook: async () => {
              env.triggerQuarantine();
            }
          }),
        (err) =>
          err instanceof WorktreeError &&
          /did NOT undo Git\/filesystem/.test(err.message) &&
          /quarantined/i.test(err.message)
      );
      assert.equal(env.auditEvents.some((e) => e.eventType === "worktree.feature_merged"), false);
      assert.equal([...env.leases.values()].some((l) => l.status === "recovery_blocked"), true);
    } finally {
      repoQuarantine.cleanup();
    }
  });
});
