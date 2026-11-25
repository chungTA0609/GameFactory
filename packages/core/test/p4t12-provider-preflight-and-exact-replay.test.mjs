import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DagScheduler,
  RuleBasedTaskDispatcher,
  WorkflowEngine,
  WorkflowError
} from "../dist/index.js";

function makeApprovedTasksDoc() {
  return {
    schema_version: "1.0",
    feature_id: "FEAT-P4T12",
    spec_revision: "rev-001",
    tasks: [
      {
        id: "T01",
        title: "Antigravity small local UI tweak",
        kind: "code_scene",
        complexity: "small_local",
        handler: "antigravity",
        scope: ["Assets/Scripts/UI/HudLabel.cs"],
        depends_on: [],
        max_tokens: 4000,
        max_turns: 4,
        compile_retries: 2,
        milestone: false,
        end_of_feature: false
      },
      {
        id: "T02",
        title: "Codex downstream dependent gameplay script",
        kind: "code_scene",
        complexity: "core_complex",
        handler: "codex",
        scope: ["Assets/Scripts/Gameplay/StallController.cs"],
        depends_on: ["T01"],
        max_tokens: 8000,
        max_turns: 6,
        compile_retries: 2,
        milestone: true,
        end_of_feature: true
      }
    ]
  };
}

function makeTaskRecord(overrides = {}) {
  const now = "2026-11-25T00:00:00.000Z";
  return {
    id: "11111111-1111-4111-8111-111111111101",
    projectId: "proj-1",
    featureRecordId: "feat-rec-1",
    specRevisionId: "rev-id-1",
    taskKey: "T01",
    title: "Antigravity small local UI tweak",
    kind: "code_scene",
    complexity: "small_local",
    handler: "antigravity",
    scope: ["Assets/Scripts/UI/HudLabel.cs"],
    maxTokens: 4000,
    maxTurns: 4,
    compileRetries: 2,
    milestone: false,
    endOfFeature: false,
    currentState: "Ready",
    latestCommitSha: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

function createDispatcherHarness(options = {}) {
  let taskState = options.initialTaskState ?? "Ready";
  let retryAttemptsCreated = 0;
  let leasesAcquired = 0;
  let scheduleCalls = 0;
  let prepareSlotsCalls = 0;
  let codexCalls = 0;
  let antigravityCalls = 0;
  const auditEvents = [];
  const quarantinedLeases = [];
  const releasedLeases = [];

  const task = makeTaskRecord({
    get currentState() {
      return taskState;
    }
  });

  const makeLiveTask = () => ({ ...task, currentState: taskState });

  const claim = {
    status: "claimed",
    task: makeLiveTask(),
    attempt: {
      id: "att-1",
      taskId: task.id,
      taskRunId: "run-1",
      attemptNumber: 1,
      state: "Ready",
      reason: "initial",
      beforeTaskRef: "abc123",
      commitSha: null,
      staticCheckStatus: null,
      errorSlice: null,
      tokensUsed: 0,
      turnsUsed: 0,
      compileRetriesUsed: 0,
      idempotencyKey: "att-idem-1",
      sourceReviewActionId: null,
      createdAt: "2026-11-25T00:00:00.000Z",
      updatedAt: "2026-11-25T00:00:00.000Z",
      finishedAt: null
    },
    lease: {
      id: "lease-slot-1",
      projectId: "proj-1",
      resourceType: "unity_editor",
      resourceKey: "proj-1:slot-1",
      slotId: "slot-1",
      holderId: "holder-1",
      fencingToken: 1,
      status: "active",
      taskId: task.id,
      attemptId: "att-1",
      expiresAt: "2026-11-25T01:00:00.000Z"
    },
    slot: {
      projectId: "proj-1",
      featureRecordId: "feat-rec-1",
      gitBranch: "feat/FEAT-P4T12",
      slotId: "slot-1",
      lease: {
        leaseId: "lease-slot-1",
        projectId: "proj-1",
        resourceType: "unity_editor",
        resourceKey: "proj-1:slot-1",
        slotId: "slot-1",
        holderId: "holder-1",
        fencingToken: 1,
        taskId: task.id,
        attemptId: "att-1",
        expiresAt: "2026-11-25T01:00:00.000Z"
      },
      branchLease: {
        leaseId: "lease-branch-1",
        projectId: "proj-1",
        resourceType: "feature_branch",
        resourceKey: "proj-1:feat-rec-1",
        slotId: "feature-branch",
        holderId: "holder-1",
        fencingToken: 1,
        taskId: task.id,
        attemptId: "att-1",
        expiresAt: "2026-11-25T01:00:00.000Z"
      }
    },
    specRevision: "rev-001",
    snapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    reviewGateMode: "per_task",
    promotedTaskIds: [],
    evaluation: {}
  };

  const workflow = {
    async assertSpecRevisionApproved() {
      return {
        projectId: "proj-1",
        featureRecordId: "feat-rec-1",
        specRevisionId: "rev-id-1",
        specRevision: "rev-001",
        snapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      };
    },
    async startTaskAttempt() {
      taskState = "Running";
      return { task: makeLiveTask(), attempt: { ...claim.attempt, state: "Running" } };
    },
    async recordFailure() {
      taskState = "Failed";
      return { task: makeLiveTask(), attempt: { ...claim.attempt, state: "Failed" } };
    },
    async resolveFailedTask(arg) {
      if (arg.recoverable === false) {
        taskState = "Blocked";
      } else {
        retryAttemptsCreated += 1;
        taskState = "Ready";
      }
      return { task: makeLiveTask(), decision: { canRetry: arg.recoverable !== false } };
    }
  };

  const scheduler = {
    async evaluateFeatureSchedule() {
      const live = makeLiveTask();
      return {
        featureRecordId: "feat-rec-1",
        specRevisionId: "rev-id-1",
        reviewGateMode: "per_task",
        specApproved: true,
        topologicalOrder: ["T01"],
        statuses: [{ task: live }],
        promotableToReady: [],
        claimableReady: live.currentState === "Ready" ? [live] : [],
        waitingOnDependencies: [],
        waitingForHumanReview: [],
        activeInFlight: [],
        failedTasks: [],
        blockedTasks: live.currentState === "Blocked" ? [live] : [],
        completedTasks: []
      };
    },
    async scheduleNextTask() {
      scheduleCalls += 1;
      leasesAcquired += 1;
      retryAttemptsCreated += 1;
      return { ...claim, task: makeLiveTask() };
    },
    async startClaimedTask() {
      taskState = "Running";
      return { task: makeLiveTask(), attempt: { ...claim.attempt, state: "Running" } };
    }
  };

  const leaseManager = {
    async assertResourceLeaseFencingValid() {
      return { status: "active" };
    },
    async markResourceLeaseRecoveryBlocked(token) {
      quarantinedLeases.push(token.leaseId);
      return { id: token.leaseId, status: "recovery_blocked", fencingToken: token.fencingToken };
    },
    async releaseMultipleResourceLeasesAtomically(tokens) {
      for (const t of tokens) releasedLeases.push(t.leaseId);
      return [];
    },
    async releaseClaimedLease(token) {
      releasedLeases.push(token.leaseId);
      return { lease: { id: token.leaseId, status: "released" }, alreadyReleased: false };
    }
  };

  const repos = {
    tasks: {
      async getTaskById() {
        return makeLiveTask();
      }
    },
    telemetryLeases: {
      async appendAuditEvent(evt) {
        auditEvents.push(evt);
        return { id: `audit-${auditEvents.length}`, ...evt, createdAt: "2026-11-25T00:00:00.000Z" };
      }
    }
  };

  const dispatcher = new RuleBasedTaskDispatcher({
    repos,
    workflow,
    scheduler,
    leaseManager,
    providerPreflight: options.providerPreflight,
    providerPreflightTimeoutMs: options.providerPreflightTimeoutMs,
    prepareExecutionSlots: async () => {
      prepareSlotsCalls += 1;
    },
    ports: {
      antigravityWorker: {
        async executeSmallLocalTask() {
          antigravityCalls += 1;
          if (options.antigravityThrows !== undefined) {
            throw options.antigravityThrows;
          }
          taskState = "Human Review";
          return {
            status: "HUMAN_REVIEW_PENDING",
            finalTaskState: "Human Review",
            finalTaskStateConfirmed: true,
            summary: "Antigravity task completed and entered Human Review.",
            commitSha: "commit-agy-001",
            humanReviewCompleted: false
          };
        }
      },
      codexWorker: {
        async executeCoreComplexTask() {
          codexCalls += 1;
          return {
            status: "HUMAN_REVIEW_PENDING",
            finalTaskState: "Human Review",
            finalTaskStateConfirmed: true,
            summary: "Codex should never be called as fallback for antigravity.",
            humanReviewCompleted: false
          };
        }
      }
    }
  });

  const dispatchInput = {
    projectId: "proj-1",
    featureRecordId: "feat-rec-1",
    featureId: "FEAT-P4T12",
    specRevisionId: "rev-id-1",
    expectedSpecRevision: "rev-001",
    expectedSnapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    holderId: "holder-1",
    actor: "factory-runner"
  };

  return {
    dispatcher,
    dispatchInput,
    getMetrics: () => ({
      taskState,
      retryAttemptsCreated,
      leasesAcquired,
      scheduleCalls,
      prepareSlotsCalls,
      codexCalls,
      antigravityCalls,
      auditEvents,
      quarantinedLeases,
      releasedLeases
    })
  };
}

function createCascadeReplayHarness() {
  const now = "2026-11-25T00:00:00.000Z";
  const projectId = "proj-1";
  const featureRecordId = "feat-rec-1";
  const specRevisionId = "rev-id-1";
  const taskUId = "11111111-1111-4111-8111-111111111101";
  const taskDId = "11111111-1111-4111-8111-111111111102";

  const state = {
    tasks: new Map([
      [
        taskUId,
        {
          id: taskUId,
          projectId,
          featureRecordId,
          specRevisionId,
          taskKey: "T01",
          title: "Upstream task U",
          kind: "code_scene",
          complexity: "small_local",
          handler: "antigravity",
          scope: ["Assets/Scripts/U.cs"],
          maxTokens: 4000,
          maxTurns: 4,
          compileRetries: 2,
          milestone: false,
          endOfFeature: false,
          currentState: "Human Review",
          latestCommitSha: "1111111111111111111111111111111111111111",
          createdAt: now,
          updatedAt: now
        }
      ],
      [
        taskDId,
        {
          id: taskDId,
          projectId,
          featureRecordId,
          specRevisionId,
          taskKey: "T02",
          title: "Downstream task D",
          kind: "code_scene",
          complexity: "core_complex",
          handler: "codex",
          scope: ["Assets/Scripts/D.cs"],
          maxTokens: 8000,
          maxTurns: 6,
          compileRetries: 2,
          milestone: true,
          endOfFeature: true,
          currentState: "Human Review",
          latestCommitSha: "2222222222222222222222222222222222222222",
          createdAt: now,
          updatedAt: now
        }
      ]
    ]),
    attempts: new Map([
      [
        "att-u-1",
        {
          id: "att-u-1",
          taskId: taskUId,
          taskRunId: "run-u-1",
          attemptNumber: 1,
          state: "Human Review",
          reason: "initial",
          beforeTaskRef: "0000000000000000000000000000000000000001",
          commitSha: "1111111111111111111111111111111111111111",
          staticCheckStatus: "pass",
          errorSlice: null,
          tokensUsed: 120,
          turnsUsed: 1,
          compileRetriesUsed: 0,
          idempotencyKey: "att-u-idem-1",
          sourceReviewActionId: null,
          createdAt: now,
          updatedAt: now,
          finishedAt: now
        }
      ],
      [
        "att-d-1",
        {
          id: "att-d-1",
          taskId: taskDId,
          taskRunId: "run-d-1",
          attemptNumber: 1,
          state: "Human Review",
          reason: "initial",
          beforeTaskRef: "1111111111111111111111111111111111111111",
          commitSha: "2222222222222222222222222222222222222222",
          staticCheckStatus: "pass",
          errorSlice: null,
          tokensUsed: 240,
          turnsUsed: 2,
          compileRetriesUsed: 0,
          idempotencyKey: "att-d-idem-1",
          sourceReviewActionId: null,
          createdAt: now,
          updatedAt: now,
          finishedAt: now
        }
      ]
    ]),
    dependencies: [
      {
        id: "dep-1",
        specRevisionId,
        taskId: taskDId,
        dependsOnTaskId: taskUId,
        createdAt: now
      }
    ],
    reviews: [],
    auditEvents: [],
    holdingLeases: [],
    sqlLog: []
  };

  let nextId = 1;

  function cloneState(s) {
    return {
      tasks: new Map([...s.tasks.entries()].map(([k, v]) => [k, { ...v }])),
      attempts: new Map([...s.attempts.entries()].map(([k, v]) => [k, { ...v }])),
      reviews: s.reviews.map((r) => ({ ...r })),
      auditEvents: s.auditEvents.map((e) => ({ ...e, payload: { ...e.payload } }))
    };
  }

  async function executeMockQuery(sql, params = []) {
    const normalized = sql.replace(/\s+/g, " ").trim();
    state.sqlLog.push(normalized);

    if (normalized.includes("FROM features f JOIN spec_revisions sr")) {
      return { rows: [{ id: featureRecordId, project_id: projectId }] };
    }
    if (normalized.includes("FROM spec_revisions WHERE id = $1")) {
      return {
        rows: [
          {
            id: specRevisionId,
            project_id: projectId,
            feature_record_id: featureRecordId,
            spec_revision: "rev-001",
            snapshot_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
          }
        ]
      };
    }
    if (normalized.includes("FROM spec_approvals WHERE spec_revision_id = $1")) {
      return {
        rows: [
          {
            id: "approval-1",
            project_id: projectId,
            feature_record_id: featureRecordId,
            spec_revision_id: specRevisionId,
            spec_revision: "rev-001",
            snapshot_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            decision: "approved",
            actor: "human:owner",
            decided_at: now
          }
        ]
      };
    }
    if (normalized.startsWith("SELECT id FROM tasks WHERE spec_revision_id = $1")) {
      return { rows: [...state.tasks.values()].map((t) => ({ id: t.id })) };
    }
    if (normalized.startsWith("SELECT id FROM task_runs") || normalized.startsWith("SELECT id FROM task_attempts")) {
      if (normalized.includes("source_review_action_id")) {
        const att = [...state.attempts.values()].find(
          (a) => a.idempotencyKey === params[0] && a.sourceReviewActionId === params[1]
        );
        return { rows: att ? [{ id: att.id }] : [] };
      }
      return { rows: [] };
    }
    if (normalized.includes("FROM review_actions WHERE idempotency_key = $1")) {
      const rev = state.reviews.find((r) => r.idempotencyKey === params[0]);
      if (!rev) return { rows: [] };
      return {
        rows: [
          {
            id: rev.id,
            project_id: rev.projectId,
            feature_record_id: rev.featureRecordId,
            spec_revision_id: rev.specRevisionId,
            spec_revision: rev.specRevision,
            task_id: rev.taskId,
            attempt_id: rev.attemptId,
            actor: rev.actor,
            decision: rev.decision,
            human_feedback: rev.humanFeedback,
            idempotency_key: rev.idempotencyKey,
            created_at: rev.createdAt
          }
        ]
      };
    }
    if (normalized.includes("FROM audit_events WHERE review_action_id = $1")) {
      const ev = state.auditEvents.find(
        (e) => e.reviewActionId === params[0] && e.eventType === "review.rework_attempt_created"
      );
      return { rows: ev ? [{ payload_json: ev.payload }] : [] };
    }
    if (normalized.startsWith("UPDATE tasks SET current_state = 'Blocked'")) {
      const t = state.tasks.get(params[0]);
      if (t) t.currentState = "Blocked";
      return { rows: [] };
    }
    if (normalized.startsWith("UPDATE task_runs") || normalized.startsWith("UPDATE task_attempts")) {
      return { rows: [] };
    }
    if (normalized.includes("FROM resource_leases")) {
      return { rows: state.holdingLeases };
    }
    if (normalized.includes("FROM spec_revision_source_baselines")) {
      return { rows: [] };
    }
    return { rows: [] };
  }

  const runInMockTx = async (fn) => {
    const snapshot = cloneState(state);
    const tx = { query: executeMockQuery };

    try {
      return await fn(tx);
    } catch (err) {
      state.tasks = snapshot.tasks;
      state.attempts = snapshot.attempts;
      state.reviews = snapshot.reviews;
      state.auditEvents = snapshot.auditEvents;
      throw err;
    }
  };

  const db = {
    query: executeMockQuery,
    transaction: runInMockTx,
    withTransaction: runInMockTx,
    withReadOnlySnapshotTransaction: async (fn) => fn({ query: executeMockQuery })
  };

  const repos = {
    projects: {
      async getFeatureById() {
        return {
          id: featureRecordId,
          projectId,
          featureId: "FEAT-P4T12",
          title: "P4-T12 Replay Test",
          gitBranch: "feat/FEAT-P4T12",
          reviewGateMode: "milestone_only",
          activeSpecRevisionId: specRevisionId,
          createdAt: now,
          updatedAt: now
        };
      }
    },
    specRevisions: {
      async getSpecRevisionById() {
        return {
          id: specRevisionId,
          projectId,
          featureRecordId,
          specRevision: "rev-001",
          snapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          tasksDocument: makeApprovedTasksDoc(),
          createdAt: now
        };
      },
      async getApprovalBySpecRevisionId() {
        return {
          id: "approval-1",
          projectId,
          featureRecordId,
          specRevisionId,
          specRevision: "rev-001",
          snapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          decision: "approved",
          actor: "human:owner",
          decidedAt: now,
          approvedAt: now
        };
      },
      async listSpecDecisionsByRevision() {
        return [
          {
            id: "approval-1",
            projectId,
            featureRecordId,
            specRevisionId,
            specRevision: "rev-001",
            snapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            decision: "approved",
            actor: "human:owner",
            decidedAt: now,
            note: "Approved"
          }
        ];
      }
    },
    tasks: {
      async getTaskById(id) {
        const t = state.tasks.get(id);
        return t ? { ...t } : undefined;
      },
      async listTasksBySpecRevision() {
        return [...state.tasks.values()].map((t) => ({ ...t }));
      },
      async listDependenciesBySpecRevision() {
        return [...state.dependencies];
      },
      async getAttemptById(id) {
        const a = state.attempts.get(id);
        return a ? { ...a } : undefined;
      },
      async listAttemptsByTask(taskId) {
        return [...state.attempts.values()].filter((a) => a.taskId === taskId).map((a) => ({ ...a }));
      },
      async getLatestAttemptForTask(taskId) {
        const list = [...state.attempts.values()]
          .filter((a) => a.taskId === taskId)
          .sort((a, b) => a.attemptNumber - b.attemptNumber);
        return list.length > 0 ? { ...list[list.length - 1] } : undefined;
      },
      async getLatestAttemptByTask(taskId) {
        const list = [...state.attempts.values()]
          .filter((a) => a.taskId === taskId)
          .sort((a, b) => a.attemptNumber - b.attemptNumber);
        return list.length > 0 ? { ...list[list.length - 1] } : undefined;
      },
      async getReviewActionById(id) {
        const r = state.reviews.find((x) => x.id === id);
        return r ? { ...r } : undefined;
      },
      async recordReworkReviewAndCreateAttempt(arg, tx) {
        const reviewAction = {
          id: `rev-action-${nextId++}`,
          projectId: arg.projectId,
          featureRecordId: arg.featureRecordId,
          specRevisionId: arg.specRevisionId,
          specRevision: arg.specRevision,
          taskId: arg.taskId,
          attemptId: arg.reviewedAttemptId,
          actor: arg.actor,
          decision: "rework",
          humanFeedback: arg.humanFeedback,
          idempotencyKey: arg.reviewIdempotencyKey,
          createdAt: now
        };
        state.reviews.push(reviewAction);

        const existingAttempts = [...state.attempts.values()].filter((a) => a.taskId === arg.taskId);
        const reworkAttempt = {
          id: `att-rework-${nextId++}`,
          taskId: arg.taskId,
          taskRunId: arg.taskRunId,
          attemptNumber: existingAttempts.length + 1,
          state: arg.newAttemptState,
          reason: "rework",
          beforeTaskRef: arg.beforeTaskRef ?? null,
          commitSha: null,
          staticCheckStatus: null,
          errorSlice: null,
          tokensUsed: 0,
          turnsUsed: 0,
          compileRetriesUsed: 0,
          idempotencyKey: arg.attemptIdempotencyKey,
          sourceReviewActionId: reviewAction.id,
          createdAt: now,
          updatedAt: now,
          finishedAt: null
        };
        state.attempts.set(reworkAttempt.id, reworkAttempt);
        const targetTask = state.tasks.get(arg.taskId);
        if (targetTask) targetTask.currentState = arg.nextTaskState;

        if (arg.beforeAuditHook) {
          await arg.beforeAuditHook(tx);
        }

        const auditEvent = {
          id: `audit-${nextId++}`,
          projectId: arg.projectId,
          featureRecordId: arg.featureRecordId,
          specRevisionId: arg.specRevisionId,
          taskId: arg.taskId,
          attemptId: reworkAttempt.id,
          reviewActionId: reviewAction.id,
          eventType: "review.rework_attempt_created",
          actor: arg.actor,
          payload: { ...(arg.auditPayloadExtra ?? {}) },
          createdAt: now
        };
        state.auditEvents.push(auditEvent);

        return { reviewAction, reworkAttempt, auditEvent };
      }
    },
    telemetryLeases: {
      async appendAuditEvent(evt) {
        const record = {
          id: `audit-${nextId++}`,
          ...evt,
          createdAt: now
        };
        state.auditEvents.push(record);
        return record;
      }
    }
  };

  const workflow = new WorkflowEngine(db, repos);
  return { workflow, state, taskUId, taskDId, specRevisionId };
}

describe("P4-T12: Pre-Claim Provider Availability Preflight & Exact Cascade Review Replay", () => {
  it("returns provider_unavailable on provider outage with 0 leases, 0 attempts, 0 retries, 0 Codex fallback, task still Ready", async () => {
    const harness = createDispatcherHarness({
      providerPreflight: {
        async checkProviderAvailability({ routingDecision }) {
          return {
            available: false,
            provider: routingDecision.targetRoute,
            failureKind: "outage",
            reason: "Antigravity MCP endpoint returned HTTP 503."
          };
        }
      }
    });

    assert.equal(harness.dispatcher.hasProviderPreflight, true);
    const res = await harness.dispatcher.dispatchNextTask(harness.dispatchInput);

    assert.equal(res.status, "provider_unavailable");
    assert.equal(res.llmTokensUsedForRouting, 0);
    assert.equal(res.provider, "antigravity_mcp");
    assert.equal(res.failureKind, "outage");
    assert.equal(res.leaseAcquired, false);
    assert.equal(res.taskRemainsReady, true);
    assert.equal(res.retryBudgetConsumed, 0);
    assert.equal(res.fallbackAttempted, false);
    assert.equal(res.humanReviewCompleted, false);

    const metrics = harness.getMetrics();
    assert.equal(metrics.taskState, "Ready");
    assert.equal(metrics.leasesAcquired, 0);
    assert.equal(metrics.scheduleCalls, 0);
    assert.equal(metrics.prepareSlotsCalls, 0);
    assert.equal(metrics.retryAttemptsCreated, 0);
    assert.equal(metrics.codexCalls, 0);
    assert.equal(metrics.antigravityCalls, 0);
    assert.equal(
      metrics.auditEvents.some((e) => e.eventType === "dispatcher.provider_unavailable"),
      true
    );
  });

  it("handles preflight timeout, initialization failure, and invalid configuration without leases or fallback", async () => {
    // 1. Timeout
    const timeoutHarness = createDispatcherHarness({
      providerPreflightTimeoutMs: 25,
      providerPreflight: {
        async checkProviderAvailability({ signal }) {
          return await new Promise((_, reject) => {
            signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
      }
    });
    const timeoutRes = await timeoutHarness.dispatcher.dispatchNextTask(timeoutHarness.dispatchInput);
    assert.equal(timeoutRes.status, "provider_unavailable");
    assert.equal(timeoutRes.failureKind, "timeout");
    assert.equal(timeoutHarness.getMetrics().leasesAcquired, 0);
    assert.equal(timeoutHarness.getMetrics().codexCalls, 0);

    // 2. Initialization failure
    const initHarness = createDispatcherHarness({
      providerPreflight: {
        async checkProviderAvailability() {
          throw new Error("spawn agy-bridge ENOENT during initialization");
        }
      }
    });
    const initRes = await initHarness.dispatcher.dispatchNextTask(initHarness.dispatchInput);
    assert.equal(initRes.status, "provider_unavailable");
    assert.equal(initRes.failureKind, "initialization_failed");
    assert.equal(initHarness.getMetrics().leasesAcquired, 0);
    assert.equal(initHarness.getMetrics().codexCalls, 0);

    // 3. Invalid configuration
    const cfgHarness = createDispatcherHarness({
      providerPreflight: {
        async checkProviderAvailability() {
          throw new Error("Missing required provider api_key secret configuration.");
        }
      }
    });
    const cfgRes = await cfgHarness.dispatcher.dispatchNextTask(cfgHarness.dispatchInput);
    assert.equal(cfgRes.status, "provider_unavailable");
    assert.equal(cfgRes.failureKind, "invalid_configuration");
    assert.equal(cfgHarness.getMetrics().leasesAcquired, 0);
    assert.equal(cfgHarness.getMetrics().codexCalls, 0);
  });

  it("recovers cleanly once provider becomes available and dispatches without silent fallback", async () => {
    let providerHealthy = false;
    const harness = createDispatcherHarness({
      providerPreflight: {
        async checkProviderAvailability({ routingDecision }) {
          if (!providerHealthy) {
            return {
              available: false,
              provider: routingDecision.targetRoute,
              failureKind: "outage",
              reason: "Transient provider outage"
            };
          }
          return {
            available: true,
            provider: routingDecision.targetRoute,
            reason: "Provider healthy"
          };
        }
      }
    });

    const first = await harness.dispatcher.dispatchNextTask(harness.dispatchInput);
    assert.equal(first.status, "provider_unavailable");
    assert.equal(harness.getMetrics().leasesAcquired, 0);
    assert.equal(harness.getMetrics().taskState, "Ready");

    // Provider recovers -> next cycle claims and dispatches cleanly to antigravity (never codex).
    providerHealthy = true;
    const second = await harness.dispatcher.dispatchNextTask(harness.dispatchInput);
    assert.equal(second.status, "dispatched");
    assert.equal(second.routingDecision.targetRoute, "antigravity_mcp");
    assert.equal(second.outcome.status, "HUMAN_REVIEW_PENDING");
    assert.equal(harness.getMetrics().antigravityCalls, 1);
    assert.equal(harness.getMetrics().codexCalls, 0);
    assert.equal(harness.getMetrics().leasesAcquired, 1);
  });

  it("does NOT treat successful preflight as post-claim guarantee; post-claim crash still triggers P4-T06 recovery quarantine", async () => {
    const harness = createDispatcherHarness({
      providerPreflight: {
        async checkProviderAvailability({ routingDecision }) {
          return { available: true, provider: routingDecision.targetRoute, reason: "Healthy pre-claim" };
        }
      },
      antigravityThrows: new Error("Provider process crashed mid-execution after claim")
    });

    const res = await harness.dispatcher.dispatchNextTask(harness.dispatchInput);
    assert.equal(res.status, "blocked");
    assert.equal(res.leaseReleased, false);
    assert.equal(res.leaseQuarantineConfirmed, true);
    assert.equal(res.finalTaskState, "Blocked");
    assert.deepEqual(harness.getMetrics().quarantinedLeases, ["lease-branch-1", "lease-slot-1"]);
    assert.equal(harness.getMetrics().releasedLeases.length, 0);
  });

  it("enforces exact 10-field T6a cascade review replay and fails closed on conflicting fingerprint/fields while preserving T6->T7 order", async () => {
    const { workflow, state, taskUId, taskDId, specRevisionId } = createCascadeReplayHarness();
    const gitInspector = {
      async resolveCommitAndTree(ref) {
        return { commitSha: ref, treeSha: "3333333333333333333333333333333333333333" };
      },
      async isAncestor(ancestor, descendant) {
        return (
          ancestor === "1111111111111111111111111111111111111111" &&
          descendant === "2222222222222222222222222222222222222222"
        );
      },
      async listCommitRange() {
        return [];
      }
    };

    // Stage 1 preview
    const preview = await workflow.previewCascadeReworkImpact({
      taskId: taskUId,
      reviewedAttemptId: "att-u-1",
      expectedSpecRevisionId: specRevisionId,
      expectedSpecRevision: "rev-001",
      expectedSnapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      gitInspector
    });
    assert.equal(preview.requiresCascadeConfirmation, true);
    assert.deepEqual(preview.contaminatedTaskIds, [taskDId]);

    // Stage 2 Option A cascade reject using canonical authorizedImpactFingerprint
    const first = await workflow.rejectTaskForRework({
      taskId: taskUId,
      reviewedAttemptId: "att-u-1",
      expectedSpecRevisionId: specRevisionId,
      expectedSpecRevision: "rev-001",
      expectedSnapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      actor: "human:reviewer",
      humanFeedback: "Fix stall layout alignment",
      reviewIdempotencyKey: "rev-idem-cascade-1",
      attemptIdempotencyKey: "att-idem-rework-1",
      authorizedImpactFingerprint: preview.impactFingerprint,
      gitInspector
    });

    assert.equal(first.idempotentReplay, false);
    assert.equal(first.cascadeApplied, true);
    assert.equal(state.tasks.get(taskUId).currentState, "Ready");
    assert.equal(state.tasks.get(taskDId).currentState, "Blocked");
    assert.equal(state.reviews.length, 1);
    assert.equal(state.reviews[0].taskId, taskUId);
    const invAuditsAfterFirst = state.auditEvents.filter(
      (e) => e.eventType === "task.invalidated_by_upstream_rework"
    );
    assert.equal(invAuditsAfterFirst.length, 1);
    const totalAttemptsAfterFirst = state.attempts.size;

    // Verify strict T6 -> T7 ordering in SQL log (task_runs/task_attempts locked + task Blocked update BEFORE resource_leases FOR SHARE)
    const blockUpdateIdx = state.sqlLog.findIndex((s) => s.startsWith("UPDATE tasks SET current_state = 'Blocked'"));
    const leaseCheckIdx = state.sqlLog.findIndex((s) => s.includes("FROM resource_leases"));
    assert.ok(blockUpdateIdx >= 0 && leaseCheckIdx > blockUpdateIdx, "Tier 6 cascade writes must precede Tier 7 lease check");

    // Exact replay with all 10 fields matching -> idempotentReplay: true, 0 duplicates
    const replay = await workflow.rejectTaskForRework({
      taskId: taskUId,
      reviewedAttemptId: "att-u-1",
      expectedSpecRevisionId: specRevisionId,
      expectedSpecRevision: "rev-001",
      expectedSnapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      actor: "human:reviewer",
      humanFeedback: "Fix stall layout alignment",
      reviewIdempotencyKey: "rev-idem-cascade-1",
      attemptIdempotencyKey: "att-idem-rework-1",
      authorizedImpactFingerprint: preview.impactFingerprint,
      gitInspector
    });
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.cascadeApplied, true);
    assert.equal(replay.reviewAction.id, first.reviewAction.id);
    assert.equal(replay.reworkAttempt.id, first.reworkAttempt.id);
    assert.equal(state.reviews.length, 1);
    assert.equal(state.attempts.size, totalAttemptsAfterFirst);
    assert.equal(
      state.auditEvents.filter((e) => e.eventType === "task.invalidated_by_upstream_rework").length,
      1
    );

    // Conflicting replay 1: omitted authorizedImpactFingerprint (null) when originally fingerprinted -> FAIL CLOSED
    await assert.rejects(
      () =>
        workflow.rejectTaskForRework({
          taskId: taskUId,
          reviewedAttemptId: "att-u-1",
          expectedSpecRevisionId: specRevisionId,
          expectedSpecRevision: "rev-001",
          expectedSnapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          actor: "human:reviewer",
          humanFeedback: "Fix stall layout alignment",
          reviewIdempotencyKey: "rev-idem-cascade-1",
          attemptIdempotencyKey: "att-idem-rework-1",
          gitInspector
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_REVIEW_CONFLICTING_DECISION"
    );

    // Conflicting replay 2: wrong authorizedImpactFingerprint -> FAIL CLOSED
    await assert.rejects(
      () =>
        workflow.rejectTaskForRework({
          taskId: taskUId,
          reviewedAttemptId: "att-u-1",
          expectedSpecRevisionId: specRevisionId,
          expectedSpecRevision: "rev-001",
          expectedSnapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          actor: "human:reviewer",
          humanFeedback: "Fix stall layout alignment",
          reviewIdempotencyKey: "rev-idem-cascade-1",
          attemptIdempotencyKey: "att-idem-rework-1",
          authorizedImpactFingerprint: "0".repeat(64),
          gitInspector
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_REVIEW_CONFLICTING_DECISION"
    );

    // Conflicting replay 3: different feedback -> FAIL CLOSED
    await assert.rejects(
      () =>
        workflow.rejectTaskForRework({
          taskId: taskUId,
          reviewedAttemptId: "att-u-1",
          expectedSpecRevisionId: specRevisionId,
          expectedSpecRevision: "rev-001",
          expectedSnapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          actor: "human:reviewer",
          humanFeedback: "Different feedback text",
          reviewIdempotencyKey: "rev-idem-cascade-1",
          attemptIdempotencyKey: "att-idem-rework-1",
          authorizedImpactFingerprint: preview.impactFingerprint,
          gitInspector
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_REVIEW_CONFLICTING_DECISION"
    );

    // Conflicting replay 4: different actor -> FAIL CLOSED
    await assert.rejects(
      () =>
        workflow.rejectTaskForRework({
          taskId: taskUId,
          reviewedAttemptId: "att-u-1",
          expectedSpecRevisionId: specRevisionId,
          expectedSpecRevision: "rev-001",
          expectedSnapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          actor: "human:other-reviewer",
          humanFeedback: "Fix stall layout alignment",
          reviewIdempotencyKey: "rev-idem-cascade-1",
          attemptIdempotencyKey: "att-idem-rework-1",
          authorizedImpactFingerprint: preview.impactFingerprint,
          gitInspector
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_REVIEW_CONFLICTING_DECISION"
    );

    // Conflicting replay 5: cross-decision reuse (`approveTaskInHumanReview` reusing rework key) -> FAIL CLOSED
    await assert.rejects(
      () =>
        workflow.approveTaskInHumanReview({
          taskId: taskUId,
          attemptId: "att-u-1",
          expectedSpecRevisionId: specRevisionId,
          expectedSpecRevision: "rev-001",
          expectedSnapshotHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          actor: "human:reviewer",
          reviewIdempotencyKey: "rev-idem-cascade-1"
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_REVIEW_CONFLICTING_DECISION"
    );

    // Verify immutable review history and zero duplicate mutations after all rejected conflicts
    assert.equal(state.reviews.length, 1);
    assert.equal(state.attempts.size, totalAttemptsAfterFirst);
    assert.equal(
      state.auditEvents.filter((e) => e.eventType === "task.invalidated_by_upstream_rework").length,
      1
    );
  });
});
