export interface ParsedCliArgs {
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string | boolean>;
}

/**
 * Deterministic zero-dependency CLI argument parser supporting:
 * - `--key value`
 * - `--key=value`
 * - `--flag` (boolean true)
 * - leading `--` stripping (for `corepack pnpm run factory -- ...`)
 */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const normalized = argv[0] === "--" ? argv.slice(1) : argv;
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < normalized.length; i += 1) {
    const token = normalized[i]!;
    if (token === "--") {
      positionals.push(...normalized.slice(i + 1));
      break;
    }

    if (token.startsWith("--") && token.length > 2) {
      const body = token.slice(2);
      const eqIdx = body.indexOf("=");
      if (eqIdx > 0) {
        flags.set(body.slice(0, eqIdx), body.slice(eqIdx + 1));
        continue;
      }
      const next = normalized[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags.set(body, next);
        i += 1;
      } else {
        flags.set(body, true);
      }
      continue;
    }

    if (token === "-h") {
      flags.set("help", true);
      continue;
    }
    if (token === "-v") {
      flags.set("version", true);
      continue;
    }

    positionals.push(token);
  }

  return { positionals, flags };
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
