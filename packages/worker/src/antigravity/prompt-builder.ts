import type { StatelessTaskPacket } from "@game-factory/core";
import {
  composeStatelessTaskPrompt,
  type PromptCacheEligibility,
  type StablePromptPrefixIdentity
} from "../prompts/index.js";
import {
  ANTIGRAVITY_PROMPT_PREFIX_VERSION,
  type AntigravityEditKind,
  type AntigravityOperation
} from "./types.js";

export interface BuiltAntigravityTaskPrompt {
  readonly prefixVersion: typeof ANTIGRAVITY_PROMPT_PREFIX_VERSION;
  readonly prefixIdentity: StablePromptPrefixIdentity;
  readonly cacheEligibility: PromptCacheEligibility;
  readonly taskInstruction: string;
  readonly charLength: number;
  readonly truncated: boolean;
}

/**
 * Converts a validated P0-09 `StatelessTaskPacket` into a concise, secret-redacted
 * Antigravity MCP `task` instruction strictly bounded to `maxTaskChars` (default 1500
 * characters matching `bridge.py` v3 `len(task) > 1500`), backed by FCT-P1-07's shared
 * stable-prefix composer.
 */
export function buildAntigravityTaskPrompt(input: {
  readonly packet: StatelessTaskPacket;
  readonly operation: AntigravityOperation;
  readonly editKind: AntigravityEditKind | null;
  readonly targetFile: string;
  readonly maxTaskChars: number;
  readonly promptCachingConfigured?: boolean;
  readonly knownSecrets?: readonly string[];
}): BuiltAntigravityTaskPrompt {
  const composed = composeStatelessTaskPrompt({
    providerFamily: "antigravity",
    featureId: input.packet.taskKey,
    packet: input.packet,
    promptCachingConfigured: input.promptCachingConfigured ?? false,
    maxPromptChars: input.maxTaskChars,
    antigravityTargetFile: input.targetFile,
    antigravityOperation: input.operation,
    antigravityEditKind: input.editKind,
    ...(input.knownSecrets !== undefined ? { knownSecrets: input.knownSecrets } : {})
  });

  return {
    prefixVersion: ANTIGRAVITY_PROMPT_PREFIX_VERSION,
    prefixIdentity: composed.identity,
    cacheEligibility: composed.cacheEligibility,
    taskInstruction: composed.fullPrompt,
    charLength: composed.charLength,
    truncated: composed.truncated
  };
}
