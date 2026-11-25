import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateResourceAwareSchedulePlan,
  MultiProjectCoordinator
} from "../dist/index.js";

function makeCandidate(overrides = {}) {
  return {
    projectId: "proj-a",
    featureRecordId: "feat-1",
    specRevisionId: "rev-1",
    specApproved: true,
    taskId: "task-1",
    taskKey: "T01",
    kind: "code_scene",
    complexity: "small_local",
    handler: "antigravity",
    dependenciesSatisfied: true,
    hasUncommittedPredecessor: false,
    budgetAvailable: true,
    reviewGateBlocked: false,
    scopePaths: ["Assets/Scripts/A.cs"],
    assignedSlotId: "slot-1",
    canonicalWorktreePath: "D:/worktrees/proj-a/slot-1",
    canonicalUnityLibraryPath: "D:/worktrees/proj-a/slot-1/unity/Library",
    requiresUnityProcess: true,
    priority: 10,
    ...overrides
  };
}

describe("P4-T13: Resource-Aware Multi-Project Scheduling & Capacity Accounting", () => {
  it("prevents two same-feature candidates from running concurrently even with disjoint scopes and different slots", () => {
    const plan = evaluateResourceAwareSchedulePlan({
      globalMaxConcurrency: 2,
      availableLeaseSlots: 2,
      candidates: [
        makeCandidate({
          taskId: "t-1",
          taskKey: "T01",
          featureRecordId: "feat-shared",
          featureBranchKey: "proj-a:feat-shared",
          assignedSlotId: "slot-1",
          scopePaths: ["Assets/Scripts/A.cs"],
          canonicalWorktreePath: "D:/worktrees/proj-a/slot-1",
          canonicalUnityLibraryPath: "D:/worktrees/proj-a/slot-1/unity/Library"
        }),
        makeCandidate({
          taskId: "t-2",
          taskKey: "T02",
          featureRecordId: "feat-shared",
          featureBranchKey: "proj-a:feat-shared",
          assignedSlotId: "slot-2",
          scopePaths: ["Assets/Scripts/B.cs"],
          canonicalWorktreePath: "D:/worktrees/proj-a/slot-2",
          canonicalUnityLibraryPath: "D:/worktrees/proj-a/slot-2/unity/Library"
        })
      ]
    });

    assert.equal(plan.llmTokensUsedForScheduling, 0);
    assert.equal(plan.planningOnly, true);
    assert.equal(plan.executionMode, "sequential");
    assert.equal(plan.selected.length, 1);
    assert.equal(plan.selected[0].taskKey, "T01");
    assert.equal(plan.deferred.length, 1);
    assert.equal(plan.deferred[0].taskKey, "T02");
    assert.match(plan.deferred[0].reason, /featureBranchKey/);
  });

  it("allows isolated cross-project parallel selection when globalMaxConcurrency >= 2 and branches/slots/Library are disjoint", () => {
    const plan = evaluateResourceAwareSchedulePlan({
      globalMaxConcurrency: 2,
      availableLeaseSlots: 2,
      candidates: [
        makeCandidate({
          projectId: "proj-a",
          featureRecordId: "feat-a",
          taskId: "t-a",
          taskKey: "T01",
          assignedSlotId: "slot-1",
          canonicalWorktreePath: "D:/worktrees/proj-a/slot-1",
          canonicalUnityLibraryPath: "D:/worktrees/proj-a/slot-1/unity/Library"
        }),
        makeCandidate({
          projectId: "proj-b",
          featureRecordId: "feat-b",
          taskId: "t-b",
          taskKey: "T01",
          assignedSlotId: "slot-1",
          canonicalWorktreePath: "D:/worktrees/proj-b/slot-1",
          canonicalUnityLibraryPath: "D:/worktrees/proj-b/slot-1/unity/Library"
        })
      ]
    });

    assert.equal(plan.llmTokensUsedForScheduling, 0);
    assert.equal(plan.planningOnly, true);
    assert.equal(plan.executionMode, "parallel_isolated");
    assert.equal(plan.selected.length, 2);
    assert.equal(plan.deferred.length, 0);
  });

  it("honors sticky-slot affinity preference and defers handoff when sticky slot is recovery_blocked or busy", () => {
    // 1. Equal priority: candidate matching stickySlotId wins deterministically
    const stickyPreferred = evaluateResourceAwareSchedulePlan({
      globalMaxConcurrency: 1,
      availableLeaseSlots: 1,
      candidates: [
        makeCandidate({
          projectId: "proj-a",
          featureRecordId: "feat-1",
          taskId: "t-non-sticky",
          taskKey: "T01",
          assignedSlotId: "slot-2",
          stickySlotId: "slot-1",
          canonicalWorktreePath: "D:/worktrees/proj-a/slot-2",
          canonicalUnityLibraryPath: "D:/worktrees/proj-a/slot-2/unity/Library",
          priority: 10
        }),
        makeCandidate({
          projectId: "proj-b",
          featureRecordId: "feat-2",
          taskId: "t-sticky-match",
          taskKey: "T02",
          assignedSlotId: "slot-1",
          stickySlotId: "slot-1",
          canonicalWorktreePath: "D:/worktrees/proj-b/slot-1",
          canonicalUnityLibraryPath: "D:/worktrees/proj-b/slot-1/unity/Library",
          priority: 10
        })
      ]
    });
    assert.equal(stickyPreferred.selected.length, 1);
    assert.equal(stickyPreferred.selected[0].taskId, "t-sticky-match");
    assert.equal(stickyPreferred.stickyAffinityHonored, true);

    // 2. Sticky slot in recovery_blocked -> refuse unsafe handoff to slot-2
    const blockedSticky = evaluateResourceAwareSchedulePlan({
      globalMaxConcurrency: 2,
      availableLeaseSlots: 1,
      recoveryBlockedSlotKeys: ["proj-a:slot-1"],
      candidates: [
        makeCandidate({
          projectId: "proj-a",
          featureRecordId: "feat-1",
          taskId: "t-sticky",
          taskKey: "T01",
          assignedSlotId: "slot-2",
          stickySlotId: "slot-1",
          canonicalWorktreePath: "D:/worktrees/proj-a/slot-2",
          canonicalUnityLibraryPath: "D:/worktrees/proj-a/slot-2/unity/Library"
        })
      ]
    });
    assert.equal(blockedSticky.selected.length, 0);
    assert.equal(blockedSticky.deferred.length, 1);
    assert.match(blockedSticky.deferred[0].reason, /Sticky slot "slot-1".*recovery_blocked/);
  });

  it("accounts for both active and recovery_blocked slot and feature_branch leases against globalMaxConcurrency", () => {
    const plan = evaluateResourceAwareSchedulePlan({
      globalMaxConcurrency: 2,
      availableLeaseSlots: 2,
      activeSlotKeys: ["proj-a:slot-1"],
      recoveryBlockedSlotKeys: ["proj-b:slot-1"],
      candidates: [
        makeCandidate({
          projectId: "proj-c",
          featureRecordId: "feat-c",
          taskId: "t-c",
          taskKey: "T01",
          assignedSlotId: "slot-1",
          canonicalWorktreePath: "D:/worktrees/proj-c/slot-1",
          canonicalUnityLibraryPath: "D:/worktrees/proj-c/slot-1/unity/Library"
        })
      ]
    });

    assert.equal(plan.globalHoldingSlotLeasesAccounted, 2);
    assert.equal(plan.effectiveConcurrencyLimit, 0);
    assert.equal(plan.selected.length, 0);
    assert.equal(plan.deferred.length, 1);
    assert.match(plan.deferred[0].reason, /Effective concurrency limit \(0\) reached/);
  });

  it("wires evaluateResourceAwareSchedulePlan into MultiProjectCoordinator.planMultiProjectCandidateSchedule cleanly distinct from DB lease acquisition", async () => {
    const coordinator = new MultiProjectCoordinator({
      globalMaxConcurrency: 2,
      projects: [
        {
          projectId: "proj-a",
          projectKey: "game-a",
          displayName: "Game A",
          repoRoot: "D:/repos/game-a",
          unityProjectRelativePath: "unity",
          worktreesRoot: "D:/worktrees/game-a",
          artifactsRoot: "D:/artifacts/game-a",
          baseBranch: "main",
          slotCount: 1,
          maxConcurrency: 1
        },
        {
          projectId: "proj-b",
          projectKey: "game-b",
          displayName: "Game B",
          repoRoot: "D:/repos/game-b",
          unityProjectRelativePath: "unity",
          worktreesRoot: "D:/worktrees/game-b",
          artifactsRoot: "D:/artifacts/game-b",
          baseBranch: "main",
          slotCount: 1,
          maxConcurrency: 1
        }
      ]
    });

    const mockRepos = {
      telemetryLeases: {
        async listAllHoldingLeases(resourceType) {
          if (resourceType === "unity_editor") {
            return [
              {
                id: "lease-1",
                projectId: "proj-a",
                resourceType: "unity_editor",
                resourceKey: "proj-a:slot-1",
                slotId: "slot-1",
                status: "recovery_blocked",
                fencingToken: 3
              }
            ];
          }
          if (resourceType === "feature_branch") {
            return [
              {
                id: "lease-branch-1",
                projectId: "proj-a",
                resourceType: "feature_branch",
                resourceKey: "proj-a:feat-a",
                slotId: "feature-branch",
                status: "recovery_blocked",
                fencingToken: 3
              }
            ];
          }
          return [];
        }
      }
    };

    const result = await coordinator.planMultiProjectCandidateSchedule(mockRepos, [
      makeCandidate({
        projectId: "proj-a",
        featureRecordId: "feat-a",
        taskId: "t-a",
        taskKey: "T01",
        assignedSlotId: "slot-1"
      }),
      makeCandidate({
        projectId: "proj-b",
        featureRecordId: "feat-b",
        taskId: "t-b",
        taskKey: "T01",
        assignedSlotId: "slot-1"
      })
    ]);

    assert.equal(result.llmTokensUsedForScheduling, 0);
    assert.equal(result.planningOnly, true);
    assert.equal(result.authoritativeLeaseRequired, true);
    assert.equal(result.plan.globalHoldingSlotLeasesAccounted, 1);
    assert.equal(result.plan.globalHoldingBranchLeasesAccounted, 1);
    assert.equal(result.plan.selected.length, 1);
    assert.equal(result.plan.selected[0].projectId, "proj-b");
    assert.equal(result.plan.deferred.length, 1);
    assert.equal(result.plan.deferred[0].taskId, "t-a");
    assert.match(result.plan.deferred[0].reason, /recovery_blocked/);
  });
});
