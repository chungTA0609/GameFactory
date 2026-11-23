import {
  APPROVED_COMPLEXITY_TO_HANDLER,
  isDeterministicHandler,
  isPositiveInteger,
  REVIEW_GATE_MODES,
  RUNTIME_TASK_HANDLERS,
  TASK_COMPLEXITIES,
  TASK_EDIT_KINDS,
  TASK_KINDS,
  type ReviewGateMode,
  type RuntimeTaskHandler,
  type TaskComplexity,
  type TaskEditKind,
  type TaskKind
} from "../shared.js";
import { validateDependencyGraph } from "./dag.js";
import {
  ContractValidationError,
  createDiagnostic,
  failResult,
  okResult,
  type ValidationDiagnostic,
  type ValidationResult
} from "./errors.js";
import { validateScopedPath } from "./path-scope.js";
import { SUPPORTED_RUNTIME_SCHEMA_VERSION } from "./schemas.js";
import { validateImmutableSpecRevision } from "./spec-metadata.js";

const FEATURE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const TASK_ID_PATTERN = /^[A-Z][A-Z0-9_-]{1,63}$/;

const ALLOWED_ROOT_KEYS = new Set([
  "schema_version",
  "feature_id",
  "spec_revision",
  "review_gate_mode",
  "tasks"
]);

const ALLOWED_TASK_KEYS = new Set([
  "id",
  "title",
  "kind",
  "complexity",
  "handler",
  "edit_kind",
  "scenes",
  "depends_on",
  "scope",
  "max_tokens",
  "max_turns",
  "compile_retries",
  "acceptance",
  "outputs",
  "priority",
  "milestone",
  "end_of_feature",
  "requires_human_review"
]);

const BUILD_SCENE_CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const BUILD_SCENE_WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const BUILD_SCENE_FORBIDDEN_SEGMENTS = new Set([
  ".git",
  "library",
  "temp",
  "obj",
  "logs",
  "usersettings",
  "projectsettings",
  "node_modules"
]);

function validateExplicitBuildScenePath(
  rawScene: unknown,
  diagnosticPath: string,
  diagnostics: ValidationDiagnostic[]
): string | undefined {
  if (typeof rawScene !== "string") {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_TYPE",
        diagnosticPath,
        "Build scene entry must be a string."
      )
    );
    return undefined;
  }

  if (rawScene.length === 0 || rawScene !== rawScene.trim() || BUILD_SCENE_CONTROL_CHAR_PATTERN.test(rawScene)) {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_VALUE",
        diagnosticPath,
        "Build scene entry must be a non-empty string without leading/trailing whitespace or control characters."
      )
    );
    return undefined;
  }

  if (
    BUILD_SCENE_WINDOWS_DRIVE_PATTERN.test(rawScene) ||
    rawScene.startsWith("/") ||
    rawScene.startsWith("\\") ||
    rawScene.includes("://")
  ) {
    diagnostics.push(
      createDiagnostic(
        "CTR_ABSOLUTE_PATH_FORBIDDEN",
        diagnosticPath,
        `Build scene "${rawScene}" must be a Unity project-relative path under "Assets/", not an absolute path or URI.`
      )
    );
    return undefined;
  }

  const normalized = rawScene.replaceAll("\\", "/");
  if (normalized.includes("*") || normalized.includes("?")) {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_VALUE",
        diagnosticPath,
        `Build scene "${rawScene}" must be a concrete scene file path without wildcards.`
      )
    );
    return undefined;
  }

  if (normalized.endsWith("/") || normalized.includes("//")) {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_VALUE",
        diagnosticPath,
        `Build scene "${rawScene}" must be a normalized file path without trailing or empty segments.`
      )
    );
    return undefined;
  }

  const segments = normalized.split("/");
  if (segments.length < 2 || segments[0] !== "Assets") {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_VALUE",
        diagnosticPath,
        `Build scene "${rawScene}" must reside under "Assets/" (exact root segment "Assets").`
      )
    );
    return undefined;
  }

  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      diagnostics.push(
        createDiagnostic(
          "CTR_PATH_TRAVERSAL_FORBIDDEN",
          diagnosticPath,
          `Build scene "${rawScene}" contains forbidden traversal segment "${segment}".`
        )
      );
      return undefined;
    }
    if (segment.includes(":")) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_VALUE",
          diagnosticPath,
          `Build scene "${rawScene}" contains forbidden colon character in segment "${segment}".`
        )
      );
      return undefined;
    }
    if (BUILD_SCENE_FORBIDDEN_SEGMENTS.has(segment.toLowerCase())) {
      diagnostics.push(
        createDiagnostic(
          "CTR_FORBIDDEN_SCOPE_PATH",
          diagnosticPath,
          `Build scene "${rawScene}" targets forbidden segment "${segment}".`
        )
      );
      return undefined;
    }
  }

  const lower = normalized.toLowerCase();
  if (lower.endsWith(".meta") || !lower.endsWith(".unity")) {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_VALUE",
        diagnosticPath,
        `Build scene "${rawScene}" must end with ".unity" (not ".meta" or another file type).`
      )
    );
    return undefined;
  }

  return normalized;
}

export interface RuntimeTaskItem {
  readonly id: string;
  readonly title?: string;
  readonly kind: TaskKind;
  readonly complexity: TaskComplexity;
  readonly handler: RuntimeTaskHandler;
  readonly edit_kind?: TaskEditKind;
  readonly scenes?: readonly string[];
  readonly depends_on: readonly string[];
  readonly scope: readonly string[];
  readonly max_tokens: number;
  readonly max_turns: number;
  readonly compile_retries: number;
  readonly acceptance: readonly string[];
  readonly outputs?: readonly string[];
  readonly priority?: number;
  readonly milestone: boolean;
  readonly end_of_feature: boolean;
  readonly requires_human_review: boolean;
}

export interface RuntimeTasksDocument {
  readonly schema_version: typeof SUPPORTED_RUNTIME_SCHEMA_VERSION;
  readonly feature_id: string;
  readonly spec_revision: string;
  readonly review_gate_mode?: ReviewGateMode;
  readonly tasks: readonly RuntimeTaskItem[];
}

export interface ValidatedTasksDocument {
  readonly document: RuntimeTasksDocument;
  readonly effectiveReviewGateMode: ReviewGateMode;
  readonly topologicalOrder: readonly string[];
  readonly terminalTaskIds: readonly string[];
  readonly milestoneTaskIds: readonly string[];
}

export interface ValidateTasksOptions {
  /** Configured review_gate_mode from FCT-P0-02 (defaults to working default "per_task"). */
  readonly reviewGateMode?: ReviewGateMode;
  /** Allowed repository-relative scope prefixes for task path validation. */
  readonly allowedScopePrefixes?: readonly string[];
  /** Denied repository-relative scope prefixes. */
  readonly deniedScopePrefixes?: readonly string[];
  /** Exact human-approved spec revision ID expected for production execution. */
  readonly approvedSpecRevision?: string;
  /** When true, fails if approvedSpecRevision is not supplied or does not match spec_revision. */
  readonly requireApprovedSpecRevision?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateHandlerComplexityAndKind(
  kind: TaskKind,
  complexity: TaskComplexity,
  handler: RuntimeTaskHandler,
  pathPrefix: string,
  diagnostics: ValidationDiagnostic[]
): void {
  if (kind === "asset") {
    if (complexity !== "deterministic") {
      diagnostics.push(
        createDiagnostic(
          "CTR_KIND_HANDLER_MISMATCH",
          `${pathPrefix}.complexity`,
          'Task kind "asset" must have complexity "deterministic" (0 LLM tokens).'
        )
      );
    }
    if (handler !== "asset_script") {
      diagnostics.push(
        createDiagnostic(
          "CTR_KIND_HANDLER_MISMATCH",
          `${pathPrefix}.handler`,
          'Task kind "asset" must use deterministic handler "asset_script".'
        )
      );
    }
    return;
  }

  if (kind === "build") {
    if (complexity !== "deterministic") {
      diagnostics.push(
        createDiagnostic(
          "CTR_KIND_HANDLER_MISMATCH",
          `${pathPrefix}.complexity`,
          'Task kind "build" must have complexity "deterministic" (0 LLM tokens).'
        )
      );
    }
    if (handler !== "ci_build") {
      diagnostics.push(
        createDiagnostic(
          "CTR_KIND_HANDLER_MISMATCH",
          `${pathPrefix}.handler`,
          'Task kind "build" must use deterministic handler "ci_build".'
        )
      );
    }
    return;
  }

  // kind === "code_scene"
  if (complexity === "deterministic") {
    diagnostics.push(
      createDiagnostic(
        "CTR_HANDLER_COMPLEXITY_MISMATCH",
        `${pathPrefix}.complexity`,
        'Task kind "code_scene" must use complexity "small_local" or "core_complex".'
      )
    );
    return;
  }

  const expectedHandler = APPROVED_COMPLEXITY_TO_HANDLER[complexity];
  if (handler !== expectedHandler) {
    diagnostics.push(
      createDiagnostic(
        "CTR_HANDLER_COMPLEXITY_MISMATCH",
        `${pathPrefix}.handler`,
        `Complexity "${complexity}" must route to handler "${expectedHandler}" (received "${handler}").`
      )
    );
  }
}

function validateTaskBudgets(
  handler: RuntimeTaskHandler,
  maxTokens: unknown,
  maxTurns: unknown,
  compileRetries: unknown,
  pathPrefix: string,
  diagnostics: ValidationDiagnostic[]
): { maxTokens: number; maxTurns: number; compileRetries: number } {
  const deterministic = isDeterministicHandler(handler);

  if (deterministic) {
    if (maxTokens !== 0) {
      diagnostics.push(
        createDiagnostic(
          "CTR_DETERMINISTIC_LLM_BUDGET_FORBIDDEN",
          `${pathPrefix}.max_tokens`,
          `Deterministic handler "${handler}" must set max_tokens to 0 (0 LLM tokens).`
        )
      );
    }
    if (maxTurns !== 0) {
      diagnostics.push(
        createDiagnostic(
          "CTR_DETERMINISTIC_LLM_BUDGET_FORBIDDEN",
          `${pathPrefix}.max_turns`,
          `Deterministic handler "${handler}" must set max_turns to 0 (0 LLM turns).`
        )
      );
    }
    if (compileRetries !== 0) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_COMPILE_RETRIES",
          `${pathPrefix}.compile_retries`,
          `Deterministic handler "${handler}" must set compile_retries to 0.`
        )
      );
    }
    return { maxTokens: 0, maxTurns: 0, compileRetries: 0 };
  }

  if (!isPositiveInteger(maxTokens)) {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_LLM_BUDGET",
        `${pathPrefix}.max_tokens`,
        `LLM handler "${handler}" requires a positive integer max_tokens before becoming Ready (0 is an unconfigured placeholder).`
      )
    );
  }

  if (!isPositiveInteger(maxTurns)) {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_LLM_BUDGET",
        `${pathPrefix}.max_turns`,
        `LLM handler "${handler}" requires a positive integer max_turns before becoming Ready (0 is an unconfigured placeholder).`
      )
    );
  }

  if (compileRetries !== 1 && compileRetries !== 2) {
    diagnostics.push(
      createDiagnostic(
        "CTR_INVALID_COMPILE_RETRIES",
        `${pathPrefix}.compile_retries`,
        `LLM handler "${handler}" allows compile_retries only as 1 or 2 (ADR-09).`
      )
    );
  }

  return {
    maxTokens: typeof maxTokens === "number" ? maxTokens : 0,
    maxTurns: typeof maxTurns === "number" ? maxTurns : 0,
    compileRetries: typeof compileRetries === "number" ? compileRetries : 0
  };
}

export function validateTasksDocument(
  input: unknown,
  options: ValidateTasksOptions = {}
): ValidationResult<ValidatedTasksDocument> {
  const diagnostics: ValidationDiagnostic[] = [];

  if (!isPlainObject(input)) {
    return failResult([
      createDiagnostic("CTR_INVALID_TYPE", "$", "TASKS.json root must be a JSON object.")
    ]);
  }

  for (const key of Object.keys(input)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      diagnostics.push(
        createDiagnostic("CTR_UNKNOWN_KEY", `$.${key}`, `Unknown top-level key "${key}" in TASKS.json.`)
      );
    }
  }

  const schemaVersion = input["schema_version"];
  if (schemaVersion === undefined) {
    diagnostics.push(
      createDiagnostic("CTR_MISSING_REQUIRED", "$.schema_version", 'Missing required "schema_version".')
    );
  } else if (schemaVersion !== SUPPORTED_RUNTIME_SCHEMA_VERSION) {
    diagnostics.push(
      createDiagnostic(
        "CTR_UNSUPPORTED_SCHEMA_VERSION",
        "$.schema_version",
        `Unsupported schema_version ${JSON.stringify(schemaVersion)}; expected "${SUPPORTED_RUNTIME_SCHEMA_VERSION}".`
      )
    );
  }

  const featureId = input["feature_id"];
  if (typeof featureId !== "string" || !FEATURE_ID_PATTERN.test(featureId)) {
    diagnostics.push(
      createDiagnostic(
        featureId === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
        "$.feature_id",
        `feature_id must match ${FEATURE_ID_PATTERN.source}.`
      )
    );
  }

  const specRevision = input["spec_revision"];
  diagnostics.push(...validateImmutableSpecRevision(specRevision, "$.spec_revision"));

  if (options.requireApprovedSpecRevision) {
    if (
      options.approvedSpecRevision === undefined ||
      options.approvedSpecRevision.trim().length === 0
    ) {
      diagnostics.push(
        createDiagnostic(
          "CTR_SPEC_APPROVAL_REQUIRED",
          "$.spec_revision",
          "Production validation requires an approved spec revision before tasks may become Ready."
        )
      );
    }
  }
  if (
    options.approvedSpecRevision !== undefined &&
    typeof specRevision === "string" &&
    specRevision !== options.approvedSpecRevision
  ) {
    diagnostics.push(
      createDiagnostic(
        "CTR_SPEC_REVISION_MISMATCH",
        "$.spec_revision",
        `TASKS.json spec_revision "${specRevision}" does not match approved spec revision "${options.approvedSpecRevision}".`
      )
    );
  }

  // Review gate mode alignment with FCT-P0-02
  let configuredMode: ReviewGateMode = "per_task";
  if (options.reviewGateMode !== undefined) {
    if (!(REVIEW_GATE_MODES as readonly string[]).includes(options.reviewGateMode)) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_REVIEW_GATE_MODE",
          "options.reviewGateMode",
          `Invalid reviewGateMode ${JSON.stringify(options.reviewGateMode)}; expected "per_task" or "milestone_only".`
        )
      );
    } else {
      configuredMode = options.reviewGateMode;
    }
  }

  let docReviewGateMode: ReviewGateMode | undefined;
  if (input["review_gate_mode"] !== undefined) {
    const rawDocMode = input["review_gate_mode"];
    if (
      typeof rawDocMode !== "string" ||
      !(REVIEW_GATE_MODES as readonly string[]).includes(rawDocMode)
    ) {
      diagnostics.push(
        createDiagnostic(
          "CTR_INVALID_REVIEW_GATE_MODE",
          "$.review_gate_mode",
          `review_gate_mode must be "per_task" or "milestone_only" (received ${JSON.stringify(rawDocMode)}).`
        )
      );
    } else {
      docReviewGateMode = rawDocMode as ReviewGateMode;
      if (options.reviewGateMode !== undefined && docReviewGateMode !== configuredMode) {
        diagnostics.push(
          createDiagnostic(
            "CTR_REVIEW_GATE_MODE_MISMATCH",
            "$.review_gate_mode",
            `TASKS.json review_gate_mode "${docReviewGateMode}" conflicts with configured review_gate_mode "${configuredMode}".`
          )
        );
      }
    }
  }

  const effectiveReviewGateMode: ReviewGateMode = docReviewGateMode ?? configuredMode;

  const rawTasks = input["tasks"];
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    diagnostics.push(
      createDiagnostic(
        rawTasks === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
        "$.tasks",
        "TASKS.json must contain a non-empty array of tasks."
      )
    );
    return failResult(diagnostics);
  }

  const parsedTasks: RuntimeTaskItem[] = [];
  const dagNodes: { id: string; dependsOn: readonly string[]; pathPrefix: string }[] = [];

  for (let i = 0; i < rawTasks.length; i++) {
    const rawTask = rawTasks[i];
    const pathPrefix = `$.tasks[${i}]`;

    if (!isPlainObject(rawTask)) {
      diagnostics.push(
        createDiagnostic("CTR_INVALID_TYPE", pathPrefix, "Task item must be an object.")
      );
      continue;
    }

    for (const key of Object.keys(rawTask)) {
      if (!ALLOWED_TASK_KEYS.has(key)) {
        diagnostics.push(
          createDiagnostic(
            "CTR_UNKNOWN_KEY",
            `${pathPrefix}.${key}`,
            `Unknown task property "${key}".`
          )
        );
      }
    }

    const id = rawTask["id"];
    const validId = typeof id === "string" && TASK_ID_PATTERN.test(id);
    if (!validId) {
      diagnostics.push(
        createDiagnostic(
          id === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
          `${pathPrefix}.id`,
          `Task id must match ${TASK_ID_PATTERN.source}.`
        )
      );
    }

    let title: string | undefined;
    if (rawTask["title"] !== undefined) {
      if (typeof rawTask["title"] !== "string" || rawTask["title"].trim().length === 0) {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_VALUE",
            `${pathPrefix}.title`,
            "Task title must be a non-empty string when provided."
          )
        );
      } else {
        title = rawTask["title"].trim();
      }
    }

    const kindRaw = rawTask["kind"];
    const validKind =
      typeof kindRaw === "string" && (TASK_KINDS as readonly string[]).includes(kindRaw);
    if (!validKind) {
      diagnostics.push(
        createDiagnostic(
          kindRaw === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
          `${pathPrefix}.kind`,
          `Task kind must be one of: ${TASK_KINDS.join(", ")}.`
        )
      );
    }

    const complexityRaw = rawTask["complexity"];
    const validComplexity =
      typeof complexityRaw === "string" &&
      (TASK_COMPLEXITIES as readonly string[]).includes(complexityRaw);
    if (!validComplexity) {
      diagnostics.push(
        createDiagnostic(
          complexityRaw === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
          `${pathPrefix}.complexity`,
          `Task complexity must be one of: ${TASK_COMPLEXITIES.join(", ")}.`
        )
      );
    }

    const handlerRaw = rawTask["handler"];
    const validHandler =
      typeof handlerRaw === "string" &&
      (RUNTIME_TASK_HANDLERS as readonly string[]).includes(handlerRaw);
    if (!validHandler) {
      diagnostics.push(
        createDiagnostic(
          handlerRaw === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
          `${pathPrefix}.handler`,
          `Task handler must be one of: ${RUNTIME_TASK_HANDLERS.join(", ")}.`
        )
      );
    }

    if (validKind && validComplexity && validHandler) {
      validateHandlerComplexityAndKind(
        kindRaw as TaskKind,
        complexityRaw as TaskComplexity,
        handlerRaw as RuntimeTaskHandler,
        pathPrefix,
        diagnostics
      );
    }

    // optional explicit edit_kind (Antigravity small_local tasks)
    let editKind: TaskEditKind | undefined;
    if (rawTask["edit_kind"] !== undefined) {
      const editKindRaw = rawTask["edit_kind"];
      if (
        typeof editKindRaw !== "string" ||
        !(TASK_EDIT_KINDS as readonly string[]).includes(editKindRaw)
      ) {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_VALUE",
            `${pathPrefix}.edit_kind`,
            `Task edit_kind must be one of: ${TASK_EDIT_KINDS.join(", ")}.`
          )
        );
      } else if (validHandler && handlerRaw !== "antigravity") {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_VALUE",
            `${pathPrefix}.edit_kind`,
            `Task edit_kind is only supported for handler "antigravity" (received handler "${String(handlerRaw)}").`
          )
        );
      } else {
        editKind = editKindRaw as TaskEditKind;
      }
    }

    // optional explicit scenes (deterministic ci_build tasks, P3I-009)
    let scenes: string[] | undefined;
    if (rawTask["scenes"] !== undefined) {
      const scenesRaw = rawTask["scenes"];
      if (!Array.isArray(scenesRaw)) {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_TYPE",
            `${pathPrefix}.scenes`,
            "Task scenes must be a non-empty array of Unity asset-relative .unity scene paths."
          )
        );
      } else if (scenesRaw.length === 0) {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_VALUE",
            `${pathPrefix}.scenes`,
            "Task scenes must not be empty when explicitly specified."
          )
        );
      } else if (validHandler && (handlerRaw !== "ci_build" || (validKind && kindRaw !== "build"))) {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_VALUE",
            `${pathPrefix}.scenes`,
            `Task scenes is only supported for build tasks with handler "ci_build" (received kind "${String(kindRaw)}", handler "${String(handlerRaw)}").`
          )
        );
      } else {
        const seenScenes = new Set<string>();
        const validatedScenes: string[] = [];
        for (let j = 0; j < scenesRaw.length; j++) {
          const normalizedScene = validateExplicitBuildScenePath(
            scenesRaw[j],
            `${pathPrefix}.scenes[${j}]`,
            diagnostics
          );
          if (normalizedScene !== undefined) {
            const dedupeKey = normalizedScene.toLowerCase();
            if (seenScenes.has(dedupeKey)) {
              diagnostics.push(
                createDiagnostic(
                  "CTR_INVALID_VALUE",
                  `${pathPrefix}.scenes[${j}]`,
                  `Duplicate build scene "${normalizedScene}" is forbidden.`
                )
              );
            } else {
              seenScenes.add(dedupeKey);
              validatedScenes.push(normalizedScene);
            }
          }
        }
        if (validatedScenes.length === scenesRaw.length) {
          scenes = validatedScenes;
        }
      }
    }

    // depends_on
    const dependsOnRaw = rawTask["depends_on"];
    const dependsOn: string[] = [];
    if (!Array.isArray(dependsOnRaw)) {
      diagnostics.push(
        createDiagnostic(
          dependsOnRaw === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_TYPE",
          `${pathPrefix}.depends_on`,
          "Task depends_on must be an array of task IDs."
        )
      );
    } else {
      for (let j = 0; j < dependsOnRaw.length; j++) {
        const dep = dependsOnRaw[j];
        if (typeof dep !== "string" || !TASK_ID_PATTERN.test(dep)) {
          diagnostics.push(
            createDiagnostic(
              "CTR_INVALID_VALUE",
              `${pathPrefix}.depends_on[${j}]`,
              `Dependency ID must match ${TASK_ID_PATTERN.source}.`
            )
          );
        } else {
          dependsOn.push(dep);
        }
      }
    }

    // scope
    const scopeRaw = rawTask["scope"];
    const normalizedScope: string[] = [];
    if (!Array.isArray(scopeRaw) || scopeRaw.length === 0) {
      diagnostics.push(
        createDiagnostic(
          scopeRaw === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
          `${pathPrefix}.scope`,
          "Task scope must be a non-empty array of allowed repository-relative paths."
        )
      );
    } else {
      const scopeOptions = {
        ...(options.allowedScopePrefixes !== undefined
          ? { allowedScopePrefixes: options.allowedScopePrefixes }
          : {}),
        ...(options.deniedScopePrefixes !== undefined
          ? { deniedScopePrefixes: options.deniedScopePrefixes }
          : {}),
        forbidUnityYamlTargets: true,
        allowGlobWildcards: true
      };
      for (let j = 0; j < scopeRaw.length; j++) {
        const res = validateScopedPath(scopeRaw[j], `${pathPrefix}.scope[${j}]`, scopeOptions);
        diagnostics.push(...res.diagnostics);
        if (res.entry !== undefined) {
          normalizedScope.push(res.entry.normalized);
        }
      }
    }

    // Budgets
    let budgets = { maxTokens: 0, maxTurns: 0, compileRetries: 0 };
    if (validHandler) {
      budgets = validateTaskBudgets(
        handlerRaw as RuntimeTaskHandler,
        rawTask["max_tokens"],
        rawTask["max_turns"],
        rawTask["compile_retries"],
        pathPrefix,
        diagnostics
      );
    }

    // acceptance
    const acceptanceRaw = rawTask["acceptance"];
    const acceptance: string[] = [];
    if (!Array.isArray(acceptanceRaw) || acceptanceRaw.length === 0) {
      diagnostics.push(
        createDiagnostic(
          acceptanceRaw === undefined ? "CTR_MISSING_REQUIRED" : "CTR_INVALID_VALUE",
          `${pathPrefix}.acceptance`,
          "Task acceptance must be a non-empty array of acceptance criteria strings."
        )
      );
    } else {
      for (let j = 0; j < acceptanceRaw.length; j++) {
        const item = acceptanceRaw[j];
        if (typeof item !== "string" || item.trim().length === 0) {
          diagnostics.push(
            createDiagnostic(
              "CTR_INVALID_VALUE",
              `${pathPrefix}.acceptance[${j}]`,
              "Acceptance criterion must be a non-empty string."
            )
          );
        } else {
          acceptance.push(item.trim());
        }
      }
    }

    // optional outputs
    let outputs: string[] | undefined;
    if (rawTask["outputs"] !== undefined) {
      if (!Array.isArray(rawTask["outputs"])) {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_TYPE",
            `${pathPrefix}.outputs`,
            "Task outputs must be an array of strings when provided."
          )
        );
      } else {
        outputs = [];
        for (let j = 0; j < rawTask["outputs"].length; j++) {
          const item = rawTask["outputs"][j];
          if (typeof item !== "string" || item.trim().length === 0) {
            diagnostics.push(
              createDiagnostic(
                "CTR_INVALID_VALUE",
                `${pathPrefix}.outputs[${j}]`,
                "Output entry must be a non-empty string."
              )
            );
          } else {
            outputs.push(item.trim());
          }
        }
      }
    }

    // optional priority
    let priority: number | undefined;
    if (rawTask["priority"] !== undefined) {
      const p = rawTask["priority"];
      if (typeof p !== "number" || !Number.isInteger(p) || p < 0 || p > 1000) {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_VALUE",
            `${pathPrefix}.priority`,
            "Task priority must be an integer between 0 and 1000."
          )
        );
      } else {
        priority = p;
      }
    }

    // milestone / end_of_feature / requires_human_review
    let milestone = false;
    if (rawTask["milestone"] !== undefined) {
      if (typeof rawTask["milestone"] !== "boolean") {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_TYPE",
            `${pathPrefix}.milestone`,
            "Task milestone flag must be a boolean."
          )
        );
      } else {
        milestone = rawTask["milestone"];
      }
    }

    let endOfFeature = false;
    if (rawTask["end_of_feature"] !== undefined) {
      if (typeof rawTask["end_of_feature"] !== "boolean") {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_TYPE",
            `${pathPrefix}.end_of_feature`,
            "Task end_of_feature flag must be a boolean."
          )
        );
      } else {
        endOfFeature = rawTask["end_of_feature"];
      }
    }

    const isMilestoneGate = milestone || endOfFeature;
    let requiresHumanReview =
      effectiveReviewGateMode === "per_task" ? true : isMilestoneGate;

    if (rawTask["requires_human_review"] !== undefined) {
      if (typeof rawTask["requires_human_review"] !== "boolean") {
        diagnostics.push(
          createDiagnostic(
            "CTR_INVALID_TYPE",
            `${pathPrefix}.requires_human_review`,
            "Task requires_human_review flag must be a boolean."
          )
        );
      } else if (isMilestoneGate && rawTask["requires_human_review"] === false) {
        diagnostics.push(
          createDiagnostic(
            "CTR_MILESTONE_REVIEW_MANDATORY",
            `${pathPrefix}.requires_human_review`,
            "A milestone or end_of_feature task must require human review."
          )
        );
      } else if (effectiveReviewGateMode === "per_task" && rawTask["requires_human_review"] === false) {
        diagnostics.push(
          createDiagnostic(
            "CTR_MILESTONE_REVIEW_MANDATORY",
            `${pathPrefix}.requires_human_review`,
            'Under review_gate_mode "per_task", individual tasks cannot disable human review.'
          )
        );
      } else {
        requiresHumanReview = rawTask["requires_human_review"];
      }
    }

    if (validId) {
      dagNodes.push({ id: id as string, dependsOn, pathPrefix });
    }

    if (validId && validKind && validComplexity && validHandler) {
      parsedTasks.push({
        id: id as string,
        ...(title !== undefined ? { title } : {}),
        kind: kindRaw as TaskKind,
        complexity: complexityRaw as TaskComplexity,
        handler: handlerRaw as RuntimeTaskHandler,
        ...(editKind !== undefined ? { edit_kind: editKind } : {}),
        ...(scenes !== undefined ? { scenes } : {}),
        depends_on: dependsOn,
        scope: normalizedScope,
        max_tokens: budgets.maxTokens,
        max_turns: budgets.maxTurns,
        compile_retries: budgets.compileRetries,
        acceptance,
        ...(outputs !== undefined ? { outputs } : {}),
        ...(priority !== undefined ? { priority } : {}),
        milestone,
        end_of_feature: endOfFeature,
        requires_human_review: requiresHumanReview
      });
    }
  }

  // DAG validation (duplicates, missing refs, self-deps, cycles)
  const dagResult = validateDependencyGraph(dagNodes, "CTR_DUPLICATE_TASK_ID");
  diagnostics.push(...dagResult.diagnostics);

  // Review gate milestone checks
  const milestoneTaskIds = parsedTasks
    .filter((task) => (task.milestone || task.end_of_feature) && task.requires_human_review)
    .map((task) => task.id);

  if (effectiveReviewGateMode === "milestone_only") {
    if (milestoneTaskIds.length === 0) {
      diagnostics.push(
        createDiagnostic(
          "CTR_MILESTONE_REQUIRED_FOR_MODE",
          "$.tasks",
          'Under review_gate_mode "milestone_only", at least one human-reviewed task must set milestone=true or end_of_feature=true.'
        )
      );
    } else {
      const milestoneSet = new Set(milestoneTaskIds);
      for (const terminalId of dagResult.terminalNodeIds) {
        if (!milestoneSet.has(terminalId)) {
          diagnostics.push(
            createDiagnostic(
              "CTR_UNREVIEWED_TERMINAL_TASK",
              "$.tasks",
              `Terminal task "${terminalId}" completes a branch without a downstream human-reviewed milestone/end_of_feature gate under review_gate_mode "milestone_only".`
            )
          );
        }
      }
    }
  }

  if (diagnostics.length > 0) {
    return failResult(diagnostics);
  }

  return okResult({
    document: {
      schema_version: SUPPORTED_RUNTIME_SCHEMA_VERSION,
      feature_id: featureId as string,
      spec_revision: specRevision as string,
      ...(docReviewGateMode !== undefined ? { review_gate_mode: docReviewGateMode } : {}),
      tasks: parsedTasks
    },
    effectiveReviewGateMode,
    topologicalOrder: dagResult.topologicalOrder,
    terminalTaskIds: dagResult.terminalNodeIds,
    milestoneTaskIds
  });
}

export function assertValidTasksDocument(
  input: unknown,
  options?: ValidateTasksOptions
): ValidatedTasksDocument {
  const result = validateTasksDocument(input, options);
  if (!result.ok) {
    throw new ContractValidationError(result.diagnostics, "TASKS.json validation failed.");
  }
  return result.value;
}
