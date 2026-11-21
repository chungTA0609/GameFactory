# Antigravity MCP Adapter for `small_local` Tasks (`FCT-P1-06`)

This document describes the direct Antigravity MCP adapter implemented under `packages/worker/src/antigravity/` in **FCT-P1-06**.

## 1. Real MCP Bridge Architecture & Verified Transport

- **MCP Client SDK:** `@modelcontextprotocol/sdk@1.32.2` (`Client` + `StdioClientTransport`, installed exclusively in `@game-factory/worker`; `@game-factory/core` remains 100% zero-LLM).
- **Direct Factory-to-MCP Connection:** The Factory connects directly to the configured Antigravity stdio MCP bridge (`shell: false`, explicit executable + argv array, piped bounded stderr). It **never** launches a Codex session to invoke Antigravity and **never** falls back to Codex (`codexFallbackInvoked: false`).
- **Inspected Local Bridge (`D:\Coding\AI-Tool\smart-agent-routing\bridge.py`, v3):**
  - FastMCP server `"antigravity-small-tasks"` running over `stdio`.
  - Discovered tools:
    - `antigravity_small_task(task, file, operation="read", apply=False, expected_diff="", edit_kind="text")` — enforces `MAX_READ_BYTES = 50 KiB`, `len(task) <= 1500`, `HIGH_RISK` filter, and UTF-8 text checks. For `operation="edit"`, **always runs as dry-run (`apply=False`)** and returns a unified diff (`apply=True` raises an error directing persistent writes to `apply_patch`/`replace_file`/`create_file`).
    - `apply_patch(file, patch, expected_sha256, expected_result_sha256=None, apply=False)` — atomic write (`tempfile.mkstemp` + `os.fsync` + `os.replace`) with pre-write and post-write SHA-256 verification.
    - `replace_file(file, content, expected_sha256, expected_result_sha256=None, apply=False)`
    - `create_file(file, content, expected_result_sha256=None, apply=False)`

## 2. Capability Verification Levels

`inspectAntigravityBridgeCapabilities()` distinguishes eight verification levels truthfully and never upgrades levels 1–7 to `LIVE_EXECUTION_VERIFIED`:

1. `CONFIGURED` -> 2. `PROCESS_AVAILABLE` -> 3. `CONNECTED` -> 4. `HANDSHAKE_VERIFIED` -> 5. `TOOLS_DISCOVERED` -> 6. `SCHEMA_VERIFIED` -> 7. `TASK_POLICY_VERIFIED` -> 8. `LIVE_EXECUTION_VERIFIED` *(only after an actual authorized tool invocation succeeds)*.

## 3. Small-Task Policy Enforcement

| Limit | Requested Policy | Server (`bridge.py` v3) | Factory Adapter Enforcement |
|---|---|---|---|
| Read file size | Max 50 KiB | Enforced (`MAX_READ_BYTES = 50 * 1024`) | Enforced pre-invocation (`AGY_POLICY_FILE_TOO_LARGE`) |
| Task prompt length | Bounded | Enforced (`len(task) <= 1500`) | Enforced in `buildAntigravityTaskPrompt` (`<= 1500` chars) |
| Text edit | Single file, no fixed line cap | Single file; dry-run diff proposal | Enforced pre-invocation + anti-bypass check rejecting code logic edits labeled `"text"` |
| Logic edit | Max 5 changed logic lines, 1 file | **Not enforced server-side** | **Enforced client-side** in `validateProposedAntigravityDiff` before `apply_patch` (`AGY_POLICY_LOGIC_LIMIT_EXCEEDED`) |
| Direct `.unity`/`.prefab`/`.meta` edits | Forbidden (ADR-08) | Not specifically blocked | **Blocked pre-invocation** + enforced post-execution by P0-08 `ScopeDiffGuardrails` |

Tasks exceeding limits fail closed with a structured policy error; the adapter never splits tasks into multiple calls and never reroutes to Codex.

## 4. Security, Isolation & Governance

- **Eligibility:** Accepts only `complexity === "small_local"` and `handler === "antigravity"`.
- **Exact Spec Approval (P1-02):** Verified via `AntigravitySpecApprovalVerifier` before connecting.
- **Worktree & `AGY_BRIDGE_ROOT` Binding:** Resolves canonical worktree root (requiring `.git`). If an explicit `stdio.bridgeRoot` points to a different directory, returns `BLOCKED` (`AGY_BRIDGE_ROOT_MISMATCH`) without altering global config. Otherwise sets `AGY_BRIDGE_ROOT = canonicalWorktreeRoot` solely on the adapter-owned child process with an allowlisted minimal environment.
- **Lease & Fencing:** Verified pre-execution, pre-`apply_patch`, and post-execution via `AntigravityLeaseVerifier`.
- **Post-Execution Diff Guardrails (P0-08):** Evaluates actual worktree diffs via `ScopeDiffGuardrails` after writes; unauthorized edits fail closed (`AGY_DIFF_GUARDRAIL_VIOLATION`) without committing or destructive rollback.
- **Uncertain Mutating Writes:** If transport disconnects or times out during `apply_patch`, marks `uncertainWriteState: true` (`AGY_DISCONNECTED_UNCERTAIN_WRITE`) and refuses automatic retry.

## 5. Budget, Model Selection & Telemetry Limitations

- **Model Selection:** Respects configured `AGY_MODEL_PRIORITY`, `AGY_MODEL_COOLDOWN_SECONDS`, and `AGY_MODEL_MAX_RETRIES` without hard-coding model IDs or introducing a competing model router.
- **Token Telemetry Honesty:** `bridge.py` v3 does **not** return `input_tokens` or `output_tokens` (and `operation="edit"` omits `model_used`). The adapter truthfully records `"unknown"` token counts (never fabricating `0` for a real provider call), separates `mcpCallCount`, `reportedModelTurns`, and `bridgeInternalRetries`, and fails closed (`AGY_HARD_TOKEN_CAP_UNSUPPORTED`) whenever `requireHardProviderTokenCap: true`.
- **Session Isolation:** Each `ask_agy` invocation in `bridge.py` spawns a fresh `agy --sandbox -p=` subprocess (stateless model call); the bridge's in-memory read cache lives only for the adapter-owned bridge process and is discarded on `close()`.
