import { boundDiagnosticErrorSlice, redactSecretsFromText } from "@game-factory/core";
import type {
  CodexActivitySummary,
  CodexNormalizedEvent,
  CodexNormalizedEventKind,
  CodexReportedFileChange
} from "./types.js";
import { normalizeCodexTurnUsage, type NormalizedCodexTurnUsage, type RawCodexTurnUsage } from "./usage-adapter.js";

const DEFAULT_MAX_RETAINED_EVENTS = 100;
const DEFAULT_MAX_EVENT_SUMMARY_BYTES = 512;
const DEFAULT_MAX_FINAL_MESSAGE_BYTES = 64 * 1024;
const UNITY_YAML_OR_META_PATTERN = /\.(?:unity|prefab|meta)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundText(raw: string, maxBytes: number, knownSecrets: readonly string[]): string {
  return boundDiagnosticErrorSlice(redactSecretsFromText(raw, knownSecrets), {
    maxBytes,
    knownSecrets
  });
}

export interface ConsumedCodexTurnStream {
  readonly threadId: string | null;
  readonly finalAgentMessage: string;
  readonly turnCompleted: boolean;
  readonly turnUsage: NormalizedCodexTurnUsage | null;
  readonly turnFailedMessage: string | null;
  readonly streamErrorMessage: string | null;
  readonly reportedFileChanges: readonly CodexReportedFileChange[];
  readonly toolExecutionFailures: readonly string[];
  readonly policyAlerts: readonly string[];
  readonly activity: CodexActivitySummary;
}

/**
 * Incrementally consumes `@openai/codex-sdk` JSONL `ThreadEvent` stream items into
 * bounded, secret-redacted Factory event summaries without buffering unlimited output.
 *
 * Handles unknown events conservatively without crashing or treating them as success.
 */
export async function consumeCodexTurnStream(input: {
  readonly events: AsyncIterable<unknown>;
  readonly approvedMcpServerNames: ReadonlySet<string>;
  readonly knownSecrets?: readonly string[];
  readonly maxRetainedEvents?: number;
  readonly maxFinalMessageBytes?: number;
  readonly onEvent?: (event: CodexNormalizedEvent) => void;
}): Promise<ConsumedCodexTurnStream> {
  const knownSecrets = input.knownSecrets ?? [];
  const maxRetainedEvents = input.maxRetainedEvents ?? DEFAULT_MAX_RETAINED_EVENTS;
  const maxFinalMessageBytes = input.maxFinalMessageBytes ?? DEFAULT_MAX_FINAL_MESSAGE_BYTES;

  const retained: CodexNormalizedEvent[] = [];
  const reportedFileChanges: CodexReportedFileChange[] = [];
  const toolExecutionFailures: string[] = [];
  const policyAlerts: string[] = [];

  let threadId: string | null = null;
  let finalAgentMessage = "";
  let turnCompleted = false;
  let turnUsage: NormalizedCodexTurnUsage | null = null;
  let turnFailedMessage: string | null = null;
  let streamErrorMessage: string | null = null;

  let totalEvents = 0;
  let droppedEvents = 0;
  let commandExecutions = 0;
  let fileChangeItems = 0;
  let mcpToolCalls = 0;
  let unknownEvents = 0;

  const recordEvent = (
    kind: CodexNormalizedEventKind,
    rawType: string,
    itemType: string | null,
    status: string | null,
    summaryRaw: string
  ): void => {
    const ev: CodexNormalizedEvent = {
      index: totalEvents,
      kind,
      rawType,
      itemType,
      status,
      timestampUtc: new Date().toISOString(),
      summary: boundText(summaryRaw, DEFAULT_MAX_EVENT_SUMMARY_BYTES, knownSecrets)
    };
    totalEvents += 1;
    if (retained.length < maxRetainedEvents) {
      retained.push(ev);
    } else {
      droppedEvents += 1;
    }
    if (input.onEvent !== undefined) {
      try {
        input.onEvent(ev);
      } catch {
        // Never allow observer callback errors to break stream consumption.
      }
    }
  };

  for await (const rawEvent of input.events) {
    if (!isRecord(rawEvent) || typeof rawEvent["type"] !== "string") {
      unknownEvents += 1;
      recordEvent("unknown", "malformed", null, null, "Received malformed non-object SDK event.");
      continue;
    }

    const eventType = rawEvent["type"];

    if (eventType === "thread.started") {
      const tid = typeof rawEvent["thread_id"] === "string" ? rawEvent["thread_id"].trim() : "";
      if (tid.length > 0) {
        threadId = tid;
      }
      recordEvent(
        "thread_started",
        eventType,
        null,
        "started",
        `Codex thread started (thread_id=${threadId ?? "unknown"}).`
      );
      continue;
    }

    if (eventType === "turn.started") {
      recordEvent("turn_started", eventType, null, "started", "Codex turn started.");
      continue;
    }

    if (eventType === "turn.completed") {
      turnCompleted = true;
      const rawUsage = isRecord(rawEvent["usage"])
        ? (rawEvent["usage"] as RawCodexTurnUsage)
        : null;
      turnUsage = normalizeCodexTurnUsage(rawUsage);
      recordEvent(
        "turn_completed",
        eventType,
        null,
        "completed",
        `Codex turn completed (in=${String(turnUsage.inputTokens)}, cached=${String(turnUsage.cachedInputTokens)}, out=${String(turnUsage.outputTokens)}).`
      );
      continue;
    }

    if (eventType === "turn.failed") {
      const errObj = isRecord(rawEvent["error"]) ? rawEvent["error"] : null;
      const msg =
        errObj !== null && typeof errObj["message"] === "string"
          ? errObj["message"]
          : "Codex turn failed without error message.";
      turnFailedMessage = boundText(msg, 2048, knownSecrets);
      recordEvent("turn_failed", eventType, null, "failed", turnFailedMessage);
      continue;
    }

    if (eventType === "error") {
      const msg =
        typeof rawEvent["message"] === "string"
          ? rawEvent["message"]
          : "Codex stream emitted fatal error event.";
      streamErrorMessage = boundText(msg, 2048, knownSecrets);
      recordEvent("provider_error", eventType, null, "failed", streamErrorMessage);
      continue;
    }

    if (
      eventType === "item.started" ||
      eventType === "item.updated" ||
      eventType === "item.completed"
    ) {
      const item = isRecord(rawEvent["item"]) ? rawEvent["item"] : null;
      const itemType = item !== null && typeof item["type"] === "string" ? item["type"] : "unknown";
      const itemStatus =
        item !== null && typeof item["status"] === "string" ? item["status"] : null;
      const normalizedKind: CodexNormalizedEventKind =
        eventType === "item.completed" ? "item_completed" : "tool_activity";

      if (item === null) {
        unknownEvents += 1;
        recordEvent("unknown", eventType, null, null, `${eventType} missing item payload.`);
        continue;
      }

      if (itemType === "agent_message") {
        if (eventType === "item.completed" && typeof item["text"] === "string") {
          finalAgentMessage = boundText(item["text"], maxFinalMessageBytes, knownSecrets);
        }
        recordEvent(
          normalizedKind,
          eventType,
          itemType,
          itemStatus ?? "completed",
          eventType === "item.completed"
            ? `Agent message completed (${Buffer.byteLength(finalAgentMessage, "utf8")} bytes).`
            : "Agent message streaming."
        );
        continue;
      }

      if (itemType === "file_change") {
        if (eventType === "item.completed") {
          fileChangeItems += 1;
          const applyStatus = item["status"] === "failed" ? "failed" : "completed";
          const changes = Array.isArray(item["changes"]) ? item["changes"] : [];
          const paths: string[] = [];
          for (const ch of changes) {
            if (!isRecord(ch) || typeof ch["path"] !== "string") {
              continue;
            }
            const changePath = ch["path"].replaceAll("\\", "/");
            const kind =
              ch["kind"] === "add" || ch["kind"] === "delete" || ch["kind"] === "update"
                ? ch["kind"]
                : "update";
            reportedFileChanges.push({ path: changePath, kind, applyStatus });
            paths.push(`${kind}:${changePath}`);
            if (UNITY_YAML_OR_META_PATTERN.test(changePath)) {
              policyAlerts.push(
                `Codex reported direct file_change on forbidden Unity YAML/.meta path "${changePath}" (ADR-08).`
              );
            }
          }
          if (applyStatus === "failed") {
            toolExecutionFailures.push(
              `Codex file_change patch failed for: ${paths.join(", ") || "unknown path"}`
            );
          }
          recordEvent(
            normalizedKind,
            eventType,
            itemType,
            applyStatus,
            `file_change (${applyStatus}): ${paths.slice(0, 8).join(", ")}`
          );
        } else {
          recordEvent(normalizedKind, eventType, itemType, itemStatus, "file_change in progress.");
        }
        continue;
      }

      if (itemType === "command_execution") {
        const cmd = typeof item["command"] === "string" ? item["command"] : "<command>";
        if (eventType === "item.completed") {
          commandExecutions += 1;
          const exitCode = typeof item["exit_code"] === "number" ? item["exit_code"] : null;
          if (itemStatus === "failed" || (exitCode !== null && exitCode !== 0)) {
            toolExecutionFailures.push(
              `Command exited non-zero (${String(exitCode)}): ${boundText(cmd, 200, knownSecrets)}`
            );
          }
          recordEvent(
            normalizedKind,
            eventType,
            itemType,
            itemStatus ?? "completed",
            `command_execution (exit=${String(exitCode)}): ${cmd}`
          );
        } else {
          recordEvent(
            normalizedKind,
            eventType,
            itemType,
            itemStatus ?? "in_progress",
            `command_execution (${itemStatus ?? "in_progress"}): ${cmd}`
          );
        }
        continue;
      }

      if (itemType === "mcp_tool_call") {
        const server = typeof item["server"] === "string" ? item["server"] : "unknown";
        const tool = typeof item["tool"] === "string" ? item["tool"] : "unknown";
        if (eventType === "item.completed") {
          mcpToolCalls += 1;
          if (!input.approvedMcpServerNames.has(server.toLowerCase())) {
            policyAlerts.push(
              `Codex invoked unapproved MCP server "${server}" (tool "${tool}").`
            );
          }
          if (itemStatus === "failed") {
            const errObj = isRecord(item["error"]) ? item["error"] : null;
            const errMsg =
              errObj !== null && typeof errObj["message"] === "string"
                ? errObj["message"]
                : "MCP tool call failed";
            toolExecutionFailures.push(`mcp_tool_call ${server}.${tool} failed: ${errMsg}`);
          }
        }
        recordEvent(
          normalizedKind,
          eventType,
          itemType,
          itemStatus,
          `mcp_tool_call ${server}.${tool} (${itemStatus ?? "in_progress"})`
        );
        continue;
      }

      if (itemType === "web_search") {
        const query = typeof item["query"] === "string" ? item["query"] : "";
        policyAlerts.push(`Unexpected web_search item emitted while webSearchMode=disabled.`);
        recordEvent(normalizedKind, eventType, itemType, itemStatus, `web_search: ${query}`);
        continue;
      }

      if (itemType === "error") {
        const msg = typeof item["message"] === "string" ? item["message"] : "item error";
        toolExecutionFailures.push(boundText(msg, 512, knownSecrets));
        recordEvent(normalizedKind, eventType, itemType, "failed", `item error: ${msg}`);
        continue;
      }

      // reasoning, todo_list, or future item types handled conservatively
      recordEvent(
        normalizedKind,
        eventType,
        itemType,
        itemStatus,
        `${eventType} (${itemType})`
      );
      continue;
    }

    unknownEvents += 1;
    recordEvent("unknown", eventType, null, null, `Unhandled SDK event type "${eventType}".`);
  }

  return {
    threadId,
    finalAgentMessage,
    turnCompleted,
    turnUsage,
    turnFailedMessage,
    streamErrorMessage,
    reportedFileChanges,
    toolExecutionFailures,
    policyAlerts,
    activity: {
      totalEvents,
      retainedEvents: retained.length,
      droppedEvents,
      commandExecutions,
      fileChangeItems,
      mcpToolCalls,
      unknownEvents,
      events: retained
    }
  };
}
