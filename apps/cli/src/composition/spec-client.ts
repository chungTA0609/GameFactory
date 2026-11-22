import {
  SpecGeneratorError,
  type FeatureSpecLlmClient,
  type FeatureSpecLlmRequest,
  type FeatureSpecLlmResponse
} from "@game-factory/worker";

export type SupportedSpecApiWireFormat =
  | "openai_responses"
  | "openai_chat_completions"
  | "anthropic_messages";

export interface HttpFeatureSpecLlmClientOptions {
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly abortSignal?: AbortSignal;
}

const DEFAULT_SPEC_HTTP_TIMEOUT_MS = 120_000;
const OPENAI_MAX_COMPLETION_TOKENS_MODEL_PATTERN = /^(?:o[1-9](?:[-._]|$)|gpt-5(?:[-._]|$))/i;

function readNonNegativeInt(value: unknown): number | "unknown" {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strictly classifies the configured endpoint URL into an implemented wire contract.
 * Fails closed on unknown/ambiguous endpoints rather than guessing request/response shapes.
 */
export function resolveSpecApiWireFormat(
  parsedUrl: URL,
  provider: string
): SupportedSpecApiWireFormat | null {
  const normalizedPath = parsedUrl.pathname.replace(/\/+$/, "").toLowerCase();
  if (normalizedPath.endsWith("/responses")) {
    return "openai_responses";
  }
  if (normalizedPath.endsWith("/chat/completions")) {
    return "openai_chat_completions";
  }
  if (normalizedPath.endsWith("/messages")) {
    return "anthropic_messages";
  }
  // Never guess for unrecognized URLs, even if provider string mentions openai/anthropic.
  void provider;
  return null;
}

function extractApiErrorMessage(errorField: unknown): string {
  if (typeof errorField === "string" && errorField.trim().length > 0) {
    return errorField.trim();
  }
  if (isRecord(errorField)) {
    const msg = errorField["message"];
    const code = errorField["code"];
    const type = errorField["type"];
    const parts = [
      typeof type === "string" && type.length > 0 ? type : null,
      typeof code === "string" && code.length > 0 ? code : null,
      typeof msg === "string" && msg.length > 0 ? msg : null
    ].filter((p): p is string => p !== null);
    if (parts.length > 0) {
      return parts.join(": ");
    }
  }
  return "provider reported an unspecified error payload";
}

/**
 * Config-driven HTTP client for FCT-P1-01 `FeatureSpecGenerator` (FRR-005).
 *
 * Strictly separates wire contracts per configured endpoint:
 * - OpenAI Responses API (`POST .../responses`): sends `{ model, instructions, input, max_output_tokens }`
 *   and parses `output[].type === "message"` -> `content[].type === "output_text"` text segments.
 * - OpenAI Chat Completions API (`POST .../chat/completions`): sends `{ model, messages, max_tokens | max_completion_tokens }`
 *   and parses `choices[0].message.content`.
 * - Anthropic Messages API (`POST .../messages`): sends `{ model, max_tokens, system, messages }`
 *   and parses `content[].type === "text"`.
 *
 * Architectural invariants:
 * - Fails closed on unsupported endpoints, API errors, incomplete/refused responses, and empty output.
 * - Never treats reasoning or tool-call output blocks as spec text.
 * - Never fabricates token counts (missing provider metrics stay `"unknown"`).
 * - Never logs or returns raw secret values.
 */
export class HttpFeatureSpecLlmClient implements FeatureSpecLlmClient {
  readonly #timeoutMs: number;
  readonly #fetchImpl: typeof fetch;
  readonly #abortSignal: AbortSignal | undefined;

  public constructor(options: HttpFeatureSpecLlmClientOptions = {}) {
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_SPEC_HTTP_TIMEOUT_MS;
    this.#fetchImpl = options.fetchImpl ?? fetch;
    this.#abortSignal = options.abortSignal;
  }

  public async generateFeatureSpec(
    request: FeatureSpecLlmRequest
  ): Promise<FeatureSpecLlmResponse> {
    const apiKey = request.apiKey?.expose();
    const knownSecrets = apiKey !== undefined ? [apiKey] : [];
    const endpoint = request.endpoint?.trim();
    if (endpoint === undefined || endpoint.length === 0) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PROVIDER_UNCONFIGURED",
        `Spec Generator provider "${request.provider}" requires an explicit HTTPS endpoint in providers.specGenerator.endpoint (or FACTORY_SPEC_ENDPOINT).`,
        {
          details: { provider: request.provider, model: request.model },
          knownSecrets
        }
      );
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(endpoint);
      if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
        throw new Error(`Unsupported protocol "${parsedUrl.protocol}".`);
      }
    } catch (error) {
      throw new SpecGeneratorError(
        "SPEC_GEN_INVALID_INPUT",
        `Invalid providers.specGenerator.endpoint URL: ${error instanceof Error ? error.message : "malformed URL"}`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    const wireFormat = resolveSpecApiWireFormat(parsedUrl, request.provider);
    if (wireFormat === null) {
      throw new SpecGeneratorError(
        "SPEC_GEN_INVALID_INPUT",
        `Unsupported Spec Generator endpoint path "${parsedUrl.pathname}". Supported wire-contract endpoints must end with "/responses" (OpenAI Responses API), "/chat/completions" (OpenAI Chat Completions API), or "/messages" (Anthropic Messages API).`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    if (!Number.isInteger(request.maxTokens) || request.maxTokens <= 0) {
      throw new SpecGeneratorError(
        "SPEC_GEN_INVALID_INPUT",
        `Spec Generator request requires positive integer maxTokens (received ${String(request.maxTokens)}).`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json"
    };
    if (apiKey !== undefined) {
      if (wireFormat === "anthropic_messages") {
        headers["x-api-key"] = apiKey;
        headers["anthropic-version"] = "2023-06-01";
      } else {
        headers["authorization"] = `Bearer ${apiKey}`;
      }
    }

    let body: Record<string, unknown>;
    if (wireFormat === "anthropic_messages") {
      body = {
        model: request.model,
        max_tokens: request.maxTokens,
        system: request.promptCaching
          ? [
              {
                type: "text",
                text: request.systemPrompt,
                cache_control: { type: "ephemeral" }
              }
            ]
          : request.systemPrompt,
        messages: [{ role: "user", content: request.userPrompt }]
      };
    } else if (wireFormat === "openai_responses") {
      body = {
        model: request.model,
        instructions: request.systemPrompt,
        input: request.userPrompt,
        max_output_tokens: request.maxTokens
      };
    } else {
      const usesMaxCompletionTokens = OPENAI_MAX_COMPLETION_TOKENS_MODEL_PATTERN.test(
        request.model.trim()
      );
      body = {
        model: request.model,
        ...(usesMaxCompletionTokens
          ? { max_completion_tokens: request.maxTokens }
          : { max_tokens: request.maxTokens }),
        messages: [
          { role: "system", content: request.systemPrompt },
          { role: "user", content: request.userPrompt }
        ]
      };
    }

    const timeoutSignal = AbortSignal.timeout(this.#timeoutMs);
    const requestSignal =
      this.#abortSignal !== undefined
        ? AbortSignal.any([this.#abortSignal, timeoutSignal])
        : timeoutSignal;

    const startMs = Date.now();
    let response: Response;
    try {
      response = await this.#fetchImpl(parsedUrl.toString(), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: requestSignal
      });
    } catch (error) {
      const isTimeout = timeoutSignal.aborted;
      const isCancelled = this.#abortSignal?.aborted === true;
      const detail = isCancelled
        ? "request cancelled by caller AbortSignal"
        : isTimeout
          ? `request timed out after ${this.#timeoutMs}ms`
          : error instanceof Error
            ? error.message
            : "network error";
      throw new SpecGeneratorError(
        "SPEC_GEN_PROVIDER_CALL_FAILED",
        `Spec Generator HTTP request (${wireFormat}) to "${parsedUrl.origin}${parsedUrl.pathname}" failed: ${detail}`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    const durationMs = Math.max(0, Date.now() - startMs);
    const rawBody = await response.text();
    if (!response.ok) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PROVIDER_CALL_FAILED",
        `Spec Generator provider "${request.provider}" (${wireFormat}) returned HTTP ${response.status}: ${rawBody.slice(0, 300)}`,
        {
          details: { provider: request.provider, model: request.model },
          knownSecrets
        }
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `Spec Generator provider "${request.provider}" (${wireFormat}) returned non-JSON HTTP 200 payload.`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    if (!isRecord(parsed)) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `Spec Generator provider "${request.provider}" (${wireFormat}) returned an invalid response envelope.`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    if (parsed["error"] !== undefined && parsed["error"] !== null) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PROVIDER_CALL_FAILED",
        `Spec Generator provider "${request.provider}" (${wireFormat}) returned error object: ${extractApiErrorMessage(parsed["error"])}`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    const requestId =
      typeof parsed["id"] === "string"
        ? parsed["id"]
        : response.headers.get("x-request-id") ?? null;

    if (wireFormat === "anthropic_messages") {
      return this.#parseAnthropicMessagesResponse(
        parsed,
        request,
        durationMs,
        requestId,
        knownSecrets
      );
    }
    if (wireFormat === "openai_responses") {
      return this.#parseOpenAiResponsesResponse(
        parsed,
        request,
        durationMs,
        requestId,
        knownSecrets
      );
    }
    return this.#parseOpenAiChatCompletionsResponse(
      parsed,
      request,
      durationMs,
      requestId,
      knownSecrets
    );
  }

  #parseAnthropicMessagesResponse(
    parsed: Record<string, unknown>,
    request: FeatureSpecLlmRequest,
    durationMs: number,
    requestId: string | null,
    knownSecrets: readonly string[]
  ): FeatureSpecLlmResponse {
    const stopReason = typeof parsed["stop_reason"] === "string" ? parsed["stop_reason"] : null;
    if (stopReason === "max_tokens" || stopReason === "refusal") {
      throw new SpecGeneratorError(
        "SPEC_GEN_PROVIDER_CALL_FAILED",
        `Anthropic Messages API returned incomplete or refused spec response (stop_reason="${stopReason}").`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    if (!Array.isArray(parsed["content"])) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `Anthropic Messages API response missing expected "content" array.`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    const textParts: string[] = [];
    for (const block of parsed["content"]) {
      if (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string") {
        textParts.push(block["text"]);
      }
    }

    const rawText = textParts.join("\n").trim();
    if (rawText.length === 0) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `Anthropic Messages API returned empty text output for feature "${request.featureId}".`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    const usageObj = isRecord(parsed["usage"]) ? parsed["usage"] : undefined;
    return {
      rawText,
      provider: request.provider,
      model: typeof parsed["model"] === "string" ? parsed["model"] : request.model,
      usage: {
        inputTokens: readNonNegativeInt(usageObj?.["input_tokens"]),
        cachedInputTokens: readNonNegativeInt(usageObj?.["cache_read_input_tokens"]),
        outputTokens: readNonNegativeInt(usageObj?.["output_tokens"]),
        turnsUsed: 1
      },
      durationMs,
      providerRequestId: requestId,
      finishReason: stopReason
    };
  }

  #parseOpenAiResponsesResponse(
    parsed: Record<string, unknown>,
    request: FeatureSpecLlmRequest,
    durationMs: number,
    requestId: string | null,
    knownSecrets: readonly string[]
  ): FeatureSpecLlmResponse {
    const status = typeof parsed["status"] === "string" ? parsed["status"] : null;
    if (status === "failed" || status === "cancelled") {
      throw new SpecGeneratorError(
        "SPEC_GEN_PROVIDER_CALL_FAILED",
        `OpenAI Responses API reported status="${status}" for feature "${request.featureId}".`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }
    if (status === "incomplete") {
      const incompleteDetails = isRecord(parsed["incomplete_details"])
        ? parsed["incomplete_details"]
        : undefined;
      const reason =
        typeof incompleteDetails?.["reason"] === "string"
          ? incompleteDetails["reason"]
          : "unspecified";
      throw new SpecGeneratorError(
        "SPEC_GEN_PROVIDER_CALL_FAILED",
        `OpenAI Responses API returned incomplete response (reason="${reason}"); refusing truncated spec output.`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    if (!Array.isArray(parsed["output"])) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `OpenAI Responses API payload missing required "output" array.`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    const textParts: string[] = [];
    for (const item of parsed["output"]) {
      if (!isRecord(item)) {
        continue;
      }
      // Only collect assistant message output_text items; never concatenate reasoning or tool calls.
      if (item["type"] !== "message") {
        continue;
      }
      if (item["role"] !== undefined && item["role"] !== "assistant") {
        continue;
      }
      if (!Array.isArray(item["content"])) {
        continue;
      }
      for (const contentPart of item["content"]) {
        if (!isRecord(contentPart)) {
          continue;
        }
        if (contentPart["type"] === "refusal") {
          const refusalText =
            typeof contentPart["refusal"] === "string"
              ? contentPart["refusal"]
              : "model refused request";
          throw new SpecGeneratorError(
            "SPEC_GEN_PROVIDER_CALL_FAILED",
            `OpenAI Responses API refused spec generation: ${refusalText}`,
            { details: { provider: request.provider, model: request.model }, knownSecrets }
          );
        }
        if (contentPart["type"] === "output_text" && typeof contentPart["text"] === "string") {
          textParts.push(contentPart["text"]);
        }
      }
    }

    const rawText = textParts.join("\n").trim();
    if (rawText.length === 0) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `OpenAI Responses API returned no assistant "output_text" content in "output[].content[]".`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    const usageObj = isRecord(parsed["usage"]) ? parsed["usage"] : undefined;
    const inputDetails =
      usageObj !== undefined && isRecord(usageObj["input_tokens_details"])
        ? usageObj["input_tokens_details"]
        : undefined;

    return {
      rawText,
      provider: request.provider,
      model: typeof parsed["model"] === "string" ? parsed["model"] : request.model,
      usage: {
        inputTokens: readNonNegativeInt(usageObj?.["input_tokens"]),
        cachedInputTokens: readNonNegativeInt(inputDetails?.["cached_tokens"]),
        outputTokens: readNonNegativeInt(usageObj?.["output_tokens"]),
        turnsUsed: 1
      },
      durationMs,
      providerRequestId: requestId,
      finishReason: status
    };
  }

  #parseOpenAiChatCompletionsResponse(
    parsed: Record<string, unknown>,
    request: FeatureSpecLlmRequest,
    durationMs: number,
    requestId: string | null,
    knownSecrets: readonly string[]
  ): FeatureSpecLlmResponse {
    if (!Array.isArray(parsed["choices"]) || parsed["choices"].length === 0 || !isRecord(parsed["choices"][0])) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `OpenAI Chat Completions API response missing expected "choices[0]" object.`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    const first = parsed["choices"][0];
    const finishReason = typeof first["finish_reason"] === "string" ? first["finish_reason"] : null;
    if (finishReason === "length" || finishReason === "content_filter") {
      throw new SpecGeneratorError(
        "SPEC_GEN_PROVIDER_CALL_FAILED",
        `OpenAI Chat Completions API returned incomplete or filtered response (finish_reason="${finishReason}").`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    const msg = isRecord(first["message"]) ? first["message"] : undefined;
    if (msg === undefined) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `OpenAI Chat Completions API response missing "choices[0].message".`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    if (typeof msg["refusal"] === "string" && msg["refusal"].trim().length > 0) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PROVIDER_CALL_FAILED",
        `OpenAI Chat Completions API refused spec generation: ${msg["refusal"].trim()}`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    let rawText = "";
    if (typeof msg["content"] === "string") {
      rawText = msg["content"].trim();
    } else if (Array.isArray(msg["content"])) {
      const parts: string[] = [];
      for (const part of msg["content"]) {
        if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string") {
          parts.push(part["text"]);
        }
      }
      rawText = parts.join("\n").trim();
    }

    if (rawText.length === 0) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `OpenAI Chat Completions API returned empty assistant content for feature "${request.featureId}".`,
        { details: { provider: request.provider, model: request.model }, knownSecrets }
      );
    }

    const usageObj = isRecord(parsed["usage"]) ? parsed["usage"] : undefined;
    const promptDetails =
      usageObj !== undefined && isRecord(usageObj["prompt_tokens_details"])
        ? usageObj["prompt_tokens_details"]
        : undefined;

    return {
      rawText,
      provider: request.provider,
      model: typeof parsed["model"] === "string" ? parsed["model"] : request.model,
      usage: {
        inputTokens: readNonNegativeInt(usageObj?.["prompt_tokens"]),
        cachedInputTokens: readNonNegativeInt(promptDetails?.["cached_tokens"]),
        outputTokens: readNonNegativeInt(usageObj?.["completion_tokens"]),
        turnsUsed: 1
      },
      durationMs,
      providerRequestId: requestId,
      finishReason
    };
  }
}
