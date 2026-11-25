import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArtifactsReleaseRepository,
  ChildProcessGitRunner,
  createFactoryRepositories,
  createGitSourceBaselineInspector,
  createReleaseBaselineTier4bGuardHook,
  DEFAULT_RELEASE_SIGNING_POLICY,
  evaluateArtifactProvenanceValidity,
  executeGuardedReleaseApprove,
  executeGuardedReleaseSign,
  ReleaseGateError,
  RepositoryError,
  SOURCE_BASELINE_AUDIT_EVENT_TYPES,
  TASK_OUTPUT_MANIFEST_EVENT_TYPE,
  WorkflowEngine,
  WorkflowError
} from "../dist/index.js";

const SNAPSHOT_HASH = "a".repeat(64);
const SHA_GOOD_1 = "1".repeat(64);
const SHA_GOOD_2 = "2".repeat(64);
const SHA_FORGED = "f".repeat(64);

function sha256Text(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function sha256FileSync(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function createDisposableGitRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "p4t09-test@example.invalid"]);
  git(dir, ["config", "user.name", "P4T09 Test"]);
  git(dir, ["checkout", "-b", "feature/p4t09"]);
  writeFileSync(join(dir, "README.md"), "# base\n", "utf8");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "base commit"]);
  const baseCommitSha = git(dir, ["rev-parse", "HEAD"]);
  const baseTreeSha = git(dir, ["rev-parse", "HEAD^{tree}"]);
  return { dir, baseCommitSha, baseTreeSha };
}

function commitFile(dir, relPath, content, message) {
  const abs = join(dir, relPath);
  const parent = abs.slice(0, Math.max(abs.lastIndexOf("/"), abs.lastIndexOf("\\")));
  mkdirSync(parent, { recursive: true });
  writeFileSync(abs, content, "utf8");
  git(dir, ["add", relPath]);
  git(dir, ["commit", "-m", message]);
  return {
    commitSha: git(dir, ["rev-parse", "HEAD"]),
    treeSha: git(dir, ["rev-parse", "HEAD^{tree}"]),
    sha256: sha256Text(content),
    byteLength: Buffer.byteLength(content, "utf8"),
    absPath: abs
  };
}

/**
 * Deterministic in-memory transactional DB double implementing exact rollback semantics,
 * lock-order recording, and SQL queries used by WorkflowEngine, SourceBaselineRepository,
 * and ArtifactsReleaseRepository (strictly Tier A — zero live PostgreSQL).
 */
function createP4T09InMemoryDb(seed = {}) {
  const baseState = {
    features: new Map(),
    specRevisions: new Map(),
    specApprovals: [],
    baselines: new Map(),
    tasks: new Map(),
    taskRuns: new Map(),
    taskAttempts: new Map(),
    reviewActions: [],
    buildRecords: new Map(),
    productArtifacts: new Map(),
    releaseApprovals: new Map(),
    signingEvents: new Map(),
    auditEvents: []
  };

  for (const f of seed.features ?? []) baseState.features.set(f.id, { ...f });
  for (const r of seed.specRevisions ?? []) baseState.specRevisions.set(r.id, { ...r });
  for (const a of seed.specApprovals ?? []) baseState.specApprovals.push({ ...a });
  for (const b of seed.baselines ?? []) baseState.baselines.set(b.spec_revision_id, { ...b });
  for (const t of seed.tasks ?? []) baseState.tasks.set(t.id, { ...t });
  for (const tr of seed.taskRuns ?? []) baseState.taskRuns.set(tr.id, { ...tr });
  for (const ta of seed.taskAttempts ?? []) baseState.taskAttempts.set(ta.id, { ...ta });
  for (const ra of seed.reviewActions ?? []) baseState.reviewActions.push({ ...ra });
  for (const br of seed.buildRecords ?? []) baseState.buildRecords.set(br.id, { ...br });
  for (const pa of seed.productArtifacts ?? []) baseState.productArtifacts.set(pa.id, { ...pa });
  for (const rel of seed.releaseApprovals ?? []) baseState.releaseApprovals.set(rel.id, { ...rel });
  for (const se of seed.signingEvents ?? []) baseState.signingEvents.set(se.id, { ...se });
  for (const ae of seed.auditEvents ?? []) baseState.auditEvents.push({ ...ae });

  const lockLog = [];
  let state = baseState;

  function cloneState(src) {
    return {
      features: new Map([...src.features.entries()].map(([k, v]) => [k, { ...v }])),
      specRevisions: new Map([...src.specRevisions.entries()].map(([k, v]) => [k, { ...v }])),
      specApprovals: src.specApprovals.map((x) => ({ ...x })),
      baselines: new Map([...src.baselines.entries()].map(([k, v]) => [k, { ...v }])),
      tasks: new Map([...src.tasks.entries()].map(([k, v]) => [k, { ...v }])),
      taskRuns: new Map([...src.taskRuns.entries()].map(([k, v]) => [k, { ...v }])),
      taskAttempts: new Map([...src.taskAttempts.entries()].map(([k, v]) => [k, { ...v }])),
      reviewActions: src.reviewActions.map((x) => ({ ...x })),
      buildRecords: new Map([...src.buildRecords.entries()].map(([k, v]) => [k, { ...v }])),
      productArtifacts: new Map(
        [...src.productArtifacts.entries()].map(([k, v]) => [
          k,
          { ...v, metadata_json: { ...(v.metadata_json ?? {}) } }
        ])
      ),
      releaseApprovals: new Map([...src.releaseApprovals.entries()].map(([k, v]) => [k, { ...v }])),
      signingEvents: new Map([...src.signingEvents.entries()].map(([k, v]) => [k, { ...v }])),
      auditEvents: src.auditEvents.map((x) => ({
        ...x,
        payload_json:
          typeof x.payload_json === "object" && x.payload_json !== null
            ? { ...x.payload_json }
            : x.payload_json
      }))
    };
  }

  function recordLock(sql) {
    const upper = sql.replace(/\s+/g, " ").trim().toUpperCase();
    if (!upper.includes("FOR SHARE") && !upper.includes("FOR UPDATE")) {
      return;
    }
    if (upper.includes("FROM FEATURES")) lockLog.push("T2:features");
    else if (upper.includes("FROM SPEC_REVISIONS")) lockLog.push("T3:spec_revisions");
    else if (upper.includes("FROM SPEC_APPROVALS")) lockLog.push("T4a:spec_approvals");
    else if (upper.includes("FROM SPEC_REVISION_SOURCE_BASELINES")) lockLog.push("T4b:baselines");
    else if (upper.includes("FROM TASKS")) lockLog.push("T5:tasks");
    else if (upper.includes("FROM TASK_ATTEMPTS")) lockLog.push("T6:task_attempts");
    else if (upper.includes("FROM RESOURCE_LEASES")) lockLog.push("T7:resource_leases");
    else if (upper.includes("FROM BUILD_RECORDS")) lockLog.push("T8a:build_records");
    else if (upper.includes("FROM PRODUCT_ARTIFACTS")) lockLog.push("T8b:product_artifacts");
    else if (upper.includes("FROM RELEASE_APPROVALS")) lockLog.push("T8c:release_approvals");
  }

  function makeExecutor(targetState) {
    return {
      async query(rawSql, params = []) {
        const sql = rawSql.replace(/\s+/g, " ").trim();
        const lower = sql.toLowerCase();
        recordLock(sql);

        if (lower.startsWith("set local")) {
          return { rows: [], rowCount: 0 };
        }

        // features joins / lookups
        if (lower.includes("from features f join spec_revisions sr")) {
          const rev = targetState.specRevisions.get(params[0]);
          const f = rev ? targetState.features.get(rev.feature_record_id) : undefined;
          return { rows: f ? [f] : [], rowCount: f ? 1 : 0 };
        }
        if (lower.includes("from features where id = $1")) {
          const f = targetState.features.get(params[0]);
          return { rows: f ? [f] : [], rowCount: f ? 1 : 0 };
        }

        // spec_revisions
        if (lower.includes("from spec_revisions where id = $1")) {
          const r = targetState.specRevisions.get(params[0]);
          return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
        }

        // spec_approvals
        if (lower.includes("from spec_approvals where spec_revision_id = $1")) {
          const rows = targetState.specApprovals
            .filter((a) => a.spec_revision_id === params[0])
            .sort((a, b) => (a.id < b.id ? -1 : 1));
          return { rows, rowCount: rows.length };
        }

        // spec_revision_source_baselines
        if (lower.includes("from spec_revision_source_baselines")) {
          if (lower.includes("where spec_revision_id = $1")) {
            const b = targetState.baselines.get(params[0]);
            return { rows: b ? [b] : [], rowCount: b ? 1 : 0 };
          }
          if (lower.includes("where feature_record_id = $1 and spec_revision_id <> $2")) {
            const rows = [...targetState.baselines.values()].filter(
              (b) => b.feature_record_id === params[0] && b.spec_revision_id !== params[1]
            );
            return { rows, rowCount: rows.length };
          }
          if (lower.includes("where id = $1")) {
            const found = [...targetState.baselines.values()].find((b) => b.id === params[0]);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          return { rows: [], rowCount: 0 };
        }

        // tasks
        if (lower.startsWith("select") && lower.includes("from tasks where id = $1")) {
          const t = targetState.tasks.get(params[0]);
          return { rows: t ? [t] : [], rowCount: t ? 1 : 0 };
        }
        if (lower.startsWith("select") && lower.includes("from tasks where spec_revision_id = $1")) {
          const rows = [...targetState.tasks.values()]
            .filter((t) => t.spec_revision_id === params[0])
            .sort((a, b) => (a.id < b.id ? -1 : 1));
          return { rows, rowCount: rows.length };
        }
        if (lower.startsWith("update tasks")) {
          const taskId = params[4];
          const existing = targetState.tasks.get(taskId);
          if (!existing) return { rows: [], rowCount: 0 };
          const updated = {
            ...existing,
            current_state: params[0],
            static_check_status: params[1] ? params[2] : existing.static_check_status,
            latest_commit_sha: params[3] ?? existing.latest_commit_sha,
            updated_at: new Date().toISOString()
          };
          targetState.tasks.set(taskId, updated);
          return { rows: [updated], rowCount: 1 };
        }

        // task_runs
        if (lower.startsWith("update task_runs")) {
          const runId = params[5];
          const existing = targetState.taskRuns.get(runId);
          if (!existing) return { rows: [], rowCount: 0 };
          const updated = { ...existing, status: params[0], updated_at: new Date().toISOString() };
          targetState.taskRuns.set(runId, updated);
          return { rows: [updated], rowCount: 1 };
        }

        // task_attempts
        if (lower.startsWith("select") && lower.includes("from task_attempts where id = $1")) {
          const a = targetState.taskAttempts.get(params[0]);
          return { rows: a ? [a] : [], rowCount: a ? 1 : 0 };
        }
        if (lower.startsWith("select") && lower.includes("from task_attempts where task_id = $1")) {
          const rows = [...targetState.taskAttempts.values()]
            .filter((a) => a.task_id === params[0])
            .sort((a, b) => b.attempt_number - a.attempt_number);
          return { rows, rowCount: rows.length };
        }
        if (lower.startsWith("update task_attempts")) {
          const attemptId = params[6];
          const existing = targetState.taskAttempts.get(attemptId);
          if (!existing) return { rows: [], rowCount: 0 };
          const updated = {
            ...existing,
            state: params[0],
            commit_sha: params[3] ?? existing.commit_sha,
            updated_at: new Date().toISOString()
          };
          targetState.taskAttempts.set(attemptId, updated);
          return { rows: [updated], rowCount: 1 };
        }

        // review_actions
        if (lower.includes("from review_actions") && lower.includes("decision in ('rework', 'block')")) {
          if (lower.includes("task_id = $1") && lower.includes("attempt_id = $2")) {
            const rows = targetState.reviewActions.filter(
              (ra) =>
                ra.task_id === params[0] &&
                ra.attempt_id === params[1] &&
                (ra.decision === "rework" || ra.decision === "block")
            );
            return { rows, rowCount: rows.length };
          }
          const rows = targetState.reviewActions.filter(
            (ra) =>
              ra.spec_revision_id === params[0] &&
              (ra.decision === "rework" || ra.decision === "block")
          );
          return { rows, rowCount: rows.length };
        }
        if (lower.includes("from review_actions") && lower.includes("decision = 'reject'")) {
          const rows = targetState.reviewActions.filter(
            (ra) =>
              ra.task_id === params[0] &&
              ra.attempt_id === params[1] &&
              ra.decision === "reject"
          );
          return { rows, rowCount: rows.length };
        }

        // build_records
        if (lower.includes("from build_records br where br.id = (select build_record_id from product_artifacts where id = $1)")) {
          const art = targetState.productArtifacts.get(params[0]);
          const br = art?.build_record_id ? targetState.buildRecords.get(art.build_record_id) : undefined;
          return { rows: br ? [br] : [], rowCount: br ? 1 : 0 };
        }
        if (lower.startsWith("insert into build_records")) {
          const row = {
            id: params[0],
            project_id: params[1],
            feature_record_id: params[2],
            spec_revision_id: params[3],
            spec_revision: params[4],
            snapshot_hash: params[5],
            task_id: params[6],
            attempt_id: params[7],
            git_commit_sha: params[8],
            build_target: params[9],
            output_format: params[10],
            unity_version: params[11],
            build_configuration: params[12],
            build_status: params[13],
            signing_status: params[14],
            summary: params[15],
            error_slice: params[16],
            duration_ms: params[17],
            created_by: params[18],
            created_at: new Date().toISOString()
          };
          targetState.buildRecords.set(row.id, row);
          return { rows: [row], rowCount: 1 };
        }

        // product_artifacts
        if (lower.startsWith("select * from product_artifacts where id = $1")) {
          const pa = targetState.productArtifacts.get(params[0]);
          return { rows: pa ? [pa] : [], rowCount: pa ? 1 : 0 };
        }
        if (
          lower.startsWith("select * from product_artifacts") &&
          lower.includes("metadata_json->>'idempotencykey' = $1")
        ) {
          const found = [...targetState.productArtifacts.values()].find(
            (pa) => pa.metadata_json?.idempotencyKey === params[0]
          );
          return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
        }
        if (lower.startsWith("insert into product_artifacts")) {
          if (targetState.productArtifacts.has(params[0])) {
            throw new RepositoryError("DB_DUPLICATE_CONFLICT", "Duplicate product_artifacts PK.");
          }
          const row = {
            id: params[0],
            project_id: params[1],
            feature_record_id: params[2],
            spec_revision_id: params[3],
            spec_revision: params[4],
            snapshot_hash: params[5],
            task_id: params[6],
            attempt_id: params[7],
            build_record_id: params[8],
            git_commit_sha: params[9],
            artifact_type: params[10],
            storage_backend: params[11],
            storage_ref: params[12],
            file_name: params[13],
            byte_length: params[14],
            sha256: params[15],
            build_target: params[16],
            unity_version: params[17],
            build_configuration: params[18],
            signing_status: params[19],
            metadata_json: JSON.parse(params[20]),
            created_by: params[21],
            created_at: new Date().toISOString()
          };
          targetState.productArtifacts.set(row.id, row);
          return { rows: [row], rowCount: 1 };
        }

        // release_approvals
        if (lower.startsWith("select * from release_approvals where id = $1")) {
          const rel = targetState.releaseApprovals.get(params[0]);
          return { rows: rel ? [rel] : [], rowCount: rel ? 1 : 0 };
        }
        if (lower.startsWith("insert into release_approvals")) {
          const row = {
            id: params[0],
            project_id: params[1],
            feature_record_id: params[2],
            spec_revision_id: params[3],
            spec_revision: params[4],
            snapshot_hash: params[5],
            artifact_id: params[6],
            artifact_sha256: params[7],
            release_channel: params[8],
            decision: params[9],
            actor: params[10],
            identity_assurance_level: params[11],
            note: params[12],
            idempotency_key: params[13],
            decided_at: new Date().toISOString()
          };
          targetState.releaseApprovals.set(row.id, row);
          return { rows: [row], rowCount: 1 };
        }

        // signing_events
        if (lower.startsWith("insert into signing_events")) {
          const row = {
            id: params[0],
            project_id: params[1],
            feature_record_id: params[2],
            spec_revision_id: params[3],
            release_approval_id: params[4],
            source_artifact_id: params[5],
            source_artifact_sha256: params[6],
            signed_artifact_id: params[7],
            signed_artifact_sha256: params[8],
            release_channel: params[9],
            signing_tool: params[10],
            status: params[11],
            actor: params[12],
            summary: params[13],
            created_at: new Date().toISOString()
          };
          targetState.signingEvents.set(row.id, row);
          return { rows: [row], rowCount: 1 };
        }

        // audit_events
        if (lower.startsWith("select") && lower.includes("from audit_events")) {
          if (lower.includes("event_type = $1") && lower.includes("payload_json->>'idempotency_key' = $2")) {
            const rows = targetState.auditEvents.filter(
              (ev) =>
                ev.event_type === params[0] &&
                ev.payload_json?.idempotency_key === params[1]
            );
            return { rows, rowCount: rows.length };
          }
          if (lower.includes("task.invalidated_by_upstream_rework")) {
            const rows = targetState.auditEvents.filter(
              (ev) =>
                ev.spec_revision_id === params[0] &&
                ev.task_id === params[1] &&
                ev.event_type === "task.invalidated_by_upstream_rework"
            );
            return { rows, rowCount: rows.length };
          }
          if (lower.includes("spec_revision_id = $1") && lower.includes("event_type = $2")) {
            const rows = targetState.auditEvents.filter(
              (ev) => ev.spec_revision_id === params[0] && ev.event_type === params[1]
            );
            return { rows, rowCount: rows.length };
          }
          return { rows: [], rowCount: 0 };
        }

        if (lower.startsWith("insert into audit_events")) {
          let row;
          if (lower.includes("review_action_id")) {
            row = {
              id: params[0],
              project_id: params[1],
              feature_record_id: params[2],
              spec_revision_id: params[3],
              task_id: params[4],
              attempt_id: params[5],
              review_action_id: params[6],
              event_type: params[7],
              actor: params[8],
              payload_json: JSON.parse(params[9]),
              created_at: new Date().toISOString()
            };
          } else if (lower.includes("task_id")) {
            row = {
              id: params[0],
              project_id: params[1],
              feature_record_id: params[2],
              spec_revision_id: params[3],
              task_id: params[4],
              attempt_id: params[5],
              review_action_id: null,
              event_type: params[6],
              actor: params[7],
              payload_json: JSON.parse(params[8]),
              created_at: new Date().toISOString()
            };
          } else {
            row = {
              id: params[0],
              project_id: params[1],
              feature_record_id: params[2],
              spec_revision_id: params[3],
              task_id: null,
              attempt_id: null,
              review_action_id: null,
              event_type: params[4],
              actor: params[5],
              payload_json: JSON.parse(params[6]),
              created_at: new Date().toISOString()
            };
          }
          targetState.auditEvents.push(row);
          return { rows: [row], rowCount: 1 };
        }

        return { rows: [], rowCount: 0 };
      }
    };
  }

  return {
    get state() {
      return state;
    },
    lockLog,
    addQuarantineEvent(baselineId, specRevisionId = "rev-1", eventId = "q-ev-1") {
      state.auditEvents.push({
        id: eventId,
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision_id: specRevisionId,
        task_id: null,
        attempt_id: null,
        review_action_id: null,
        event_type: SOURCE_BASELINE_AUDIT_EVENT_TYPES.INVALIDATED,
        actor: "human:owner",
        payload_json: {
          baseline_id: baselineId,
          feature_record_id: "feat-1",
          spec_revision_id: specRevisionId,
          reason: "emergency quarantine",
          idempotency_key: `quar-${eventId}`,
          quarantined_at: new Date().toISOString()
        },
        created_at: new Date().toISOString()
      });
    },
    async query(sql, params) {
      return makeExecutor(state).query(sql, params);
    },
    async withTransaction(fn) {
      const staged = cloneState(state);
      const tx = makeExecutor(staged);
      const result = await fn(tx);
      state = staged;
      return result;
    }
  };
}

function createStandardFixtures(baseCommitSha, baseTreeSha, taskCommitSha) {
  const now = new Date().toISOString();
  return {
    features: [
      {
        id: "feat-1",
        project_id: "proj-1",
        feature_id: "combat-system",
        title: "Combat System",
        git_branch: "feature/p4t09",
        review_gate_mode: "per_task",
        status: "in_progress",
        active_spec_revision_id: "rev-1",
        created_at: now,
        updated_at: now
      }
    ],
    specRevisions: [
      {
        id: "rev-1",
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision: "rev-0001",
        snapshot_hash: SNAPSHOT_HASH,
        spec_md_sha256: SNAPSHOT_HASH,
        plan_md_sha256: SNAPSHOT_HASH,
        tasks_json_sha256: SNAPSHOT_HASH,
        created_at: now
      },
      {
        id: "rev-2",
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision: "rev-0002",
        snapshot_hash: SNAPSHOT_HASH,
        spec_md_sha256: SNAPSHOT_HASH,
        plan_md_sha256: SNAPSHOT_HASH,
        tasks_json_sha256: SNAPSHOT_HASH,
        created_at: now
      }
    ],
    specApprovals: [
      {
        id: "sa-1",
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision_id: "rev-1",
        spec_revision: "rev-0001",
        snapshot_hash: SNAPSHOT_HASH,
        decision: "approved",
        actor: "human:owner",
        note: "approved",
        decided_at: now
      }
    ],
    baselines: [
      {
        id: "base-1",
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision_id: "rev-1",
        spec_revision: "rev-0001",
        snapshot_hash: SNAPSHOT_HASH,
        feature_branch: "feature/p4t09",
        baseline_commit_sha: baseCommitSha,
        baseline_tree_sha: baseTreeSha,
        verification_method: "verified_clean_base",
        remediation_summary: null,
        resolved_invalidation_ids_json: [],
        actor: "human:owner",
        idempotency_key: "base-idem-1",
        verified_at: now
      }
    ],
    tasks: [
      {
        id: "task-1",
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision_id: "rev-1",
        task_key: "TASK-01",
        title: "Implement combat script",
        handler: "unity_csharp",
        current_state: "Static Check",
        static_check_status: "pass",
        latest_commit_sha: taskCommitSha,
        is_milestone: false,
        is_end_of_feature: false,
        max_compile_retries: 2,
        max_tokens: 10000,
        max_turns: 10,
        created_at: now,
        updated_at: now
      }
    ],
    taskRuns: [
      {
        id: "run-1",
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision_id: "rev-1",
        task_id: "task-1",
        status: "static_check",
        idempotency_key: "run-idem-1",
        created_at: now,
        updated_at: now
      }
    ],
    taskAttempts: [
      {
        id: "att-1",
        project_id: "proj-1",
        feature_record_id: "feat-1",
        spec_revision_id: "rev-1",
        task_id: "task-1",
        task_run_id: "run-1",
        attempt_number: 1,
        attempt_kind: "initial",
        state: "Static Check",
        static_check_status: "pass",
        commit_sha: taskCommitSha,
        idempotency_key: "att-idem-1",
        created_at: now,
        updated_at: now
      }
    ]
  };
}

// ===========================================================================
// Scenarios 1–7: A2 Baseline-Bound TaskOutputManifest in completeStaticCheckPass
// ===========================================================================

test("P4-T09 S1–S7: TaskOutputManifest persistence, fail-closed baseline/hash/revision guards, and exact/conflicting idempotency", async () => {
  const repo = createDisposableGitRepo("gf-p4t09-manifest-");
  try {
    const c1 = commitFile(
      repo.dir,
      "Assets/Scripts/Combat.cs",
      "public class Combat { public int Hp = 100; }\n",
      "task-1 combat script"
    );
    const gitInspector = createGitSourceBaselineInspector(new ChildProcessGitRunner(), repo.dir);

    // S1: Happy path persists task.output_manifest.recorded with exact A2 baseline & verified on-disk SHA-256
    const db1 = createP4T09InMemoryDb(
      createStandardFixtures(repo.baseCommitSha, repo.baseTreeSha, c1.commitSha)
    );
    const repos1 = createFactoryRepositories(db1);
    const engine1 = new WorkflowEngine(db1, repos1);

    const passRes = await engine1.completeStaticCheckPass({
      taskId: "task-1",
      attemptId: "att-1",
      expectedSpecRevisionId: "rev-1",
      actor: "worker:unity",
      staticCheckStatus: "pass",
      commitSha: c1.commitSha,
      outputManifest: {
        baselineId: "base-1",
        baselineCommitSha: repo.baseCommitSha,
        baselineTreeSha: repo.baseTreeSha,
        commitSha: c1.commitSha,
        treeSha: c1.treeSha,
        idempotencyKey: "manifest-idem-1",
        worktreePath: repo.dir,
        gitInspector,
        outputs: [
          {
            relativePath: "Assets/Scripts/Combat.cs",
            artifactType: "source_ref",
            sha256: c1.sha256,
            byteLength: c1.byteLength
          }
        ]
      }
    });

    assert.equal(passRes.task.currentState, "Human Review");
    assert.equal(passRes.outputManifestIdempotentReplay, false);
    assert.ok(passRes.outputManifestEvent);
    assert.equal(passRes.outputManifestEvent.eventType, TASK_OUTPUT_MANIFEST_EVENT_TYPE);
    assert.equal(passRes.outputManifestEvent.payload.baseline_id, "base-1");
    assert.equal(passRes.outputManifestEvent.payload.baseline_commit_sha, repo.baseCommitSha);
    assert.equal(passRes.outputManifestEvent.payload.baseline_tree_sha, repo.baseTreeSha);
    assert.equal(passRes.outputManifestEvent.payload.commit_sha, c1.commitSha);
    assert.equal(passRes.outputManifestEvent.payload.tree_sha, c1.treeSha);
    assert.equal(
      db1.state.auditEvents.filter((e) => e.event_type === TASK_OUTPUT_MANIFEST_EVENT_TYPE).length,
      1
    );

    // Verify canonical lock order T2 -> T3 -> T4a -> T4b -> T5 -> T6
    const t4bIdx = db1.lockLog.indexOf("T4b:baselines");
    const t5Idx = db1.lockLog.indexOf("T5:tasks");
    assert.ok(t4bIdx >= 0 && t5Idx > t4bIdx, `Expected T4b before T5, got: ${db1.lockLog.join(" -> ")}`);

    // S7a: Exact idempotent replay returns existing event without inserting duplicates
    const replayRes = await engine1.completeStaticCheckPass({
      taskId: "task-1",
      attemptId: "att-1",
      expectedSpecRevisionId: "rev-1",
      actor: "worker:unity",
      staticCheckStatus: "pass",
      commitSha: c1.commitSha,
      outputManifest: {
        baselineId: "base-1",
        baselineCommitSha: repo.baseCommitSha,
        baselineTreeSha: repo.baseTreeSha,
        commitSha: c1.commitSha,
        treeSha: c1.treeSha,
        idempotencyKey: "manifest-idem-1",
        worktreePath: repo.dir,
        gitInspector,
        outputs: [
          {
            relativePath: "Assets/Scripts/Combat.cs",
            artifactType: "source_ref",
            sha256: c1.sha256,
            byteLength: c1.byteLength
          }
        ]
      }
    });
    assert.equal(replayRes.outputManifestIdempotentReplay, true);
    assert.equal(replayRes.outputManifestEvent.id, passRes.outputManifestEvent.id);
    assert.equal(
      db1.state.auditEvents.filter((e) => e.event_type === TASK_OUTPUT_MANIFEST_EVENT_TYPE).length,
      1
    );

    // S7b: Conflicting idempotency key fails closed with WF_DUPLICATE_IDEMPOTENCY_KEY
    await assert.rejects(
      () =>
        engine1.completeStaticCheckPass({
          taskId: "task-1",
          attemptId: "att-1",
          expectedSpecRevisionId: "rev-1",
          actor: "worker:unity",
          staticCheckStatus: "pass",
          commitSha: c1.commitSha,
          outputManifest: {
            baselineId: "base-1",
            baselineCommitSha: repo.baseCommitSha,
            baselineTreeSha: repo.baseTreeSha,
            commitSha: c1.commitSha,
            treeSha: c1.treeSha,
            idempotencyKey: "manifest-idem-1",
            outputs: [
              {
                relativePath: "Assets/Scripts/Other.cs",
                artifactType: "source_ref",
                sha256: SHA_GOOD_2,
                byteLength: 42
              }
            ]
          }
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_DUPLICATE_IDEMPOTENCY_KEY"
    );

    // S2: Missing/unverified A2 baseline fails closed with WF_BASELINE_UNVERIFIED (zero state change)
    const fixturesNoBase = createStandardFixtures(repo.baseCommitSha, repo.baseTreeSha, c1.commitSha);
    fixturesNoBase.baselines = [];
    const db2 = createP4T09InMemoryDb(fixturesNoBase);
    const engine2 = new WorkflowEngine(db2, createFactoryRepositories(db2));
    await assert.rejects(
      () =>
        engine2.completeStaticCheckPass({
          taskId: "task-1",
          attemptId: "att-1",
          expectedSpecRevisionId: "rev-1",
          actor: "worker:unity",
          staticCheckStatus: "pass",
          commitSha: c1.commitSha,
          outputManifest: {
            baselineId: "base-1",
            baselineCommitSha: repo.baseCommitSha,
            baselineTreeSha: repo.baseTreeSha,
            commitSha: c1.commitSha,
            treeSha: c1.treeSha,
            idempotencyKey: "manifest-no-base",
            outputs: []
          }
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_UNVERIFIED"
    );
    assert.equal(db2.state.tasks.get("task-1").current_state, "Static Check");

    // S3: Quarantined A2 baseline fails closed with WF_BASELINE_INVALIDATED
    const db3 = createP4T09InMemoryDb(
      createStandardFixtures(repo.baseCommitSha, repo.baseTreeSha, c1.commitSha)
    );
    db3.addQuarantineEvent("base-1");
    const engine3 = new WorkflowEngine(db3, createFactoryRepositories(db3));
    await assert.rejects(
      () =>
        engine3.completeStaticCheckPass({
          taskId: "task-1",
          attemptId: "att-1",
          expectedSpecRevisionId: "rev-1",
          actor: "worker:unity",
          staticCheckStatus: "pass",
          commitSha: c1.commitSha,
          outputManifest: {
            baselineId: "base-1",
            baselineCommitSha: repo.baseCommitSha,
            baselineTreeSha: repo.baseTreeSha,
            commitSha: c1.commitSha,
            treeSha: c1.treeSha,
            idempotencyKey: "manifest-quar",
            outputs: []
          }
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_INVALIDATED"
    );
    assert.equal(db3.state.tasks.get("task-1").current_state, "Static Check");

    // S4: Baseline ID / commit / tree mismatch fails closed with WF_SOURCE_IDENTITY_MISMATCH
    const db4 = createP4T09InMemoryDb(
      createStandardFixtures(repo.baseCommitSha, repo.baseTreeSha, c1.commitSha)
    );
    const engine4 = new WorkflowEngine(db4, createFactoryRepositories(db4));
    await assert.rejects(
      () =>
        engine4.completeStaticCheckPass({
          taskId: "task-1",
          attemptId: "att-1",
          expectedSpecRevisionId: "rev-1",
          actor: "worker:unity",
          staticCheckStatus: "pass",
          commitSha: c1.commitSha,
          outputManifest: {
            baselineId: "base-WRONG",
            baselineCommitSha: repo.baseCommitSha,
            baselineTreeSha: repo.baseTreeSha,
            commitSha: c1.commitSha,
            treeSha: c1.treeSha,
            idempotencyKey: "manifest-wrong-base",
            outputs: []
          }
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );

    // S5: Superseded spec revision fails closed with WF_STALE_SUPERSEDED_REVISION
    const fixturesSup = createStandardFixtures(repo.baseCommitSha, repo.baseTreeSha, c1.commitSha);
    fixturesSup.features[0].active_spec_revision_id = "rev-2";
    const db5 = createP4T09InMemoryDb(fixturesSup);
    const engine5 = new WorkflowEngine(db5, createFactoryRepositories(db5));
    await assert.rejects(
      () =>
        engine5.completeStaticCheckPass({
          taskId: "task-1",
          attemptId: "att-1",
          expectedSpecRevisionId: "rev-1",
          actor: "worker:unity",
          staticCheckStatus: "pass",
          commitSha: c1.commitSha,
          outputManifest: {
            baselineId: "base-1",
            baselineCommitSha: repo.baseCommitSha,
            baselineTreeSha: repo.baseTreeSha,
            commitSha: c1.commitSha,
            treeSha: c1.treeSha,
            idempotencyKey: "manifest-superseded",
            outputs: []
          }
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_STALE_SUPERSEDED_REVISION"
    );

    // S6: Forged output file SHA-256 fails closed pre-tx with WF_SOURCE_IDENTITY_MISMATCH
    await assert.rejects(
      () =>
        engine4.completeStaticCheckPass({
          taskId: "task-1",
          attemptId: "att-1",
          expectedSpecRevisionId: "rev-1",
          actor: "worker:unity",
          staticCheckStatus: "pass",
          commitSha: c1.commitSha,
          outputManifest: {
            baselineId: "base-1",
            baselineCommitSha: repo.baseCommitSha,
            baselineTreeSha: repo.baseTreeSha,
            commitSha: c1.commitSha,
            treeSha: c1.treeSha,
            idempotencyKey: "manifest-forged-hash",
            worktreePath: repo.dir,
            outputs: [
              {
                relativePath: "Assets/Scripts/Combat.cs",
                artifactType: "source_ref",
                sha256: SHA_FORGED,
                byteLength: c1.byteLength
              }
            ]
          }
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );

    // S6b: Path traversal in manifest entry fails closed
    await assert.rejects(
      () =>
        engine4.completeStaticCheckPass({
          taskId: "task-1",
          attemptId: "att-1",
          expectedSpecRevisionId: "rev-1",
          actor: "worker:unity",
          staticCheckStatus: "pass",
          commitSha: c1.commitSha,
          outputManifest: {
            baselineId: "base-1",
            baselineCommitSha: repo.baseCommitSha,
            baselineTreeSha: repo.baseTreeSha,
            commitSha: c1.commitSha,
            treeSha: c1.treeSha,
            idempotencyKey: "manifest-traversal",
            worktreePath: repo.dir,
            outputs: [
              {
                relativePath: "../escape.cs",
                artifactType: "source_ref",
                sha256: c1.sha256,
                byteLength: c1.byteLength
              }
            ]
          }
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_SOURCE_IDENTITY_MISMATCH"
    );
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// Scenarios 8–10: Non-Build Product Artifact Registration
// ===========================================================================

test("P4-T09 S8–S10: Non-build product artifact registration (source_ref/asset_ref/unity_scene/unity_prefab), immutability, idempotency, and contamination rejection", async () => {
  const repo = createDisposableGitRepo("gf-p4t09-nonbuild-");
  try {
    const c1 = commitFile(
      repo.dir,
      "Assets/Prefabs/Hero.prefab",
      "%YAML 1.1\n--- !u!1 &1\nGameObject: { m_Name: Hero }\n",
      "add hero prefab"
    );
    const fixtures = createStandardFixtures(repo.baseCommitSha, repo.baseTreeSha, c1.commitSha);
    fixtures.tasks[0].current_state = "Human Review";
    fixtures.taskAttempts[0].state = "Human Review";

    const db = createP4T09InMemoryDb(fixtures);
    const repos = createFactoryRepositories(db);
    const guardHook = createReleaseBaselineTier4bGuardHook({
      sourceBaselines: repos.sourceBaselines,
      expectedBaselineId: "base-1"
    });

    // S8: Register unity_prefab with real on-disk SHA-256 verification and Tier 4b guard
    const reg1 = await repos.artifactsRelease.registerVerifiedNonBuildArtifact({
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-1",
      specRevision: "rev-0001",
      snapshotHash: SNAPSHOT_HASH,
      baselineId: "base-1",
      baselineCommitSha: repo.baseCommitSha,
      baselineTreeSha: repo.baseTreeSha,
      taskId: "task-1",
      attemptId: "att-1",
      gitCommitSha: c1.commitSha,
      gitTreeSha: c1.treeSha,
      artifactType: "unity_prefab",
      storageBackend: "local_fs",
      storageRef: "proj/combat-system/unity_prefab/hero.prefab",
      fileName: "Hero.prefab",
      byteLength: c1.byteLength,
      sha256: c1.sha256,
      idempotencyKey: "nb-idem-1",
      sourceFilePath: c1.absPath,
      createdBy: "worker:unity",
      tier4bLockHook: guardHook
    });
    assert.equal(reg1.idempotentReplay, false);
    assert.equal(reg1.artifact.artifactType, "unity_prefab");
    assert.equal(reg1.artifact.signingStatus, "not_applicable");
    assert.equal(reg1.artifact.metadata.baselineId, "base-1");
    assert.equal(db.state.productArtifacts.size, 1);

    // Verify canonical ascending lock order T2 -> T3 -> T4a -> T4b -> T5 -> T6
    assert.deepEqual(db.lockLog.slice(0, 6), [
      "T2:features",
      "T3:spec_revisions",
      "T4a:spec_approvals",
      "T4b:baselines",
      "T5:tasks",
      "T6:task_attempts"
    ]);

    // S9a: Exact idempotent replay returns existing immutable row without duplicate INSERT
    const regReplay = await repos.artifactsRelease.registerVerifiedNonBuildArtifact({
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-1",
      specRevision: "rev-0001",
      snapshotHash: SNAPSHOT_HASH,
      baselineId: "base-1",
      baselineCommitSha: repo.baseCommitSha,
      baselineTreeSha: repo.baseTreeSha,
      taskId: "task-1",
      attemptId: "att-1",
      gitCommitSha: c1.commitSha,
      gitTreeSha: c1.treeSha,
      artifactType: "unity_prefab",
      storageBackend: "local_fs",
      storageRef: "proj/combat-system/unity_prefab/hero.prefab",
      fileName: "Hero.prefab",
      byteLength: c1.byteLength,
      sha256: c1.sha256,
      idempotencyKey: "nb-idem-1",
      createdBy: "worker:unity",
      tier4bLockHook: guardHook
    });
    assert.equal(regReplay.idempotentReplay, true);
    assert.equal(regReplay.artifact.id, reg1.artifact.id);
    assert.equal(db.state.productArtifacts.size, 1);

    // S9b: Conflicting duplicate with same idempotencyKey fails closed with DB_DUPLICATE_CONFLICT
    await assert.rejects(
      () =>
        repos.artifactsRelease.registerVerifiedNonBuildArtifact({
          projectId: "proj-1",
          featureRecordId: "feat-1",
          specRevisionId: "rev-1",
          specRevision: "rev-0001",
          snapshotHash: SNAPSHOT_HASH,
          baselineId: "base-1",
          baselineCommitSha: repo.baseCommitSha,
          baselineTreeSha: repo.baseTreeSha,
          taskId: "task-1",
          attemptId: "att-1",
          gitCommitSha: c1.commitSha,
          artifactType: "unity_scene",
          storageBackend: "local_fs",
          storageRef: "proj/combat-system/unity_scene/level.unity",
          fileName: "Level.unity",
          byteLength: 100,
          sha256: SHA_GOOD_2,
          idempotencyKey: "nb-idem-1",
          createdBy: "worker:unity",
          tier4bLockHook: guardHook
        }),
      (err) => err instanceof RepositoryError && err.code === "DB_DUPLICATE_CONFLICT"
    );

    // S10a: Build artifact type (apk) rejected by non-build registration endpoint
    await assert.rejects(
      () =>
        repos.artifactsRelease.registerVerifiedNonBuildArtifact({
          projectId: "proj-1",
          featureRecordId: "feat-1",
          specRevisionId: "rev-1",
          specRevision: "rev-0001",
          snapshotHash: SNAPSHOT_HASH,
          baselineId: "base-1",
          baselineCommitSha: repo.baseCommitSha,
          baselineTreeSha: repo.baseTreeSha,
          taskId: "task-1",
          attemptId: "att-1",
          gitCommitSha: c1.commitSha,
          artifactType: "apk",
          storageBackend: "local_fs",
          storageRef: "proj/combat-system/apk/game.apk",
          fileName: "game.apk",
          byteLength: 10,
          sha256: SHA_GOOD_1,
          idempotencyKey: "nb-apk-bad",
          createdBy: "worker:unity"
        }),
      (err) => err instanceof RepositoryError && err.code === "DB_CONSTRAINT_VIOLATION"
    );

    // S10b: Forged on-disk SHA-256 rejected with REL_SOURCE_IDENTITY_MISMATCH
    await assert.rejects(
      () =>
        repos.artifactsRelease.registerVerifiedNonBuildArtifact({
          projectId: "proj-1",
          featureRecordId: "feat-1",
          specRevisionId: "rev-1",
          specRevision: "rev-0001",
          snapshotHash: SNAPSHOT_HASH,
          baselineId: "base-1",
          baselineCommitSha: repo.baseCommitSha,
          baselineTreeSha: repo.baseTreeSha,
          taskId: "task-1",
          attemptId: "att-1",
          gitCommitSha: c1.commitSha,
          artifactType: "unity_prefab",
          storageBackend: "local_fs",
          storageRef: "proj/combat-system/unity_prefab/hero2.prefab",
          fileName: "Hero.prefab",
          byteLength: c1.byteLength,
          sha256: SHA_FORGED,
          idempotencyKey: "nb-forged",
          sourceFilePath: c1.absPath,
          createdBy: "worker:unity"
        }),
      (err) => err instanceof ReleaseGateError && err.code === "REL_SOURCE_IDENTITY_MISMATCH"
    );

    // S10c: Quarantined baseline blocks non-build registration with REL_BASELINE_INVALIDATED
    db.addQuarantineEvent("base-1");
    await assert.rejects(
      () =>
        repos.artifactsRelease.registerVerifiedNonBuildArtifact({
          projectId: "proj-1",
          featureRecordId: "feat-1",
          specRevisionId: "rev-1",
          specRevision: "rev-0001",
          snapshotHash: SNAPSHOT_HASH,
          baselineId: "base-1",
          baselineCommitSha: repo.baseCommitSha,
          baselineTreeSha: repo.baseTreeSha,
          taskId: "task-1",
          attemptId: "att-1",
          gitCommitSha: c1.commitSha,
          artifactType: "asset_ref",
          storageBackend: "local_fs",
          storageRef: "proj/combat-system/asset_ref/icon.png",
          fileName: "icon.png",
          byteLength: 50,
          sha256: SHA_GOOD_2,
          idempotencyKey: "nb-quar",
          createdBy: "worker:unity",
          tier4bLockHook: guardHook
        }),
      (err) => err instanceof ReleaseGateError && err.code === "REL_BASELINE_INVALIDATED"
    );

    // S10d: Rejected / cascade-invalidated attempt rejected with REL_ARTIFACT_CONTAMINATED_BY_REWORK
    const fixturesRej = createStandardFixtures(repo.baseCommitSha, repo.baseTreeSha, c1.commitSha);
    fixturesRej.tasks[0].current_state = "Human Review";
    fixturesRej.reviewActions = [
      { id: "ra-1", spec_revision_id: "rev-1", task_id: "task-1", attempt_id: "att-1", decision: "rework" }
    ];
    const dbRej = createP4T09InMemoryDb(fixturesRej);
    const reposRej = createFactoryRepositories(dbRej);
    await assert.rejects(
      () =>
        reposRej.artifactsRelease.registerVerifiedNonBuildArtifact({
          projectId: "proj-1",
          featureRecordId: "feat-1",
          specRevisionId: "rev-1",
          specRevision: "rev-0001",
          snapshotHash: SNAPSHOT_HASH,
          baselineId: "base-1",
          baselineCommitSha: repo.baseCommitSha,
          baselineTreeSha: repo.baseTreeSha,
          taskId: "task-1",
          attemptId: "att-1",
          gitCommitSha: c1.commitSha,
          artifactType: "source_ref",
          storageBackend: "local_fs",
          storageRef: "proj/combat-system/source_ref/a.cs",
          fileName: "a.cs",
          byteLength: 10,
          sha256: SHA_GOOD_1,
          idempotencyKey: "nb-rejected-att",
          createdBy: "worker:unity"
        }),
      (err) => err instanceof ReleaseGateError && err.code === "REL_ARTIFACT_CONTAMINATED_BY_REWORK"
    );
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// Scenarios 11–20: Central evaluateArtifactProvenanceValidity()
// ===========================================================================

test("P4-T09 S11–S20: evaluateArtifactProvenanceValidity() covers clean, remediated, unverified, quarantined, superseded, mismatched, rejected, cascade-invalidated, and post-remediation lineages", async () => {
  const repo = createDisposableGitRepo("gf-p4t09-prov-");
  try {
    const gitInspector = createGitSourceBaselineInspector(new ChildProcessGitRunner(), repo.dir);
    const cTask1Bad = commitFile(repo.dir, "Assets/A.cs", "// v1 bad\n", "task-1 att-1 (will be rejected)");
    const cTask2Dirty = commitFile(repo.dir, "Assets/B.cs", "// built on bad\n", "task-2 att-1 (dirty)");
    const cTask1Fix = commitFile(repo.dir, "Assets/A.cs", "// v2 fixed\n", "task-1 att-2 (rework fix)");
    const cTask2Clean = commitFile(repo.dir, "Assets/B.cs", "// clean rework\n", "task-2 att-2 (clean)");

    const feature = {
      id: "feat-1",
      projectId: "proj-1",
      featureId: "combat-system",
      gitBranch: "feature/p4t09",
      activeSpecRevisionId: "rev-1",
      reviewGateMode: "per_task"
    };
    const revision = {
      id: "rev-1",
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevision: "rev-0001",
      snapshotHash: SNAPSHOT_HASH
    };
    const baseline = {
      id: "base-1",
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-1",
      specRevision: "rev-0001",
      snapshotHash: SNAPSHOT_HASH,
      featureBranch: "feature/p4t09",
      baselineCommitSha: repo.baseCommitSha,
      baselineTreeSha: repo.baseTreeSha,
      verificationMethod: "verified_clean_base",
      remediationSummary: null,
      resolvedInvalidationIds: [],
      actor: "human:owner",
      idempotencyKey: "b-1",
      verifiedAt: new Date().toISOString()
    };
    const specApprovalStatus = { hasApproved: true, hasRejected: false, approvalCount: 1 };

    const tasks = [
      {
        id: "task-1",
        taskKey: "TASK-01",
        specRevisionId: "rev-1",
        currentState: "Completed",
        staticCheckStatus: "pass",
        isMilestone: false,
        isEndOfFeature: false
      },
      {
        id: "task-2",
        taskKey: "TASK-02",
        specRevisionId: "rev-1",
        currentState: "Completed",
        staticCheckStatus: "pass",
        isMilestone: false,
        isEndOfFeature: false
      }
    ];
    const attempts = [
      {
        id: "att-1-bad",
        taskId: "task-1",
        specRevisionId: "rev-1",
        attemptNumber: 1,
        attemptKind: "initial",
        state: "Ready",
        commitSha: cTask1Bad.commitSha,
        staticCheckStatus: "pass",
        rejectedByHuman: true
      },
      {
        id: "att-2-dirty",
        taskId: "task-2",
        specRevisionId: "rev-1",
        attemptNumber: 1,
        attemptKind: "initial",
        state: "Blocked",
        commitSha: cTask2Dirty.commitSha,
        staticCheckStatus: "pass",
        invalidatedByUpstreamRework: true
      },
      {
        id: "att-1-fix",
        taskId: "task-1",
        specRevisionId: "rev-1",
        attemptNumber: 2,
        attemptKind: "rework",
        state: "Completed",
        commitSha: cTask1Fix.commitSha,
        staticCheckStatus: "pass"
      },
      {
        id: "att-2-clean",
        taskId: "task-2",
        specRevisionId: "rev-1",
        attemptNumber: 2,
        attemptKind: "rework",
        state: "Completed",
        commitSha: cTask2Clean.commitSha,
        staticCheckStatus: "pass"
      }
    ];

    const cleanArtifact = {
      id: "art-clean",
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevisionId: "rev-1",
      specRevision: "rev-0001",
      snapshotHash: SNAPSHOT_HASH,
      taskId: "task-2",
      attemptId: "att-2-clean",
      gitCommitSha: cTask2Clean.commitSha,
      artifactType: "apk",
      sha256: SHA_GOOD_1,
      metadata: {
        baselineId: "base-1",
        baselineCommitSha: repo.baseCommitSha,
        baselineTreeSha: repo.baseTreeSha,
        gitTreeSha: cTask2Clean.treeSha
      }
    };

    // S11 & S19b: Clean post-remediation artifact passes full baseline + effective source lineage
    const resClean = await evaluateArtifactProvenanceValidity({
      artifact: cleanArtifact,
      feature,
      revision,
      baseline,
      quarantineEvents: [],
      specApprovalStatus,
      gitInspector,
      tasks,
      attempts,
      directUpstreamTaskIds: ["task-1"],
      requireExplicitBaselineBinding: true
    });
    assert.equal(resClean.valid, true, resClean.reason);
    assert.equal(resClean.errorCode, null);
    assert.equal(resClean.baselineVerdict, "VERIFIED_CLEAN_BASELINE");

    // S12: Remediated A2 baseline accepted
    const resRemediated = await evaluateArtifactProvenanceValidity({
      artifact: cleanArtifact,
      feature,
      revision,
      baseline: {
        ...baseline,
        verificationMethod: "verified_remediation_commit",
        remediationSummary: "Rebased cleanly onto approved commit"
      },
      quarantineEvents: [],
      specApprovalStatus,
      gitInspector,
      tasks,
      attempts,
      directUpstreamTaskIds: ["task-1"]
    });
    assert.equal(resRemediated.valid, true);
    assert.equal(resRemediated.baselineVerdict, "VERIFIED_REMEDIATED_BASELINE");

    // S13: Missing/unverified A2 baseline & stale prior-revision baseline -> REL_BASELINE_UNVERIFIED
    const resUnverified = await evaluateArtifactProvenanceValidity({
      artifact: cleanArtifact,
      feature,
      revision,
      baseline: null,
      quarantineEvents: [],
      specApprovalStatus,
      gitInspector
    });
    assert.equal(resUnverified.valid, false);
    assert.equal(resUnverified.errorCode, "REL_BASELINE_UNVERIFIED");

    const resStalePrior = await evaluateArtifactProvenanceValidity({
      artifact: cleanArtifact,
      feature,
      revision,
      baseline: null,
      priorRevisionBaselines: [{ ...baseline, id: "base-old", specRevisionId: "rev-0" }],
      quarantineEvents: [],
      specApprovalStatus,
      gitInspector
    });
    assert.equal(resStalePrior.valid, false);
    assert.equal(resStalePrior.errorCode, "REL_BASELINE_UNVERIFIED");
    assert.equal(resStalePrior.baselineVerdict, "STALE_BASELINE");

    // S14: Quarantined A2 baseline -> REL_BASELINE_INVALIDATED
    const resQuarantined = await evaluateArtifactProvenanceValidity({
      artifact: cleanArtifact,
      feature,
      revision,
      baseline,
      quarantineEvents: [
        {
          id: "q-1",
          projectId: "proj-1",
          featureRecordId: "feat-1",
          specRevisionId: "rev-1",
          baselineId: "base-1",
          actor: "human:owner",
          reason: "bad upstream commit",
          idempotencyKey: "q-key-1",
          quarantinedAt: new Date().toISOString(),
          invalidatedAt: new Date().toISOString()
        }
      ],
      specApprovalStatus,
      gitInspector
    });
    assert.equal(resQuarantined.valid, false);
    assert.equal(resQuarantined.errorCode, "REL_BASELINE_INVALIDATED");

    // S15: Superseded spec revision -> REL_STALE_SUPERSEDED_REVISION
    const resSuperseded = await evaluateArtifactProvenanceValidity({
      artifact: cleanArtifact,
      feature: { ...feature, activeSpecRevisionId: "rev-2" },
      revision,
      baseline,
      quarantineEvents: [],
      specApprovalStatus,
      gitInspector
    });
    assert.equal(resSuperseded.valid, false);
    assert.equal(resSuperseded.errorCode, "REL_STALE_SUPERSEDED_REVISION");

    // S16: Mismatched baselineId / treeSha -> REL_SOURCE_IDENTITY_MISMATCH
    const resMismatch = await evaluateArtifactProvenanceValidity({
      artifact: {
        ...cleanArtifact,
        metadata: { ...cleanArtifact.metadata, baselineId: "base-other" }
      },
      feature,
      revision,
      baseline,
      quarantineEvents: [],
      specApprovalStatus,
      gitInspector
    });
    assert.equal(resMismatch.valid, false);
    assert.equal(resMismatch.errorCode, "REL_SOURCE_IDENTITY_MISMATCH");

    // S17: Artifact from human-rejected attempt is PERMANENTLY invalidated (never revalidated!)
    const resRejectedAttempt = await evaluateArtifactProvenanceValidity({
      artifact: {
        ...cleanArtifact,
        id: "art-from-rejected",
        taskId: "task-1",
        attemptId: "att-1-bad",
        gitCommitSha: cTask1Bad.commitSha,
        metadata: { baselineId: "base-1" }
      },
      feature,
      revision,
      baseline,
      quarantineEvents: [],
      specApprovalStatus,
      gitInspector,
      tasks,
      attempts
    });
    assert.equal(resRejectedAttempt.valid, false);
    assert.equal(resRejectedAttempt.errorCode, "REL_ARTIFACT_CONTAMINATED_BY_REWORK");

    // S18: Artifact from cascade-invalidated attempt -> REL_ARTIFACT_CONTAMINATED_BY_REWORK
    const resCascadeInvalidated = await evaluateArtifactProvenanceValidity({
      artifact: {
        ...cleanArtifact,
        id: "art-from-cascade-dirty",
        taskId: "task-2",
        attemptId: "att-2-dirty",
        gitCommitSha: cTask2Dirty.commitSha,
        metadata: { baselineId: "base-1" }
      },
      feature,
      revision,
      baseline,
      quarantineEvents: [],
      specApprovalStatus,
      gitInspector,
      tasks,
      attempts
    });
    assert.equal(resCascadeInvalidated.valid, false);
    assert.equal(resCascadeInvalidated.errorCode, "REL_ARTIFACT_CONTAMINATED_BY_REWORK");

    // S19a: Feature-level build artifact descending from UNREMEDIATED rejected commit -> REL_ARTIFACT_CONTAMINATED_BY_REWORK
    const resFeatureDirty = await evaluateArtifactProvenanceValidity({
      artifact: {
        ...cleanArtifact,
        id: "art-feature-dirty",
        taskId: null,
        attemptId: null,
        gitCommitSha: cTask2Dirty.commitSha,
        metadata: { baselineId: "base-1" }
      },
      feature,
      revision,
      baseline,
      quarantineEvents: [],
      specApprovalStatus,
      gitInspector,
      tasks,
      attempts: attempts.slice(0, 2) // no remediation attempts yet
    });
    assert.equal(resFeatureDirty.valid, false);
    assert.equal(resFeatureDirty.errorCode, "REL_ARTIFACT_CONTAMINATED_BY_REWORK");

    // S20: Permanently invalidated artifact ID -> REL_ARTIFACT_CONTAMINATED_BY_REWORK
    const resInvalidatedId = await evaluateArtifactProvenanceValidity({
      artifact: cleanArtifact,
      feature,
      revision,
      baseline,
      quarantineEvents: [],
      specApprovalStatus,
      gitInspector,
      invalidatedArtifactIds: ["art-clean"]
    });
    assert.equal(resInvalidatedId.valid, false);
    assert.equal(resInvalidatedId.errorCode, "REL_ARTIFACT_CONTAMINATED_BY_REWORK");
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// Scenarios 21–28: Build Guard, Release Approve Guard & 3-Phase Release Sign
// ===========================================================================

test("P4-T09 S21–S28: Build promotion guard, guarded release approve, 3-phase release sign, mid-signing quarantine rollback, and identity-verified temp cleanup", async () => {
  const repo = createDisposableGitRepo("gf-p4t09-release-");
  const workDir = mkdtempSync(join(tmpdir(), "gf-p4t09-sign-"));
  try {
    const c1 = commitFile(repo.dir, "Assets/Game.cs", "public class Game {}\n", "task-1 clean");
    const releaseGitInspector = createGitSourceBaselineInspector(
      new ChildProcessGitRunner(),
      repo.dir
    );
    const releaseTasks = [
      {
        id: "task-1",
        taskKey: "TASK-01",
        specRevisionId: "rev-1",
        currentState: "Completed",
        staticCheckStatus: "pass",
        isMilestone: false,
        isEndOfFeature: false
      }
    ];
    const releaseAttempts = [
      {
        id: "att-1",
        taskId: "task-1",
        specRevisionId: "rev-1",
        attemptNumber: 1,
        attemptKind: "initial",
        state: "Completed",
        commitSha: c1.commitSha,
        staticCheckStatus: "pass"
      }
    ];
    const fixtures = createStandardFixtures(repo.baseCommitSha, repo.baseTreeSha, c1.commitSha);
    fixtures.tasks[0].current_state = "Completed";
    fixtures.taskAttempts[0].state = "Completed";

    const db = createP4T09InMemoryDb(fixtures);
    const repos = createFactoryRepositories(db);

    const sourceApkPath = join(workDir, "game-unsigned.apk");
    writeFileSync(sourceApkPath, "unsigned-apk-bytes-v1", "utf8");
    const sourceApkSha256 = sha256FileSync(sourceApkPath);

    // S21a: recordVerifiedBuildAndArtifact succeeds with verified non-quarantined A2 baseline
    const buildGuardHook = createReleaseBaselineTier4bGuardHook({
      sourceBaselines: repos.sourceBaselines,
      expectedBaselineId: "base-1"
    });
    const promoted = await repos.artifactsRelease.recordVerifiedBuildAndArtifact({
      build: {
        projectId: "proj-1",
        featureRecordId: "feat-1",
        specRevisionId: "rev-1",
        specRevision: "rev-0001",
        snapshotHash: SNAPSHOT_HASH,
        taskId: "task-1",
        attemptId: "att-1",
        gitCommitSha: c1.commitSha,
        buildTarget: "android",
        outputFormat: "apk",
        unityVersion: "2022.3.10f1",
        buildConfiguration: "release_candidate",
        buildStatus: "PASS",
        signingStatus: "unsigned",
        summary: "clean build",
        errorSlice: null,
        durationMs: 1200,
        createdBy: "worker:unity"
      },
      artifact: {
        projectId: "proj-1",
        featureRecordId: "feat-1",
        specRevisionId: "rev-1",
        specRevision: "rev-0001",
        snapshotHash: SNAPSHOT_HASH,
        taskId: "task-1",
        attemptId: "att-1",
        gitCommitSha: c1.commitSha,
        artifactType: "apk",
        storageBackend: "local_fs",
        storageRef: "proj/combat-system/apk/game-unsigned.apk",
        fileName: "game-unsigned.apk",
        byteLength: Buffer.byteLength("unsigned-apk-bytes-v1", "utf8"),
        sha256: sourceApkSha256,
        buildTarget: "android",
        unityVersion: "2022.3.10f1",
        buildConfiguration: "release_candidate",
        signingStatus: "unsigned",
        metadata: { baselineId: "base-1" },
        createdBy: "worker:unity"
      },
      tier4bLockHook: buildGuardHook,
      requireActiveSpecRevision: true
    });
    assert.equal(db.state.buildRecords.size, 1);
    assert.equal(db.state.productArtifacts.size, 1);

    // S21b: recordVerifiedBuildAndArtifact rolls back completely on provenance contamination
    await assert.rejects(
      () =>
        repos.artifactsRelease.recordVerifiedBuildAndArtifact({
          build: {
            projectId: "proj-1",
            featureRecordId: "feat-1",
            specRevisionId: "rev-1",
            specRevision: "rev-0001",
            snapshotHash: SNAPSHOT_HASH,
            taskId: "task-1",
            attemptId: "att-1",
            gitCommitSha: c1.commitSha,
            buildTarget: "android",
            outputFormat: "apk",
            unityVersion: "2022.3.10f1",
            buildConfiguration: "release_candidate",
            buildStatus: "PASS",
            signingStatus: "unsigned",
            summary: "contaminated build",
            errorSlice: null,
            durationMs: 1200,
            createdBy: "worker:unity"
          },
          artifact: {
            projectId: "proj-1",
            featureRecordId: "feat-1",
            specRevisionId: "rev-1",
            specRevision: "rev-0001",
            snapshotHash: SNAPSHOT_HASH,
            taskId: "task-1",
            attemptId: "att-1",
            gitCommitSha: c1.commitSha,
            artifactType: "apk",
            storageBackend: "local_fs",
            storageRef: "proj/combat-system/apk/dirty.apk",
            fileName: "dirty.apk",
            byteLength: 10,
            sha256: SHA_GOOD_2,
            buildTarget: "android",
            unityVersion: "2022.3.10f1",
            buildConfiguration: "release_candidate",
            signingStatus: "unsigned",
            metadata: { baselineId: "base-1" },
            createdBy: "worker:unity"
          },
          tier4bLockHook: buildGuardHook,
          provenanceValidator: async () => {
            throw new ReleaseGateError(
              "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
              "Upstream attempt was rejected."
            );
          }
        }),
      (err) => err instanceof ReleaseGateError && err.code === "REL_ARTIFACT_CONTAMINATED_BY_REWORK"
    );
    assert.equal(db.state.buildRecords.size, 1, "Failed build promotion must roll back build_records");
    assert.equal(db.state.productArtifacts.size, 1, "Failed build promotion must roll back product_artifacts");

    const featureObj = {
      id: "feat-1",
      projectId: "proj-1",
      featureId: "combat-system",
      gitBranch: "feature/p4t09",
      activeSpecRevisionId: "rev-1",
      reviewGateMode: "per_task"
    };
    const revisionObj = {
      id: "rev-1",
      projectId: "proj-1",
      featureRecordId: "feat-1",
      specRevision: "rev-0001",
      snapshotHash: SNAPSHOT_HASH
    };
    const policy = {
      ...DEFAULT_RELEASE_SIGNING_POLICY,
      signingEnabled: true,
      requireVerifiedApproverIdentity: true
    };

    // S22: executeGuardedReleaseApprove succeeds for human actor and rejects non-human actor
    await assert.rejects(
      () =>
        executeGuardedReleaseApprove({
          artifactsRelease: repos.artifactsRelease,
          sourceBaselines: repos.sourceBaselines,
          feature: featureObj,
          revision: revisionObj,
          artifact: promoted.artifact,
          gitInspector: releaseGitInspector,
          tasks: releaseTasks,
          attempts: releaseAttempts,
          releaseChannel: "internal-qa",
          decision: "approved",
          actor: "codex",
          identityAssuranceLevel: "verified_ci_oidc",
          note: "bot try",
          idempotencyKey: "rel-app-bot"
        }),
      (err) => err instanceof WorkflowError && err.code === "WF_UNAUTHORIZED_ACTOR"
    );

    const approveRes = await executeGuardedReleaseApprove({
      artifactsRelease: repos.artifactsRelease,
      sourceBaselines: repos.sourceBaselines,
      feature: featureObj,
      revision: revisionObj,
      artifact: promoted.artifact,
      gitInspector: releaseGitInspector,
      tasks: releaseTasks,
      attempts: releaseAttempts,
      releaseChannel: "internal-qa",
      decision: "approved",
      actor: "human:release-manager",
      identityAssuranceLevel: "verified_ci_oidc",
      note: "approved for internal",
      idempotencyKey: "rel-app-1"
    });
    assert.equal(approveRes.approval.decision, "approved");
    assert.equal(approveRes.provenance.valid, true);

    // S25: 3-phase release sign happy path commits signed artifact + PASS signing event
    const signedPathHappy = join(workDir, "game-signed-happy.apk");
    const signHappy = await executeGuardedReleaseSign({
      artifactsRelease: repos.artifactsRelease,
      sourceBaselines: repos.sourceBaselines,
      policy,
      feature: featureObj,
      revision: revisionObj,
      artifact: promoted.artifact,
      gitInspector: releaseGitInspector,
      tasks: releaseTasks,
      attempts: releaseAttempts,
      linkedBuild: promoted.build,
      sourceArtifactPath: sourceApkPath,
      specApproved: true,
      humanReviewCompleted: true,
      releaseChannel: "internal-qa",
      releaseApproval: approveRes.approval,
      actor: "human:release-manager",
      signArtifact: async () => {
        writeFileSync(signedPathHappy, "signed-apk-happy-bytes", "utf8");
        return {
          status: "PASS",
          executed: true,
          errorCode: null,
          summary: "mock signed happy",
          signingTool: "apksigner",
          signingKeyRole: "direct_release_key",
          sourceArtifactId: promoted.artifact.id,
          sourceArtifactSha256: sourceApkSha256,
          signedArtifactPath: signedPathHappy,
          signedArtifactSha256: sha256FileSync(signedPathHappy),
          releaseApprovalId: approveRes.approval.id,
          releaseChannel: "internal-qa",
          signatureVerified: true,
          verifiedSignerSha256: "9".repeat(64),
          verifiedSignerSubject: "CN=Test",
          strippedExistingSignatureFiles: [],
          apkAlignedBeforeSigning: true,
          published: false,
          publishAuthorizationRequired: true,
          completedAtUtc: new Date().toISOString()
        };
      }
    });
    assert.equal(signHappy.signResult.status, "PASS");
    assert.equal(signHappy.phaseBInvoked, true);
    assert.equal(signHappy.phaseCRolledBack, false);
    assert.ok(signHappy.signedArtifact);
    assert.equal(signHappy.signingEvent.status, "PASS");
    assert.equal(db.state.signingEvents.size, 1);

    // S26: Mid-signing quarantine race (quarantine commits DURING Phase B) -> Phase C rolls back PASS
    //      and unlinks ONLY the unpromoted temp signed file via unlinkRegularFileIfIdentityMatches!
    const tempSignedRacePath = join(workDir, "game-signed-race-temp.apk");
    const signRace = await executeGuardedReleaseSign({
      artifactsRelease: repos.artifactsRelease,
      sourceBaselines: repos.sourceBaselines,
      policy,
      feature: featureObj,
      revision: revisionObj,
      artifact: promoted.artifact,
      gitInspector: releaseGitInspector,
      tasks: releaseTasks,
      attempts: releaseAttempts,
      linkedBuild: promoted.build,
      sourceArtifactPath: sourceApkPath,
      specApproved: true,
      humanReviewCompleted: true,
      releaseChannel: "internal-qa",
      releaseApproval: approveRes.approval,
      actor: "human:release-manager",
      signArtifact: async () => {
        // Phase B writes unpromoted temp signed output, AND concurrently human quarantines baseline!
        writeFileSync(tempSignedRacePath, "signed-apk-race-temp-bytes", "utf8");
        db.addQuarantineEvent("base-1", "rev-1", "q-mid-sign-1");
        return {
          status: "PASS",
          executed: true,
          errorCode: null,
          summary: "mock signed during race",
          signingTool: "apksigner",
          signingKeyRole: "direct_release_key",
          sourceArtifactId: promoted.artifact.id,
          sourceArtifactSha256: sourceApkSha256,
          signedArtifactPath: tempSignedRacePath,
          signedArtifactSha256: sha256FileSync(tempSignedRacePath),
          releaseApprovalId: approveRes.approval.id,
          releaseChannel: "internal-qa",
          signatureVerified: true,
          verifiedSignerSha256: "9".repeat(64),
          verifiedSignerSubject: "CN=Test",
          strippedExistingSignatureFiles: [],
          apkAlignedBeforeSigning: true,
          published: false,
          publishAuthorizationRequired: true,
          completedAtUtc: new Date().toISOString()
        };
      }
    });

    assert.equal(signRace.phaseBInvoked, true);
    assert.equal(signRace.phaseCRolledBack, true);
    assert.equal(signRace.signResult.status, "FAIL");
    assert.equal(signRace.signResult.errorCode, "REL_BASELINE_INVALIDATED");
    assert.equal(signRace.signedArtifact, null);
    assert.equal(signRace.signingEvent, null);
    assert.equal(db.state.signingEvents.size, 1, "Phase C rollback must NOT persist a second PASS signing_event");
    assert.equal(db.state.productArtifacts.size, 2, "Phase C rollback must NOT persist an orphaned signed artifact");
    assert.equal(existsSync(tempSignedRacePath), false, "Unpromoted temp signed file must be safely unlinked");
    assert.equal(existsSync(sourceApkPath), true, "Source artifact MUST NEVER be deleted");
    assert.equal(existsSync(signedPathHappy), true, "Already-promoted signed artifact MUST NEVER be deleted");
    assert.deepEqual(signRace.cleanup.deletedPaths, [tempSignedRacePath]);

    // S23: After baseline quarantine, release approve (approved) is BLOCKED with REL_BASELINE_INVALIDATED,
    //      while human rejection (rejected) remains allowed!
    await assert.rejects(
      () =>
        executeGuardedReleaseApprove({
          artifactsRelease: repos.artifactsRelease,
          sourceBaselines: repos.sourceBaselines,
          feature: featureObj,
          revision: revisionObj,
          artifact: promoted.artifact,
          gitInspector: releaseGitInspector,
          tasks: releaseTasks,
          attempts: releaseAttempts,
          releaseChannel: "production",
          decision: "approved",
          actor: "human:release-manager",
          identityAssuranceLevel: "verified_ci_oidc",
          note: "try approve after quarantine",
          idempotencyKey: "rel-app-post-quar"
        }),
      (err) => err instanceof ReleaseGateError && err.code === "REL_BASELINE_INVALIDATED"
    );

    const rejectRes = await executeGuardedReleaseApprove({
      artifactsRelease: repos.artifactsRelease,
      sourceBaselines: repos.sourceBaselines,
      feature: featureObj,
      revision: revisionObj,
      artifact: promoted.artifact,
      gitInspector: releaseGitInspector,
      tasks: releaseTasks,
      attempts: releaseAttempts,
      releaseChannel: "production",
      decision: "rejected",
      actor: "human:release-manager",
      identityAssuranceLevel: "verified_ci_oidc",
      note: "explicit human rejection after quarantine",
      idempotencyKey: "rel-rej-post-quar"
    });
    assert.equal(rejectRes.approval.decision, "rejected");

    // S24: Phase A blocks BEFORE invoking Phase B signing port after quarantine (REL_BASELINE_INVALIDATED)
    let phaseBCalledAfterQuarantine = false;
    const signBlockedPhaseA = await executeGuardedReleaseSign({
      artifactsRelease: repos.artifactsRelease,
      sourceBaselines: repos.sourceBaselines,
      policy,
      feature: featureObj,
      revision: revisionObj,
      artifact: promoted.artifact,
      gitInspector: releaseGitInspector,
      tasks: releaseTasks,
      attempts: releaseAttempts,
      linkedBuild: promoted.build,
      sourceArtifactPath: sourceApkPath,
      specApproved: true,
      humanReviewCompleted: true,
      releaseChannel: "internal-qa",
      releaseApproval: approveRes.approval,
      actor: "human:release-manager",
      signArtifact: async () => {
        phaseBCalledAfterQuarantine = true;
        throw new Error("Phase B must NOT be invoked when Phase A detects quarantined baseline!");
      }
    });
    assert.equal(phaseBCalledAfterQuarantine, false);
    assert.equal(signBlockedPhaseA.phaseBInvoked, false);
    assert.equal(signBlockedPhaseA.signResult.status, "BLOCKED");
    assert.equal(signBlockedPhaseA.signResult.errorCode, "REL_BASELINE_INVALIDATED");

    // S27 & S28: Phase C contamination rollback + identity-mismatch refusal to unlink replaced file
    // Reset quarantine to test Phase C rework contamination + file replacement cleanup refusal
    db.state.auditEvents = db.state.auditEvents.filter(
      (ev) => ev.event_type !== SOURCE_BASELINE_AUDIT_EVENT_TYPES.INVALIDATED
    );
    const tempSignedSwappedPath = join(workDir, "game-signed-swapped.apk");
    const signSwapped = await executeGuardedReleaseSign({
      artifactsRelease: repos.artifactsRelease,
      sourceBaselines: repos.sourceBaselines,
      policy,
      feature: featureObj,
      revision: revisionObj,
      artifact: promoted.artifact,
      gitInspector: releaseGitInspector,
      tasks: releaseTasks,
      attempts: releaseAttempts,
      linkedBuild: promoted.build,
      sourceArtifactPath: sourceApkPath,
      specApproved: true,
      humanReviewCompleted: true,
      releaseChannel: "internal-qa",
      releaseApproval: approveRes.approval,
      actor: "human:release-manager",
      signArtifact: async () => {
        writeFileSync(tempSignedSwappedPath, "original-temp-signed-bytes", "utf8");
        return {
          status: "PASS",
          executed: true,
          errorCode: null,
          summary: "mock signed before swap",
          signingTool: "apksigner",
          signingKeyRole: "direct_release_key",
          sourceArtifactId: promoted.artifact.id,
          sourceArtifactSha256: sourceApkSha256,
          signedArtifactPath: tempSignedSwappedPath,
          signedArtifactSha256: sha256FileSync(tempSignedSwappedPath),
          releaseApprovalId: approveRes.approval.id,
          releaseChannel: "internal-qa",
          signatureVerified: true,
          verifiedSignerSha256: "9".repeat(64),
          verifiedSignerSubject: "CN=Test",
          strippedExistingSignatureFiles: [],
          apkAlignedBeforeSigning: true,
          published: false,
          publishAuthorizationRequired: true,
          completedAtUtc: new Date().toISOString()
        };
      },
      revalidateInPhaseCTx: async () => {
        // Simulate external replacement of the temp file before Phase C fails with rework contamination
        unlinkSync(tempSignedSwappedPath);
        writeFileSync(tempSignedSwappedPath, "unrelated-user-file-bytes-DO-NOT-DELETE", "utf8");
        throw new ReleaseGateError(
          "REL_ARTIFACT_CONTAMINATED_BY_REWORK",
          "Rework invalidation committed before Phase C commit."
        );
      }
    });

    assert.equal(signSwapped.phaseCRolledBack, true);
    assert.equal(signSwapped.signResult.status, "FAIL");
    assert.equal(signSwapped.signResult.errorCode, "REL_ARTIFACT_CONTAMINATED_BY_REWORK");
    assert.equal(
      existsSync(tempSignedSwappedPath),
      true,
      "Replaced file with changed identity/SHA-256 MUST NOT be unlinked!"
    );
    assert.equal(
      readFileSync(tempSignedSwappedPath, "utf8"),
      "unrelated-user-file-bytes-DO-NOT-DELETE"
    );
    assert.deepEqual(signSwapped.cleanup.deletedPaths, []);
    assert.deepEqual(signSwapped.cleanup.skippedPaths, [tempSignedSwappedPath]);
    assert.ok(signSwapped.cleanup.limitations.length >= 1);

    // S27b: Symlink substitution check (skip gracefully only if OS denies symlink privilege)
    const symlinkTarget = join(workDir, "protected-target.txt");
    writeFileSync(symlinkTarget, "do-not-unlink-via-symlink", "utf8");
    const symlinkTemp = join(workDir, "game-signed-symlink-test.apk");
    let symlinkCreated = false;
    try {
      const signSymlink = await executeGuardedReleaseSign({
        artifactsRelease: repos.artifactsRelease,
        sourceBaselines: repos.sourceBaselines,
        policy,
        feature: featureObj,
        revision: revisionObj,
        artifact: promoted.artifact,
        gitInspector: releaseGitInspector,
        tasks: releaseTasks,
        attempts: releaseAttempts,
        linkedBuild: promoted.build,
        sourceArtifactPath: sourceApkPath,
        specApproved: true,
        humanReviewCompleted: true,
        releaseChannel: "internal-qa",
        releaseApproval: approveRes.approval,
        actor: "human:release-manager",
        signArtifact: async () => {
          writeFileSync(symlinkTemp, "ephemeral-before-symlink", "utf8");
          return {
            status: "PASS",
            executed: true,
            errorCode: null,
            summary: "mock signed before symlink swap",
            signingTool: "apksigner",
            signingKeyRole: "direct_release_key",
            sourceArtifactId: promoted.artifact.id,
            sourceArtifactSha256: sourceApkSha256,
            signedArtifactPath: symlinkTemp,
            signedArtifactSha256: sha256FileSync(symlinkTemp),
            releaseApprovalId: approveRes.approval.id,
            releaseChannel: "internal-qa",
            signatureVerified: true,
            verifiedSignerSha256: "9".repeat(64),
            verifiedSignerSubject: "CN=Test",
            strippedExistingSignatureFiles: [],
            apkAlignedBeforeSigning: true,
            published: false,
            publishAuthorizationRequired: true,
            completedAtUtc: new Date().toISOString()
          };
        },
        revalidateInPhaseCTx: async () => {
          unlinkSync(symlinkTemp);
          try {
            symlinkSync(symlinkTarget, symlinkTemp);
            symlinkCreated = true;
          } catch {
            // Windows without Developer Mode may disallow symlink creation; write distinct file instead
            writeFileSync(symlinkTemp, "different-content-no-symlink-priv", "utf8");
          }
          throw new ReleaseGateError("REL_BASELINE_INVALIDATED", "Quarantined before Phase C commit.");
        }
      });
      assert.equal(signSymlink.phaseCRolledBack, true);
      assert.equal(existsSync(symlinkTarget), true);
      assert.equal(readFileSync(symlinkTarget, "utf8"), "do-not-unlink-via-symlink");
      assert.deepEqual(signSymlink.cleanup.deletedPaths, []);
      if (symlinkCreated) {
        assert.deepEqual(signSymlink.cleanup.skippedPaths, [symlinkTemp]);
      }
    } finally {
      // cleaned up below
    }
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});
