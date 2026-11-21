import {
  REVIEW_GATE_MODES,
  validateImmutableSpecRevision,
  type ReviewGateMode
} from "@game-factory/contracts";
import {
  assertValidAttemptBudgetPolicy,
  BudgetError,
  evaluatePreCallBudget,
  FactoryConfigError,
  isPlaceholderSecretOrValue,
  isPositiveInteger,
  PROVIDER_USAGE_CAP_NUANCE,
  redactSecretsFromText,
  resolveConfiguredSecret,
  resolveFeatureBranchName,
  validateRequiredNonPlaceholderString,
  validateTaskBudgetForReady,
  WorktreeError,
  type AccumulatedBudgetUsage,
  type AttemptBudgetPolicy,
  type FactoryRepositories,
  type ProviderUsageMetrics,
  type RedactedSecret,
  type ScopedContextIndexer,
  type TokenMetricValue,
  type TransactionalDatabase
} from "@game-factory/core";
import { assembleFeatureScopedContext } from "./context-assembler.js";
import { SpecGeneratorError } from "./errors.js";
import { parseSpecGenerationResponse } from "./parser.js";
import {
  exportDraftArtifactsToDirectory,
  PostgresSpecDraftPersistenceAdapter,
  validateOutputDirectoryPreFlight
} from "./persistence.js";
import { buildSpecGenerationPrompt } from "./prompt-builder.js";
import type {
  ExportedSpecArtifactFile,
  FeatureSpecGenerationBlockedResult,
  FeatureSpecGenerationInput,
  FeatureSpecGenerationResult,
  FeatureSpecLlmClient,
  FeatureSpecLlmResponse,
  SpecDraftPersistenceAdapter
} from "./types.js";
import { validateGeneratedSpecBundle } from "./validator.js";

const FEATURE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SAFE_BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

const ZERO_ACCUMULATED_USAGE: AccumulatedBudgetUsage = {
  turnsUsed: 0,
  knownInputTokens: 0,
  knownCachedInputTokens: 0,
  knownOutputTokens: 0,
  knownTotalTokens: 0,
  hasUnknownTokenMetrics: false
};

function normalizeTokenMetric(value: TokenMetricValue | undefined): TokenMetricValue {
  if (value === undefined || value === "unknown") {
    return "unknown";
  }
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return "unknown";
}

function normalizeProviderUsage(
  response: FeatureSpecLlmResponse,
  fallbackDurationMs: number
): {
  readonly reportedMetrics: ProviderUsageMetrics;
  readonly accumulated: AccumulatedBudgetUsage;
  readonly durationMs: number | null;
} {
  const raw = response.usage;
  const inputTokens = normalizeTokenMetric(raw?.inputTokens);
  const cachedInputTokens = normalizeTokenMetric(raw?.cachedInputTokens);
  const outputTokens = normalizeTokenMetric(raw?.outputTokens);

  const turnsUsed =
    typeof raw?.turnsUsed === "number" && Number.isInteger(raw.turnsUsed) && raw.turnsUsed >= 1
      ? raw.turnsUsed
      : 1;

  const estimatedCostUsd =
    typeof raw?.estimatedCostUsd === "number" &&
    Number.isFinite(raw.estimatedCostUsd) &&
    raw.estimatedCostUsd >= 0
      ? raw.estimatedCostUsd
      : null;

  const durationMs =
    typeof response.durationMs === "number" &&
    Number.isInteger(response.durationMs) &&
    response.durationMs >= 0
      ? response.durationMs
      : typeof raw?.durationMs === "number" &&
          Number.isInteger(raw.durationMs) &&
          raw.durationMs >= 0
        ? raw.durationMs
        : fallbackDurationMs;

  const reportedMetrics: ProviderUsageMetrics = {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    turnsUsed,
    estimatedCostUsd,
    durationMs,
    ...(raw?.providerEnforcedOutputCap !== undefined
      ? { providerEnforcedOutputCap: raw.providerEnforcedOutputCap }
      : {})
  };

  const knownInputTokens = inputTokens === "unknown" ? 0 : inputTokens;
  const knownCachedInputTokens = cachedInputTokens === "unknown" ? 0 : cachedInputTokens;
  const knownOutputTokens = outputTokens === "unknown" ? 0 : outputTokens;
  const hasUnknownTokenMetrics = inputTokens === "unknown" || outputTokens === "unknown";

  const accumulated: AccumulatedBudgetUsage = {
    turnsUsed,
    knownInputTokens,
    knownCachedInputTokens,
    knownOutputTokens,
    knownTotalTokens: knownInputTokens + knownOutputTokens,
    hasUnknownTokenMetrics
  };

  return { reportedMetrics, accumulated, durationMs };
}

function stripErrorCodePrefix(code: string, message: string): string {
  const prefix = `[${code}] `;
  return message.startsWith(prefix) ? message.slice(prefix.length) : message;
}

function attachUsageToSpecError(
  error: SpecGeneratorError,
  usage: {
    readonly reportedMetrics: ProviderUsageMetrics;
    readonly accumulated: AccumulatedBudgetUsage;
    readonly durationMs: number | null;
  },
  context: {
    readonly projectId: string;
    readonly provider: string;
    readonly model: string;
    readonly knownSecrets: readonly (RedactedSecret | string)[];
  }
): SpecGeneratorError {
  return new SpecGeneratorError(error.code, stripErrorCodePrefix(error.code, error.message), {
    details: {
      ...error.details,
      projectId: error.details.projectId ?? context.projectId,
      provider: error.details.provider ?? context.provider,
      model: error.details.model ?? context.model,
      usage
    },
    knownSecrets: context.knownSecrets
  });
}

function buildBlockedResult(params: {
  readonly status: "BLOCKED" | "NOT_VERIFIED";
  readonly errorCode: FeatureSpecGenerationBlockedResult["errorCode"];
  readonly reason: string;
  readonly issues: readonly string[];
  readonly provider: string | null;
  readonly model: string | null;
  readonly preCallDecision?: FeatureSpecGenerationBlockedResult["preCallDecision"];
  readonly knownSecrets: readonly (RedactedSecret | string)[];
}): FeatureSpecGenerationBlockedResult {
  return {
    status: params.status,
    errorCode: params.errorCode,
    reason: redactSecretsFromText(params.reason, params.knownSecrets),
    issues: params.issues.map((issue) => redactSecretsFromText(issue, params.knownSecrets)),
    provider: params.provider,
    model: params.model,
    providerCallsMade: 0,
    specApproved: false,
    productionStarted: false,
    preCallDecision: params.preCallDecision ?? null,
    usage: null
  };
}

export interface FeatureSpecGeneratorDependencies {
  /**
   * Injectable strong-LLM client. When omitted, valid configs return truthful `NOT_VERIFIED`
   * (0 provider calls) instead of synthesizing mock specification output.
   */
  readonly client?: FeatureSpecLlmClient;
  readonly persistence: SpecDraftPersistenceAdapter;
  readonly codeIndexer?: ScopedContextIndexer;
}

/**
 * FCT-P1-01 Feature-Scoped Spec & Plan Generator.
 *
 * Pipeline:
 * Feature Input -> Review Gate & Config/Budget Pre-Check -> P0-09 Scoped Context
 * -> Stable Versioned Prompt -> Single Strong-LLM Call -> Deterministic Parse
 * -> P0-03 Schema & Cross-Document Validation -> P0-04 Atomic Immutable Draft Revision
 * -> Optional Safe Disk Export -> Human Approval Pending (specApproved = false)
 */
export class FeatureSpecGenerator {
  readonly #client: FeatureSpecLlmClient | undefined;
  readonly #persistence: SpecDraftPersistenceAdapter;
  readonly #codeIndexer: ScopedContextIndexer | undefined;

  public constructor(deps: FeatureSpecGeneratorDependencies) {
    this.#client = deps.client;
    this.#persistence = deps.persistence;
    this.#codeIndexer = deps.codeIndexer;
  }

  public async generateDraftSpecBundle(
    input: FeatureSpecGenerationInput
  ): Promise<FeatureSpecGenerationResult> {
    const knownSecrets: (RedactedSecret | string)[] = [...(input.knownSecrets ?? [])];

    // 1. Validate caller input strictly before any DB/context/LLM work
    const projectId = input.projectId.trim();
    if (projectId.length === 0) {
      throw new SpecGeneratorError("SPEC_GEN_INVALID_INPUT", "projectId must be non-empty.", {
        knownSecrets
      });
    }

    const featureId = input.featureId.trim();
    if (!FEATURE_ID_PATTERN.test(featureId)) {
      throw new SpecGeneratorError(
        "SPEC_GEN_INVALID_INPUT",
        `Invalid featureId "${input.featureId}": must match ${FEATURE_ID_PATTERN.source}.`,
        { details: { projectId }, knownSecrets }
      );
    }

    const featureTitle = input.featureTitle.trim();
    if (featureTitle.length === 0) {
      throw new SpecGeneratorError("SPEC_GEN_INVALID_INPUT", "featureTitle must be non-empty.", {
        details: { projectId, featureId },
        knownSecrets
      });
    }

    const specRevision = input.specRevision;
    const revDiagnostics = validateImmutableSpecRevision(specRevision, "specRevision");
    if (revDiagnostics.length > 0) {
      throw new SpecGeneratorError(
        "SPEC_GEN_INVALID_INPUT",
        `Invalid immutable specRevision: ${revDiagnostics.map((d) => d.message).join("; ")}`,
        { details: { projectId, featureId, diagnostics: revDiagnostics }, knownSecrets }
      );
    }

    const featureRequest = input.featureRequest.trim();
    if (featureRequest.length === 0) {
      throw new SpecGeneratorError("SPEC_GEN_INVALID_INPUT", "featureRequest must be non-empty.", {
        details: { projectId, featureId, specRevision },
        knownSecrets
      });
    }

    const actor = input.actor.trim();
    if (actor.length === 0) {
      throw new SpecGeneratorError("SPEC_GEN_INVALID_INPUT", "actor must be non-empty.", {
        details: { projectId, featureId, specRevision },
        knownSecrets
      });
    }

    const unityEditorVersion = input.unityConstraints.unityEditorVersion.trim();
    if (unityEditorVersion.length === 0 || isPlaceholderSecretOrValue(unityEditorVersion)) {
      throw new SpecGeneratorError(
        "SPEC_GEN_INVALID_INPUT",
        "unityConstraints.unityEditorVersion must be a pinned, non-placeholder Unity Editor version.",
        { details: { projectId, featureId, specRevision }, knownSecrets }
      );
    }

    if (
      input.reviewGateMode !== undefined &&
      !(REVIEW_GATE_MODES as readonly string[]).includes(input.reviewGateMode)
    ) {
      throw new SpecGeneratorError(
        "SPEC_GEN_INVALID_INPUT",
        `Invalid reviewGateMode ${JSON.stringify(input.reviewGateMode)}; expected "per_task" or "milestone_only".`,
        { details: { projectId, featureId, specRevision }, knownSecrets }
      );
    }

    if (
      input.defaultReviewGateMode !== undefined &&
      !(REVIEW_GATE_MODES as readonly string[]).includes(input.defaultReviewGateMode)
    ) {
      throw new SpecGeneratorError(
        "SPEC_GEN_INVALID_INPUT",
        `Invalid defaultReviewGateMode ${JSON.stringify(input.defaultReviewGateMode)}; expected "per_task" or "milestone_only".`,
        { details: { projectId, featureId, specRevision }, knownSecrets }
      );
    }

    let gitBranch: string;
    if (input.gitBranch !== undefined) {
      const candidateBranch = input.gitBranch.trim();
      if (
        candidateBranch.length === 0 ||
        candidateBranch.includes("..") ||
        !SAFE_BRANCH_PATTERN.test(candidateBranch)
      ) {
        throw new SpecGeneratorError(
          "SPEC_GEN_INVALID_INPUT",
          `Invalid gitBranch "${input.gitBranch}".`,
          { details: { projectId, featureId, specRevision }, knownSecrets }
        );
      }
      gitBranch = candidateBranch;
    } else {
      try {
        gitBranch = resolveFeatureBranchName(
          featureId,
          input.config.paths.gitFeatureBranchPattern
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : "invalid branch pattern";
        const causeCode = error instanceof WorktreeError ? error.code : undefined;
        throw new SpecGeneratorError(
          "SPEC_GEN_INVALID_INPUT",
          `Failed to resolve Option A feature branch for "${featureId}": ${detail}`,
          {
            details: {
              projectId,
              featureId,
              specRevision,
              ...(causeCode !== undefined ? { causeCode } : {})
            },
            knownSecrets
          }
        );
      }
    }

    if (
      input.estimatedPromptTokens !== undefined &&
      !isPositiveInteger(input.estimatedPromptTokens)
    ) {
      throw new SpecGeneratorError(
        "SPEC_GEN_INVALID_INPUT",
        `estimatedPromptTokens must be a positive integer when provided (received ${String(input.estimatedPromptTokens)}).`,
        { details: { projectId, featureId, specRevision }, knownSecrets }
      );
    }

    if (input.outputDirectory !== undefined) {
      validateOutputDirectoryPreFlight(input.outputDirectory, {
        projectId,
        featureId,
        specRevision,
        knownSecrets
      });
    }

    const projectConventions = (input.projectConventions ?? [])
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    // 2. Validate configured strong-LLM provider, model, and credentials (P0-02) BEFORE DB/LLM calls
    const providerCfg = input.config.providers.specGenerator;
    const providerIssues: string[] = [];

    const providerIssue = validateRequiredNonPlaceholderString(
      providerCfg.provider,
      "providers.specGenerator.provider",
      "spec_generator",
      "Spec Generator strong-LLM provider"
    );
    if (providerIssue !== undefined) {
      providerIssues.push(`${providerIssue.code}: ${providerIssue.message}`);
    }

    const modelIssue = validateRequiredNonPlaceholderString(
      providerCfg.model,
      "providers.specGenerator.model",
      "spec_generator",
      "Spec Generator strong-LLM model"
    );
    if (modelIssue !== undefined) {
      providerIssues.push(`${modelIssue.code}: ${modelIssue.message}`);
    }

    if (providerCfg.endpoint !== undefined && isPlaceholderSecretOrValue(providerCfg.endpoint)) {
      providerIssues.push(
        "CFG_UNREPLACED_PLACEHOLDER: providers.specGenerator.endpoint contains an unreplaced placeholder."
      );
    }

    let apiKeySecret: RedactedSecret | undefined;
    try {
      apiKeySecret = resolveConfiguredSecret(
        providerCfg.apiKeySecretRef,
        "providers.specGenerator.apiKeySecretRef",
        "spec_generator",
        input.secretStores
      );
      knownSecrets.push(apiKeySecret);
    } catch (error) {
      if (error instanceof FactoryConfigError) {
        for (const issue of error.issues) {
          providerIssues.push(`${issue.code}: ${issue.message}`);
        }
      } else {
        providerIssues.push("CFG_SECRET_NOT_FOUND: Failed to resolve Spec Generator API key.");
      }
    }

    if (providerIssues.length > 0 || providerCfg.provider === undefined || providerCfg.model === undefined) {
      return buildBlockedResult({
        status: "BLOCKED",
        errorCode: "SPEC_GEN_PROVIDER_UNCONFIGURED",
        reason:
          "Strong-LLM provider, model, or credentials for spec_generator are missing or unconfigured; zero LLM calls were made.",
        issues: providerIssues,
        provider: providerCfg.provider ?? null,
        model: providerCfg.model ?? null,
        knownSecrets
      });
    }

    const configuredProvider = providerCfg.provider.trim();
    const configuredModel = providerCfg.model.trim();

    if (this.#client === undefined) {
      const reason = `No FeatureSpecLlmClient implementation is wired for configured strong LLM "${configuredProvider}/${configuredModel}". Provide a configured provider client to execute live spec generation; zero LLM calls were made.`;
      return buildBlockedResult({
        status: "NOT_VERIFIED",
        errorCode: "SPEC_GEN_PROVIDER_UNCONFIGURED",
        reason,
        issues: [reason],
        provider: configuredProvider,
        model: configuredModel,
        knownSecrets
      });
    }

    // 3. Validate P0-10 spec_generator budget policy BEFORE DB/context/provider calls
    const rawMaxTokens =
      input.budgetOverride?.maxTokens ?? input.config.budgets.llm.spec_generator.maxTokens;
    const rawMaxTurns =
      input.budgetOverride?.maxTurns ?? input.config.budgets.llm.spec_generator.maxTurns;
    const rawCompileRetries = input.config.budgets.llm.spec_generator.compileRetries ?? 0;

    const budgetConfigIssues = validateTaskBudgetForReady(
      {
        handler: "spec_generator",
        maxTokens: rawMaxTokens,
        maxTurns: rawMaxTurns,
        compileRetries: rawCompileRetries
      },
      "budgets.llm.spec_generator",
      "spec_generator"
    );
    if (
      budgetConfigIssues.length > 0 ||
      rawMaxTokens === undefined ||
      rawMaxTurns === undefined
    ) {
      return buildBlockedResult({
        status: "BLOCKED",
        errorCode: "SPEC_GEN_BUDGET_BLOCKED",
        reason:
          "Spec Generator LLM token/turn budget is missing or invalid; zero LLM calls were made (ADR-09).",
        issues: budgetConfigIssues.map((issue) => `${issue.code}: ${issue.message}`),
        provider: configuredProvider,
        model: configuredModel,
        knownSecrets
      });
    }

    const budgetPolicy: AttemptBudgetPolicy = {
      handler: "spec_generator",
      maxTokens: rawMaxTokens,
      maxTurns: rawMaxTurns,
      maxCompileRetries: 0
    };
    try {
      assertValidAttemptBudgetPolicy(budgetPolicy);
    } catch (error) {
      const msg = error instanceof BudgetError ? error.message : "Invalid spec_generator budget policy.";
      return buildBlockedResult({
        status: "BLOCKED",
        errorCode: "SPEC_GEN_BUDGET_BLOCKED",
        reason: msg,
        issues: [msg],
        provider: configuredProvider,
        model: configuredModel,
        knownSecrets
      });
    }

    // 4. Inspect existing feature review_gate_mode & duplicate immutable specRevision BEFORE calling LLM
    const existingLookup = await this.#persistence.inspectExistingFeatureAndRevision(
      projectId,
      featureId,
      specRevision
    );
    if (existingLookup.revisionAlreadyExists) {
      throw new SpecGeneratorError(
        "SPEC_GEN_INVALID_INPUT",
        `Immutable spec revision "${specRevision}" already exists for feature "${featureId}". Choose a new immutable specRevision instead of overwriting an existing revision.`,
        { details: { projectId, featureId, specRevision }, knownSecrets }
      );
    }
    const existingReviewGateMode = existingLookup.reviewGateMode;
    if (
      existingReviewGateMode !== undefined &&
      input.reviewGateMode !== undefined &&
      input.reviewGateMode !== existingReviewGateMode
    ) {
      throw new SpecGeneratorError(
        "SPEC_GEN_INVALID_INPUT",
        `Feature "${featureId}" already exists with review_gate_mode="${existingReviewGateMode}", which conflicts with requested reviewGateMode="${input.reviewGateMode}". Refusing before LLM invocation.`,
        { details: { projectId, featureId, specRevision }, knownSecrets }
      );
    }

    const defaultReviewGateMode: ReviewGateMode =
      input.defaultReviewGateMode ?? input.config.reviewGate.mode;
    const effectiveReviewGateMode: ReviewGateMode =
      existingReviewGateMode ?? input.reviewGateMode ?? defaultReviewGateMode;
    const requestedReviewGateMode: ReviewGateMode | undefined =
      existingReviewGateMode !== undefined ? existingReviewGateMode : input.reviewGateMode;

    // 5. Assemble P0-09 strictly scoped context & build versioned prompt payload
    const context = assembleFeatureScopedContext({
      featureId,
      specRevision,
      unityEditorVersion,
      ...(input.designReferences !== undefined ? { designReferences: input.designReferences } : {}),
      ...(input.scopedContext !== undefined ? { scopedContext: input.scopedContext } : {}),
      ...(this.#codeIndexer !== undefined ? { codeIndexer: this.#codeIndexer } : {}),
      knownSecrets
    });

    const prompt = buildSpecGenerationPrompt({
      featureId,
      featureTitle,
      specRevision,
      reviewGateMode: effectiveReviewGateMode,
      featureRequest,
      unityConstraints: {
        ...input.unityConstraints,
        unityEditorVersion
      },
      projectConventions,
      context,
      config: input.config,
      ...(input.scopedContext?.policyVersion !== undefined
        ? { policyVersion: input.scopedContext.policyVersion }
        : {}),
      ...(input.allowedScopePrefixes !== undefined
        ? { allowedScopePrefixes: input.allowedScopePrefixes }
        : {}),
      ...(input.deniedScopePrefixes !== undefined
        ? { deniedScopePrefixes: input.deniedScopePrefixes }
        : {}),
      knownSecrets
    });

    // 6. Enforce P0-10 stop-before-call budget check BEFORE invoking the strong LLM
    const preCallDecision = evaluatePreCallBudget({
      policy: budgetPolicy,
      accumulated: ZERO_ACCUMULATED_USAGE,
      estimatedNextCallTokens: input.estimatedPromptTokens ?? prompt.estimatedInputTokens,
      stateHealthy: true
    });
    if (!preCallDecision.allowed) {
      return buildBlockedResult({
        status: "BLOCKED",
        errorCode: "SPEC_GEN_BUDGET_BLOCKED",
        reason: preCallDecision.reason,
        issues: [preCallDecision.reason],
        provider: configuredProvider,
        model: configuredModel,
        preCallDecision,
        knownSecrets
      });
    }

    // 7. Invoke the configured strong LLM EXACTLY ONCE (no multi-agent chain or retry loop)
    const callStartedAt = Date.now();
    let llmResponse: FeatureSpecLlmResponse;
    try {
      llmResponse = await this.#client.generateFeatureSpec({
        provider: configuredProvider,
        model: configuredModel,
        ...(providerCfg.endpoint !== undefined ? { endpoint: providerCfg.endpoint } : {}),
        ...(apiKeySecret !== undefined ? { apiKey: apiKeySecret } : {}),
        promptCaching: providerCfg.promptCaching,
        systemPrompt: prompt.systemPrompt,
        userPrompt: prompt.userPrompt,
        stablePrefixHash: prompt.prefixMetadata.stablePrefixHash,
        maxTokens: budgetPolicy.maxTokens,
        featureId,
        specRevision
      });
    } catch (error) {
      const elapsedMs = Math.max(0, Math.round(Date.now() - callStartedAt));
      const detail = error instanceof Error ? error.message : "unknown provider invocation error";
      await this.#persistence.recordFailedGenerationAudit({
        projectId,
        featureId,
        specRevision,
        actor,
        errorCode: "SPEC_GEN_PROVIDER_CALL_FAILED",
        reason: redactSecretsFromText(detail, knownSecrets),
        provider: configuredProvider,
        model: configuredModel,
        durationMs: elapsedMs
      });
      throw new SpecGeneratorError(
        "SPEC_GEN_PROVIDER_CALL_FAILED",
        `Strong LLM generation failed for "${configuredProvider}/${configuredModel}": ${detail}`,
        {
          details: {
            projectId,
            featureId,
            specRevision,
            provider: configuredProvider,
            model: configuredModel
          },
          knownSecrets
        }
      );
    }

    const elapsedMs = Math.max(0, Math.round(Date.now() - callStartedAt));
    const effectiveProvider = llmResponse.provider?.trim() || configuredProvider;
    const effectiveModel = llmResponse.model?.trim() || configuredModel;
    const normalizedUsage = normalizeProviderUsage(llmResponse, elapsedMs);

    // 8. Deterministically parse & validate all four artifacts via P0-03 before touching persistence
    let validatedBundle;
    try {
      const parsed = parseSpecGenerationResponse(llmResponse, {
        featureId,
        specRevision,
        knownSecrets
      });
      validatedBundle = validateGeneratedSpecBundle({
        parsed,
        expectedFeatureId: featureId,
        expectedSpecRevision: specRevision,
        reviewGateMode: effectiveReviewGateMode,
        ...(input.allowedScopePrefixes !== undefined
          ? { allowedScopePrefixes: input.allowedScopePrefixes }
          : {}),
        ...(input.deniedScopePrefixes !== undefined
          ? { deniedScopePrefixes: input.deniedScopePrefixes }
          : {}),
        knownSecrets
      });
    } catch (error) {
      const specErr =
        error instanceof SpecGeneratorError
          ? attachUsageToSpecError(error, normalizedUsage, {
              projectId,
              provider: effectiveProvider,
              model: effectiveModel,
              knownSecrets
            })
          : new SpecGeneratorError(
              "SPEC_GEN_VALIDATION_FAILED",
              error instanceof Error ? error.message : "Generated specification validation failed.",
              {
                details: {
                  projectId,
                  featureId,
                  specRevision,
                  provider: effectiveProvider,
                  model: effectiveModel,
                  usage: normalizedUsage
                },
                knownSecrets
              }
            );

      await this.#persistence.recordFailedGenerationAudit({
        projectId,
        featureId,
        specRevision,
        actor,
        errorCode: specErr.code,
        reason: specErr.message,
        provider: effectiveProvider,
        model: effectiveModel,
        usageMetrics: normalizedUsage.reportedMetrics,
        durationMs: normalizedUsage.durationMs
      });

      throw specErr;
    }

    // 9. Atomically persist immutable DRAFT revision + usage telemetry + audit event (NO approval!)
    const idempotencyKey =
      input.idempotencyKey?.trim() ||
      `spec-gen:${projectId}:${featureId}:${specRevision}:${validatedBundle.digests.snapshotHash.slice(0, 16)}`;

    let persistedDraft;
    try {
      persistedDraft = await this.#persistence.persistDraftRevision({
        projectId,
        featureId,
        featureTitle,
        gitBranch,
        ...(requestedReviewGateMode !== undefined ? { requestedReviewGateMode } : {}),
        defaultReviewGateMode,
        validatedBundle,
        ...(input.allowedScopePrefixes !== undefined
          ? { allowedScopePrefixes: input.allowedScopePrefixes }
          : {}),
        ...(input.deniedScopePrefixes !== undefined
          ? { deniedScopePrefixes: input.deniedScopePrefixes }
          : {}),
        createdBy: actor,
        provider: effectiveProvider,
        model: effectiveModel,
        promptPrefix: prompt.prefixMetadata,
        contextAggregateHash: context.contextAggregateHash,
        usageMetrics: normalizedUsage.reportedMetrics,
        durationMs: normalizedUsage.durationMs,
        providerRequestId: llmResponse.providerRequestId ?? null,
        idempotencyKey
      });
    } catch (error) {
      const specErr =
        error instanceof SpecGeneratorError
          ? attachUsageToSpecError(error, normalizedUsage, {
              projectId,
              provider: effectiveProvider,
              model: effectiveModel,
              knownSecrets
            })
          : new SpecGeneratorError(
              "SPEC_GEN_PERSISTENCE_FAILED",
              error instanceof Error ? error.message : "Failed to persist draft specification.",
              {
                details: {
                  projectId,
                  featureId,
                  specRevision,
                  provider: effectiveProvider,
                  model: effectiveModel,
                  usage: normalizedUsage
                },
                knownSecrets
              }
            );

      await this.#persistence.recordFailedGenerationAudit({
        projectId,
        featureId,
        specRevision,
        actor,
        errorCode: specErr.code,
        reason: specErr.message,
        provider: effectiveProvider,
        model: effectiveModel,
        usageMetrics: normalizedUsage.reportedMetrics,
        durationMs: normalizedUsage.durationMs
      });

      throw specErr;
    }

    // 10. Optional post-commit safe export of the four draft files for human inspection
    let exportedFiles: readonly ExportedSpecArtifactFile[] | null = null;
    if (input.outputDirectory !== undefined) {
      exportedFiles = exportDraftArtifactsToDirectory({
        outputDirectory: input.outputDirectory,
        bundle: validatedBundle,
        persistedDraft,
        usage: normalizedUsage,
        knownSecrets
      });
    }

    // 11. Return explicit DRAFT_CREATED result — never approved, production never started
    return {
      status: "DRAFT_CREATED",
      specApproved: false,
      productionStarted: false,
      provider: effectiveProvider,
      model: effectiveModel,
      promptCachingEnabled: providerCfg.promptCaching,
      promptPrefix: prompt.prefixMetadata,
      context,
      artifacts: validatedBundle,
      persistedDraft,
      exportedFiles,
      usage: {
        provider: effectiveProvider,
        model: effectiveModel,
        providerCallsMade: 1,
        reportedMetrics: normalizedUsage.reportedMetrics,
        accumulated: normalizedUsage.accumulated,
        preCallDecision,
        durationMs: normalizedUsage.durationMs,
        providerRequestId: llmResponse.providerRequestId ?? null,
        finishReason: llmResponse.finishReason ?? null,
        providerNuance: PROVIDER_USAGE_CAP_NUANCE
      },
      nextRequiredStep: `Human review and explicit approval required before production can start (FCT-P1-02): approve feature "${featureId}" revision "${specRevision}" with snapshot_hash "${persistedDraft.revision.snapshotHash}".`
    };
  }
}

/**
 * Convenience constructor wiring `FeatureSpecGenerator` directly to P0-04 PostgreSQL
 * repositories (`PostgresSpecDraftPersistenceAdapter`).
 */
export function createPostgresFeatureSpecGenerator(deps: {
  readonly db: TransactionalDatabase;
  readonly repos: FactoryRepositories;
  readonly client?: FeatureSpecLlmClient;
  readonly codeIndexer?: ScopedContextIndexer;
}): FeatureSpecGenerator {
  return new FeatureSpecGenerator({
    ...(deps.client !== undefined ? { client: deps.client } : {}),
    ...(deps.codeIndexer !== undefined ? { codeIndexer: deps.codeIndexer } : {}),
    persistence: new PostgresSpecDraftPersistenceAdapter({
      db: deps.db,
      repos: deps.repos
    })
  });
}
