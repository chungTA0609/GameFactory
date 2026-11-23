export const REVIEW_GATE_MODES = ["per_task", "milestone_only"] as const;
export type ReviewGateMode = (typeof REVIEW_GATE_MODES)[number];

export const DETERMINISTIC_HANDLERS = [
  "asset_script",
  "static_check",
  "ci_build"
] as const;
export type DeterministicHandler = (typeof DETERMINISTIC_HANDLERS)[number];

export const LLM_HANDLERS = [
  "spec_generator",
  "antigravity",
  "codex"
] as const;
export type LlmHandler = (typeof LLM_HANDLERS)[number];

export type TaskHandler = DeterministicHandler | LlmHandler;

export const RUNTIME_TASK_HANDLERS = [
  "asset_script",
  "ci_build",
  "antigravity",
  "codex"
] as const;
export type RuntimeTaskHandler = (typeof RUNTIME_TASK_HANDLERS)[number];

export const TASK_KINDS = ["asset", "code_scene", "build"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const TASK_COMPLEXITIES = [
  "deterministic",
  "small_local",
  "core_complex"
] as const;
export type TaskComplexity = (typeof TASK_COMPLEXITIES)[number];

export const TASK_EDIT_KINDS = ["text", "logic"] as const;
export type TaskEditKind = (typeof TASK_EDIT_KINDS)[number];

export const TASK_BUILD_PROFILE_TARGETS = ["android", "ios"] as const;
export type TaskBuildProfileTarget = (typeof TASK_BUILD_PROFILE_TARGETS)[number];

export const TASK_BUILD_PROFILE_OUTPUT_FORMATS = ["apk", "aab", "ipa"] as const;
export type TaskBuildProfileOutputFormat = (typeof TASK_BUILD_PROFILE_OUTPUT_FORMATS)[number];

export const TASK_BUILD_PROFILE_MODES = ["development", "release_candidate"] as const;
export type TaskBuildProfileMode = (typeof TASK_BUILD_PROFILE_MODES)[number];

export interface TaskBuildProfile {
  readonly target: TaskBuildProfileTarget;
  readonly output_format: TaskBuildProfileOutputFormat;
  readonly build_mode: TaskBuildProfileMode;
}

export const ALLOWED_LLM_COMPILE_RETRIES = [1, 2] as const;

export const APPROVED_COMPLEXITY_TO_HANDLER = {
  deterministic: "asset_script",
  small_local: "antigravity",
  core_complex: "codex"
} as const;

export interface TaskBudgetPolicyInput {
  readonly handler: TaskHandler;
  readonly maxTokens: unknown;
  readonly maxTurns: unknown;
  readonly compileRetries: unknown;
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function isDeterministicHandler(handler: TaskHandler): handler is DeterministicHandler {
  return (DETERMINISTIC_HANDLERS as readonly string[]).includes(handler);
}
