import assert from "node:assert/strict";
import test from "node:test";
import { SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY, WorkflowError } from "@game-factory/core";
import {
  CliArgError,
  parseCliArgs,
  runCli,
  runSpecBootstrapBaselineAction,
  runSpecInvalidateBaselineAction,
  runSpecVerifyBaselineAction
} from "../dist/index.js";

const PROJECT_ID = "10000000-0000-4000-8000-000000000001";
const FEATURE_RECORD_ID = "20000000-0000-4000-8000-000000000001";
const REV1_ID = "30000000-0000-4000-8000-000000000001";
const BASELINE_ID = "40000000-0000-4000-8000-000000000001";
const SNAP1 = "1".repeat(64);
const SHA_C1 = "a".repeat(40);
const TREE_C1 = "1".repeat(40);
const SHA_C2 = "b".repeat(40);
const TREE_C2 = "2".repeat(40);

function createMockCliDeps() {
  const calls = [];
  const state = {
    verifiedBaseline: null,
    rejectedProposals: [],
    quarantineEvents: []
  };

  const deps = {
    async resolveProjectAndRevision(projectKey, featureId, specRevision) {
      calls.push({ op: "resolve", projectKey, featureId, specRevision });
      return {
        project: {
          id: PROJECT_ID,
          projectKey,
          name: "Unity MVP",
          repoRoot: "D:/repo",
          unityProjectPath: "D:/repo/unity",
          unityEditorVersion: "2022.3.20f1",
          defaultReviewGateMode: "per_task",
          createdAt: "2026-11-24T00:00:00.000Z",
          updatedAt: "2026-11-24T00:00:00.000Z"
        },
        featureRecordId: FEATURE_RECORD_ID,
        specRevisionId: REV1_ID,
        specRevision: specRevision ?? "rev-0001",
        snapshotHash: SNAP1
      };
    },
    async bootstrapFeatureBranch(input) {
      calls.push({ op: "bootstrap", input });
      return {
        projectId: input.projectId,
        featureRecordId: input.featureRecordId,
        featureId: input.featureId,
        specRevisionId: input.specRevisionId,
        specRevision: input.expectedSpecRevision,
        snapshotHash: input.expectedSnapshotHash,
        featureBranch: "feature/combat-loop",
        originBaseRef: input.originRef ?? "main",
        originCommitSha: SHA_C1,
        originTreeSha: TREE_C1,
        baselineCommitSha: SHA_C1,
        baselineTreeSha: TREE_C1,
        created: true,
        matchedExisting: false,
        idempotentReplay: false,
        baselineVerificationStatus: "UNVERIFIED_BASELINE",
        evidenceBundle: {
          projectId: input.projectId,
          featureRecordId: input.featureRecordId,
          featureId: input.featureId,
          specRevisionId: input.specRevisionId,
          specRevision: input.expectedSpecRevision,
          snapshotHash: input.expectedSnapshotHash,
          featureBranch: "feature/combat-loop",
          originBaseRef: input.originRef ?? "main",
          originCommitSha: SHA_C1,
          originTreeSha: TREE_C1,
          baselineCommitSha: SHA_C1,
          baselineTreeSha: TREE_C1,
          unityProjectRelativePath: "unity",
          unitySourceFileCount: 12,
          sampleUnitySourcePaths: ["unity/Assets/Scripts/Player.cs"],
          diffFromOriginPaths: [],
          checkedOutWorktreePath: null,
          auditEventId: "audit-boot-1",
          bootstrappedAt: "2026-11-24T00:00:00.000Z"
        }
      };
    },
    baselineService: {
      async diagnoseRevisionBaseline(input) {
        calls.push({ op: "diagnose", input });
        const quarantined = state.quarantineEvents.length > 0;
        const verdict =
          state.verifiedBaseline === null
            ? "UNVERIFIED_BASELINE"
            : quarantined
              ? "INVALIDATED_BASELINE"
              : "VERIFIED_CLEAN_BASELINE";
        return {
          verification: {
            verdict,
            allowed: verdict === "VERIFIED_CLEAN_BASELINE",
            errorCode:
              verdict === "VERIFIED_CLEAN_BASELINE"
                ? null
                : quarantined
                  ? "WF_BASELINE_INVALIDATED"
                  : "WF_BASELINE_UNVERIFIED",
            reason: `Diagnostic verdict=${verdict}`,
            featureRecordId: FEATURE_RECORD_ID,
            featureId: input.featureId,
            featureBranch: "feature/combat-loop",
            specRevisionId: REV1_ID,
            specRevision: input.specRevision ?? "rev-0001",
            snapshotHash: SNAP1,
            baseline: state.verifiedBaseline,
            headCommitSha: state.verifiedBaseline?.baselineCommitSha ?? SHA_C1,
            headTreeSha: state.verifiedBaseline?.baselineTreeSha ?? TREE_C1,
            quarantineEventIds: state.quarantineEvents.map((e) => e.id),
            rejectedProposalCount: state.rejectedProposals.length,
            unaccountedCommitShas: [],
            contaminatedAncestorShas: [],
            stalePriorBaselineId: null
          },
          rejectedProposals: state.rejectedProposals,
          quarantineEvents: state.quarantineEvents,
          missingActiveRevisions: state.verifiedBaseline === null ? [{ specRevision: "rev-0001" }] : []
        };
      },
      async verifyBaselineProposal(input) {
        calls.push({ op: "verify", input });
        if (input.decision === "reject") {
          const rej = {
            id: "audit-rej-1",
            projectId: input.projectId,
            featureRecordId: FEATURE_RECORD_ID,
            specRevisionId: REV1_ID,
            specRevision: input.specRevision,
            snapshotHash: input.expectedSnapshotHash,
            featureBranch: "feature/combat-loop",
            baselineCommitSha: input.baselineCommitSha,
            baselineTreeSha: input.baselineTreeSha,
            verificationMethod: input.verificationMethod,
            reason: input.reason ?? "",
            actor: input.actor,
            idempotencyKey: input.idempotencyKey,
            rejectedAt: "2026-11-24T00:01:00.000Z"
          };
          state.rejectedProposals.push(rej);
          return {
            decision: "reject",
            rejection: rej,
            auditEvent: { id: "audit-rej-1" },
            idempotentReplay: false
          };
        }
        const baseline = {
          id: BASELINE_ID,
          projectId: input.projectId,
          featureRecordId: FEATURE_RECORD_ID,
          specRevisionId: REV1_ID,
          specRevision: input.specRevision,
          snapshotHash: input.expectedSnapshotHash,
          featureBranch: "feature/combat-loop",
          baselineCommitSha: input.baselineCommitSha,
          baselineTreeSha: input.baselineTreeSha,
          verificationMethod: input.verificationMethod,
          remediationSummary: input.remediationSummary ?? null,
          resolvedInvalidationIds: input.resolvedInvalidationIds ?? [],
          actor: input.actor,
          idempotencyKey: input.idempotencyKey,
          verifiedAt: "2026-11-24T00:02:00.000Z"
        };
        state.verifiedBaseline = baseline;
        return {
          decision: "verify",
          baseline,
          auditEvent: { id: "audit-ver-1" },
          idempotentReplay: false
        };
      },
      async quarantineBaseline(input) {
        calls.push({ op: "quarantine", input });
        const q = {
          id: "audit-quar-1",
          projectId: input.projectId,
          featureRecordId: FEATURE_RECORD_ID,
          specRevisionId: REV1_ID,
          baselineId: input.baselineId,
          actor: input.actor,
          reason: input.reason,
          idempotencyKey: input.idempotencyKey,
          invalidatedAt: "2026-11-24T00:03:00.000Z"
        };
        state.quarantineEvents.push(q);
        return {
          quarantineEvent: q,
          baseline: state.verifiedBaseline,
          auditEvent: { id: "audit-quar-1" },
          idempotentReplay: false,
          alreadyQuarantined: false,
          cancellationStatus: "not_configured",
          cancellationError: null
        };
      }
    }
  };

  return { deps, calls, state };
}

test("P4-T05 Scenario #97: Minimal human-only baseline CLI flow works end-to-end independently of P4-T14 (bootstrap -> diagnose -> reject C1 -> verify C2 -> invalidate)", async () => {
  const { deps } = createMockCliDeps();
  const outputs = [];
  const capture = (asJson, payload, textFormatter) => {
    outputs.push({ asJson, payload, text: textFormatter() });
  };

  // 1. Bootstrap feature branch -> emits UNVERIFIED_BASELINE evidence bundle
  const bootArgs = parseCliArgs([
    "spec",
    "bootstrap-baseline",
    "--project",
    "unity-mvp",
    "--feature",
    "combat-loop",
    "--revision",
    "rev-0001",
    "--hash",
    SNAP1,
    "--actor",
    "human-owner",
    "--json"
  ]);
  assert.equal(await runSpecBootstrapBaselineAction(bootArgs, deps, capture), 0);
  assert.equal(outputs[0].payload.baselineVerificationStatus, "UNVERIFIED_BASELINE");

  // 2. Read-only --diagnose returns exit code 2 (BLOCKED) while UNVERIFIED_BASELINE
  const diag1Args = parseCliArgs([
    "spec",
    "verify-baseline",
    "--project",
    "unity-mvp",
    "--feature",
    "combat-loop",
    "--revision",
    "rev-0001",
    "--diagnose",
    "--json"
  ]);
  assert.equal(await runSpecVerifyBaselineAction(diag1Args, deps, capture), 2);
  assert.equal(outputs[1].payload.verification.verdict, "UNVERIFIED_BASELINE");

  // 3. Reject contaminated proposal C1 (audit-only)
  const rejArgs = parseCliArgs([
    "spec",
    "verify-baseline",
    "--project",
    "unity-mvp",
    "--feature",
    "combat-loop",
    "--revision",
    "rev-0001",
    "--hash",
    SNAP1,
    "--decision",
    "reject",
    "--baseline-commit",
    SHA_C1,
    "--baseline-tree",
    TREE_C1,
    "--method",
    "verified_clean_base",
    "--reason",
    "Unrelated draft file in C1",
    "--actor",
    "human-owner",
    "--json"
  ]);
  assert.equal(await runSpecVerifyBaselineAction(rejArgs, deps, capture), 0);
  assert.equal(outputs[2].payload.decision, "reject");

  // 4. Verify corrected proposal C2
  const verArgs = parseCliArgs([
    "spec",
    "verify-baseline",
    "--project",
    "unity-mvp",
    "--feature",
    "combat-loop",
    "--revision",
    "rev-0001",
    "--hash",
    SNAP1,
    "--decision",
    "verify",
    "--baseline-commit",
    SHA_C2,
    "--baseline-tree",
    TREE_C2,
    "--method",
    "verified_clean_base",
    "--actor",
    "human-owner",
    "--json"
  ]);
  assert.equal(await runSpecVerifyBaselineAction(verArgs, deps, capture), 0);
  assert.equal(outputs[3].payload.decision, "verify");
  assert.equal(outputs[3].payload.baseline.id, BASELINE_ID);

  // 5. Read-only --diagnose now exits 0 with VERIFIED_CLEAN_BASELINE
  assert.equal(await runSpecVerifyBaselineAction(diag1Args, deps, capture), 0);
  assert.equal(outputs[4].payload.verification.verdict, "VERIFIED_CLEAN_BASELINE");

  // 6. Emergency quarantine via `spec invalidate-baseline`
  const invArgs = parseCliArgs([
    "spec",
    "invalidate-baseline",
    "--project",
    "unity-mvp",
    "--feature",
    "combat-loop",
    "--revision",
    "rev-0001",
    "--baseline-id",
    BASELINE_ID,
    "--reason",
    "Emergency asset license recall",
    "--actor",
    "human-owner",
    "--json"
  ]);
  assert.equal(await runSpecInvalidateBaselineAction(invArgs, deps, capture), 0);
  assert.equal(outputs[5].payload.quarantineEvent.baselineId, BASELINE_ID);

  // 7. Read-only --diagnose now exits 2 with INVALIDATED_BASELINE
  assert.equal(await runSpecVerifyBaselineAction(diag1Args, deps, capture), 2);
  assert.equal(outputs[6].payload.verification.verdict, "INVALIDATED_BASELINE");
});

test("P4-T05 CLI safety guards: AI actors rejected on all human baseline commands and disallowed flags rejected by router", async () => {
  const { deps } = createMockCliDeps();

  for (const aiActor of ["ai", "llm", "bot", "agent", "codex", "antigravity", "system", "auto"]) {
    await assert.rejects(
      () =>
        runSpecBootstrapBaselineAction(
          parseCliArgs([
            "spec",
            "bootstrap-baseline",
            "--project",
            "unity-mvp",
            "--feature",
            "combat-loop",
            "--revision",
            "rev-0001",
            "--hash",
            SNAP1,
            "--actor",
            aiActor
          ]),
          deps
        ),
      (err) => err instanceof WorkflowError && err.code === "WF_UNAUTHORIZED_ACTOR"
    );

    await assert.rejects(
      () =>
        runSpecVerifyBaselineAction(
          parseCliArgs([
            "spec",
            "verify-baseline",
            "--project",
            "unity-mvp",
            "--feature",
            "combat-loop",
            "--revision",
            "rev-0001",
            "--hash",
            SNAP1,
            "--decision",
            "verify",
            "--baseline-commit",
            SHA_C2,
            "--baseline-tree",
            TREE_C2,
            "--method",
            "verified_clean_base",
            "--actor",
            aiActor
          ]),
          deps
        ),
      (err) => err instanceof WorkflowError && err.code === "WF_UNAUTHORIZED_ACTOR"
    );

    await assert.rejects(
      () =>
        runSpecInvalidateBaselineAction(
          parseCliArgs([
            "spec",
            "invalidate-baseline",
            "--project",
            "unity-mvp",
            "--feature",
            "combat-loop",
            "--revision",
            "rev-0001",
            "--baseline-id",
            BASELINE_ID,
            "--reason",
            "Attempted AI invalidation",
            "--actor",
            aiActor
          ]),
          deps
        ),
      (err) => err instanceof WorkflowError && err.code === "WF_UNAUTHORIZED_ACTOR"
    );
  }

  // Router rejects --diagnose combined with --decision or unknown flags without touching DB
  const stderrChunks = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  };
  try {
    const code1 = await runCli([
      "spec",
      "invalidate-baseline",
      "--project",
      "unity-mvp",
      "--feature",
      "combat-loop",
      "--revision",
      "rev-0001",
      "--baseline-id",
      BASELINE_ID,
      "--reason",
      "test",
      "--actor",
      "codex"
    ]);
    assert.equal(code1, 1);
    assert.match(stderrChunks.join(""), /WF_UNAUTHORIZED_ACTOR/);

    stderrChunks.length = 0;
    const code2 = await runCli([
      "spec",
      "bootstrap-baseline",
      "--project",
      "unity-mvp",
      "--diagnose"
    ]);
    assert.equal(code2, 1);
    assert.match(stderrChunks.join(""), /CLI_UNSUPPORTED_COMMAND_OPTION/);
  } finally {
    process.stderr.write = origWrite;
  }
});

test("AUDIT-P4T05-06 & AUDIT-P4T05-10 (CLI Parser & Flag Safety): diagnose rejects every prohibited mutation flag, incompatible verify/reject flags rejected, duplicate flags rejected, and `factory run --commit` unaffected", async () => {
  const { deps, calls } = createMockCliDeps();

  // 1. Diagnose combined with ANY mutation flag fails closed BEFORE DB/Git I/O
  const prohibitedDiagnoseCases = [
    ["--decision", "verify"],
    ["--hash", SNAP1],
    ["--baseline-commit", SHA_C1],
    ["--baseline-tree", TREE_C1],
    ["--method", "verified_clean_base"],
    ["--remediation-summary", "summary"],
    ["--reason", "reason"],
    ["--note", "note"],
    ["--resolved-invalidation-ids", "id-1"],
    ["--idempotency-key", "key-1"],
    ["--actor", "human-owner"]
  ];
  for (const extra of prohibitedDiagnoseCases) {
    await assert.rejects(
      () =>
        runSpecVerifyBaselineAction(
          parseCliArgs([
            "spec",
            "verify-baseline",
            "--project",
            "unity-mvp",
            "--feature",
            "combat-loop",
            "--diagnose",
            ...extra
          ]),
          deps
        ),
      (err) => err instanceof WorkflowError && err.code === "WF_INVALID_INPUT"
    );
  }
  assert.equal(calls.length, 0, "Prohibited diagnose combinations must fail before DB/Git calls!");

  // 2. Incompatible verify/reject flag combinations rejected before DB/Git I/O
  await assert.rejects(
    () =>
      runSpecVerifyBaselineAction(
        parseCliArgs([
          "spec",
          "verify-baseline",
          "--project",
          "unity-mvp",
          "--feature",
          "combat-loop",
          "--revision",
          "rev-0001",
          "--hash",
          SNAP1,
          "--decision",
          "verify",
          "--baseline-commit",
          SHA_C2,
          "--baseline-tree",
          TREE_C2,
          "--method",
          "verified_clean_base",
          "--reason",
          "not allowed on verify",
          "--actor",
          "human-owner"
        ]),
        deps
      ),
    (err) => err instanceof WorkflowError && err.code === "WF_INVALID_INPUT"
  );

  await assert.rejects(
    () =>
      runSpecVerifyBaselineAction(
        parseCliArgs([
          "spec",
          "verify-baseline",
          "--project",
          "unity-mvp",
          "--feature",
          "combat-loop",
          "--revision",
          "rev-0001",
          "--hash",
          SNAP1,
          "--decision",
          "verify",
          "--baseline-commit",
          SHA_C2,
          "--baseline-tree",
          TREE_C2,
          "--method",
          "verified_clean_base",
          "--remediation-summary",
          "forbidden on clean base",
          "--actor",
          "human-owner"
        ]),
        deps
      ),
    (err) => err instanceof WorkflowError && err.code === "WF_INVALID_INPUT"
  );

  await assert.rejects(
    () =>
      runSpecVerifyBaselineAction(
        parseCliArgs([
          "spec",
          "verify-baseline",
          "--project",
          "unity-mvp",
          "--feature",
          "combat-loop",
          "--revision",
          "rev-0001",
          "--hash",
          SNAP1,
          "--decision",
          "reject",
          "--baseline-commit",
          SHA_C1,
          "--baseline-tree",
          TREE_C1,
          "--method",
          "verified_clean_base",
          "--reason",
          "bad commit",
          "--remediation-summary",
          "forbidden on reject",
          "--actor",
          "human-owner"
        ]),
        deps
      ),
    (err) => err instanceof WorkflowError && err.code === "WF_INVALID_INPUT"
  );

  await assert.rejects(
    () =>
      runSpecVerifyBaselineAction(
        parseCliArgs([
          "spec",
          "verify-baseline",
          "--project",
          "unity-mvp",
          "--feature",
          "combat-loop",
          "--revision",
          "rev-0001",
          "--hash",
          SNAP1,
          "--decision",
          "reject",
          "--baseline-commit",
          SHA_C1,
          "--baseline-tree",
          TREE_C1,
          "--method",
          "verified_clean_base",
          "--reason",
          "bad commit",
          "--resolved-invalidation-ids",
          "inv-1",
          "--actor",
          "human-owner"
        ]),
        deps
      ),
    (err) => err instanceof WorkflowError && err.code === "WF_INVALID_INPUT"
  );

  assert.equal(calls.length, 0);

  // 3. Duplicate flags rejected deterministically with CLI_DUPLICATE_OPTION
  for (const dupArgv of [
    ["spec", "verify-baseline", "--actor", "codex", "--actor", "human-owner"],
    ["spec", "verify-baseline", "--baseline-commit", SHA_C1, "--baseline-commit", SHA_C2],
    ["spec", "verify-baseline", "--diagnose", "--diagnose"],
    ["-h", "-h"]
  ]) {
    assert.throws(
      () => parseCliArgs(dupArgv),
      (err) => err instanceof CliArgError && err.code === "CLI_DUPLICATE_OPTION"
    );
  }

  // 4. Legacy `factory run --commit` boolean flag remains 100% unaffected
  const runParsed = parseCliArgs([
    "run",
    "--project",
    "unity-mvp",
    "--feature",
    "combat-loop",
    "--commit"
  ]);
  assert.deepEqual(runParsed.positionals, ["run"]);
  assert.equal(runParsed.flags.get("commit"), true);
});

test("AUDIT-P4T05-07 & AUDIT-P4T05-11 (CLI Boundary Disclosure & Missing-Schema Propagation): discloses trusted_local_cli_unauthenticated in JSON/text outputs and propagates WF_BASELINE_SCHEMA_UNAVAILABLE", async () => {
  const { deps } = createMockCliDeps();
  const outputs = [];
  const capture = (asJson, payload, textFormatter) => {
    outputs.push({ asJson, payload, text: textFormatter() });
  };

  await runSpecBootstrapBaselineAction(
    parseCliArgs([
      "spec",
      "bootstrap-baseline",
      "--project",
      "unity-mvp",
      "--feature",
      "combat-loop",
      "--revision",
      "rev-0001",
      "--hash",
      SNAP1,
      "--actor",
      "alice-human",
      "--json"
    ]),
    deps,
    capture
  );
  assert.equal(outputs[0].payload.actorAuthBoundary, SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY);
  assert.match(outputs[0].text, /trusted_local_cli_unauthenticated/);

  await runSpecVerifyBaselineAction(
    parseCliArgs([
      "spec",
      "verify-baseline",
      "--project",
      "unity-mvp",
      "--feature",
      "combat-loop",
      "--diagnose",
      "--json"
    ]),
    deps,
    capture
  );
  assert.equal(outputs[1].payload.actorAuthBoundary, SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY);
  assert.match(outputs[1].text, /trusted_local_cli_unauthenticated/);

  await runSpecVerifyBaselineAction(
    parseCliArgs([
      "spec",
      "verify-baseline",
      "--project",
      "unity-mvp",
      "--feature",
      "combat-loop",
      "--revision",
      "rev-0001",
      "--hash",
      SNAP1,
      "--decision",
      "verify",
      "--baseline-commit",
      SHA_C2,
      "--baseline-tree",
      TREE_C2,
      "--method",
      "verified_clean_base",
      "--actor",
      "alice-human",
      "--json"
    ]),
    deps,
    capture
  );
  assert.equal(outputs[2].payload.actorAuthBoundary, SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY);
  assert.match(outputs[2].text, /trusted_local_cli_unauthenticated/);

  await runSpecInvalidateBaselineAction(
    parseCliArgs([
      "spec",
      "invalidate-baseline",
      "--project",
      "unity-mvp",
      "--feature",
      "combat-loop",
      "--revision",
      "rev-0001",
      "--baseline-id",
      BASELINE_ID,
      "--reason",
      "emergency recall",
      "--actor",
      "alice-human",
      "--json"
    ]),
    deps,
    capture
  );
  assert.equal(outputs[3].payload.actorAuthBoundary, SOURCE_BASELINE_ACTOR_AUTH_BOUNDARY);
  assert.match(outputs[3].text, /trusted_local_cli_unauthenticated/);

  // Missing-schema WF_BASELINE_SCHEMA_UNAVAILABLE propagates truthfully without fabricating verification
  const missingSchemaDeps = {
    ...deps,
    baselineService: {
      ...deps.baselineService,
      async diagnoseRevisionBaseline() {
        throw new WorkflowError("WF_BASELINE_SCHEMA_UNAVAILABLE", "migration 0009 absent");
      }
    }
  };
  await assert.rejects(
    () =>
      runSpecVerifyBaselineAction(
        parseCliArgs([
          "spec",
          "verify-baseline",
          "--project",
          "unity-mvp",
          "--feature",
          "combat-loop",
          "--diagnose"
        ]),
        missingSchemaDeps
      ),
    (err) => err instanceof WorkflowError && err.code === "WF_BASELINE_SCHEMA_UNAVAILABLE"
  );
});
