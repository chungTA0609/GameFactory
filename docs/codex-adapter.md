# Codex SDK Adapter for `core_complex` Tasks (`FCT-P1-05`)

This document describes the official `@openai/codex-sdk` adapter implemented under `packages/worker/src/codex/` in **FCT-P1-05**.

## 1. Installed SDK & Verified APIs

- **Package:** `@openai/codex-sdk@0.171.0` (installed exclusively in `@game-factory/worker`; `@game-factory/core` stays 100% zero-LLM).
- **APIs Used:**
  - `new Codex({ codexPathOverride, baseUrl, apiKey, config, env })`
  - `codex.startThread({ model, sandboxMode, workingDirectory, skipGitRepoCheck: false, networkAccessEnabled: false, webSearchMode: "disabled", webSearchEnabled: false, approvalPolicy: "never", modelReasoningEffort })`
  - `thread.runStreamed(prompt, { outputSchema, signal })`
  - Streaming events: `thread.started`, `turn.started`, `item.started`, `item.updated`, `item.completed` (`agent_message`, `file_change`, `command_execution`, `mcp_tool_call`, `web_search`, `reasoning`, `todo_list`, `error`), `turn.completed` (`usage`), `turn.failed`, and `error`.
- **Never Used Across Tasks:** `resumeThread()` is never called to continue another task, prior attempt, or unrelated conversation.

## 2. Eligibility, Session Isolation & Routing

- **Single-Worker Routing (ADR-06):** `CodexCoreComplexExecutor` accepts **only** tasks with `complexity === "core_complex"` AND `handler === "codex"`. It never invokes Antigravity or falls back to another LLM provider (`antigravityFallbackInvoked: false`).
- **One Fresh Thread Per Attempt (ADR-07):** Every `executeTask()` invocation creates a fresh Codex thread via `startThread()` and releases it in `finally`.
- **Session Persistence Honesty:**
  - In `authMode: "api_key"` (default), `OfficialCodexSdkClient` spawns Codex with an isolated task-scoped temporary `CODEX_HOME` directory and removes that directory on `dispose()` (user `~/.codex/sessions` is untouched).
  - In `authMode: "codex_cli_login"`, local `CODEX_HOME` is shared with the local Codex CLI; `@openai/codex-sdk` persists threads under `~/.codex/sessions` and provides no session-deletion API, so the adapter releases its in-memory reference without claiming on-disk sessions were deleted or deleting user sessions.

## 3. Security Controls: Enforced vs. Prompt-Only

### Technically Enforced by Wrapper & SDK
- **Exact Approved Spec Revision (P1-02):** Verified before session creation via `CodexSpecApprovalVerifier`.
- **Canonical Git Worktree & Lease Fencing (P0-06 / P0-07):** Verified before and after execution; `.git` presence is required (`skipGitRepoCheck: false`).
- **SDK Sandbox & Network Isolation:** `sandboxMode` restricted to `"workspace-write"` (default) or `"read-only"` (`"danger-full-access"` rejected); `networkAccessEnabled: false`; `webSearchMode: "disabled"`.
- **Environment Filtering:** Child process receives only an allowlisted OS/runtime environment (`PATH`, `SYSTEMROOT`, `TEMP`, etc.) — unrelated Factory secrets from `process.env` are never inherited.
- **MCP Server Isolation:** `config.mcp_servers` is explicitly overridden to `{}` (or explicit non-Antigravity task-approved entries) so globally configured MCP servers and Antigravity are not mounted automatically.
- **Authoritative Post-Execution Diff Validation (P0-08):** When `ScopeDiffGuardrails` is injected, unauthorized path writes, symlink escapes, secrets, and direct `.unity`/`.prefab`/`.meta` YAML edits cause the run to fail (`CDX_DIFF_GUARDRAIL_VIOLATION`) regardless of the model's final message.

### Prompt-Guided (Enforced Downstream by P0-08 & P0-12)
- Sub-directory path restrictions inside the Git worktree (`allowedPaths`), localized C# diff style, and Unity YAML avoidance during the turn are instructed in the versioned prompt prefix and enforced authoritatively post-execution by P0-08 `ScopeDiffGuardrails` and P0-12 `StaticCheckRunner` (because `@openai/codex-sdk`'s `workspace-write` sandbox scopes writes to the entire worktree root rather than arbitrary glob allowlists).

## 4. Budget, Streaming & Lifecycle Boundaries

- **P0-10 Budget Integration:** Validates positive `maxTokens` and `maxTurns` (never invents defaults), executes `evaluatePreCallBudget` before turn 1 and before any explicit `continuationPrompts` turn, and maps SDK `Usage` (`input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`) into `ProviderUsageMetrics`. Missing/unavailable usage preserves `"unknown"` (never fabricated as `0`).
- **Mid-Turn Spending Limitation:** `@openai/codex-sdk` reports `Usage` only upon `turn.completed`; wrapper-side accounting cannot hard-cap tokens mid-turn (`PROVIDER_USAGE_CAP_NUANCE`).
- **Lifecycle Separation:** A `COMPLETED` provider result always sets `requiresDownstreamStaticCheck: true`, `staticCheckPassed: false`, `commitCreated: false`, and `humanReviewCompleted: false`. Static Check, compile-retry loops, Git commits, and Human Review belong to P0 components and later `FCT-P1-08`.
