import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEFAULT_ANTIGRAVITY_SMALL_TASK_POLICY,
  buildAntigravityExecutionResult,
  buildAntigravityTaskPrompt,
  buildAntigravityUsageSummary,
  defaultToolAllowlistForHandler,
  parseAntigravityToolResult,
  validateAntigravityTaskPreconditions,
  validateProposedAntigravityDiff
} from "../dist/index.js";

const SAMPLE_SHA256 = "a6fc09d79602b59bcbf90465a8be104d0db113c71503657fb1dd2aefa7b8dea2";
const SAMPLE_SNAPSHOT = "28a3f1f09b49b768ea6c6e77e883da0533aac2814a5bb1904be9e259d1dad374";

function makePacket(overrides = {}) {
  return {
    packetSchemaVersion: "1.0",
    sessionMode: "fresh_stateless_session",
    taskId: "20430d1a-5d22-4f07-9d89-3d1b43795220",
    taskKey: "P3_PROBE_SMALL_LOCAL",
    attemptId: "33059433-8486-45b3-b1b5-5b0beeeaf9d4",
    attemptNumber: 1,
    attemptKind: "initial",
    approvedSpecRevisionId: "2105e56e-aead-43a8-9007-6b38729b7a6e",
    approvedSpecRevision: "rev-0006",
    approvedSnapshotHash: SAMPLE_SNAPSHOT,
    kind: "code_scene",
    complexity: "small_local",
    handler: "antigravity",
    objective: "Update XML summary comment in ItemInteractionLabel.cs for Android development review",
    acceptanceCriteria: [
      "Replace line 7 XML summary comment without changing executable C# logic."
    ],
    allowedPaths: ["unity/Assets/Scripts/ItemSelection/ItemInteractionLabel.cs"],
    toolAllowlist: ["antigravity_small_task", "apply_patch"],
    budgetPolicy: {
      maxTokens: 4000,
      maxTurns: 2,
      compileRetries: 1
    },
    relatedSignatures: [],
    fileSlices: [],
    editConstraints: ["Single-file text diff only; never edit .unity/.prefab/.meta."],
    outputFormat: "unified_diff",
    humanFeedback: null,
    reworkFeedback: null,
    sourceReviewActionId: null,
    errorSlice: null,
    indexAggregateHash: "b".repeat(64),
    packetHash: "c".repeat(64),
    promptPrefix: {
      policyVersion: "1.0",
      unityEditorVersion: "6000.3.28f1"
    },
    ...overrides
  };
}

function makeFactoryConfig(toolOverrides = {}) {
  return {
    toolAllowlists: {
      antigravity: ["antigravity_small_task", "apply_patch"],
      codex: ["codex_exec"],
      deniedTools: ["shell_exec", "run_arbitrary_command"],
      ...toolOverrides
    }
  };
}

// =========================================================================
// P3I-007 — FastMCP Result Adapter Regression Tests
// =========================================================================

test("P3I-007: unwraps valid FastMCP structuredContent.result JSON success response and maps SHA-256", () => {
  const innerPayload = {
    ok: true,
    agent: "antigravity",
    operation: "edit",
    file: "unity/Assets/Scripts/ItemSelection/ItemInteractionLabel.cs",
    diff: "--- a/f.cs\n+++ b/f.cs\n@@ -1 +1 @@\n-// old\n+// new\n",
    applied: true,
    verified: true,
    content_sha256: SAMPLE_SHA256,
    model_used: "gemini-3.8-flash-low",
    models_attempted: ["gemini-3.8-flash-low"],
    fallbacks: [],
    cache_hit: false
  };

  const parsed = parseAntigravityToolResult(
    {
      isError: false,
      contentText: JSON.stringify(innerPayload),
      structuredContent: { result: JSON.stringify(innerPayload) }
    },
    "antigravity_small_task"
  );

  assert.equal(parsed.ok, true);
  assert.equal(parsed.error, null);
  assert.equal(parsed.applied, true);
  assert.equal(parsed.verified, true);
  assert.equal(parsed.contentSha256, SAMPLE_SHA256);
  assert.equal(parsed.modelUsed, "gemini-3.8-flash-low");
  assert.deepEqual(parsed.modelsAttempted, ["gemini-3.8-flash-low"]);
  assert.equal(parsed.cacheHit, false);
  assert.equal(parsed.bridgeFallbackSuggested, null);
});

test("P3I-007: decodes JSON-encoded failure response, propagates ok=false, and never invokes Codex fallback", () => {
  const innerFailure = {
    ok: false,
    error: "Model output exceeded edit constraints",
    fallback: "codex",
    model_used: "gemini-3.8-flash-low",
    models_attempted: ["gemini-3.8-flash-low"],
    fallbacks: [{ model: "gemini-3.8-flash-low", reason: "parse_error" }]
  };

  const parsed = parseAntigravityToolResult(
    {
      isError: false,
      contentText: "",
      structuredContent: { result: JSON.stringify(innerFailure) }
    },
    "antigravity_small_task"
  );

  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, "Model output exceeded edit constraints");
  assert.equal(parsed.bridgeFallbackSuggested, "codex");
  assert.equal(parsed.bridgeFallbacks.length, 1);

  // Advisory fallback metadata must never trigger Codex chaining in execution results.
  const usage = buildAntigravityUsageSummary({
    mcpCallCount: 1,
    modelInvoked: true,
    durationMs: 1200,
    modelUsed: parsed.modelUsed,
    modelsAttempted: parsed.modelsAttempted,
    bridgeFallbacks: parsed.bridgeFallbacks,
    cacheHit: false,
    preCallBudgetDecision: null
  });
  assert.equal(usage.metrics.inputTokens, "unknown");
  assert.equal(usage.metrics.outputTokens, "unknown");
  assert.equal(usage.metrics.turnsUsed, 1);

  const execResult = buildAntigravityExecutionResult({
    projectId: "proj-1",
    featureId: "feat-1",
    packet: makePacket(),
    mcpServerInfo: { name: "antigravity-small-tasks", version: "1.30.0" },
    toolName: "antigravity_small_task",
    writeToolName: null,
    status: "FAILED",
    operation: "edit",
    editKind: "text",
    applyRequested: false,
    applied: false,
    uncertainWriteState: false,
    requestedFiles: ["unity/Assets/Scripts/ItemSelection/ItemInteractionLabel.cs"],
    changedFiles: [],
    proposedDiff: null,
    readSummary: null,
    summary: parsed.error,
    errorCode: "AGY_TOOL_FAILED",
    failureCategory: "unknown_fatal",
    diagnostics: parsed.error,
    usage,
    capabilityReport: null,
    leaseVerified: true,
    diffValidation: null,
    startedAtUtc: "2026-11-23T00:00:00.000Z",
    finishedAtUtc: "2026-11-23T00:00:01.200Z",
    durationMs: 1200,
    humanActionRequired: false
  });
  assert.equal(execResult.codexFallbackInvoked, false);
  assert.equal(execResult.commitCreated, false);
  assert.equal(execResult.humanReviewCompleted, false);
});

test("P3I-007: falls back to contentText when structuredContent is absent", () => {
  const payload = {
    ok: true,
    response: "Read summary",
    content_sha256: SAMPLE_SHA256,
    cache_hit: true
  };

  const parsed = parseAntigravityToolResult(
    {
      isError: false,
      contentText: JSON.stringify(payload),
      structuredContent: undefined
    },
    "antigravity_small_task"
  );

  assert.equal(parsed.ok, true);
  assert.equal(parsed.responseText, "Read summary");
  assert.equal(parsed.contentSha256, SAMPLE_SHA256);
  assert.equal(parsed.cacheHit, true);
});

test("P3I-007: fails closed on malformed JSON, empty responses, wrong types, unsupported envelopes, and isError=true", () => {
  const invalidCases = [
    [
      "malformed JSON inside structuredContent.result",
      { isError: false, contentText: "", structuredContent: { result: "{not-json" } }
    ],
    [
      "malformed JSON in contentText",
      { isError: false, contentText: "{not-json", structuredContent: undefined }
    ],
    [
      "empty structuredContent.result",
      { isError: false, contentText: "", structuredContent: { result: "   " } }
    ],
    [
      "empty contentText and missing structuredContent",
      { isError: false, contentText: "   ", structuredContent: undefined }
    ],
    [
      "wrong JSON type (array inside envelope)",
      { isError: false, contentText: "", structuredContent: { result: "[1,2,3]" } }
    ],
    [
      "wrong JSON type (primitive number)",
      { isError: false, contentText: "42", structuredContent: undefined }
    ],
    [
      "non-boolean ok field",
      { isError: false, contentText: "", structuredContent: { result: JSON.stringify({ ok: "yes" }) } }
    ],
    [
      "unsupported envelope shape (no recognized bridge keys)",
      { isError: false, contentText: "", structuredContent: { unexpected: "value" } }
    ],
    [
      "unsupported nested object inside envelope",
      { isError: false, contentText: "", structuredContent: { result: JSON.stringify({ foo: "bar" }) } }
    ],
    [
      "MCP isError=true",
      { isError: true, contentText: "Bridge tool raised RuntimeError", structuredContent: undefined }
    ]
  ];

  for (const [label, raw] of invalidCases) {
    assert.throws(
      () => parseAntigravityToolResult(raw, "antigravity_small_task"),
      (err) => err instanceof Error && err.name === "AntigravityAdapterError",
      `Expected fail-closed AntigravityAdapterError for: ${label}`
    );
  }
});

// =========================================================================
// P3I-005 & P3I-006 — Tool Allowlist, edit_kind="text", and Prompt Builder
// =========================================================================

test("P3I-005 & P3I-006: enforces Antigravity tool allowlist, explicit edit_kind='text', and bounded prompt construction", () => {
  const worktree = mkdtempSync(join(tmpdir(), "gf-agy-policy-"));
  try {
    const csRel = "unity/Assets/Scripts/ItemSelection/ItemInteractionLabel.cs";
    mkdirSync(join(worktree, "unity", "Assets", "Scripts", "ItemSelection"), { recursive: true });
    writeFileSync(
      join(worktree, csRel),
      [
        "namespace GameFactory.ItemSelection",
        "{",
        "    /// <summary>",
        "    /// Old comment.",
        "    /// </summary>",
        "    public sealed class ItemInteractionLabel {}",
        "}",
        ""
      ].join("\n"),
      "utf8"
    );

    // P3I-005: Default Antigravity runtime tool allowlist contains bridge tools.
    const defaultAgyTools = defaultToolAllowlistForHandler("antigravity");
    assert.ok(defaultAgyTools.includes("antigravity_small_task"));
    assert.ok(defaultAgyTools.includes("apply_patch"));

    // P3I-006: Valid explicit edit_kind="text" passes precondition validation.
    const validPre = validateAntigravityTaskPreconditions({
      taskInput: {
        projectId: "proj-1",
        featureRecordId: "feat-rec-1",
        featureId: "phase3-integration-probe",
        worktreePath: worktree,
        packet: makePacket(),
        operation: "edit",
        editKind: "text",
        targetFiles: [csRel],
        apply: true,
        accumulatedCycleUsage: {
          turnsUsed: 0,
          knownInputTokens: 0,
          knownCachedInputTokens: 0,
          knownOutputTokens: 0,
          knownTotalTokens: 0,
          hasUnknownTokenMetrics: false
        }
      },
      factoryConfig: makeFactoryConfig(),
      canonicalWorktreeRoot: worktree,
      policy: DEFAULT_ANTIGRAVITY_SMALL_TASK_POLICY
    });
    assert.equal(validPre.editKind, "text");
    assert.equal(validPre.targetFile.normalizedPath, csRel);

    // P3I-006: Missing editKind on operation="edit" fails closed (refuses silent classification).
    assert.throws(
      () =>
        validateAntigravityTaskPreconditions({
          taskInput: {
            projectId: "proj-1",
            featureRecordId: "feat-rec-1",
            featureId: "phase3-integration-probe",
            worktreePath: worktree,
            packet: makePacket(),
            operation: "edit",
            targetFiles: [csRel],
            apply: true,
            accumulatedCycleUsage: {
              turnsUsed: 0,
              knownInputTokens: 0,
              knownCachedInputTokens: 0,
              knownOutputTokens: 0,
              knownTotalTokens: 0,
              hasUnknownTokenMetrics: false
            }
          },
          factoryConfig: makeFactoryConfig(),
          canonicalWorktreeRoot: worktree,
          policy: DEFAULT_ANTIGRAVITY_SMALL_TASK_POLICY
        }),
      /requires an explicit editKind/
    );

    // P3I-006: Comment-only diff passes under editKind="text", while executable logic edit is rejected.
    const commentDiff = [
      `--- a/${csRel}`,
      `+++ b/${csRel}`,
      "@@ -4,1 +4,1 @@",
      "-    /// Old comment.",
      "+    /// Updated Android development review comment."
    ].join("\n");
    const commentCheck = validateProposedAntigravityDiff({
      targetFile: validPre.targetFile,
      editKind: "text",
      diffText: commentDiff,
      policy: DEFAULT_ANTIGRAVITY_SMALL_TASK_POLICY
    });
    assert.ok(commentCheck.normalizedPatch.includes("Updated Android development review comment."));

    const logicSneakDiff = [
      `--- a/${csRel}`,
      `+++ b/${csRel}`,
      "@@ -6,1 +6,1 @@",
      "-    public sealed class ItemInteractionLabel {}",
      "+    public sealed class ItemInteractionLabel { public int X => 1; }"
    ].join("\n");
    assert.throws(
      () =>
        validateProposedAntigravityDiff({
          targetFile: validPre.targetFile,
          editKind: "text",
          diffText: logicSneakDiff,
          policy: DEFAULT_ANTIGRAVITY_SMALL_TASK_POLICY
        }),
      /logic|text|AGY_POLICY/i
    );

    // P3I-006: Prompt builder respects bridge 1500-char ceiling and embeds edit_kind="text".
    const builtPrompt = buildAntigravityTaskPrompt({
      packet: makePacket(),
      operation: "edit",
      editKind: "text",
      targetFile: csRel,
      maxTaskChars: DEFAULT_ANTIGRAVITY_SMALL_TASK_POLICY.maxTaskChars
    });
    assert.ok(builtPrompt.charLength <= 1500);
    assert.ok(builtPrompt.taskInstruction.includes("text"));
    assert.ok(builtPrompt.taskInstruction.includes(csRel));

    // P3I-005: Disallowed / Codex tools rejected fail-closed.
    assert.throws(
      () =>
        validateAntigravityTaskPreconditions({
          taskInput: {
            projectId: "proj-1",
            featureRecordId: "feat-rec-1",
            featureId: "phase3-integration-probe",
            worktreePath: worktree,
            packet: makePacket({ toolAllowlist: ["antigravity_small_task", "codex_exec"] }),
            operation: "edit",
            editKind: "text",
            targetFiles: [csRel],
            apply: false,
            accumulatedCycleUsage: {
              turnsUsed: 0,
              knownInputTokens: 0,
              knownCachedInputTokens: 0,
              knownOutputTokens: 0,
              knownTotalTokens: 0,
              hasUnknownTokenMetrics: false
            }
          },
          factoryConfig: makeFactoryConfig(),
          canonicalWorktreeRoot: worktree,
          policy: DEFAULT_ANTIGRAVITY_SMALL_TASK_POLICY
        }),
      (err) => err instanceof Error && err.code === "AGY_TOOL_ALLOWLIST_VIOLATION"
    );

    assert.throws(
      () =>
        validateAntigravityTaskPreconditions({
          taskInput: {
            projectId: "proj-1",
            featureRecordId: "feat-rec-1",
            featureId: "phase3-integration-probe",
            worktreePath: worktree,
            packet: makePacket({ toolAllowlist: ["unlisted_mcp_tool"] }),
            operation: "edit",
            editKind: "text",
            targetFiles: [csRel],
            apply: false,
            accumulatedCycleUsage: {
              turnsUsed: 0,
              knownInputTokens: 0,
              knownCachedInputTokens: 0,
              knownOutputTokens: 0,
              knownTotalTokens: 0,
              hasUnknownTokenMetrics: false
            }
          },
          factoryConfig: makeFactoryConfig(),
          canonicalWorktreeRoot: worktree,
          policy: DEFAULT_ANTIGRAVITY_SMALL_TASK_POLICY
        }),
      /outside factoryConfig\.toolAllowlists\.antigravity/
    );
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
});
