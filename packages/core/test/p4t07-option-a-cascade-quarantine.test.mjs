import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ALLOWED_TASK_TRANSITIONS,
  CANONICAL_LOCK_TIERS,
  ChildProcessGitRunner,
  SourceBaselineRepository,
  TaskPersistenceRepository,
  WorkflowEngine,
  WorkflowError,
  buildCascadeImpactPreview,
  computeCascadeImpactFingerprint,
  computeSpecArtifactDigests,
  createGitSourceBaselineInspector,
  evaluateEffectiveSourceLineage
} from "../dist/index.js";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const FEATURE_ID = "22222222-2222-4222-8222-222222222222";
const REV1_ID = "33333333-3333-4333-8333-333333333331";
const REV2_ID = "33333333-3333-4333-8333-333333333332";
const T01_ID = "44444444-4444-4444-8444-444444444401";
const T02_ID = "44444444-4444-4444-8444-444444444402";
const T03_ID = "44444444-4444-4444-8444-444444444403";
const T04_ID = "44444444-4444-4444-8444-444444444404";
const T05_ID = "44444444-4444-4444-8444-444444444405";
const RUN1_ID = "55555555-5555-4555-8555-555555555501";
const RUN2_ID = "55555555-5555-4555-8555-555555555502";
const RUN3_ID = "55555555-5555-4555-8555-555555555503";
const RUN4_ID = "55555555-5555-4555-8555-555555555504";
const ATT1_ID = "66666666-6666-4666-8666-666666666601";
const ATT2_ID = "66666666-6666-4666-8666-666666666602";
const ATT3_ID = "66666666-6666-4666-8666-666666666603";
const ATT4_ID = "66666666-6666-4666-8666-666666666604";

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function createDisposableGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), "gf-p4t07-git-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Factory P4T07 Test"]);
  runGit(dir, ["config", "user.email", "p4t07@example.invalid"]);
  mkdirSync(join(dir, "Assets", "Scripts"), { recursive: true });
  writeFileSync(join(dir, "Assets", "Scripts", "Base.cs"), "public class Base {}\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "chore: base commit C0"]);
  const c0 = runGit(dir, ["rev-parse", "HEAD"]);
  const c0Tree = runGit(dir, ["rev-parse", "HEAD^{tree}"]);

  // Feature branch feat/market-stall
  runGit(dir, ["checkout", "-b", "feat/market-stall"]);

  // T04 independent commit BEFORE C1 (unaffected by T01 rejection!)
  writeFileSync(join(dir, "Assets", "Scripts", "Audio.cs"), "public class Audio {}\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "feat(T04): independent pre-C1 audio"]);
  const cPreT04 = runGit(dir, ["rev-parse", "HEAD"]);

  // T01 commit C1 (will be rejected)
  writeFileSync(join(dir, "Assets", "Scripts", "Market.cs"), "public class Market { public int Price = -1; }\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "feat(T01): market stall v1 (buggy)"]);
  const c1 = runGit(dir, ["rev-parse", "HEAD"]);

  // T02 commit C2 (DAG-independent of T01, but committed on top of C1!)
  writeFileSync(join(dir, "Assets", "Scripts", "StallBanner.cs"), "public class StallBanner {}\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "feat(T02): DAG-independent banner on top of C1"]);
  const c2 = runGit(dir, ["rev-parse", "HEAD"]);

  // T03 commit C3_dag (DAG-dependent on T01, committed on top of C2)
  writeFileSync(join(dir, "Assets", "Scripts", "MarketUI.cs"), "public class MarketUI { public Market M; }\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "feat(T03): UI depending on T01"]);
  const c3Dag = runGit(dir, ["rev-parse", "HEAD"]);

  const gitRunner = new ChildProcessGitRunner();
  const gitInspector = createGitSourceBaselineInspector(gitRunner, dir);

  return {
    dir,
    c0,
    c0Tree,
    cPreT04,
    c1,
    c2,
    c3Dag,
    gitInspector,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function makeRevisionFixture(id, specRevision) {
  const featureId = "market-stall";
  const gddContent = `---\nschema_version: "1.0"\ndoc_type: "gdd"\nfeature_id: "${featureId}"\nspec_revision: "${specRevision}"\napproval_status: "draft"\n---\n# GDD`;
  const techSpecContent = `---\nschema_version: "1.0"\ndoc_type: "tech_spec"\nfeature_id: "${featureId}"\nspec_revision: "${specRevision}"\napproval_status: "draft"\n---\n# Tech`;
  const assetManifest = { schema_version: "1.0", feature_id: featureId, spec_revision: specRevision, assets: [] };
  const tasksDocument = {
    schema_version: "1.1",
    feature_id: featureId,
    spec_revision: specRevision,
    review_gate_mode: "milestone_only",
    tasks: [
      {
        id: "T01",
        kind: "code_scene",
        complexity: "core_complex",
        handler: "codex",
        depends_on: [],
        scope: ["Assets/Scripts/Market.cs"],
        max_tokens: 8000,
        max_turns: 4,
        compile_retries: 2,
        acceptance: ["Market works."],
        milestone: false,
        end_of_feature: false,
        requires_human_review: true
      }
    ]
  };
  const digests = computeSpecArtifactDigests({
    featureId,
    specRevision,
    gddContent,
    techSpecContent,
    assetManifest,
    tasksDocument
  });
  return {
    id,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevision,
    snapshotHash: digests.snapshotHash,
    gddSha256: digests.gddSha256,
    techSpecSha256: digests.techSpecSha256,
    assetManifestSha256: digests.assetManifestSha256,
    tasksJsonSha256: digests.tasksJsonSha256,
    gddMetadata: { schema_version: "1.0", doc_type: "gdd", feature_id: featureId, spec_revision: specRevision, approval_status: "draft" },
    techSpecMetadata: { schema_version: "1.0", doc_type: "tech_spec", feature_id: featureId, spec_revision: specRevision, approval_status: "draft" },
    assetManifest,
    tasksDocument,
    createdBy: "human-owner",
    createdAt: "2026-11-24T00:00:00.000Z"
  };
}

function makeTask(id, taskKey, state, latestCommitSha, extra = {}) {
  return {
    id,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: extra.specRevisionId ?? REV1_ID,
    taskKey,
    title: `Task ${taskKey}`,
    kind: "code_scene",
    complexity: "core_complex",
    handler: "codex",
    scope: [`Assets/Scripts/${taskKey}.cs`],
    acceptance: ["ok"],
    outputs: null,
    maxTokens: 8000,
    maxTurns: 4,
    compileRetries: 2,
    priority: extra.priority ?? 10,
    isMilestone: extra.isMilestone ?? false,
    isEndOfFeature: extra.isEndOfFeature ?? false,
    requiresHumanReview: true,
    currentState: state,
    staticCheckStatus: extra.staticCheckStatus !== undefined ? extra.staticCheckStatus : (state === "Human Review" || state === "Completed" ? "pass" : null),
    latestCommitSha,
    createdAt: "2026-11-24T00:00:00.000Z",
    updatedAt: "2026-11-24T00:00:00.000Z"
  };
}

function makeAttempt(id, taskRunId, taskId, attemptNumber, state, commitSha, extra = {}) {
  return {
    id,
    taskRunId,
    taskId,
    specRevisionId: extra.specRevisionId ?? REV1_ID,
    attemptNumber,
    attemptKind: extra.attemptKind ?? "initial",
    state,
    idempotencyKey: `att-key-${id}`,
    humanFeedback: extra.humanFeedback ?? null,
    sourceReviewActionId: extra.sourceReviewActionId ?? null,
    errorSlice: null,
    beforeTaskRef: extra.beforeTaskRef ?? null,
    commitSha,
    startedAt: "2026-11-24T00:01:00.000Z",
    finishedAt: state === "Human Review" || state === "Completed" || state === "Failed" ? "2026-11-24T00:05:00.000Z" : null,
    createdAt: "2026-11-24T00:00:00.000Z",
    updatedAt: "2026-11-24T00:05:00.000Z"
  };
}

function classifySqlTier(sql) {
  const s = sql.replace(/\s+/g, " ").trim();
  if (/^SELECT .* FROM features\b.*FOR (UPDATE|SHARE)/i.test(s)) return CANONICAL_LOCK_TIERS.T2_FEATURES;
  if (/^SELECT .* FROM spec_revisions\b.*FOR (UPDATE|SHARE)/i.test(s)) return CANONICAL_LOCK_TIERS.T3_SPEC_REVISIONS;
  if (/^SELECT .* FROM spec_approvals\b.*FOR (UPDATE|SHARE)/i.test(s)) return CANONICAL_LOCK_TIERS.T4A_SPEC_APPROVALS;
  if (/^SELECT .* FROM spec_revision_source_baselines\b.*FOR (UPDATE|SHARE)/i.test(s)) {
    return CANONICAL_LOCK_TIERS.T4B_SPEC_REVISION_SOURCE_BASELINES;
  }
  if (/^SELECT .* FROM tasks\b.*FOR (UPDATE|SHARE)/i.test(s)) return CANONICAL_LOCK_TIERS.T5_TASKS;
  if (
    /^SELECT .* FROM (task_runs|task_attempts|review_actions)\b.*FOR (UPDATE|SHARE)/i.test(s) ||
    /^INSERT INTO (task_runs|task_attempts|review_actions)\b/i.test(s)
  ) {
    return CANONICAL_LOCK_TIERS.T6_TASK_EXECUTION_AND_REVIEWS;
  }
  if (/^SELECT .* FROM resource_leases\b.*FOR (UPDATE|SHARE)/i.test(s)) return CANONICAL_LOCK_TIERS.T7_RESOURCE_LEASES;
  if (/^INSERT INTO audit_events\b/i.test(s)) return CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS;
  return null;
}

function assertMonotonicTiers(sqlTrace, label) {
  const tiers = [];
  for (const sql of sqlTrace) {
    const tier = classifySqlTier(sql);
    if (tier !== null) {
      tiers.push({ tier, sql });
    }
  }
  assert.ok(tiers.length > 0, `${label}: expected classified tiers`);
  for (let i = 1; i < tiers.length; i += 1) {
    assert.ok(
      tiers[i].tier >= tiers[i - 1].tier,
      `${label}: lock-order inversion at step ${i}: tier ${tiers[i - 1].tier} (${tiers[i - 1].sql}) -> tier ${tiers[i].tier} (${tiers[i].sql})`
    );
  }
  return tiers.map((t) => t.tier);
}

/**
 * Transactional in-memory PostgreSQL double with true atomic rollback semantics
 * for Tier A unit/contract verification (NOT Tier B live PostgreSQL).
 */
function createP4T07MockEnv(options = {}) {
  const rev1 = makeRevisionFixture(REV1_ID, "rev-0001");
  const rev2 = makeRevisionFixture(REV2_ID, "rev-0002");

  let committed = {
    feature: {
      id: FEATURE_ID,
      projectId: PROJECT_ID,
      featureId: "market-stall",
      title: "Market Stall",
      reviewGateMode: options.reviewGateMode ?? "milestone_only",
      gitBranch: "feat/market-stall",
      status: "in_progress",
      activeSpecRevisionId: options.activeSpecRevisionId ?? REV1_ID,
      createdAt: "2026-11-24T00:00:00.000Z",
      updatedAt: "2026-11-24T00:00:00.000Z"
    },
    revisions: new Map([
      [REV1_ID, rev1],
      [REV2_ID, rev2]
    ]),
    approvals: [
      {
        id: "appr-rev1",
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        specRevision: "rev-0001",
        snapshotHash: rev1.snapshotHash,
        decision: "approved",
        actor: "human-owner",
        note: null,
        idempotencyKey: "spec:appr:rev1",
        decidedAt: "2026-11-24T00:00:00.000Z"
      },
      {
        id: "appr-rev2",
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV2_ID,
        specRevision: "rev-0002",
        snapshotHash: rev2.snapshotHash,
        decision: "approved",
        actor: "human-owner",
        note: null,
        idempotencyKey: "spec:appr:rev2",
        decidedAt: "2026-11-24T00:00:00.000Z"
      }
    ],
    baselines: options.baselines ?? [
      {
        id: "base-rev1",
        project_id: PROJECT_ID,
        feature_record_id: FEATURE_ID,
        spec_revision_id: REV1_ID,
        spec_revision: "rev-0001",
        snapshot_hash: rev1.snapshotHash,
        feature_branch: "feat/market-stall",
        baseline_commit_sha: options.baseCommitSha ?? "0".repeat(40),
        baseline_tree_sha: options.baseTreeSha ?? "1".repeat(40),
        verification_method: "verified_clean_base",
        remediation_summary: null,
        resolved_invalidation_ids_json: [],
        actor: "human-owner",
        idempotency_key: "base:rev1",
        verified_at: "2026-11-24T00:00:00.000Z"
      }
    ],
    tasks: new Map((options.tasks ?? []).map((t) => [t.id, structuredClone(t)])),
    dependencies: structuredClone(options.dependencies ?? []),
    runs: new Map((options.runs ?? []).map((r) => [r.id, structuredClone(r)])),
    attempts: new Map((options.attempts ?? []).map((a) => [a.id, structuredClone(a)])),
    reviewActions: structuredClone(options.reviewActions ?? []),
    leases: structuredClone(options.leases ?? []),
    auditEvents: structuredClone(options.auditEvents ?? [])
  };

  const sqlTrace = [];
  let activeStore = committed;

  const makeExecutor = (getStore) => ({
    async query(sql, params = []) {
      const store = getStore();
      const s = sql.replace(/\s+/g, " ").trim();
      sqlTrace.push(s);

      if (s.startsWith("SELECT f.id FROM features f")) {
        return { rowCount: 1, rows: [{ id: store.feature.id }] };
      }
      if (s.startsWith("SELECT id FROM spec_revisions WHERE id = $1")) {
        const found = store.revisions.get(params[0]);
        return { rowCount: found ? 1 : 0, rows: found ? [{ id: found.id }] : [] };
      }
      if (s.startsWith("SELECT id FROM spec_approvals WHERE spec_revision_id = $1")) {
        const rows = store.approvals.filter((a) => a.specRevisionId === params[0]).map((a) => ({ id: a.id }));
        return { rowCount: rows.length, rows };
      }
      if (s.includes("FROM spec_revision_source_baselines")) {
        const rows = store.baselines.filter((b) => b.spec_revision_id === params[0]);
        return { rowCount: rows.length, rows };
      }
      if (s.startsWith("SELECT id FROM tasks WHERE spec_revision_id = $1 ORDER BY id ASC FOR UPDATE")) {
        const rows = [...store.tasks.values()]
          .filter((t) => t.specRevisionId === params[0])
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .map((t) => ({ id: t.id }));
        return { rowCount: rows.length, rows };
      }
      if (s.startsWith("SELECT id FROM tasks WHERE id = $1 FOR UPDATE")) {
        const t = store.tasks.get(params[0]);
        return { rowCount: t ? 1 : 0, rows: t ? [{ id: t.id }] : [] };
      }
      if (s.startsWith("SELECT id FROM task_runs WHERE task_id")) {
        const ids = Array.isArray(params[0]) ? params[0] : [params[0]];
        const rows = [...store.runs.values()]
          .filter((r) => ids.includes(r.taskId))
          .map((r) => ({ id: r.id }));
        return { rowCount: rows.length, rows };
      }
      if (s.startsWith("SELECT id FROM task_attempts WHERE task_id = $1 ORDER BY id ASC FOR UPDATE") ||
          s.startsWith("SELECT id FROM task_attempts WHERE task_id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE")) {
        const ids = Array.isArray(params[0]) ? params[0] : [params[0]];
        const rows = [...store.attempts.values()]
          .filter((a) => ids.includes(a.taskId))
          .map((a) => ({ id: a.id }));
        return { rowCount: rows.length, rows };
      }
      if (s.startsWith("SELECT id FROM task_attempts WHERE id = $1 AND task_id = $2")) {
        const a = store.attempts.get(params[0]);
        const ok = a !== undefined && a.taskId === params[1] && a.specRevisionId === params[2];
        return { rowCount: ok ? 1 : 0, rows: ok ? [{ id: a.id }] : [] };
      }
      if (s.startsWith("SELECT id FROM task_attempts WHERE idempotency_key = $1 AND source_review_action_id = $2")) {
        const found = [...store.attempts.values()].find(
          (a) => a.idempotencyKey === params[0] && a.sourceReviewActionId === params[1]
        );
        return { rowCount: found ? 1 : 0, rows: found ? [{ id: found.id }] : [] };
      }
      if (s.includes("FROM review_actions WHERE idempotency_key = $1")) {
        const found = store.reviewActions.find((r) => r.idempotencyKey === params[0]);
        if (!found) return { rowCount: 0, rows: [] };
        return {
          rowCount: 1,
          rows: [
            {
              id: found.id,
              project_id: found.projectId,
              feature_record_id: found.featureRecordId,
              spec_revision_id: found.specRevisionId,
              spec_revision: found.specRevision,
              task_id: found.taskId,
              attempt_id: found.attemptId,
              actor: found.actor,
              decision: found.decision,
              human_feedback: found.humanFeedback,
              idempotency_key: found.idempotencyKey,
              created_at: found.createdAt
            }
          ]
        };
      }
      if (s.startsWith("INSERT INTO review_actions")) {
        const isReworkLiteral = s.includes("'rework'");
        const row = isReworkLiteral
          ? {
              id: params[0],
              projectId: params[1],
              featureRecordId: params[2],
              specRevisionId: params[3],
              specRevision: params[4],
              taskId: params[5],
              attemptId: params[6],
              actor: params[7],
              decision: "rework",
              humanFeedback: params[8],
              idempotencyKey: params[9],
              createdAt: "2026-11-24T01:00:00.000Z"
            }
          : {
              id: params[0],
              projectId: params[1],
              featureRecordId: params[2],
              specRevisionId: params[3],
              specRevision: params[4],
              taskId: params[5],
              attemptId: params[6],
              actor: params[7],
              decision: params[8],
              humanFeedback: params[9],
              idempotencyKey: params[10],
              createdAt: "2026-11-24T01:00:00.000Z"
            };
        store.reviewActions.push(row);
        return {
          rowCount: 1,
          rows: [
            {
              id: row.id,
              project_id: row.projectId,
              feature_record_id: row.featureRecordId,
              spec_revision_id: row.specRevisionId,
              spec_revision: row.specRevision,
              task_id: row.taskId,
              attempt_id: row.attemptId,
              actor: row.actor,
              decision: row.decision,
              human_feedback: row.humanFeedback,
              idempotency_key: row.idempotencyKey,
              created_at: row.createdAt
            }
          ]
        };
      }
      if (s.startsWith("SELECT COALESCE(MAX(attempt_number), 0) + 1 AS next_num FROM task_attempts")) {
        const existing = [...store.attempts.values()].filter((a) => a.taskId === params[0]);
        const maxNum = existing.reduce((m, a) => Math.max(m, a.attemptNumber), 0);
        return { rowCount: 1, rows: [{ next_num: maxNum + 1 }] };
      }
      if (s.startsWith("INSERT INTO task_attempts")) {
        const att = {
          id: params[0],
          taskRunId: params[1],
          taskId: params[2],
          specRevisionId: params[3],
          attemptNumber: params[4],
          attemptKind: "rework",
          state: params[5],
          idempotencyKey: params[6],
          humanFeedback: params[7],
          sourceReviewActionId: params[8],
          errorSlice: null,
          beforeTaskRef: params[9],
          commitSha: null,
          startedAt: null,
          finishedAt: null,
          createdAt: "2026-11-24T01:00:00.000Z",
          updatedAt: "2026-11-24T01:00:00.000Z"
        };
        store.attempts.set(att.id, att);
        return {
          rowCount: 1,
          rows: [
            {
              id: att.id,
              task_run_id: att.taskRunId,
              task_id: att.taskId,
              spec_revision_id: att.specRevisionId,
              attempt_number: att.attemptNumber,
              attempt_kind: att.attemptKind,
              state: att.state,
              idempotency_key: att.idempotencyKey,
              human_feedback: att.humanFeedback,
              source_review_action_id: att.sourceReviewActionId,
              error_slice: att.errorSlice,
              before_task_ref: att.beforeTaskRef,
              commit_sha: att.commitSha,
              started_at: att.startedAt,
              finished_at: att.finishedAt,
              created_at: att.createdAt,
              updated_at: att.updatedAt
            }
          ]
        };
      }
      if (s.startsWith("UPDATE tasks SET current_state = 'Blocked'")) {
        const t = store.tasks.get(params[0]);
        if (t) t.currentState = "Blocked";
        return { rowCount: t ? 1 : 0, rows: [] };
      }
      if (s.startsWith("UPDATE tasks SET current_state = $1, static_check_status = NULL")) {
        const t = store.tasks.get(params[1]);
        if (t) {
          t.currentState = params[0];
          t.staticCheckStatus = null;
        }
        return { rowCount: t ? 1 : 0, rows: [] };
      }
      if (s.startsWith("UPDATE tasks SET current_state = $1")) {
        const t = store.tasks.get(params[4]);
        if (t) t.currentState = params[0];
        return { rowCount: t ? 1 : 0, rows: [] };
      }
      if (s.startsWith("UPDATE task_runs SET status = 'blocked'")) {
        for (const r of store.runs.values()) {
          if (r.taskId === params[0] && r.status !== "completed" && r.status !== "blocked") {
            r.status = "blocked";
          }
        }
        return { rowCount: 1, rows: [] };
      }
      if (s.startsWith("UPDATE task_runs SET status = $1")) {
        return { rowCount: 1, rows: [] };
      }
      if (s.startsWith("UPDATE task_attempts SET state = 'Blocked'")) {
        const a = store.attempts.get(params[0]);
        if (a && a.taskId === params[1]) a.state = "Blocked";
        return { rowCount: a ? 1 : 0, rows: [] };
      }
      if (s.startsWith("UPDATE task_attempts SET state = $1")) {
        const a = store.attempts.get(params[6]);
        if (a && a.taskId === params[7]) a.state = params[0];
        return { rowCount: a ? 1 : 0, rows: [] };
      }
      if (s.startsWith("SELECT id, resource_type, slot_id, status, task_id FROM resource_leases")) {
        const taskIds = Array.isArray(params[1]) ? params[1] : [params[1]];
        const branchKey = params[2];
        const matching = store.leases
          .filter(
            (l) =>
              l.project_id === params[0] &&
              (l.status === "active" || l.status === "recovery_blocked") &&
              ((l.task_id !== null && taskIds.includes(l.task_id)) ||
                (l.resource_type === "feature_branch" && l.resource_key === branchKey))
          )
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return { rowCount: matching.length, rows: matching };
      }
      if (s.startsWith("SELECT payload_json FROM audit_events WHERE review_action_id = $1")) {
        const found = store.auditEvents.find(
          (e) => e.reviewActionId === params[0] && e.eventType === "review.rework_attempt_created"
        );
        return {
          rowCount: found ? 1 : 0,
          rows: found ? [{ payload_json: found.payload }] : []
        };
      }
      if (s.includes("FROM audit_events") && s.startsWith("SELECT")) {
        const rows = store.auditEvents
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
        return { rowCount: rows.length, rows };
      }
      if (s.startsWith("INSERT INTO audit_events")) {
        const isReworkLiteral = s.includes("'review.rework_attempt_created'");
        const evt = isReworkLiteral
          ? {
              id: params[0],
              projectId: params[1],
              featureRecordId: params[2],
              specRevisionId: params[3],
              taskId: params[4],
              attemptId: params[5],
              reviewActionId: params[6],
              eventType: "review.rework_attempt_created",
              actor: params[7],
              payload: typeof params[8] === "string" ? JSON.parse(params[8]) : params[8],
              createdAt: "2026-11-24T01:00:00.000Z"
            }
          : {
              id: params[0],
              projectId: params[1],
              featureRecordId: params[2],
              specRevisionId: params[3],
              taskId: params[4],
              attemptId: params[5],
              reviewActionId: params[6],
              eventType: params[7],
              actor: params[8],
              payload: typeof params[9] === "string" ? JSON.parse(params[9]) : params[9],
              createdAt: "2026-11-24T01:00:00.000Z"
            };
        store.auditEvents.push(evt);
        return {
          rowCount: 1,
          rows: [
            {
              id: evt.id,
              project_id: evt.projectId,
              feature_record_id: evt.featureRecordId,
              spec_revision_id: evt.specRevisionId,
              task_id: evt.taskId,
              attempt_id: evt.attemptId,
              review_action_id: evt.reviewActionId,
              event_type: evt.eventType,
              actor: evt.actor,
              payload_json: evt.payload,
              created_at: evt.createdAt
            }
          ]
        };
      }

      return { rowCount: 0, rows: [] };
    }
  });

  const rootExecutor = makeExecutor(() => activeStore);
  const db = {
    query: rootExecutor.query,
    async withReadOnlySnapshotTransaction(fn) {
      return await fn(rootExecutor);
    },
    async withTransaction(fn) {
      const staged = {
        feature: structuredClone(committed.feature),
        revisions: new Map(structuredClone([...committed.revisions.entries()])),
        approvals: structuredClone(committed.approvals),
        baselines: structuredClone(committed.baselines),
        tasks: new Map(structuredClone([...committed.tasks.entries()])),
        dependencies: structuredClone(committed.dependencies),
        runs: new Map(structuredClone([...committed.runs.entries()])),
        attempts: new Map(structuredClone([...committed.attempts.entries()])),
        reviewActions: structuredClone(committed.reviewActions),
        leases: structuredClone(committed.leases),
        auditEvents: structuredClone(committed.auditEvents)
      };
      const prev = activeStore;
      activeStore = staged;
      try {
        const txExec = makeExecutor(() => staged);
        const result = await fn(txExec);
        committed = staged;
        return result;
      } finally {
        activeStore = committed;
        void prev;
      }
    },
    async close() {}
  };

  const taskRepo = new TaskPersistenceRepository(db);
  taskRepo.getTaskById = async (id) => {
    const t = activeStore.tasks.get(id);
    return t ? structuredClone(t) : undefined;
  };
  taskRepo.listTasksBySpecRevision = async (specRevisionId) =>
    [...activeStore.tasks.values()]
      .filter((t) => t.specRevisionId === specRevisionId)
      .map((t) => structuredClone(t));
  taskRepo.listDependenciesBySpecRevision = async (specRevisionId) =>
    activeStore.dependencies
      .filter((d) => d.specRevisionId === specRevisionId)
      .map((d) => structuredClone(d));
  taskRepo.getAttemptById = async (id) => {
    const a = activeStore.attempts.get(id);
    return a ? structuredClone(a) : undefined;
  };
  taskRepo.listAttemptsByTask = async (taskId) =>
    [...activeStore.attempts.values()]
      .filter((a) => a.taskId === taskId)
      .sort((a, b) => a.attemptNumber - b.attemptNumber)
      .map((a) => structuredClone(a));
  taskRepo.getLatestAttemptForTask = async (taskId) => {
    const list = [...activeStore.attempts.values()]
      .filter((a) => a.taskId === taskId)
      .sort((a, b) => b.attemptNumber - a.attemptNumber);
    return list[0] ? structuredClone(list[0]) : undefined;
  };
  taskRepo.getReviewActionById = async (id) => {
    const r = activeStore.reviewActions.find((x) => x.id === id);
    return r ? structuredClone(r) : undefined;
  };

  const sourceBaselines = new SourceBaselineRepository(db);

  const repos = {
    projects: {
      async getFeatureById(id) {
        return id === activeStore.feature.id ? structuredClone(activeStore.feature) : undefined;
      }
    },
    specRevisions: {
      async getSpecRevisionById(id) {
        const r = activeStore.revisions.get(id);
        return r ? structuredClone(r) : undefined;
      },
      async listSpecDecisionsByRevision(specRevisionId) {
        return activeStore.approvals
          .filter((a) => a.specRevisionId === specRevisionId)
          .map((a) => structuredClone(a));
      }
    },
    sourceBaselines,
    tasks: taskRepo,
    telemetryLeases: {
      async appendAuditEvent(evt, tx) {
        const id = evt.id ?? randomUUID();
        const exec = tx ?? rootExecutor;
        await exec.query(
          `
          INSERT INTO audit_events (
            id, project_id, feature_record_id, spec_revision_id,
            task_id, attempt_id, review_action_id, event_type, actor, payload_json
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
          `,
          [
            id,
            evt.projectId,
            evt.featureRecordId ?? null,
            evt.specRevisionId ?? null,
            evt.taskId ?? null,
            evt.attemptId ?? null,
            evt.reviewActionId ?? null,
            evt.eventType,
            evt.actor,
            JSON.stringify(evt.payload ?? {})
          ]
        );
        return {
          id,
          projectId: evt.projectId,
          featureRecordId: evt.featureRecordId ?? null,
          specRevisionId: evt.specRevisionId ?? null,
          taskId: evt.taskId ?? null,
          attemptId: evt.attemptId ?? null,
          reviewActionId: evt.reviewActionId ?? null,
          eventType: evt.eventType,
          actor: evt.actor,
          payload: evt.payload ?? {},
          createdAt: "2026-11-24T01:00:00.000Z"
        };
      }
    }
  };

  const engine = new WorkflowEngine(db, repos);

  return {
    rev1,
    rev2,
    engine,
    sqlTrace,
    getState: () => committed,
    seedQuarantine(reason = "Compromised baseline detected") {
      committed.auditEvents.push({
        id: randomUUID(),
        projectId: PROJECT_ID,
        featureRecordId: FEATURE_ID,
        specRevisionId: REV1_ID,
        taskId: null,
        attemptId: null,
        reviewActionId: null,
        eventType: "spec_revision.source_baseline_invalidated",
        actor: "human-owner",
        payload: {
          baseline_id: "base-rev1",
          spec_revision_id: REV1_ID,
          reason,
          idempotency_key: "quarantine:rev1",
          quarantined_at: "2026-11-24T00:30:00.000Z"
        },
        createdAt: "2026-11-24T00:30:00.000Z"
      });
    }
  };
}

// =============================================================================
// TEST 1: Dry-run Preview, Canonical Fingerprint Stability, Unconfirmed / Wrong / Stale Refusal
// =============================================================================
test("P4-T07 #1-#5: Stage 1 dry-run detects DAG + DAG-independent Git descendants with zero mutations, stable canonical fingerprint, and fails closed on missing/wrong/stale fingerprint", async () => {
  const repo = createDisposableGitRepo();
  try {
    const headBefore = runGit(repo.dir, ["rev-parse", "HEAD"]);
    const env = createP4T07MockEnv({
      baseCommitSha: repo.c0,
      baseTreeSha: repo.c0Tree,
      tasks: [
        makeTask(T01_ID, "T01", "Human Review", repo.c1),
        makeTask(T02_ID, "T02", "Human Review", repo.c2), // DAG-independent, Git descendant of C1!
        makeTask(T03_ID, "T03", "Human Review", repo.c3Dag), // Logical DAG descendant of T01 AND Git descendant!
        makeTask(T04_ID, "T04", "Human Review", repo.cPreT04), // Independent & committed BEFORE C1 (unaffected!)
        makeTask(T05_ID, "T05", "Created", null) // Untouched Created task (unaffected!)
      ],
      dependencies: [
        { specRevisionId: REV1_ID, taskId: T03_ID, dependsOnTaskId: T01_ID, createdAt: "2026-11-24T00:00:00.000Z" },
        { specRevisionId: REV1_ID, taskId: T05_ID, dependsOnTaskId: T01_ID, createdAt: "2026-11-24T00:00:00.000Z" }
      ],
      runs: [
        { id: RUN1_ID, taskId: T01_ID, status: "human_review" },
        { id: RUN2_ID, taskId: T02_ID, status: "human_review" },
        { id: RUN3_ID, taskId: T03_ID, status: "human_review" },
        { id: RUN4_ID, taskId: T04_ID, status: "human_review" }
      ],
      attempts: [
        makeAttempt(ATT1_ID, RUN1_ID, T01_ID, 1, "Human Review", repo.c1, { beforeTaskRef: repo.cPreT04 }),
        makeAttempt(ATT2_ID, RUN2_ID, T02_ID, 1, "Human Review", repo.c2, { beforeTaskRef: repo.c1 }),
        makeAttempt(ATT3_ID, RUN3_ID, T03_ID, 1, "Human Review", repo.c3Dag, { beforeTaskRef: repo.c2 }),
        makeAttempt(ATT4_ID, RUN4_ID, T04_ID, 1, "Human Review", repo.cPreT04, { beforeTaskRef: repo.c0 })
      ]
    });

    // Stage 1: Dry-run impact preview (strictly read-only!)
    const preview = await env.engine.previewCascadeReworkImpact({
      taskId: T01_ID,
      reviewedAttemptId: ATT1_ID,
      expectedSpecRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: env.rev1.snapshotHash,
      gitInspector: repo.gitInspector
    });

    assert.equal(preview.targetTaskId, T01_ID);
    assert.equal(preview.rejectedCommitSha, repo.c1);
    assert.equal(preview.requiresCascadeConfirmation, true);
    assert.equal(preview.canExecuteOptionACascade, true);
    assert.deepEqual(preview.contaminatedTaskIds, [T02_ID, T03_ID]);
    assert.deepEqual(preview.unaffectedTaskIds, [T04_ID, T05_ID]);
    assert.match(preview.impactFingerprint, /^[0-9a-f]{64}$/);

    const t02Impact = preview.contaminatedTasks.find((t) => t.taskId === T02_ID);
    const t03Impact = preview.contaminatedTasks.find((t) => t.taskId === T03_ID);
    assert.deepEqual(t02Impact.reasons, ["git_commit_ancestry"]);
    assert.deepEqual(t03Impact.reasons, ["logical_dag_dependency", "git_commit_ancestry"]);

    // Verify ZERO mutations during preview
    assert.equal(env.getState().reviewActions.length, 0);
    assert.equal(env.getState().auditEvents.length, 0);
    assert.equal(env.getState().tasks.get(T01_ID).currentState, "Human Review");
    assert.equal(env.getState().tasks.get(T02_ID).currentState, "Human Review");
    assert.equal(runGit(repo.dir, ["rev-parse", "HEAD"]), headBefore);

    // Canonical fingerprint stability under reversed contaminatedTasks / reasons ordering
    const fpReordered = computeCascadeImpactFingerprint({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      specRevision: "rev-0001",
      snapshotHash: env.rev1.snapshotHash,
      targetTaskId: T01_ID,
      reviewedAttemptId: ATT1_ID,
      rejectedCommitSha: repo.c1,
      contaminatedTasks: [...preview.contaminatedTasks].reverse().map((entry) => ({
        ...entry,
        reasons: [...entry.reasons].reverse(),
        contaminatedAttemptIds: [...entry.contaminatedAttemptIds].reverse()
      }))
    });
    assert.equal(fpReordered, preview.impactFingerprint);

    // Unconfirmed rejection MUST fail closed with WF_CASCADE_CONFIRMATION_REQUIRED & zero Tier 6 writes!
    await assert.rejects(
      () =>
        env.engine.rejectTaskForRework({
          taskId: T01_ID,
          reviewedAttemptId: ATT1_ID,
          expectedSpecRevisionId: REV1_ID,
          expectedSpecRevision: "rev-0001",
          expectedSnapshotHash: env.rev1.snapshotHash,
          actor: "human-owner",
          humanFeedback: "Price must be positive.",
          reviewIdempotencyKey: "rev-rework-unconfirmed",
          attemptIdempotencyKey: "att-rework-unconfirmed",
          gitInspector: repo.gitInspector
        }),
      (err) =>
        err instanceof WorkflowError &&
        err.code === "WF_CASCADE_CONFIRMATION_REQUIRED" &&
        err.details.impactFingerprint === preview.impactFingerprint &&
        Array.isArray(err.details.contaminatedTaskIds) &&
        err.details.contaminatedTaskIds.length === 2
    );
    assert.equal(env.getState().reviewActions.length, 0);
    assert.equal(env.getState().attempts.size, 4);

    // Wrong fingerprint MUST fail closed with WF_CASCADE_FINGERPRINT_MISMATCH before any Tier 6 writes!
    await assert.rejects(
      () =>
        env.engine.rejectTaskForRework({
          taskId: T01_ID,
          reviewedAttemptId: ATT1_ID,
          expectedSpecRevisionId: REV1_ID,
          expectedSpecRevision: "rev-0001",
          expectedSnapshotHash: env.rev1.snapshotHash,
          actor: "human-owner",
          humanFeedback: "Price must be positive.",
          reviewIdempotencyKey: "rev-rework-wrong-fp",
          attemptIdempotencyKey: "att-rework-wrong-fp",
          confirmedImpactFingerprint: "f".repeat(64),
          gitInspector: repo.gitInspector
        }),
      (err) =>
        err instanceof WorkflowError &&
        err.code === "WF_CASCADE_FINGERPRINT_MISMATCH" &&
        err.details.actualImpactFingerprint === preview.impactFingerprint
    );
    assert.equal(env.getState().reviewActions.length, 0);

    // Stale fingerprint after concurrent state drift (T02 transitions to Failed before confirmation) -> MUST FAIL CLOSED!
    env.getState().tasks.get(T02_ID).currentState = "Failed";
    await assert.rejects(
      () =>
        env.engine.rejectTaskForRework({
          taskId: T01_ID,
          reviewedAttemptId: ATT1_ID,
          expectedSpecRevisionId: REV1_ID,
          expectedSpecRevision: "rev-0001",
          expectedSnapshotHash: env.rev1.snapshotHash,
          actor: "human-owner",
          humanFeedback: "Price must be positive.",
          reviewIdempotencyKey: "rev-rework-stale-fp",
          attemptIdempotencyKey: "att-rework-stale-fp",
          confirmedImpactFingerprint: preview.impactFingerprint,
          gitInspector: repo.gitInspector
        }),
      (err) =>
        err instanceof WorkflowError &&
        err.code === "WF_CASCADE_FINGERPRINT_MISMATCH" &&
        err.details.expectedImpactFingerprint === preview.impactFingerprint &&
        err.details.actualImpactFingerprint !== preview.impactFingerprint
    );
    assert.equal(env.getState().reviewActions.length, 0);
  } finally {
    repo.cleanup();
  }
});

// =============================================================================
// TEST 2: Authorized Option A Execution, Strictly 1 Review Action, Zero Fabricated Rows,
//         Unaffected Preservation, Exact Replay & Conflicting Replay
// =============================================================================
test("P4-T07 #6-#16: Confirmed Option A cascade creates strictly 1 human review action for U, zero fabricated descendant actions, blocks T02 & T03, preserves T04 & immutable attempts, and enforces exact/conflicting replay", async () => {
  const repo = createDisposableGitRepo();
  try {
    const headBefore = runGit(repo.dir, ["rev-parse", "HEAD"]);
    const env = createP4T07MockEnv({
      baseCommitSha: repo.c0,
      baseTreeSha: repo.c0Tree,
      tasks: [
        makeTask(T01_ID, "T01", "Human Review", repo.c1),
        makeTask(T02_ID, "T02", "Human Review", repo.c2),
        makeTask(T03_ID, "T03", "Failed", repo.c3Dag, { staticCheckStatus: "fail" }),
        makeTask(T04_ID, "T04", "Human Review", repo.cPreT04)
      ],
      dependencies: [
        { specRevisionId: REV1_ID, taskId: T03_ID, dependsOnTaskId: T01_ID, createdAt: "2026-11-24T00:00:00.000Z" }
      ],
      runs: [
        { id: RUN1_ID, taskId: T01_ID, status: "human_review" },
        { id: RUN2_ID, taskId: T02_ID, status: "human_review" },
        { id: RUN3_ID, taskId: T03_ID, status: "failed" },
        { id: RUN4_ID, taskId: T04_ID, status: "human_review" }
      ],
      attempts: [
        makeAttempt(ATT1_ID, RUN1_ID, T01_ID, 1, "Human Review", repo.c1),
        makeAttempt(ATT2_ID, RUN2_ID, T02_ID, 1, "Human Review", repo.c2),
        makeAttempt(ATT3_ID, RUN3_ID, T03_ID, 1, "Failed", repo.c3Dag),
        makeAttempt(ATT4_ID, RUN4_ID, T04_ID, 1, "Human Review", repo.cPreT04)
      ]
    });

    const preview = await env.engine.previewCascadeReworkImpact({
      taskId: T01_ID,
      reviewedAttemptId: ATT1_ID,
      expectedSpecRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: env.rev1.snapshotHash,
      gitInspector: repo.gitInspector
    });

    env.sqlTrace.length = 0;
    const res = await env.engine.rejectTaskForRework({
      taskId: T01_ID,
      reviewedAttemptId: ATT1_ID,
      expectedSpecRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: env.rev1.snapshotHash,
      actor: "human-owner",
      humanFeedback: "Clamp price to >= 1.",
      reviewIdempotencyKey: "rev:cascade:1",
      attemptIdempotencyKey: "att:cascade:1",
      confirmedImpactFingerprint: preview.impactFingerprint,
      gitInspector: repo.gitInspector
    });

    assert.equal(res.idempotentReplay, false);
    assert.equal(res.cascadeApplied, true);
    assert.equal(res.impactFingerprint, preview.impactFingerprint);
    assert.equal(res.task.currentState, "Ready");
    assert.equal(res.reworkAttempt.attemptKind, "rework");
    assert.equal(res.reworkAttempt.attemptNumber, 2);
    assert.equal(res.reworkAttempt.sourceReviewActionId, res.reviewAction.id);

    // Strictly ONE human review_actions row (for T01 ONLY — ZERO fabricated rows for T02/T03!)
    const state = env.getState();
    assert.equal(state.reviewActions.length, 1);
    assert.equal(state.reviewActions[0].taskId, T01_ID);
    assert.equal(state.reviewActions[0].decision, "rework");

    // T02 & T03 transitioned to terminal Blocked; T04 unaffected; historical attempts & commits preserved!
    assert.equal(state.tasks.get(T02_ID).currentState, "Blocked");
    assert.equal(state.tasks.get(T03_ID).currentState, "Blocked");
    assert.equal(state.tasks.get(T04_ID).currentState, "Human Review");
    assert.equal(state.attempts.get(ATT1_ID).commitSha, repo.c1);
    assert.equal(state.attempts.get(ATT2_ID).commitSha, repo.c2);
    assert.equal(state.attempts.get(ATT3_ID).commitSha, repo.c3Dag);
    assert.equal(state.attempts.get(ATT4_ID).commitSha, repo.cPreT04);

    // Two `task.invalidated_by_upstream_rework` audit events recorded (T02 and T03)
    const invEvents = state.auditEvents.filter((e) => e.eventType === "task.invalidated_by_upstream_rework");
    assert.equal(invEvents.length, 2);
    assert.deepEqual(
      invEvents.map((e) => e.taskId),
      [T02_ID, T03_ID]
    );
    assert.equal(res.invalidatedTasks.length, 2);

    // Strict canonical lock ordering T2 -> T3 -> T4a -> T4b -> T5 -> T6 -> T7 -> T9!
    const tiers = assertMonotonicTiers(env.sqlTrace, "rejectTaskForRework Option A cascade");
    assert.ok(tiers.includes(CANONICAL_LOCK_TIERS.T4B_SPEC_REVISION_SOURCE_BASELINES));
    assert.ok(tiers.includes(CANONICAL_LOCK_TIERS.T5_TASKS));
    assert.ok(tiers.includes(CANONICAL_LOCK_TIERS.T6_TASK_EXECUTION_AND_REVIEWS));
    assert.ok(tiers.includes(CANONICAL_LOCK_TIERS.T7_RESOURCE_LEASES));
    assert.equal(tiers[tiers.length - 1], CANONICAL_LOCK_TIERS.T9_AUDIT_EVENTS);

    // Git history MUST NOT be rewritten!
    assert.equal(runGit(repo.dir, ["rev-parse", "HEAD"]), headBefore);

    // No Blocked -> Ready transition exists in state machine!
    assert.deepEqual(ALLOWED_TASK_TRANSITIONS.Blocked, []);
    assert.deepEqual(ALLOWED_TASK_TRANSITIONS.Completed, []);

    // Exact idempotent replay -> idempotentReplay: true, ZERO extra writes!
    const auditCountBeforeReplay = state.auditEvents.length;
    const replay = await env.engine.rejectTaskForRework({
      taskId: T01_ID,
      reviewedAttemptId: ATT1_ID,
      expectedSpecRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: env.rev1.snapshotHash,
      actor: "human-owner",
      humanFeedback: "Clamp price to >= 1.",
      reviewIdempotencyKey: "rev:cascade:1",
      attemptIdempotencyKey: "att:cascade:1",
      confirmedImpactFingerprint: preview.impactFingerprint,
      gitInspector: repo.gitInspector
    });
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.reviewAction.id, res.reviewAction.id);
    assert.equal(replay.reworkAttempt.id, res.reworkAttempt.id);
    assert.equal(state.reviewActions.length, 1);
    assert.equal(state.auditEvents.length, auditCountBeforeReplay);

    // Conflicting replay on same idempotencyKey (changed feedback OR changed fingerprint) -> WF_REVIEW_CONFLICTING_DECISION!
    await assert.rejects(
      () =>
        env.engine.rejectTaskForRework({
          taskId: T01_ID,
          reviewedAttemptId: ATT1_ID,
          expectedSpecRevisionId: REV1_ID,
          expectedSpecRevision: "rev-0001",
          expectedSnapshotHash: env.rev1.snapshotHash,
          actor: "human-owner",
          humanFeedback: "DIFFERENT FEEDBACK",
          reviewIdempotencyKey: "rev:cascade:1",
          attemptIdempotencyKey: "att:cascade:1",
          confirmedImpactFingerprint: preview.impactFingerprint,
          gitInspector: repo.gitInspector
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_REVIEW_CONFLICTING_DECISION"
    );

    await assert.rejects(
      () =>
        env.engine.rejectTaskForRework({
          taskId: T01_ID,
          reviewedAttemptId: ATT1_ID,
          expectedSpecRevisionId: REV1_ID,
          expectedSpecRevision: "rev-0001",
          expectedSnapshotHash: env.rev1.snapshotHash,
          actor: "human-owner",
          humanFeedback: "Clamp price to >= 1.",
          reviewIdempotencyKey: "rev:cascade:1",
          attemptIdempotencyKey: "att:cascade:1",
          confirmedImpactFingerprint: "e".repeat(64),
          gitInspector: repo.gitInspector
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_REVIEW_CONFLICTING_DECISION"
    );
  } finally {
    repo.cleanup();
  }
});

// =============================================================================
// TEST 3: Late Tier 7 Active & recovery_blocked Lease Conflict Atomically Rolls Back ALL Tier 6 Writes
// =============================================================================
test("P4-T07 #17-#19: Late Tier 7 active or recovery_blocked lease conflict on descendant or feature_branch atomically rolls back ALL Tier 6 review/attempt/Blocked writes and preserves leases", async () => {
  const repo = createDisposableGitRepo();
  try {
    for (const leaseCase of [
      {
        label: "active lease on contaminated descendant T02",
        lease: {
          id: "77777777-7777-4777-8777-777777777701",
          project_id: PROJECT_ID,
          resource_type: "unity_editor",
          resource_key: `${PROJECT_ID}:slot-1`,
          slot_id: "slot-1",
          status: "active",
          task_id: T02_ID
        }
      },
      {
        label: "recovery_blocked feature_branch lease",
        lease: {
          id: "77777777-7777-4777-8777-777777777702",
          project_id: PROJECT_ID,
          resource_type: "feature_branch",
          resource_key: `${PROJECT_ID}:${FEATURE_ID}`,
          slot_id: "feat/market-stall",
          status: "recovery_blocked",
          task_id: null
        }
      }
    ]) {
      const env = createP4T07MockEnv({
        baseCommitSha: repo.c0,
        baseTreeSha: repo.c0Tree,
        tasks: [
          makeTask(T01_ID, "T01", "Human Review", repo.c1),
          makeTask(T02_ID, "T02", "Human Review", repo.c2)
        ],
        runs: [
          { id: RUN1_ID, taskId: T01_ID, status: "human_review" },
          { id: RUN2_ID, taskId: T02_ID, status: "human_review" }
        ],
        attempts: [
          makeAttempt(ATT1_ID, RUN1_ID, T01_ID, 1, "Human Review", repo.c1),
          makeAttempt(ATT2_ID, RUN2_ID, T02_ID, 1, "Human Review", repo.c2)
        ],
        leases: [leaseCase.lease]
      });

      const preview = await env.engine.previewCascadeReworkImpact({
        taskId: T01_ID,
        reviewedAttemptId: ATT1_ID,
        expectedSpecRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: env.rev1.snapshotHash,
        gitInspector: repo.gitInspector
      });

      env.sqlTrace.length = 0;
      await assert.rejects(
        () =>
          env.engine.rejectTaskForRework({
            taskId: T01_ID,
            reviewedAttemptId: ATT1_ID,
            expectedSpecRevisionId: REV1_ID,
            expectedSpecRevision: "rev-0001",
            expectedSnapshotHash: env.rev1.snapshotHash,
            actor: "human-owner",
            humanFeedback: "Must roll back cleanly on Tier 7 conflict.",
            reviewIdempotencyKey: `rev:t7:${leaseCase.lease.id}`,
            attemptIdempotencyKey: `att:t7:${leaseCase.lease.id}`,
            confirmedImpactFingerprint: preview.impactFingerprint,
            gitInspector: repo.gitInspector
          }),
        (err) =>
          err instanceof WorkflowError &&
          err.code === "WF_ACTIVE_LEASE_CONFLICT" &&
          err.details.blockingLeaseIds?.includes(leaseCase.lease.id)
      );

      // Verify Tier 6 writes ran BEFORE Tier 7 check AND rolled back completely!
      const idxReview = env.sqlTrace.findIndex((s) => s.startsWith("INSERT INTO review_actions"));
      const idxAttempt = env.sqlTrace.findIndex((s) => s.startsWith("INSERT INTO task_attempts"));
      const idxBlock = env.sqlTrace.findIndex((s) => s.startsWith("UPDATE tasks SET current_state = 'Blocked'"));
      const idxLease = env.sqlTrace.findIndex((s) => s.includes("FROM resource_leases"));
      assert.ok(idxReview >= 0 && idxAttempt > idxReview && idxBlock > idxAttempt && idxLease > idxBlock, leaseCase.label);
      assertMonotonicTiers(env.sqlTrace, `Tier 7 rollback (${leaseCase.label})`);

      const state = env.getState();
      assert.equal(state.reviewActions.length, 0, `${leaseCase.label}: zero review_actions committed`);
      assert.equal(state.attempts.size, 2, `${leaseCase.label}: zero rework attempts committed`);
      assert.equal(state.tasks.get(T01_ID).currentState, "Human Review");
      assert.equal(state.tasks.get(T02_ID).currentState, "Human Review");
      assert.equal(state.auditEvents.length, 0);
      assert.equal(state.leases.length, 1);
      assert.equal(state.leases[0].status, leaseCase.lease.status, `${leaseCase.label}: lease preserved unchanged`);
    }
  } finally {
    repo.cleanup();
  }
});

// =============================================================================
// TEST 4: Fail-Closed States (Running/Static Check/Completed), Quarantine Blocking Approval/Rework,
//         Superseded Revision, Non-Human Actor, and Approval/Block Replay
// =============================================================================
test("P4-T07 #20-#22 & Scenario #36: Quarantined baseline blocks approval & rework, superseded revision fails closed, Running/Completed contaminated tasks fail closed, and approve/block enforce exact/conflicting replay", async () => {
  const repo = createDisposableGitRepo();
  try {
    // (a) Contaminated task in Running / Completed -> fails closed BEFORE any Tier 6 writes!
    for (const badState of ["Running", "Static Check", "Completed"]) {
      const envBad = createP4T07MockEnv({
        baseCommitSha: repo.c0,
        baseTreeSha: repo.c0Tree,
        tasks: [
          makeTask(T01_ID, "T01", "Human Review", repo.c1),
          makeTask(T02_ID, "T02", badState, repo.c2)
        ],
        runs: [
          { id: RUN1_ID, taskId: T01_ID, status: "human_review" },
          { id: RUN2_ID, taskId: T02_ID, status: badState === "Completed" ? "completed" : "running" }
        ],
        attempts: [
          makeAttempt(ATT1_ID, RUN1_ID, T01_ID, 1, "Human Review", repo.c1),
          makeAttempt(ATT2_ID, RUN2_ID, T02_ID, 1, badState, repo.c2)
        ]
      });
      const previewBad = await envBad.engine.previewCascadeReworkImpact({
        taskId: T01_ID,
        reviewedAttemptId: ATT1_ID,
        expectedSpecRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: envBad.rev1.snapshotHash,
        gitInspector: repo.gitInspector
      });
      assert.equal(previewBad.canExecuteOptionACascade, false);
      const expectedCode = badState === "Completed" ? "WF_INVALID_TRANSITION" : "WF_ACTIVE_LEASE_CONFLICT";
      await assert.rejects(
        () =>
          envBad.engine.rejectTaskForRework({
            taskId: T01_ID,
            reviewedAttemptId: ATT1_ID,
            expectedSpecRevisionId: REV1_ID,
            expectedSpecRevision: "rev-0001",
            expectedSnapshotHash: envBad.rev1.snapshotHash,
            actor: "human-owner",
            humanFeedback: "Should fail closed.",
            reviewIdempotencyKey: `rev:bad:${badState}`,
            attemptIdempotencyKey: `att:bad:${badState}`,
            confirmedImpactFingerprint: previewBad.impactFingerprint,
            gitInspector: repo.gitInspector
          }),
        (err) => err instanceof WorkflowError && err.code === expectedCode
      );
      assert.equal(envBad.getState().reviewActions.length, 0);
    }

    // (b) Quarantined baseline blocks BOTH approveTaskInHumanReview AND rejectTaskForRework!
    const envQ = createP4T07MockEnv({
      baseCommitSha: repo.c0,
      baseTreeSha: repo.c0Tree,
      tasks: [makeTask(T01_ID, "T01", "Human Review", repo.c1)],
      runs: [{ id: RUN1_ID, taskId: T01_ID, status: "human_review" }],
      attempts: [makeAttempt(ATT1_ID, RUN1_ID, T01_ID, 1, "Human Review", repo.c1)]
    });
    envQ.seedQuarantine("Compromised upstream asset");

    await assert.rejects(
      () =>
        envQ.engine.approveTaskInHumanReview({
          taskId: T01_ID,
          attemptId: ATT1_ID,
          expectedSpecRevisionId: REV1_ID,
          expectedSpecRevision: "rev-0001",
          expectedSnapshotHash: envQ.rev1.snapshotHash,
          actor: "human-owner",
          note: "Looks good",
          reviewIdempotencyKey: "rev:appr:quarantined"
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_INVALIDATED"
    );

    await assert.rejects(
      () =>
        envQ.engine.rejectTaskForRework({
          taskId: T01_ID,
          reviewedAttemptId: ATT1_ID,
          expectedSpecRevisionId: REV1_ID,
          expectedSpecRevision: "rev-0001",
          expectedSnapshotHash: envQ.rev1.snapshotHash,
          actor: "human-owner",
          humanFeedback: "Cannot rework under quarantined baseline.",
          reviewIdempotencyKey: "rev:rework:quarantined",
          attemptIdempotencyKey: "att:rework:quarantined"
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_INVALIDATED"
    );

    // (c) Superseded spec revision fails closed!
    const envSup = createP4T07MockEnv({
      activeSpecRevisionId: REV2_ID,
      tasks: [makeTask(T01_ID, "T01", "Human Review", repo.c1)],
      runs: [{ id: RUN1_ID, taskId: T01_ID, status: "human_review" }],
      attempts: [makeAttempt(ATT1_ID, RUN1_ID, T01_ID, 1, "Human Review", repo.c1)]
    });
    await assert.rejects(
      () =>
        envSup.engine.approveTaskInHumanReview({
          taskId: T01_ID,
          attemptId: ATT1_ID,
          expectedSpecRevisionId: REV1_ID,
          expectedSpecRevision: "rev-0001",
          expectedSnapshotHash: envSup.rev1.snapshotHash,
          actor: "human-owner",
          reviewIdempotencyKey: "rev:appr:superseded"
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_SPEC_REVISION_SUPERSEDED"
    );

    // (d) Exact approval replay & conflicting replay + stale second review decision!
    const envAppr = createP4T07MockEnv({
      baseCommitSha: repo.c0,
      baseTreeSha: repo.c0Tree,
      tasks: [makeTask(T01_ID, "T01", "Human Review", repo.c1)],
      runs: [{ id: RUN1_ID, taskId: T01_ID, status: "human_review" }],
      attempts: [makeAttempt(ATT1_ID, RUN1_ID, T01_ID, 1, "Human Review", repo.c1)]
    });
    const firstAppr = await envAppr.engine.approveTaskInHumanReview({
      taskId: T01_ID,
      attemptId: ATT1_ID,
      expectedSpecRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: envAppr.rev1.snapshotHash,
      actor: "human-owner",
      note: "Ship it",
      reviewIdempotencyKey: "rev:appr:1"
    });
    assert.equal(firstAppr.idempotentReplay, false);
    assert.equal(firstAppr.task.currentState, "Completed");

    const replayAppr = await envAppr.engine.approveTaskInHumanReview({
      taskId: T01_ID,
      attemptId: ATT1_ID,
      expectedSpecRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: envAppr.rev1.snapshotHash,
      actor: "human-owner",
      note: "Ship it",
      reviewIdempotencyKey: "rev:appr:1"
    });
    assert.equal(replayAppr.idempotentReplay, true);
    assert.equal(envAppr.getState().reviewActions.length, 1);

    await assert.rejects(
      () =>
        envAppr.engine.approveTaskInHumanReview({
          taskId: T01_ID,
          attemptId: ATT1_ID,
          expectedSpecRevisionId: REV1_ID,
          expectedSpecRevision: "rev-0001",
          expectedSnapshotHash: envAppr.rev1.snapshotHash,
          actor: "human-owner",
          note: "Different note",
          reviewIdempotencyKey: "rev:appr:1"
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_REVIEW_CONFLICTING_DECISION"
    );

    // Stale second review decision (new key after task already Completed) -> WF_INVALID_TRANSITION!
    await assert.rejects(
      () =>
        envAppr.engine.blockTaskInHumanReview({
          taskId: T01_ID,
          attemptId: ATT1_ID,
          expectedSpecRevisionId: REV1_ID,
          expectedSpecRevision: "rev-0001",
          expectedSnapshotHash: envAppr.rev1.snapshotHash,
          actor: "human-owner",
          reason: "Late concurrent block",
          reviewIdempotencyKey: "rev:block:late"
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_INVALID_TRANSITION"
    );
  } finally {
    repo.cleanup();
  }
});

// =============================================================================
// TEST 5: Effective Source Lineage — Permanent C1/C2 Invalidation, Scoped Self-Remediation,
//         per_task vs milestone_only Gating (Real Disposable Git Repo)
// =============================================================================
test("P4-T07 #13, #14, #23-#25: Effective source lineage permanently invalidates C1 & C2, restricts self-remediation strictly to U (never D != U), and enforces per_task vs milestone_only boundaries", async () => {
  const repo = createDisposableGitRepo();
  try {
    // Append T01 rework commit C3_rework on top of C3_dag (append-only forward rework; zero history rewrite!)
    writeFileSync(join(repo.dir, "Assets", "Scripts", "Market.cs"), "public class Market { public int Price = 10; }\n", "utf8");
    runGit(repo.dir, ["add", "."]);
    runGit(repo.dir, ["commit", "-m", "fix(T01): rework commit C3_rework"]);
    const c3Rework = runGit(repo.dir, ["rev-parse", "HEAD"]);

    const rev1 = makeRevisionFixture(REV1_ID, "rev-0001");
    const baseline = {
      id: "base-rev1",
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      specRevision: "rev-0001",
      snapshotHash: rev1.snapshotHash,
      featureBranch: "feat/market-stall",
      baselineCommitSha: repo.c0,
      baselineTreeSha: repo.c0Tree,
      verificationMethod: "verified_clean_base",
      remediationSummary: null,
      resolvedInvalidationIds: [],
      actor: "human-owner",
      idempotencyKey: "base:rev1",
      verifiedAt: "2026-11-24T00:00:00.000Z"
    };

    const featurePerTask = {
      id: FEATURE_ID,
      projectId: PROJECT_ID,
      featureId: "market-stall",
      gitBranch: "feat/market-stall",
      activeSpecRevisionId: REV1_ID,
      reviewGateMode: "per_task"
    };

    const tasks = [
      { id: T01_ID, taskKey: "T01", specRevisionId: REV1_ID, currentState: "Human Review", staticCheckStatus: "pass", isMilestone: false, isEndOfFeature: false },
      { id: T02_ID, taskKey: "T02", specRevisionId: REV1_ID, currentState: "Blocked", staticCheckStatus: "pass", isMilestone: false, isEndOfFeature: false },
      { id: T03_ID, taskKey: "T03", specRevisionId: REV1_ID, currentState: "Blocked", staticCheckStatus: "pass", isMilestone: false, isEndOfFeature: false },
      { id: T04_ID, taskKey: "T04", specRevisionId: REV1_ID, currentState: "Completed", staticCheckStatus: "pass", isMilestone: false, isEndOfFeature: false }
    ];

    const att1ReworkId = "66666666-6666-4666-8666-666666666611";
    const attempts = [
      { id: ATT4_ID, taskId: T04_ID, specRevisionId: REV1_ID, attemptNumber: 1, attemptKind: "initial", state: "Completed", commitSha: repo.cPreT04, staticCheckStatus: "pass" },
      { id: ATT1_ID, taskId: T01_ID, specRevisionId: REV1_ID, attemptNumber: 1, attemptKind: "initial", state: "Human Review", commitSha: repo.c1, staticCheckStatus: "pass", rejectedByHuman: true },
      { id: ATT2_ID, taskId: T02_ID, specRevisionId: REV1_ID, attemptNumber: 1, attemptKind: "initial", state: "Blocked", commitSha: repo.c2, staticCheckStatus: "pass", invalidatedByUpstreamRework: true },
      { id: ATT3_ID, taskId: T03_ID, specRevisionId: REV1_ID, attemptNumber: 1, attemptKind: "initial", state: "Blocked", commitSha: repo.c3Dag, staticCheckStatus: "pass", invalidatedByUpstreamRework: true },
      { id: att1ReworkId, taskId: T01_ID, specRevisionId: REV1_ID, attemptNumber: 2, attemptKind: "rework", state: "Human Review", commitSha: c3Rework, staticCheckStatus: "pass" }
    ];

    // 1. C1 (rejected) remains PERMANENTLY invalidated even after C3_rework!
    const c1Eval = await evaluateEffectiveSourceLineage({
      feature: featurePerTask,
      revision: rev1,
      baseline,
      quarantineEvents: [],
      target: { taskId: T01_ID, taskKey: "T01", attemptId: ATT1_ID, attemptNumber: 1, attemptKind: "initial", specRevisionId: REV1_ID, commitSha: repo.c1 },
      tasks,
      attempts,
      directUpstreamTaskIds: [],
      gitInspector: repo.gitInspector
    });
    assert.equal(c1Eval.valid, false);
    assert.equal(c1Eval.reasonCode, "ATTEMPT_PERMANENTLY_INVALIDATED");

    // 2. C2 (invalidated_by_upstream_rework) remains PERMANENTLY invalidated!
    const c2Eval = await evaluateEffectiveSourceLineage({
      feature: featurePerTask,
      revision: rev1,
      baseline,
      quarantineEvents: [],
      target: { taskId: T02_ID, taskKey: "T02", attemptId: ATT2_ID, attemptNumber: 1, attemptKind: "initial", specRevisionId: REV1_ID, commitSha: repo.c2 },
      tasks,
      attempts,
      directUpstreamTaskIds: [],
      gitInspector: repo.gitInspector
    });
    assert.equal(c2Eval.valid, false);
    assert.equal(c2Eval.reasonCode, "ATTEMPT_PERMANENTLY_INVALIDATED");

    // 3. Self-remediation for T01's own rework on clean branch (C0 -> C1 [rejected] -> C3_rework) succeeds for T01 ONLY,
    //    and NEVER unlocks an unrelated task D != T01 under per_task before T01 is Completed!
    const pureReworkRepo = mkdtempSync(join(tmpdir(), "gf-p4t07-selfrem-"));
    try {
      runGit(pureReworkRepo, ["init", "-b", "main"]);
      runGit(pureReworkRepo, ["config", "user.name", "Test"]);
      runGit(pureReworkRepo, ["config", "user.email", "t@example.invalid"]);
      writeFileSync(join(pureReworkRepo, "A.cs"), "class A0 {}\n", "utf8");
      runGit(pureReworkRepo, ["add", "."]);
      runGit(pureReworkRepo, ["commit", "-m", "C0"]);
      const b0 = runGit(pureReworkRepo, ["rev-parse", "HEAD"]);
      const b0Tree = runGit(pureReworkRepo, ["rev-parse", "HEAD^{tree}"]);
      writeFileSync(join(pureReworkRepo, "A.cs"), "class A1 {}\n", "utf8");
      runGit(pureReworkRepo, ["add", "."]);
      runGit(pureReworkRepo, ["commit", "-m", "C1 rejected"]);
      const b1 = runGit(pureReworkRepo, ["rev-parse", "HEAD"]);
      writeFileSync(join(pureReworkRepo, "A.cs"), "class A2 {}\n", "utf8");
      runGit(pureReworkRepo, ["add", "."]);
      runGit(pureReworkRepo, ["commit", "-m", "C2 rework"]);
      const b2 = runGit(pureReworkRepo, ["rev-parse", "HEAD"]);
      writeFileSync(join(pureReworkRepo, "B.cs"), "class B1 {}\n", "utf8");
      runGit(pureReworkRepo, ["add", "."]);
      runGit(pureReworkRepo, ["commit", "-m", "C3 downstream"]);
      const b3 = runGit(pureReworkRepo, ["rev-parse", "HEAD"]);

      const inspector = createGitSourceBaselineInspector(new ChildProcessGitRunner(), pureReworkRepo);
      const baseClean = { ...baseline, baselineCommitSha: b0, baselineTreeSha: b0Tree };
      const simpleAttempts = [
        { id: ATT1_ID, taskId: T01_ID, specRevisionId: REV1_ID, attemptNumber: 1, attemptKind: "initial", state: "Human Review", commitSha: b1, staticCheckStatus: "pass", rejectedByHuman: true },
        { id: att1ReworkId, taskId: T01_ID, specRevisionId: REV1_ID, attemptNumber: 2, attemptKind: "rework", state: "Human Review", commitSha: b2, staticCheckStatus: "pass" },
        { id: ATT3_ID, taskId: T03_ID, specRevisionId: REV1_ID, attemptNumber: 1, attemptKind: "initial", state: "Human Review", commitSha: b3, staticCheckStatus: "pass" }
      ];
      const simpleTasks = [
        { id: T01_ID, taskKey: "T01", specRevisionId: REV1_ID, currentState: "Human Review", staticCheckStatus: "pass", isMilestone: false, isEndOfFeature: false },
        { id: T03_ID, taskKey: "T03", specRevisionId: REV1_ID, currentState: "Human Review", staticCheckStatus: "pass", isMilestone: false, isEndOfFeature: false }
      ];

      // T01's own rework self-remediation -> VALID
      const selfRem = await evaluateEffectiveSourceLineage({
        feature: featurePerTask,
        revision: rev1,
        baseline: baseClean,
        quarantineEvents: [],
        target: { taskId: T01_ID, taskKey: "T01", attemptId: att1ReworkId, attemptNumber: 2, attemptKind: "rework", specRevisionId: REV1_ID, commitSha: b2 },
        tasks: simpleTasks,
        attempts: simpleAttempts,
        directUpstreamTaskIds: [],
        gitInspector: inspector
      });
      assert.equal(selfRem.valid, true);

      // Unrelated task T03 under per_task while T01 is still in Human Review (NOT Completed!) -> INVALID even with isSelfRemediationRun=true!
      const blockedPerTask = await evaluateEffectiveSourceLineage({
        feature: featurePerTask,
        revision: rev1,
        baseline: baseClean,
        quarantineEvents: [],
        target: { taskId: T03_ID, taskKey: "T03", attemptId: ATT3_ID, attemptNumber: 1, attemptKind: "initial", specRevisionId: REV1_ID, commitSha: b3 },
        tasks: simpleTasks,
        attempts: simpleAttempts,
        directUpstreamTaskIds: [T01_ID],
        gitInspector: inspector,
        isSelfRemediationRun: true
      });
      assert.equal(blockedPerTask.valid, false);

      // Under milestone_only (non-milestone T01 in Human Review with staticCheckStatus='pass') -> T03 VALID!
      const okMilestone = await evaluateEffectiveSourceLineage({
        feature: { ...featurePerTask, reviewGateMode: "milestone_only" },
        revision: rev1,
        baseline: baseClean,
        quarantineEvents: [],
        target: { taskId: T03_ID, taskKey: "T03", attemptId: ATT3_ID, attemptNumber: 1, attemptKind: "initial", specRevisionId: REV1_ID, commitSha: b3 },
        tasks: simpleTasks,
        attempts: simpleAttempts,
        directUpstreamTaskIds: [T01_ID],
        gitInspector: inspector
      });
      assert.equal(okMilestone.valid, true);
    } finally {
      rmSync(pureReworkRepo, { recursive: true, force: true });
    }
  } finally {
    repo.cleanup();
  }
});
