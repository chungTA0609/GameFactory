import type { StatelessTaskPacket } from "@game-factory/core";
import {
  buildStableProviderPrefix,
  composeStatelessTaskPrompt,
  type PromptCacheEligibility,
  type StablePromptPrefixIdentity
} from "../prompts/index.js";
import { CodexAdapterError } from "./errors.js";
import { CODEX_PROMPT_PREFIX_VERSION } from "./types.js";

export const DEFAULT_MAX_CODEX_PROMPT_BYTES = 192 * 1024; // 192 KiB

/**
 * JSON Schema passed to `@openai/codex-sdk` `TurnOptions.outputSchema` so the final
 * `agent_message` conforms to a deterministic structured completion contract.
 */
export const CODEX_STRUCTURED_OUTPUT_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  additionalProperties: false,
  required: [
    "status",
    "summary",
    "changedFiles",
    "planSummary",
    "handoffRequired",
    "humanActionRequired",
    "blockers"
  ],
  properties: {
    status: {
      type: "string",
      enum: ["implemented", "plan_handoff", "blocked"]
    },
    summary: {
      type: "string"
    },
    changedFiles: {
      type: "array",
      items: { type: "string" }
    },
    planSummary: {
      type: ["string", "null"]
    },
    handoffRequired: {
      type: "boolean"
    },
    humanActionRequired: {
      type: "boolean"
    },
    blockers: {
      type: "array",
      items: { type: "string" }
    }
  }
};

/**
 * Builds the stable, versioned policy prefix kept strictly separate from task-specific
 * data (ready for future FCT-P1-07 prompt-prefix caching without implementing P1-07 here).
 */
export function buildCodexStableSystemPrefix(packet: StatelessTaskPacket): string {
  return buildStableProviderPrefix({
    providerFamily: "codex",
    policyVersion: packet.promptPrefix.policyVersion,
    unityConstraintsVersion: packet.promptPrefix.unityEditorVersion
  }).stablePrefix;
}

export interface BuiltCodexPrompt {
  readonly prefixVersion: typeof CODEX_PROMPT_PREFIX_VERSION;
  readonly prefixIdentity: StablePromptPrefixIdentity;
  readonly cacheEligibility: PromptCacheEligibility;
  readonly stablePrefix: string;
  readonly taskSection: string;
  readonly fullPrompt: string;
  readonly byteLength: number;
  readonly truncated: boolean;
}

/**
 * Converts a validated P0-09 `StatelessTaskPacket` into a bounded Codex prompt
 * using FCT-P1-07's shared stable-prefix composer.
 * Never injects full repository listings, Git history, prior conversations, or secrets.
 */
export function buildCodexTaskPrompt(input: {
  readonly featureId: string;
  readonly packet: StatelessTaskPacket;
  readonly promptCachingConfigured?: boolean;
  readonly maxPromptBytes?: number;
  readonly knownSecrets?: readonly string[];
}): BuiltCodexPrompt {
  const maxPromptBytes = input.maxPromptBytes ?? DEFAULT_MAX_CODEX_PROMPT_BYTES;
  if (!Number.isInteger(maxPromptBytes) || maxPromptBytes < 2048) {
    throw new CodexAdapterError(
      "CDX_INVALID_TASK_PACKET",
      "BLOCKED",
      "budget_exceeded",
      `maxPromptBytes must be an integer >= 2048 (received ${String(maxPromptBytes)}).`
    );
  }

  const composed = composeStatelessTaskPrompt({
    providerFamily: "codex",
    featureId: input.featureId,
    packet: input.packet,
    promptCachingConfigured: input.promptCachingConfigured ?? true,
    maxPromptBytes,
    ...(input.knownSecrets !== undefined ? { knownSecrets: input.knownSecrets } : {})
  });

  return {
    prefixVersion: CODEX_PROMPT_PREFIX_VERSION,
    prefixIdentity: composed.identity,
    cacheEligibility: composed.cacheEligibility,
    stablePrefix: composed.stablePrefix,
    taskSection: composed.variableTaskSuffix,
    fullPrompt: composed.fullPrompt,
    byteLength: composed.totalByteLength,
    truncated: composed.truncated
  };
}
