import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ChildProcessGitRunner,
  ContextError,
  ScopeDiffGuardrails,
  StatelessTaskPacketBuilder,
  buildVerifiedUpstreamContext,
  createGitSourceBaselineInspector
} from "../dist/index.js";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const FEATURE_ID = "22222222-2222-4222-8222-222222222222";
const REV1_ID = "33333333-3333-4333-8333-333333333331";
const REV2_ID = "33333333-3333-4333-8333-333333333332";
const SNAP1 = "a".repeat(64);
const T01_ID = "44444444-4444-4444-8444-444444444401";
const T02_ID = "44444444-4444-4444-8444-444444444402";
const T03_ID = "44444444-4444-4444-8444-444444444403";
const RUN3_ID = "55555555-5555-4555-8555-555555555503";
const ATT1_ID = "66666666-6666-4666-8666-666666666601";
const ATT1_RW_ID = "66666666-6666-4666-8666-666666666611";
const ATT2_ID = "66666666-6666-4666-8666-666666666602";
const ATT3_ID = "66666666-6666-4666-8666-666666666603";

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function sha256Text(text) {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function createUnityWorktreeSandbox() {
  const dir = mkdtempSync(join(tmpdir(), "gf-p4t08-wt-"));
  runGit(dir, ["init", "-b", "main"]);
  runGit(dir, ["config", "user.name", "Factory P4T08 Test"]);
  runGit(dir, ["config", "user.email", "p4t08@example.invalid"]);

  mkdirSync(join(dir, "Assets", "Scripts", "Core"), { recursive: true });
  mkdirSync(join(dir, "Assets", "Scripts", "UI"), { recursive: true });
  mkdirSync(join(dir, "Assets", "Scenes"), { recursive: true });
  mkdirSync(join(dir, "Assets", "Prefabs"), { recursive: true });

  writeFileSync(join(dir, "Assets", "Scripts", "Core", "Base.cs"), "namespace Game.Core {\n  public class Base {}\n}\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "C0 clean base"]);
  const c0 = runGit(dir, ["rev-parse", "HEAD"]);
  const c0Tree = runGit(dir, ["rev-parse", "HEAD^{tree}"]);

  runGit(dir, ["checkout", "-b", "feat/market-stall"]);

  const marketV1 = [
    "namespace Game.Market",
    "{",
    "  public interface IMarketService",
    "  {",
    "    public int ComputePrice(int itemId);",
    "    public bool IsOpen { get; }",
    "  }",
    "  public class MarketService : IMarketService",
    "  {",
    "    // Raw body comment should never leak as instructions",
    "    public int ComputePrice(int itemId) => -1;",
    "    public bool IsOpen { get; private set; }",
    "  }",
    "}"
  ].join("\n") + "\n";
  writeFileSync(join(dir, "Assets", "Scripts", "Core", "MarketService.cs"), marketV1, "utf8");
  writeFileSync(join(dir, "Assets", "Scripts", "Core", "MarketService.cs.meta"), "fileFormatVersion: 2\nguid: 123456\n", "utf8");
  writeFileSync(join(dir, "Assets", "Scenes", "Market.unity"), "%YAML 1.1\n--- !u!29 &1\n", "utf8");
  writeFileSync(join(dir, "Assets", "Prefabs", "Stall.prefab"), "%YAML 1.1\n--- !u!1 &1\n", "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "C1 T01 initial (buggy)"]);
  const c1 = runGit(dir, ["rev-parse", "HEAD"]);

  // Rework commit C2 (post-remediation valid T01!)
  const marketV2 = [
    "namespace Game.Market",
    "{",
    "  public interface IMarketService",
    "  {",
    "    public int ComputePrice(int itemId);",
    "    public bool IsOpen { get; }",
    "  }",
    "  public class MarketService : IMarketService",
    "  {",
    "    public int ComputePrice(int itemId) => itemId > 0 ? itemId * 10 : 10;",
    "    public bool IsOpen { get; private set; }",
    "    public string GetCurrencyCode() => \"GOLD\";",
    "  }",
    "}"
  ].join("\n") + "\n";
  writeFileSync(join(dir, "Assets", "Scripts", "Core", "MarketService.cs"), marketV2, "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "C2 T01 rework (fixed)"]);
  const c2 = runGit(dir, ["rev-parse", "HEAD"]);

  // Second upstream T02 file (for multi-upstream ordering & byte-budget tests)
  const inventoryCode = [
    "namespace Game.Inventory",
    "{",
    "  public class PlayerInventory",
    "  {",
    "    public int GoldBalance { get; private set; }",
    "    public bool TrySpendGold(int amount) => amount >= 0 && GoldBalance >= amount;",
    "    public void AddItem(string sku, int quantity) {}",
    "  }",
    "}"
  ].join("\n") + "\n";
  writeFileSync(join(dir, "Assets", "Scripts", "Core", "PlayerInventory.cs"), inventoryCode, "utf8");
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "C3 T02 inventory"]);
  const c3 = runGit(dir, ["rev-parse", "HEAD"]);

  // Downstream T03 writable target file
  writeFileSync(
    join(dir, "Assets", "Scripts", "UI", "MarketHud.cs"),
    "namespace Game.UI {\n  public class MarketHud {}\n}\n",
    "utf8"
  );
  runGit(dir, ["add", "."]);
  runGit(dir, ["commit", "-m", "C4 scaffold T03 HUD"]);
  const c4 = runGit(dir, ["rev-parse", "HEAD"]);

  const gitInspector = createGitSourceBaselineInspector(new ChildProcessGitRunner(), dir);
  return {
    dir,
    c0,
    c0Tree,
    c1,
    c2,
    c3,
    c4,
    marketV2Sha: sha256Text(marketV2),
    inventorySha: sha256Text(inventoryCode),
    gitInspector,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function createPacketBuilderFixture(sandbox, options = {}) {
  const downstreamTask = {
    id: T03_ID,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevisionId: REV1_ID,
    taskKey: "T03",
    title: "Implement Market HUD",
    kind: "code_scene",
    complexity: "core_complex",
    handler: "codex",
    scope: ["Assets/Scripts/UI/MarketHud.cs"],
    acceptance: ["HUD binds IMarketService and PlayerInventory."],
    outputs: null,
    maxTokens: 8000,
    maxTurns: 4,
    compileRetries: 2,
    priority: 20,
    isMilestone: false,
    isEndOfFeature: false,
    requiresHumanReview: true,
    currentState: "Ready",
    staticCheckStatus: null,
    latestCommitSha: null,
    createdAt: "2026-11-24T00:00:00.000Z",
    updatedAt: "2026-11-24T00:00:00.000Z"
  };

  const downstreamAttempt = {
    id: ATT3_ID,
    taskRunId: RUN3_ID,
    taskId: T03_ID,
    specRevisionId: REV1_ID,
    attemptNumber: 1,
    attemptKind: "initial",
    state: "Ready",
    idempotencyKey: "att-t03-1",
    humanFeedback: null,
    sourceReviewActionId: null,
    errorSlice: null,
    beforeTaskRef: sandbox.c3,
    commitSha: null,
    startedAt: null,
    finishedAt: null,
    createdAt: "2026-11-24T00:00:00.000Z",
    updatedAt: "2026-11-24T00:00:00.000Z"
  };

  const repos = {
    tasks: {
      async getTaskById(id) {
        return id === T03_ID ? downstreamTask : undefined;
      },
      async getAttemptById(id) {
        return id === ATT3_ID ? downstreamAttempt : undefined;
      },
      async getLatestAttemptForTask(taskId) {
        return taskId === T03_ID ? downstreamAttempt : undefined;
      }
    }
  };
  const workflow = {
    async assertSpecRevisionApproved() {
      return { id: "appr-1", decision: "approved" };
    }
  };

  const builder = new StatelessTaskPacketBuilder({ repos, workflow });

  const feature = {
    id: FEATURE_ID,
    projectId: PROJECT_ID,
    featureId: "market-stall",
    gitBranch: "feat/market-stall",
    activeSpecRevisionId: options.activeSpecRevisionId ?? REV1_ID,
    reviewGateMode: options.reviewGateMode ?? "per_task"
  };
  const revision = {
    id: REV1_ID,
    projectId: PROJECT_ID,
    featureRecordId: FEATURE_ID,
    specRevision: "rev-0001",
    snapshotHash: SNAP1
  };
  const baseline =
    options.baseline !== undefined
      ? options.baseline
      : {
          id: "base-rev1",
          projectId: PROJECT_ID,
          featureRecordId: FEATURE_ID,
          specRevisionId: REV1_ID,
          specRevision: "rev-0001",
          snapshotHash: SNAP1,
          featureBranch: "feat/market-stall",
          baselineCommitSha: sandbox.c0,
          baselineTreeSha: sandbox.c0Tree,
          verificationMethod: options.verificationMethod ?? "verified_clean_base",
          remediationSummary: options.verificationMethod === "verified_remediation_commit" ? "Remediated base" : null,
          resolvedInvalidationIds: [],
          actor: "human-owner",
          idempotencyKey: "base:rev1",
          verifiedAt: "2026-11-24T00:00:00.000Z"
        };

  const tasks = [
    { id: T01_ID, taskKey: "T01", specRevisionId: REV1_ID, currentState: "Completed", staticCheckStatus: "pass", isMilestone: false, isEndOfFeature: false },
    { id: T02_ID, taskKey: "T02", specRevisionId: REV1_ID, currentState: "Completed", staticCheckStatus: "pass", isMilestone: false, isEndOfFeature: false },
    { id: T03_ID, taskKey: "T03", specRevisionId: REV1_ID, currentState: "Ready", staticCheckStatus: null, isMilestone: false, isEndOfFeature: false }
  ];
  const attempts = [
    { id: ATT1_ID, taskId: T01_ID, specRevisionId: REV1_ID, attemptNumber: 1, attemptKind: "initial", state: "Human Review", commitSha: sandbox.c1, staticCheckStatus: "pass", rejectedByHuman: true },
    { id: ATT1_RW_ID, taskId: T01_ID, specRevisionId: REV1_ID, attemptNumber: 2, attemptKind: "rework", state: "Completed", commitSha: sandbox.c2, staticCheckStatus: "pass" },
    { id: ATT2_ID, taskId: T02_ID, specRevisionId: REV1_ID, attemptNumber: 1, attemptKind: "initial", state: "Completed", commitSha: sandbox.c3, staticCheckStatus: "pass" }
  ];

  const upstreamRequest = {
    feature,
    revision,
    baseline,
    quarantineEvents: options.quarantineEvents ?? [],
    tasks,
    attempts,
    directUpstreamTaskIds: [T01_ID, T02_ID],
    upstreamFilePathsByTaskId: {
      [T01_ID]: [
        "Assets/Scripts/Core/MarketService.cs",
        "Assets/Scripts/Core/MarketService.cs.meta",
        "Assets/Scenes/Market.unity",
        "Assets/Prefabs/Stall.prefab"
      ],
      [T02_ID]: ["Assets/Scripts/Core/PlayerInventory.cs"]
    },
    expectedFileHashes: {
      "Assets/Scripts/Core/MarketService.cs": sandbox.marketV2Sha,
      "Assets/Scripts/Core/PlayerInventory.cs": sandbox.inventorySha
    },
    gitInspector: sandbox.gitInspector,
    maxUpstreamContextBytes: options.maxUpstreamContextBytes ?? 16_384
  };

  return { builder, downstreamTask, downstreamAttempt, upstreamRequest };
}

// =============================================================================
// TEST 1: Valid Active-Revision Upstream Context (Clean & Remediated Baseline),
//         Deterministic C# Signatures, YAML Exclusion, allowedPaths === task.scope,
//         Single-Task Backward Compatibility, and Guardrail Write Rejection
// =============================================================================
test("P4-T08 #1-#3, #10-#12, #16, #19-#22: Builds hash-verified read-only C# upstream context after remediation, excludes .unity/.prefab/.meta, preserves allowedPaths===task.scope, preserves single-task compat, and rejects upstream write attempts via guardrails", async () => {
  const sb = createUnityWorktreeSandbox();
  try {
    const { builder, downstreamTask, upstreamRequest } = createPacketBuilderFixture(sb);

    // 1. Single-task backward compatibility: omitting upstreamContext produces packet without upstreamContext field
    const legacyPacket = await builder.buildTaskPacket({
      worktreePath: sb.dir,
      taskId: T03_ID,
      attemptId: ATT3_ID,
      expectedSpecRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP1,
      policyVersion: "1.0",
      unityEditorVersion: "6000.3.28f1",
      toolAllowlist: ["apply_patch"]
    });
    assert.equal(legacyPacket.upstreamContext, undefined);
    assert.deepEqual(legacyPacket.allowedPaths, ["Assets/Scripts/UI/MarketHud.cs"]);

    // 2. Multi-task packet WITH verified upstreamContext (clean baseline + post-remediation T01 C2 + T02 C3)
    const packet = await builder.buildTaskPacket({
      worktreePath: sb.dir,
      taskId: T03_ID,
      attemptId: ATT3_ID,
      expectedSpecRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP1,
      policyVersion: "1.0",
      unityEditorVersion: "6000.3.28f1",
      toolAllowlist: ["apply_patch"],
      upstreamContext: upstreamRequest
    });

    // CENTRAL P4-T08 INVARIANT: allowedPaths === task.scope (upstream paths NEVER merged!)
    assert.deepEqual(packet.allowedPaths, ["Assets/Scripts/UI/MarketHud.cs"]);
    assert.equal(packet.allowedPaths.includes("Assets/Scripts/Core/MarketService.cs"), false);
    assert.equal(packet.allowedPaths.includes("Assets/Scripts/Core/PlayerInventory.cs"), false);

    assert.ok(packet.upstreamContext !== undefined);
    assert.equal(packet.upstreamContext.readOnly, true);
    assert.equal(packet.upstreamContext.baselineVerdict, "VERIFIED_CLEAN_BASELINE");
    assert.equal(packet.upstreamContext.truncated, false);
    assert.equal(packet.upstreamContext.entries.length, 2);
    assert.deepEqual(
      packet.upstreamContext.entries.map((e) => e.taskKey),
      ["T01", "T02"]
    );

    // T01 entry reflects post-remediation attempt #2 (C2), exact verified SHA-256, and extracted C# signatures!
    const t01Entry = packet.upstreamContext.entries[0];
    assert.equal(t01Entry.attemptId, ATT1_RW_ID);
    assert.equal(t01Entry.commitSha, sb.c2);
    assert.equal(t01Entry.files.length, 1);
    assert.equal(t01Entry.files[0].path, "Assets/Scripts/Core/MarketService.cs");
    assert.equal(t01Entry.files[0].sha256, sb.marketV2Sha);
    assert.equal(t01Entry.files[0].readOnly, true);
    const sigNames = t01Entry.files[0].symbols.map((s) => s.name);
    assert.ok(sigNames.includes("Game.Market"));
    assert.ok(sigNames.includes("IMarketService"));
    assert.ok(sigNames.includes("ComputePrice"));
    assert.ok(sigNames.includes("GetCurrencyCode"));

    // .unity, .prefab, .meta MUST be excluded with explicit diagnostics (ADR-08)!
    const serialized = JSON.stringify(packet.upstreamContext);
    assert.equal(serialized.includes("%YAML 1.1"), false);
    assert.equal(serialized.includes("fileFormatVersion"), false);
    const excludedDiags = packet.upstreamContext.diagnostics.filter((d) => d.code === "OMITTED_EXCLUDED_FILE");
    assert.equal(excludedDiags.length, 3);

    // 3. Verified remediated baseline verdict propagation
    const remediated = await buildVerifiedUpstreamContext({
      worktreePath: sb.dir,
      targetTaskId: T03_ID,
      targetTaskKey: "T03",
      targetSpecRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP1,
      request: {
        ...upstreamRequest,
        baseline: {
          ...upstreamRequest.baseline,
          verificationMethod: "verified_remediation_commit",
          remediationSummary: "Human-verified remediation commit"
        }
      }
    });
    assert.equal(remediated.baselineVerdict, "VERIFIED_REMEDIATED_BASELINE");

    // 4. Empty directUpstreamTaskIds -> valid empty upstreamContext
    const emptyCtx = await buildVerifiedUpstreamContext({
      worktreePath: sb.dir,
      targetTaskId: T03_ID,
      targetTaskKey: "T03",
      targetSpecRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP1,
      request: {
        ...upstreamRequest,
        directUpstreamTaskIds: []
      }
    });
    assert.deepEqual(emptyCtx.entries, []);
    assert.equal(emptyCtx.truncated, false);

    // 5. Guardrails MUST reject a downstream worker attempting to write to an upstream read-only file!
    writeFileSync(
      join(sb.dir, "Assets", "Scripts", "Core", "MarketService.cs"),
      "public class MarketService { /* unauthorized edit by T03 */ }\n",
      "utf8"
    );
    const guardrails = new ScopeDiffGuardrails();
    const evalRes = await guardrails.evaluateWorktreeChanges({
      projectId: PROJECT_ID,
      featureRecordId: FEATURE_ID,
      specRevisionId: REV1_ID,
      taskId: downstreamTask.id,
      taskKey: downstreamTask.taskKey,
      attemptId: ATT3_ID,
      worktreePath: sb.dir,
      taskScope: packet.allowedPaths, // strictly task.scope!
      actor: "worker-t03",
      persistAuditEvidence: false
    });
    assert.equal(evalRes.allowed, false);
    assert.ok(
      evalRes.violations.some((v) => v.path === "Assets/Scripts/Core/MarketService.cs"),
      "Guardrail MUST reject write to upstream read-only path outside task.scope"
    );
  } finally {
    sb.cleanup();
  }
});

// =============================================================================
// TEST 2: Fail-Closed Governance — Missing/Quarantined Baseline, Superseded Revision,
//         Rejected/Invalidated/Unaccounted Lineage, Non-Upstream Selection, Tampered Hash
// =============================================================================
test("P4-T08 #4-#10, #13, #23: Fails closed on missing/quarantined baseline, superseded revision, rejected/invalidated/bad-lineage upstream, non-ancestor context_from, tampered file hash, ADR-08 readOnlyScope, and invalid maxUpstreamContextBytes", async () => {
  const sb = createUnityWorktreeSandbox();
  try {
    const { upstreamRequest } = createPacketBuilderFixture(sb);

    const runWith = (override) =>
      buildVerifiedUpstreamContext({
        worktreePath: sb.dir,
        targetTaskId: T03_ID,
        targetTaskKey: "T03",
        targetSpecRevisionId: REV1_ID,
        expectedSpecRevision: "rev-0001",
        expectedSnapshotHash: SNAP1,
        request: { ...upstreamRequest, ...override }
      });

    // Missing baseline -> CTX_UPSTREAM_BASELINE_INVALID
    await assert.rejects(
      () => runWith({ baseline: null }),
      (err) => err instanceof ContextError && err.code === "CTX_UPSTREAM_BASELINE_INVALID"
    );

    // Quarantined baseline -> CTX_UPSTREAM_BASELINE_INVALID
    await assert.rejects(
      () =>
        runWith({
          quarantineEvents: [
            {
              id: "q-1",
              projectId: PROJECT_ID,
              featureRecordId: FEATURE_ID,
              specRevisionId: REV1_ID,
              baselineId: "base-rev1",
              actor: "human-owner",
              reason: "Emergency quarantine",
              idempotencyKey: "q-key-1",
              quarantinedAt: "2026-11-24T00:10:00.000Z",
              invalidatedAt: "2026-11-24T00:10:00.000Z"
            }
          ]
        }),
      (err) =>
        err instanceof ContextError &&
        err.code === "CTX_UPSTREAM_BASELINE_INVALID" &&
        err.details.baselineVerdict === "INVALIDATED_BASELINE"
    );

    // Superseded revision -> CTX_UPSTREAM_BASELINE_INVALID
    await assert.rejects(
      () =>
        runWith({
          feature: { ...upstreamRequest.feature, activeSpecRevisionId: REV2_ID }
        }),
      (err) =>
        err instanceof ContextError &&
        err.code === "CTX_UPSTREAM_BASELINE_INVALID" &&
        err.details.baselineVerdict === "STALE_SUPERSEDED_REVISION"
    );

    // Rejected upstream attempt (only rejected attempt exists on T01) -> CTX_UPSTREAM_LINEAGE_INVALID
    await assert.rejects(
      () =>
        runWith({
          attempts: [
            { id: ATT1_ID, taskId: T01_ID, specRevisionId: REV1_ID, attemptNumber: 1, attemptKind: "initial", state: "Human Review", commitSha: sb.c1, staticCheckStatus: "pass", rejectedByHuman: true },
            { id: ATT2_ID, taskId: T02_ID, specRevisionId: REV1_ID, attemptNumber: 1, attemptKind: "initial", state: "Completed", commitSha: sb.c3, staticCheckStatus: "pass" }
          ]
        }),
      (err) => err instanceof ContextError && err.code === "CTX_UPSTREAM_LINEAGE_INVALID"
    );

    // Invalidated upstream artifact/attempt in omit_with_diagnostic mode -> cleanly omitted with diagnostic!
    const omittedRes = await runWith({
      attempts: [
        { id: ATT1_ID, taskId: T01_ID, specRevisionId: REV1_ID, attemptNumber: 1, attemptKind: "initial", state: "Human Review", commitSha: sb.c1, staticCheckStatus: "pass", rejectedByHuman: true },
        { id: ATT1_RW_ID, taskId: T01_ID, specRevisionId: REV1_ID, attemptNumber: 2, attemptKind: "rework", state: "Completed", commitSha: sb.c2, staticCheckStatus: "pass" },
        { id: ATT2_ID, taskId: T02_ID, specRevisionId: REV1_ID, attemptNumber: 1, attemptKind: "initial", state: "Blocked", commitSha: sb.c3, staticCheckStatus: "pass", invalidatedByUpstreamRework: true }
      ],
      onIneligibleUpstream: "omit_with_diagnostic"
    });
    assert.deepEqual(omittedRes.entries.map((e) => e.taskKey), ["T01"]);
    assert.ok(omittedRes.diagnostics.some((d) => d.taskId === T02_ID && d.code === "INELIGIBLE_ATTEMPT_STATE"));

    // Invalid Git lineage (out-of-band commit between baseline C0 and C3 not backed by any attempt) -> FAIL CLOSED!
    await assert.rejects(
      () =>
        runWith({
          directUpstreamTaskIds: [T02_ID],
          attempts: [
            // Missing C1 & C2 from attempts makes C3 have unaccounted post-baseline commits!
            { id: ATT2_ID, taskId: T02_ID, specRevisionId: REV1_ID, attemptNumber: 1, attemptKind: "initial", state: "Completed", commitSha: sb.c3, staticCheckStatus: "pass" }
          ]
        }),
      (err) => err instanceof ContextError && err.code === "CTX_UPSTREAM_LINEAGE_INVALID"
    );

    // Non-direct upstream requested in requestedContextFromTaskIds -> CTX_UPSTREAM_CONTEXT_INVALID
    await assert.rejects(
      () =>
        runWith({
          directUpstreamTaskIds: [T01_ID],
          requestedContextFromTaskIds: [T02_ID]
        }),
      (err) => err instanceof ContextError && err.code === "CTX_UPSTREAM_CONTEXT_INVALID"
    );

    // Tampered upstream file content hash mismatch -> CTX_UPSTREAM_CONTEXT_INVALID
    await assert.rejects(
      () =>
        runWith({
          expectedFileHashes: {
            "Assets/Scripts/Core/MarketService.cs": "0".repeat(64),
            "Assets/Scripts/Core/PlayerInventory.cs": sb.inventorySha
          }
        }),
      (err) => err instanceof ContextError && err.code === "CTX_UPSTREAM_CONTEXT_INVALID"
    );

    // ADR-08: readOnlyScope with .unity/.prefab/.meta -> CTX_SCOPE_VIOLATION
    await assert.rejects(
      () => runWith({ readOnlyScope: ["Assets/Scenes/Market.unity"] }),
      (err) => err instanceof ContextError && err.code === "CTX_SCOPE_VIOLATION"
    );

    // Missing or invalid maxUpstreamContextBytes -> ALWAYS fail closed (never unlimited fallback!)
    for (const badBudget of [undefined, 0, -100, 12.5, Number.NaN, 32]) {
      await assert.rejects(
        () => runWith({ maxUpstreamContextBytes: badBudget }),
        (err) => err instanceof ContextError && err.code === "CTX_UPSTREAM_CONTEXT_INVALID"
      );
    }
  } finally {
    sb.cleanup();
  }
});

// =============================================================================
// TEST 3: Strict Byte-Budget Enforcement, Deterministic Ordering/Omission & Secret Prevention
// =============================================================================
test("P4-T08 #14, #15, #17: Enforces actual serialized maxUpstreamContextBytes without partial records, deterministically omits overflow entries, and blocks secret leaks", async () => {
  const sb = createUnityWorktreeSandbox();
  try {
    const { upstreamRequest } = createPacketBuilderFixture(sb);

    // First build unbounded (16 KiB) to measure exact 2-entry vs 1-entry serialized sizes
    const full = await buildVerifiedUpstreamContext({
      worktreePath: sb.dir,
      targetTaskId: T03_ID,
      targetTaskKey: "T03",
      targetSpecRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP1,
      request: upstreamRequest
    });
    const actualFullBytes = Buffer.byteLength(JSON.stringify(full), "utf8");
    assert.equal(full.serializedByteLength, actualFullBytes);
    assert.equal(full.entries.length, 2);

    // Now set maxUpstreamContextBytes strictly below full size so T01 fits completely and T02 is cleanly omitted!
    const tightBudget = actualFullBytes - 200;
    const bounded = await buildVerifiedUpstreamContext({
      worktreePath: sb.dir,
      targetTaskId: T03_ID,
      targetTaskKey: "T03",
      targetSpecRevisionId: REV1_ID,
      expectedSpecRevision: "rev-0001",
      expectedSnapshotHash: SNAP1,
      request: {
        ...upstreamRequest,
        maxUpstreamContextBytes: tightBudget
      }
    });
    const actualBoundedBytes = Buffer.byteLength(JSON.stringify(bounded), "utf8");
    assert.equal(bounded.serializedByteLength, actualBoundedBytes);
    assert.ok(actualBoundedBytes <= tightBudget, `Expected ${actualBoundedBytes} <= ${tightBudget}`);
    assert.equal(bounded.truncated, true);
    assert.deepEqual(bounded.entries.map((e) => e.taskKey), ["T01"]);
    assert.deepEqual(bounded.omittedTaskIds, [T02_ID]);
    assert.ok(bounded.entries[0].files[0].symbols.length > 0, "Included entry MUST have complete, uncorrupted signatures");

    // Secret leak prevention: secret embedded in upstream source file -> CTX_SECRET_LEAK_PREVENTED!
    const secretSource = "public class Leaked { public const string Key = \"sk-1234567890abcdef1234567890\"; }\n";
    writeFileSync(join(sb.dir, "Assets", "Scripts", "Core", "PlayerInventory.cs"), secretSource, "utf8");
    await assert.rejects(
      () =>
        buildVerifiedUpstreamContext({
          worktreePath: sb.dir,
          targetTaskId: T03_ID,
          targetTaskKey: "T03",
          targetSpecRevisionId: REV1_ID,
          expectedSpecRevision: "rev-0001",
          expectedSnapshotHash: SNAP1,
          request: {
            ...upstreamRequest,
            expectedFileHashes: {
              "Assets/Scripts/Core/MarketService.cs": sb.marketV2Sha,
              "Assets/Scripts/Core/PlayerInventory.cs": sha256Text(secretSource)
            }
          }
        }),
      (err) => err instanceof ContextError && err.code === "CTX_SECRET_LEAK_PREVENTED"
    );
  } finally {
    sb.cleanup();
  }
});
