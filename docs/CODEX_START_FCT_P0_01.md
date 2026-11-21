# Codex kickoff — FCT-P0-01 (FIRST TASK ONLY)

You are the implementation agent building **Mobile Game Agent Factory — Unity-first**.

## Sources of truth
1. `docs/architecture/MOBILE_GAME_AGENT_FACTORY_UNITY_FIRST_ARCHITECTURE_APPROVED_v1.0.md` (APPROVED; do not modify its ADRs).
2. `docs/implementation/MOBILE_GAME_AGENT_FACTORY_IMPLEMENTATION_BACKLOG_v1.0.md`.
3. `docs/implementation/FACTORY_IMPLEMENTATION_BACKLOG_v1.0.json` (tracks work to build the Factory; it is NOT a runtime feature `TASKS.json`).

## Current assignment
**Implement only `FCT-P0-01` — Initialize repository and module boundaries.**

- Inspect the existing repository before making changes. Do not overwrite existing source code or documentation.
- Use the working defaults **Node.js LTS + TypeScript + pnpm**, provided they are available; record the actual detected versions. **Work directly in Windows PowerShell**, installing dependencies with native Windows Node.js/pnpm (**DO NOT use WSL or containers for `FCT-P0-01`**) to prevent `node_modules` and LF/CRLF inconsistencies with `Unity.exe`. If unavailable, report Blocked instead of silently switching the stack.
- Create the minimal monorepo: `apps/cli/`, `packages/contracts/`, `packages/core/`, `packages/worker/`, `integrations/unity/`, and `docs/`. Include package/workspace configuration, base tsconfig, a README with execution instructions, and a placeholder CLI command (no LLM invocation).
- `pnpm-workspace.yaml` **must already declare** `apps/*`, `packages/*`, and **`integrations/*`**, even though P0-01 creates only `integrations/unity/`. Do not create `integrations/assets/` yet; FCT-P1-04 must be able to add it without changing workspace configuration. Define a Unity/Windows-compatible line-ending policy in `.gitattributes`.
- Do not implement the database, scheduler, routing, SDK, Antigravity adapter, asset pipeline, or Unity runner assigned to later tasks.
- **DO NOT write or execute automated QA or a test suite.** For technical verification, run only install/typecheck/compile/lint as static checks. Report real exit codes; never fabricate evidence.
- Do not create or edit `.unity` or `.prefab` YAML files, and do not change the approved architecture.
- Do not add secrets to the repository. Restrict changes to this task's scope.

## Definition of Done
1. The monorepo initializes and a placeholder CLI command runs in the target environment.
2. The README explains the layout, execution steps, and the location of the approved architecture.
3. The Control Plane makes no LLM calls and preserves clear module boundaries.
4. The changes are easy to review as a diff; there are no unnecessary out-of-scope files.
5. `pnpm-workspace.yaml` covers `integrations/*`; native Windows PowerShell is used; and an explicit, consistent LF/CRLF policy is defined.

## Completion report and stop condition
- Report a table of changed files, executed commands and their exit codes, PASS/FAIL/NOT_VERIFIED for every DoD criterion, risks, and the diff for review.
- **Do not create a Git commit; leave the working tree with your changes so I can review the diff before committing.**
- If required inputs are missing or an architecture conflict is found, report `BLOCKED` with the smallest viable proposal; do not guess.
- **STOP HERE.** Wait for my review/approval before starting `FCT-P0-02`.
