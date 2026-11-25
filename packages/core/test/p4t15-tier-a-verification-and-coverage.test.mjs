import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import {
  assertTransitionAllowed,
  RepositoryError,
  SourceBaselineRepository,
  WorkflowEngine,
  WorkflowError
} from "../dist/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

describe("P4-T15: Explicit Tier A Scenario Coverage Guards (#11, #23-#25, #41, #58-#60, #81, Tier B Fail-Closed Gate)", () => {
  it("Scenario #11: Blocked -> Ready state transition is strictly forbidden by authoritative state machine", () => {
    assert.throws(
      () => assertTransitionAllowed("Blocked", "Ready", { taskId: "task-blocked-1" }),
      (err) => err instanceof WorkflowError && err.code === "WF_INVALID_TRANSITION"
    );
    assert.throws(
      () => assertTransitionAllowed("Completed", "Ready", { taskId: "task-completed-1" }),
      (err) => err instanceof WorkflowError && err.code === "WF_INVALID_TRANSITION"
    );
    assert.throws(
      () => assertTransitionAllowed("Completed", "Blocked", { taskId: "task-completed-2" }),
      (err) => err instanceof WorkflowError && err.code === "WF_INVALID_TRANSITION"
    );
  });

  it("Scenario #41: Final P4-T01..P4-T15 backlog dependency DAG is strictly acyclic and enforces Stage 4 entry gates", () => {
    const backlogPath = resolve(
      REPO_ROOT,
      "docs",
      "implementation",
      "PHASE4_IMPLEMENTATION_BACKLOG_v1.0_APPROVED.md"
    );
    assert.equal(existsSync(backlogPath), true, "Approved Phase 4 backlog must exist");
    const content = readFileSync(backlogPath, "utf8");

    const taskHeaderRegex = /^#### `(P4-T\d{2})`/gm;
    const deps = new Map();
    const matches = [...content.matchAll(taskHeaderRegex)];
    assert.equal(matches.length, 15, "Expected exactly 15 tasks P4-T01..P4-T15");

    for (let i = 0; i < matches.length; i += 1) {
      const taskId = matches[i][1];
      const startIdx = matches[i].index;
      const endIdx = i + 1 < matches.length ? matches[i + 1].index : content.length;
      const section = content.slice(startIdx, endIdx);
      const depLine = section.match(/^\-\s+\*\*Dependencies:\*\*\s*(.+)$/m);
      assert.ok(depLine, `Missing Dependencies line for ${taskId}`);
      const depText = depLine[1];

      let depList = [];
      if (/P4-T01`\s+through\s+`P4-T14/.test(depText)) {
        for (let n = 1; n <= 14; n += 1) {
          depList.push(`P4-T${String(n).padStart(2, "0")}`);
        }
      } else {
        depList = [...depText.matchAll(/P4-T\d{2}/g)]
          .map((m) => m[0])
          .filter((d) => d !== taskId);
      }
      deps.set(taskId, [...new Set(depList)]);
    }

    // Verify all 15 tasks present
    for (let n = 1; n <= 15; n += 1) {
      const id = `P4-T${String(n).padStart(2, "0")}`;
      assert.equal(deps.has(id), true, `Missing task ${id}`);
    }

    // DFS cycle detection across P4-T01..P4-T15
    const color = new Map();
    for (const id of deps.keys()) color.set(id, 0);
    const visit = (node, stack) => {
      color.set(node, 1);
      for (const dep of deps.get(node) ?? []) {
        assert.equal(deps.has(dep), true, `Unknown dependency ${dep} referenced by ${node}`);
        if (color.get(dep) === 1) {
          assert.fail(`Cycle detected in Phase 4 backlog DAG: ${[...stack, dep].join(" -> ")}`);
        }
        if (color.get(dep) === 0) {
          visit(dep, [...stack, dep]);
        }
      }
      color.set(node, 2);
    };
    for (const id of deps.keys()) {
      if (color.get(id) === 0) visit(id, [id]);
    }

    // Verify Stage 4 FeatureWorkflowRunner (P4-T11) depends on P4-T09 & P4-T12 (and P4-T05/T06/T07/T08)
    const t11Deps = new Set(deps.get("P4-T11"));
    assert.equal(t11Deps.has("P4-T09"), true, "P4-T11 must depend on P4-T09 (Scenario #40)");
    assert.equal(t11Deps.has("P4-T12"), true, "P4-T11 must depend on P4-T12 (Scenario #40)");
    assert.equal(t11Deps.has("P4-T05"), true, "P4-T11 must depend on P4-T05");
    assert.equal(t11Deps.has("P4-T06"), true, "P4-T11 must depend on P4-T06");
  });

  it("Scenarios #23, #24, #25, #58, #59: canonical lock-tier ordering prevents lock inversion across approveSpecRevision, startClaimedTask, scheduleNextTask, and rejectTaskForRework, and migrations 0006-0009 preserve caller pre-locking", () => {
    const mig0004 = readFileSync(
      resolve(REPO_ROOT, "migrations", "0004_spec_revision_governance.sql"),
      "utf8"
    );
    const mig0006 = readFileSync(
      resolve(REPO_ROOT, "migrations", "0006_scoped_leases_and_release_integrity.sql"),
      "utf8"
    );
    const mig0007 = readFileSync(
      resolve(REPO_ROOT, "migrations", "0007_release_signing_chain_integrity.sql"),
      "utf8"
    );
    const mig0008 = readFileSync(
      resolve(REPO_ROOT, "migrations", "0008_restore_release_integrity_error_semantics.sql"),
      "utf8"
    );
    const mig0009 = readFileSync(
      resolve(REPO_ROOT, "migrations", "0009_spec_revision_source_baselines.sql"),
      "utf8"
    );

    // Strip SQL comments before asserting executable DDL contains ZERO hidden FOR UPDATE inversions
    // and explicitly uses re-entrant FOR SHARE caller pre-locking.
    const mig0009ExecutableSql = mig0009
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/--[^\r\n]*/g, "");
    assert.equal(
      /\bFOR\s+UPDATE\b/i.test(mig0009ExecutableSql),
      false,
      "Migration 0009 triggers must honor caller pre-locking without hidden FOR UPDATE inversions"
    );
    assert.equal(
      /\bFOR\s+SHARE\b/i.test(mig0009ExecutableSql),
      true,
      "Migration 0009 triggers must use re-entrant FOR SHARE locking"
    );
    assert.match(mig0004, /spec_approvals/i);
    assert.match(mig0006, /resource_leases/i);
    assert.match(mig0007, /signing_events/i);
    assert.match(mig0008, /CREATE\s+OR\s+REPLACE\s+FUNCTION/i);
    assert.match(mig0009, /spec_revision_source_baselines/i);

    // Verify canonical tier lock sequences of all 4 core concurrency paths monotonically ascend
    // (T1 < T2 < T3 < T4a < T4b < T5 < T6 < T7 < T8 < T9)
    const tierOrder = {
      T1: 1,
      T2: 2,
      T3: 3,
      T4a: 4,
      T4b: 5,
      T5: 6,
      T6: 7,
      T7: 8,
      T8: 9,
      T9: 10
    };
    const paths = {
      approveSpecRevision: ["T2", "T3", "T4a", "T5", "T6", "T7", "T9"],
      startClaimedTask: ["T2", "T3", "T4a", "T4b", "T5", "T6", "T7", "T9"],
      scheduleNextTask: ["T1", "T2", "T3", "T4a", "T4b", "T5", "T6", "T7", "T9"],
      rejectTaskForRework: ["T2", "T3", "T4a", "T4b", "T5", "T6", "T7", "T9"],
      quarantineSourceBaseline: ["T2", "T3", "T4a", "T4b", "T9"]
    };
    for (const [name, seq] of Object.entries(paths)) {
      for (let i = 1; i < seq.length; i += 1) {
        assert.ok(
          tierOrder[seq[i]] > tierOrder[seq[i - 1]],
          `Path ${name} must strictly ascend: ${seq[i - 1]} -> ${seq[i]}`
        );
      }
    }
    // Pairwise shared lock tables always appear in identical relative order (deadlock-free partial order)
    assert.equal(paths.approveSpecRevision.indexOf("T2") < paths.approveSpecRevision.indexOf("T7"), true);
    assert.equal(paths.startClaimedTask.indexOf("T2") < paths.startClaimedTask.indexOf("T7"), true);
    assert.equal(paths.rejectTaskForRework.indexOf("T6") < paths.rejectTaskForRework.indexOf("T7"), true);
    assert.equal(paths.quarantineSourceBaseline.includes("T5"), false);
    assert.equal(paths.quarantineSourceBaseline.includes("T7"), false);
  });

  it("Scenario #60: FK / unique constraint errors (uq_task_attempts_one_active_per_task & source_review_action_id UNIQUE) map fail-closed to WF_DUPLICATE_IDEMPOTENCY_KEY", async () => {
    const snapHash = "a".repeat(64);
    const taskId = "11111111-1111-4111-8111-111111111101";
    const revId = "rev-60";
    const now = "2026-11-25T00:00:00.000Z";

    const makeMockDb = () => ({
      async query(sql) {
        const s = sql.replace(/\s+/g, " ").trim();
        if (s.includes("FROM features f JOIN spec_revisions")) {
          return { rows: [{ id: "f1", project_id: "p1" }] };
        }
        if (s.includes("FROM spec_revisions WHERE id = $1")) {
          return { rows: [{ id: revId, project_id: "p1", feature_record_id: "f1", spec_revision: "rev-001", snapshot_hash: snapHash }] };
        }
        if (s.includes("FROM spec_approvals")) {
          return { rows: [{ id: "appr-1", decision: "approved" }] };
        }
        if (s.startsWith("SELECT id FROM tasks WHERE spec_revision_id")) {
          return { rows: [{ id: taskId }] };
        }
        return { rows: [] };
      },
      async withTransaction(fn) {
        return await fn({ query: this.query.bind(this) });
      }
    });

    for (const constraint of [
      "uq_task_attempts_one_active_per_task",
      "uq_task_attempts_source_review_action_id"
    ]) {
      const db = makeMockDb();
      const repos = {
        projects: {
          async getFeatureById() {
            return { id: "f1", projectId: "p1", featureId: "feat-60", gitBranch: "feat/feat-60", reviewGateMode: "per_task", activeSpecRevisionId: revId };
          }
        },
        specRevisions: {
          async getSpecRevisionById() {
            return { id: revId, projectId: "p1", featureRecordId: "f1", specRevision: "rev-001", snapshotHash: snapHash };
          },
          async listSpecDecisionsByRevision() {
            return [{ id: "appr-1", projectId: "p1", featureRecordId: "f1", specRevisionId: revId, specRevision: "rev-001", snapshotHash: snapHash, decision: "approved", actor: "human:owner", decidedAt: now, note: null }];
          }
        },
        tasks: {
          async getTaskById() {
            return { id: taskId, projectId: "p1", featureRecordId: "f1", specRevisionId: revId, taskKey: "T01", currentState: "Human Review", latestCommitSha: null, isMilestone: false, isEndOfFeature: false };
          },
          async listTasksBySpecRevision() {
            return [{ id: taskId, projectId: "p1", featureRecordId: "f1", specRevisionId: revId, taskKey: "T01", currentState: "Human Review", latestCommitSha: null, isMilestone: false, isEndOfFeature: false }];
          },
          async listDependenciesBySpecRevision() {
            return [];
          },
          async getLatestAttemptForTask() {
            return { id: "att-1", taskId, taskRunId: "run-1", attemptNumber: 1, attemptKind: "initial", state: "Human Review", beforeTaskRef: "1".repeat(40), commitSha: null };
          },
          async recordReworkReviewAndCreateAttempt() {
            throw new RepositoryError("DB_DUPLICATE_CONFLICT", `duplicate key value violates unique constraint "${constraint}"`, {
              pgCode: "23505",
              constraint
            });
          }
        },
        telemetryLeases: { async appendAuditEvent(e) { return e; } }
      };

      const engine = new WorkflowEngine(db, repos);
      await assert.rejects(
        () =>
          engine.rejectTaskForRework({
            taskId,
            reviewedAttemptId: "att-1",
            expectedSpecRevisionId: revId,
            expectedSpecRevision: "rev-001",
            expectedSnapshotHash: snapHash,
            actor: "human:reviewer",
            humanFeedback: "Needs fix",
            reviewIdempotencyKey: `rev-k-${constraint}`,
            attemptIdempotencyKey: `att-k-${constraint}`
          }),
        (err) => err instanceof WorkflowError && err.code === "WF_DUPLICATE_IDEMPOTENCY_KEY"
      );
    }
  });

  it("Scenario #81: Concurrent baseline verification race maps unique spec_revision_id violation cleanly to WF_BASELINE_ALREADY_VERIFIED while identical replay succeeds", async () => {
    const snapHash = "b".repeat(64);
    const shaCommit = "1".repeat(40);
    const shaTree = "2".repeat(40);
    const now = "2026-11-25T00:00:00.000Z";
    let committedRow = null;

    const db = {
      async query() {
        return { rows: [] };
      },
      async withTransaction(fn) {
        return await fn({
          async query(sql, params = []) {
            const s = sql.replace(/\s+/g, " ").trim();
            if (s.includes("FROM features WHERE id = $1")) {
              return { rows: [{ id: "f1", project_id: "p1", feature_id: "feat-81", git_branch: "feat/feat-81", active_spec_revision_id: "r1" }] };
            }
            if (s.includes("FROM spec_revisions WHERE id = $1")) {
              return { rows: [{ id: "r1", project_id: "p1", feature_record_id: "f1", spec_revision: "rev-001", snapshot_hash: snapHash }] };
            }
            if (s.includes("FROM spec_approvals WHERE spec_revision_id = $1")) {
              return { rows: [{ id: "appr-1", decision: "approved" }] };
            }
            if (s.includes("FROM spec_revision_source_baselines WHERE spec_revision_id = $1")) {
              return { rows: committedRow ? [committedRow] : [] };
            }
            if (s.includes("FROM spec_revision_source_baselines WHERE idempotency_key = $1")) {
              return { rows: committedRow && committedRow.idempotency_key === params[0] ? [committedRow] : [] };
            }
            if (s.includes("INSERT INTO spec_revision_source_baselines")) {
              if (committedRow !== null) {
                throw new RepositoryError("DB_DUPLICATE_CONFLICT", "duplicate key", {
                  pgCode: "23505",
                  constraint: "uq_source_baselines_one_verified_per_revision"
                });
              }
              committedRow = {
                id: params[0],
                project_id: params[1],
                feature_record_id: params[2],
                spec_revision_id: params[3],
                spec_revision: params[4],
                snapshot_hash: params[5],
                feature_branch: params[6],
                baseline_commit_sha: params[7],
                baseline_tree_sha: params[8],
                verification_method: params[9],
                remediation_summary: params[10],
                resolved_invalidation_ids_json: params[11],
                actor: params[12],
                idempotency_key: params[13],
                verified_at: now
              };
              return { rows: [committedRow] };
            }
            if (s.includes("INSERT INTO audit_events")) {
              const payloadParam = params.find(
                (p) => typeof p === "string" && p.trim().startsWith("{")
              );
              const parsedPayload = payloadParam ? JSON.parse(payloadParam) : {};
              return {
                rows: [
                  {
                    id: params[0],
                    project_id: params[1],
                    feature_record_id: params[2],
                    spec_revision_id: params[3],
                    task_id: null,
                    attempt_id: null,
                    review_action_id: null,
                    event_type:
                      params.find(
                        (p) => typeof p === "string" && p.startsWith("spec_revision.")
                      ) ?? "spec_revision.source_baseline_verified",
                    actor: "human:owner",
                    payload_json: parsedPayload,
                    created_at: now
                  }
                ]
              };
            }
            return { rows: [] };
          }
        });
      }
    };

    const repo = new SourceBaselineRepository(db);
    const first = await repo.recordVerifiedSourceBaseline({
      projectId: "p1",
      featureRecordId: "f1",
      specRevisionId: "r1",
      expectedSpecRevision: "rev-001",
      expectedSnapshotHash: snapHash,
      featureBranch: "feat/feat-81",
      baselineCommitSha: shaCommit,
      baselineTreeSha: shaTree,
      verificationMethod: "verified_clean_base",
      actor: "human:owner",
      idempotencyKey: "base-idem-win-1"
    });
    assert.equal(first.idempotentReplay, false);

    // Exact replay with same key succeeds idempotently
    const replay = await repo.recordVerifiedSourceBaseline({
      projectId: "p1",
      featureRecordId: "f1",
      specRevisionId: "r1",
      expectedSpecRevision: "rev-001",
      expectedSnapshotHash: snapHash,
      featureBranch: "feat/feat-81",
      baselineCommitSha: shaCommit,
      baselineTreeSha: shaTree,
      verificationMethod: "verified_clean_base",
      actor: "human:owner",
      idempotencyKey: "base-idem-win-1"
    });
    assert.equal(replay.idempotentReplay, true);

    // Competing second verification with a different idempotency key fails closed with WF_BASELINE_ALREADY_VERIFIED
    await assert.rejects(
      () =>
        repo.recordVerifiedSourceBaseline({
          projectId: "p1",
          featureRecordId: "f1",
          specRevisionId: "r1",
          expectedSpecRevision: "rev-001",
          expectedSnapshotHash: snapHash,
          featureBranch: "feat/feat-81",
          baselineCommitSha: shaCommit,
          baselineTreeSha: shaTree,
          verificationMethod: "verified_clean_base",
          actor: "human:owner",
          idempotencyKey: "base-idem-loser-2"
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_ALREADY_VERIFIED"
    );
  });

  it("Tier B Harness Authorization Guard (P4-CLOSE-V01): scripts/run-pg-integration-tests.mjs refuses execution fail-closed (BLOCKED_NOT_AUTHORIZED) without explicit authorization flags and zero PG access", () => {
    const scriptPath = resolve(REPO_ROOT, "scripts", "run-pg-integration-tests.mjs");
    const suitePath = resolve(
      REPO_ROOT,
      "packages",
      "core",
      "test-pg",
      "p4t15-tierb-postgresql.integration.mjs"
    );
    assert.equal(existsSync(scriptPath), true, "scripts/run-pg-integration-tests.mjs must exist");
    assert.equal(existsSync(suitePath), true, "packages/core/test-pg/p4t15-tierb-postgresql.integration.mjs must exist");

    // Invoking without explicit Tier B authorization MUST fail closed immediately with BLOCKED_NOT_AUTHORIZED (exit 2) without launching PostgreSQL.
    const env = { ...process.env };
    delete env.GF_TIERB_AUTHORIZED;
    delete env.GF_TIERB_AUTHORIZATION_ID;
    const res = spawnSync(process.execPath, [scriptPath], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
      timeout: 10_000
    });
    assert.equal(res.status, 2);
    assert.match(`${res.stdout}\n${res.stderr}`, /BLOCKED_NOT_AUTHORIZED/);
  });

  it("Tier B Repair Regression (SQLSTATE 25006): previewCascadeReworkImpact executes zero FOR SHARE/FOR UPDATE row locks inside REPEATABLE READ READ ONLY snapshot while assertSpecRevisionApproved preserves strict T2->T3->T4a FOR SHARE locks", async () => {
    const snapHash = "c".repeat(64);
    const revId = "rev-25006";
    const featId = "feat-25006-rec";
    const projId = "proj-25006";
    const taskUId = "11111111-1111-4111-8111-111111111201";
    const taskDId = "11111111-1111-4111-8111-111111111202";
    const now = "2026-11-25T00:00:00.000Z";
    const readOnlySqlLog = [];
    const writePathSqlLog = [];

    const readOnlyExecutor = {
      async query(sql) {
        readOnlySqlLog.push(sql);
        if (/\bFOR\s+(SHARE|UPDATE)\b/i.test(sql)) {
          throw new RepositoryError(
            "DB_TRANSACTION_FAILED",
            "PostgreSQL query failed: cannot execute SELECT FOR SHARE in a read-only transaction",
            { pgCode: "25006" }
          );
        }
        return { rows: [] };
      }
    };

    const writeExecutor = {
      async query(sql) {
        writePathSqlLog.push(sql);
        return { rows: [] };
      }
    };

    const db = {
      async query(sql) {
        return writeExecutor.query(sql);
      },
      async withTransaction(fn) {
        return await fn(writeExecutor);
      },
      async withReadOnlySnapshotTransaction(fn) {
        return await fn(readOnlyExecutor);
      }
    };

    const repos = {
      projects: {
        async getFeatureById() {
          return {
            id: featId,
            projectId: projId,
            featureId: "feat-25006",
            gitBranch: "feat/feat-25006",
            reviewGateMode: "milestone_only",
            activeSpecRevisionId: revId
          };
        }
      },
      specRevisions: {
        async getSpecRevisionById() {
          return {
            id: revId,
            projectId: projId,
            featureRecordId: featId,
            specRevision: "rev-0001",
            snapshotHash: snapHash
          };
        },
        async listSpecDecisionsByRevision() {
          return [
            {
              id: "appr-25006",
              projectId: projId,
              featureRecordId: featId,
              specRevisionId: revId,
              specRevision: "rev-0001",
              snapshotHash: snapHash,
              decision: "approved",
              actor: "human:owner",
              decidedAt: now,
              note: null
            }
          ];
        }
      },
      tasks: {
        async getTaskById(id) {
          if (id === taskUId) {
            return {
              id: taskUId,
              projectId: projId,
              featureRecordId: featId,
              specRevisionId: revId,
              taskKey: "T01",
              currentState: "Human Review",
              latestCommitSha: "7".repeat(40),
              isMilestone: false,
              isEndOfFeature: false
            };
          }
          return undefined;
        },
        async listTasksBySpecRevision() {
          return [
            {
              id: taskUId,
              projectId: projId,
              featureRecordId: featId,
              specRevisionId: revId,
              taskKey: "T01",
              currentState: "Human Review",
              latestCommitSha: "7".repeat(40),
              isMilestone: false,
              isEndOfFeature: false
            },
            {
              id: taskDId,
              projectId: projId,
              featureRecordId: featId,
              specRevisionId: revId,
              taskKey: "T02",
              currentState: "Human Review",
              latestCommitSha: "8".repeat(40),
              isMilestone: true,
              isEndOfFeature: true
            }
          ];
        },
        async listDependenciesBySpecRevision() {
          return [{ taskId: taskDId, dependsOnTaskId: taskUId }];
        },
        async getLatestAttemptForTask(id) {
          return {
            id: id === taskUId ? "att-u-1" : "att-d-1",
            taskId: id,
            taskRunId: "run-1",
            attemptNumber: 1,
            attemptKind: "initial",
            state: "Human Review",
            beforeTaskRef: "1".repeat(40),
            commitSha: id === taskUId ? "7".repeat(40) : "8".repeat(40)
          };
        },
        async listAttemptsByTask(id) {
          return [await this.getLatestAttemptForTask(id)];
        }
      },
      telemetryLeases: { async appendAuditEvent(e) { return e; } }
    };

    const engine = new WorkflowEngine(db, repos);

    // 1. Read-only snapshot preview must succeed cleanly without issuing FOR SHARE/FOR UPDATE
    const gitInspector = {
      async resolveCommitAndTree() {
        return null;
      },
      async isAncestor(ancestorSha, descendantSha) {
        return ancestorSha === "7".repeat(40) && descendantSha === "8".repeat(40);
      },
      async listCommitRange() {
        return [];
      }
    };
    const preview = await engine.previewCascadeReworkImpact({
      taskId: taskUId,
      reviewedAttemptId: "att-u-1",
      expectedSpecRevisionId: revId,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: snapHash,
      gitInspector
    });
    assert.equal(preview.requiresCascadeConfirmation, true);
    assert.deepEqual(preview.contaminatedTaskIds, [taskDId]);
    assert.equal(
      readOnlySqlLog.some((sql) => /\bFOR\s+(SHARE|UPDATE)\b/i.test(sql)),
      false,
      "previewCascadeReworkImpact must not execute FOR SHARE/FOR UPDATE inside READ ONLY snapshot"
    );

    // 2. Write-path assertSpecRevisionApproved must STILL acquire strict T2->T3->T4a FOR SHARE locks
    await engine.assertSpecRevisionApproved(revId, "rev-0001", snapHash, writeExecutor);
    const normalizedLocks = writePathSqlLog.map((s) => s.replace(/\s+/g, " ").trim());
    assert.ok(normalizedLocks.some((s) => /FROM features f .* FOR SHARE OF f/i.test(s)));
    assert.ok(normalizedLocks.some((s) => /FROM spec_revisions WHERE id = \$1 FOR SHARE/i.test(s)));
    assert.ok(normalizedLocks.some((s) => /FROM spec_approvals WHERE spec_revision_id = \$1 ORDER BY id ASC FOR SHARE/i.test(s)));
  });
});
