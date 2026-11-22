import {
  SpecGeneratorError,
  type FeatureSpecLlmClient,
  type FeatureSpecLlmRequest,
  type FeatureSpecLlmResponse
} from "@game-factory/worker";

export interface HttpFeatureSpecLlmClientOptions {
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

const DEFAULT_SPEC_HTTP_TIMEOUT_MS = 120_000;

function readNonNegativeInt(value: unknown): number | "unknown" {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Config-driven HTTP client for FCT-P1-01 `FeatureSpecGenerator`.
 *
 * Supports OpenAI-compatible (`/v1/chat/completions` or `/v1/responses`) and
 * Anthropic-compatible (`/v1/messages`) HTTP endpoints configured explicitly via
 * `providers.specGenerator.endpoint` + `providers.specGenerator.apiKeySecretRef`.
 *
 * Architectural invariants:
 * - Never hard-codes a provider, model ID, or API key.
 * - Never fabricates token counts (missing provider metrics stay `"unknown"`).
 * - Never logs or returns raw secret values.
 */
export class HttpFeatureSpecLlmClient implements FeatureSpecLlmClient {
  readonly #timeoutMs: number;
  readonly #fetchImpl: typeof fetch;

  public constructor(options: HttpFeatureSpecLlmClientOptions = {}) {
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_SPEC_HTTP_TIMEOUT_MS;
    this.#fetchImpl = options.fetchImpl ?? fetch;
  }

  public async generateFeatureSpec(
    request: FeatureSpecLlmRequest
  ): Promise<FeatureSpecLlmResponse> {
    const endpoint = request.endpoint?.trim();
    if (endpoint === undefined || endpoint.length === 0) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PROVIDER_UNCONFIGURED",
        `Spec Generator provider "${request.provider}" requires an explicit HTTPS endpoint in providers.specGenerator.endpoint (or FACTORY_SPEC_ENDPOINT).`,
        {
          details: {
            provider: request.provider,
            model: request.model
          }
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
        { details: { provider: request.provider, model: request.model } }
      );
    }

    const apiKey = request.apiKey?.expose();
    const isAnthropic =
      request.provider.toLowerCase().includes("anthropic") ||
      parsedUrl.pathname.toLowerCase().endsWith("/messages");

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json"
    };
    if (apiKey !== undefined) {
      if (isAnthropic) {
        headers["x-api-key"] = apiKey;
        headers["anthropic-version"] = "2023-06-01";
      } else {
        headers["authorization"] = `Bearer ${apiKey}`;
      }
    }

    const body = isAnthropic
      ? {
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
        }
      : {
          model: request.model,
          max_tokens: request.maxTokens,
          messages: [
            { role: "system", content: request.systemPrompt },
            { role: "user", content: request.userPrompt }
          ]
        };

    const startMs = Date.now();
    let response: Response;
    try {
      response = await this.#fetchImpl(parsedUrl.toString(), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.#timeoutMs)
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "network error";
      throw new SpecGeneratorError(
        "SPEC_GEN_PROVIDER_CALL_FAILED",
        `Spec Generator HTTP request to "${parsedUrl.origin}${parsedUrl.pathname}" failed: ${detail}`,
        { details: { provider: request.provider, model: request.model } }
      );
    }

    const durationMs = Math.max(0, Date.now() - startMs);
    const rawBody = await response.text();
    if (!response.ok) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PROVIDER_CALL_FAILED",
        `Spec Generator provider "${request.provider}" returned HTTP ${response.status}: ${rawBody.slice(0, 300)}`,
        {
          details: {
            provider: request.provider,
            model: request.model
          }
        }
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `Spec Generator provider "${request.provider}" returned non-JSON HTTP 200 payload.`,
        { details: { provider: request.provider, model: request.model } }
      );
    }

    if (!isRecord(parsed)) {
      throw new SpecGeneratorError(
        "SPEC_GEN_PARSE_FAILED",
        `Spec Generator provider "${request.provider}" returned an invalid response envelope.`,
        { details: { provider: request.provider, model: request.model } }
      );
    }

    const requestId =
      typeof parsed["id"] === "string"
        ? parsed["id"]
        : response.headers.get("x-request-id") ?? null;

    if (isAnthropic) {
      const content = Array.isArray(parsed["content"]) ? parsed["content"] : [];
      const textParts: string[] = [];
      for (const block of content) {
        if (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string") {
          textParts.push(block["text"]);
        }
      }
      const usageObj = isRecord(parsed["usage"]) ? parsed["usage"] : undefined;
      return {
        rawText: textParts.join("\n"),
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
        finishReason: typeof parsed["stop_reason"] === "string" ? parsed["stop_reason"] : null
      };
    }

    // OpenAI-compatible chat completions / responses envelope
    let rawText = "";
    let finishReason: string | null = null;
    if (typeof parsed["output_text"] === "string") {
      rawText = parsed["output_text"];
    } else if (Array.isArray(parsed["choices"]) && isRecord(parsed["choices"][0])) {
      const first = parsed["choices"][0];
      finishReason = typeof first["finish_reason"] === "string" ? first["finish_reason"] : null;
      const msg = isRecord(first["message"]) ? first["message"] : undefined;
      if (typeof msg?.["content"] === "string") {
        rawText = msg["content"];
      }
    }

    const usageObj = isRecord(parsed["usage"]) ? parsed["usage"] : undefined;
    const promptDetails =
      usageObj !== undefined && isRecord(usageObj["prompt_tokens_details"])
        ? usageObj["prompt_tokens_details"]
        : usageObj !== undefined && isRecord(usageObj["input_tokens_details"])
          ? usageObj["input_tokens_details"]
          : undefined;

    return {
      rawText,
      provider: request.provider,
      model: typeof parsed["model"] === "string" ? parsed["model"] : request.model,
      usage: {
        inputTokens: readNonNegativeInt(
          usageObj?.["prompt_tokens"] ?? usageObj?.["input_tokens"]
        ),
        cachedInputTokens: readNonNegativeInt(promptDetails?.["cached_tokens"]),
        outputTokens: readNonNegativeInt(
          usageObj?.["completion_tokens"] ?? usageObj?.["output_tokens"]
        ),
        turnsUsed: 1
      },
      durationMs,
      providerRequestId: requestId,
      finishReason
    };
  }
}
