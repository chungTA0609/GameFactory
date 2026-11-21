import { redactSecretsFromText, type StatelessTaskPacket } from "@game-factory/core";
import {
  ANTIGRAVITY_PROMPT_PREFIX_VERSION,
  type AntigravityEditKind,
  type AntigravityOperation
} from "./types.js";

export interface BuiltAntigravityTaskPrompt {
  readonly prefixVersion: typeof ANTIGRAVITY_PROMPT_PREFIX_VERSION;
  readonly taskInstruction: string;
  readonly charLength: number;
  readonly truncated: boolean;
}

/**
 * Converts a validated P0-09 `StatelessTaskPacket` into a concise, secret-redacted
 * Antigravity MCP `task` instruction strictly bounded to `maxTaskChars` (default 1500
 * characters matching `bridge.py` v3 `len(task) > 1500`).
 *
 * Excludes full repository context, prior sessions, unrelated files, and credentials.
 */
export function buildAntigravityTaskPrompt(input: {
  readonly packet: StatelessTaskPacket;
  readonly operation: AntigravityOperation;
  readonly editKind: AntigravityEditKind | null;
  readonly targetFile: string;
  readonly maxTaskChars: number;
  readonly knownSecrets?: readonly string[];
}): BuiltAntigravityTaskPrompt {
  const knownSecrets = input.knownSecrets ?? [];
  const { packet } = input;

  const editConstraint =
    input.operation === "read"
      ? "Read-only summary of target file; do not propose edits."
      : input.editKind === "logic"
        ? "Localized single-file logic edit (max 5 changed logic lines); no Unity YAML/.meta edits; no automated tests."
        : "Localized single-file text/copy/comment edit only; do not alter code logic; no Unity YAML/.meta edits.";

  const parts: string[] = [
    `[${ANTIGRAVITY_PROMPT_PREFIX_VERSION} rev=${packet.approvedSpecRevision} task=${packet.taskKey}]`,
    `File: ${input.targetFile}`,
    `Rules: ${editConstraint}`,
    `Objective: ${redactSecretsFromText(packet.objective.trim(), knownSecrets)}`
  ];

  if (packet.acceptanceCriteria.length > 0) {
    const criteria = packet.acceptanceCriteria
      .slice(0, 4)
      .map((c) => redactSecretsFromText(c.trim(), knownSecrets))
      .join("; ");
    parts.push(`Acceptance: ${criteria}`);
  }

  if (packet.reworkFeedback !== null) {
    parts.push(
      `Feedback(${packet.reworkFeedback.sourceReviewActionId}): ${redactSecretsFromText(packet.reworkFeedback.humanFeedback.trim(), knownSecrets)}`
    );
  } else if (packet.errorSlice !== null && packet.errorSlice.trim().length > 0) {
    parts.push(`ErrorSlice: ${redactSecretsFromText(packet.errorSlice.trim(), knownSecrets)}`);
  }

  const combined = parts.join("\n").trim();
  if (combined.length <= input.maxTaskChars) {
    return {
      prefixVersion: ANTIGRAVITY_PROMPT_PREFIX_VERSION,
      taskInstruction: combined,
      charLength: combined.length,
      truncated: false
    };
  }

  const suffix = "...[bounded]";
  const keep = Math.max(1, input.maxTaskChars - suffix.length);
  const bounded = `${combined.slice(0, keep)}${suffix}`;
  return {
    prefixVersion: ANTIGRAVITY_PROMPT_PREFIX_VERSION,
    taskInstruction: bounded,
    charLength: bounded.length,
    truncated: true
  };
}
