export type CliArgErrorCode =
  | "CLI_UNKNOWN_OPTION"
  | "CLI_MISSING_OPTION_VALUE"
  | "CLI_INVALID_OPTION_VALUE"
  | "CLI_INVALID_OPTION_SYNTAX"
  | "CLI_DUPLICATE_OPTION"
  | "CLI_UNSUPPORTED_COMMAND_OPTION";

export class CliArgError extends Error {
  public readonly code: CliArgErrorCode;

  public constructor(code: CliArgErrorCode, message: string) {
    super(message);
    this.name = "CliArgError";
    this.code = code;
  }
}

export interface ParsedCliArgs {
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string | boolean>;
}

export interface ParseCliArgsOptions {
  readonly booleanFlags?: ReadonlySet<string>;
  readonly valueFlags?: ReadonlySet<string>;
  readonly shortBooleanAliases?: ReadonlyMap<string, string>;
}

/** Known boolean CLI options that never consume following positional tokens. */
export const BOOLEAN_CLI_FLAGS: ReadonlySet<string> = new Set([
  "help",
  "version",
  "json",
  "skip-db",
  "dry-run",
  "commit",
  "breakdown",
  "diagnose",
  "preflight-all",
  "reconcile-committed",
  "confirm-no-user-changes"
]);

/** Known value-taking CLI options across P0/P1/P4 commands (including documented aliases). */
export const VALUE_CLI_FLAGS: ReadonlySet<string> = new Set([
  "config",
  "unity-project",
  "unity-exe",
  "antigravity-cmd",
  "migrations-dir",
  "key",
  "project",
  "name",
  "repo-root",
  "unity-version",
  "review-gate-mode",
  "feature",
  "title",
  "spec-dir",
  "gdd",
  "tech-spec",
  "assets",
  "tasks",
  "actor",
  "guardrails-policy",
  "guardrail-policy",
  "revision",
  "hash",
  "decision",
  "reason",
  "note",
  "review-note",
  "idempotency-key",
  "origin-ref",
  "expected-origin-commit",
  "expected-origin-tree",
  "baseline-commit",
  "baseline-tree",
  "method",
  "remediation-summary",
  "resolved-invalidation-ids",
  "baseline-id",
  "task",
  "attempt",
  "artifact",
  "type",
  "channel",
  "format",
  "build-mode",
  "pricing",
  "request",
  "output-dir",
  "scene-job",
  "output",
  "max-cycles",
  "confirm-cascade-fingerprint",
  "slot",
  "lease",
  "token",
  "before-ref",
  "signed-approval",
  "oidc-token-env",
  "release-approval",
  "signed-artifact",
  "store"
]);

export const SHORT_BOOLEAN_CLI_ALIASES: ReadonlyMap<string, string> = new Map([
  ["-h", "help"],
  ["-v", "version"]
]);

function isKnownOptionToken(
  token: string,
  booleanFlags: ReadonlySet<string>,
  valueFlags: ReadonlySet<string>,
  shortBooleanAliases: ReadonlyMap<string, string>
): boolean {
  if (shortBooleanAliases.has(token)) {
    return true;
  }
  if (!token.startsWith("--") || token.length <= 2) {
    return false;
  }
  const body = token.slice(2);
  const eqIdx = body.indexOf("=");
  const flagName = eqIdx > 0 ? body.slice(0, eqIdx) : body;
  return booleanFlags.has(flagName) || valueFlags.has(flagName);
}

/**
 * Deterministic zero-dependency CLI argument parser with explicit boolean vs. value-taking
 * option schemas:
 * - Boolean flags (`--json`, `--skip-db`, `--dry-run`, `--commit`, `--help`, `--version`, `-h`, `-v`)
 *   never consume following positional arguments (e.g. `factory --json status`).
 * - Value-taking flags consume their intended argument even when quoted values contain spaces or
 *   begin with `--` (e.g. `--note "--fix Unity compilation issue"`), while rejecting missing values.
 * - Unknown/malformed options fail deterministically with `CliArgError`.
 * - Strips a single leading `--` (for `corepack pnpm run factory -- ...`).
 */
export function parseCliArgs(
  argv: readonly string[],
  options: ParseCliArgsOptions = {}
): ParsedCliArgs {
  const booleanFlags = options.booleanFlags ?? BOOLEAN_CLI_FLAGS;
  const valueFlags = options.valueFlags ?? VALUE_CLI_FLAGS;
  const shortBooleanAliases = options.shortBooleanAliases ?? SHORT_BOOLEAN_CLI_ALIASES;

  const normalized = argv[0] === "--" ? argv.slice(1) : argv;
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < normalized.length; i += 1) {
    const token = normalized[i]!;
    if (token === "--") {
      positionals.push(...normalized.slice(i + 1));
      break;
    }

    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eqIdx = body.indexOf("=");
      if (eqIdx === 0 || body.length === 0) {
        throw new CliArgError("CLI_INVALID_OPTION_SYNTAX", `Invalid option syntax "${token}".`);
      }

      const flagName = eqIdx > 0 ? body.slice(0, eqIdx) : body;
      const inlineValue = eqIdx > 0 ? body.slice(eqIdx + 1) : undefined;

      if (booleanFlags.has(flagName)) {
        if (flags.has(flagName)) {
          throw new CliArgError(
            "CLI_DUPLICATE_OPTION",
            `Duplicate option "--${flagName}" is not allowed.`
          );
        }
        if (inlineValue === undefined) {
          flags.set(flagName, true);
        } else {
          const lower = inlineValue.trim().toLowerCase();
          if (lower === "true") {
            flags.set(flagName, true);
          } else if (lower === "false") {
            flags.set(flagName, false);
          } else {
            throw new CliArgError(
              "CLI_INVALID_OPTION_VALUE",
              `Boolean option "--${flagName}" does not accept value "${inlineValue}" (expected "true" or "false").`
            );
          }
        }
        continue;
      }

      if (valueFlags.has(flagName)) {
        if (flags.has(flagName)) {
          throw new CliArgError(
            "CLI_DUPLICATE_OPTION",
            `Duplicate option "--${flagName}" is not allowed.`
          );
        }
        if (inlineValue !== undefined) {
          if (inlineValue.trim().length === 0) {
            throw new CliArgError(
              "CLI_MISSING_OPTION_VALUE",
              `Option "--${flagName}" requires a non-empty value.`
            );
          }
          flags.set(flagName, inlineValue);
          continue;
        }

        const next = normalized[i + 1];
        if (next === undefined || next === "--") {
          throw new CliArgError(
            "CLI_MISSING_OPTION_VALUE",
            `Option "--${flagName}" requires a value.`
          );
        }
        if (isKnownOptionToken(next, booleanFlags, valueFlags, shortBooleanAliases)) {
          throw new CliArgError(
            "CLI_MISSING_OPTION_VALUE",
            `Option "--${flagName}" requires a value, but received option "${next}". Use --${flagName}="${next}" to pass a literal value matching an option name.`
          );
        }
        if (next.trim().length === 0) {
          throw new CliArgError(
            "CLI_MISSING_OPTION_VALUE",
            `Option "--${flagName}" requires a non-empty value.`
          );
        }

        flags.set(flagName, next);
        i += 1;
        continue;
      }

      throw new CliArgError(
        "CLI_UNKNOWN_OPTION",
        `Unknown option "--${flagName}". Run \`factory help\` to see supported options.`
      );
    }

    const mappedShort = shortBooleanAliases.get(token);
    if (mappedShort !== undefined) {
      if (flags.has(mappedShort)) {
        throw new CliArgError(
          "CLI_DUPLICATE_OPTION",
          `Duplicate option "${token}" ("--${mappedShort}") is not allowed.`
        );
      }
      flags.set(mappedShort, true);
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      throw new CliArgError(
        "CLI_UNKNOWN_OPTION",
        `Unknown option "${token}". Run \`factory help\` to see supported options.`
      );
    }

    positionals.push(token);
  }

  return { positionals, flags };
}

export function assertAllowedFlagsForCommand(
  args: ParsedCliArgs,
  commandLabel: string,
  allowedFlags: ReadonlySet<string>
): void {
  for (const flag of args.flags.keys()) {
    if (!allowedFlags.has(flag)) {
      throw new CliArgError(
        "CLI_UNSUPPORTED_COMMAND_OPTION",
        `Option "--${flag}" is not supported by command "${commandLabel}".`
      );
    }
  }
}

export function getStringFlag(args: ParsedCliArgs, ...names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = args.flags.get(name);
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

export function getBooleanFlag(args: ParsedCliArgs, ...names: readonly string[]): boolean {
  for (const name of names) {
    const value = args.flags.get(name);
    if (value === true) {
      return true;
    }
    if (typeof value === "string" && value.toLowerCase() === "true") {
      return true;
    }
  }
  return false;
}
