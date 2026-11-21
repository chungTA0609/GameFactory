import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import type { CsprojCoverageAnalysis } from "./types.js";

const COMPILE_INCLUDE_PATTERN = /<Compile\b[^>]*\bInclude\s*=\s*"([^"]+)"[^>]*\/?>/gi;
const ENABLE_DEFAULT_COMPILE_FALSE_PATTERN =
  /<EnableDefaultCompileItems>\s*false\s*<\/EnableDefaultCompileItems>/i;
const REFERENCE_INCLUDE_PATTERN = /<Reference\b[^>]*\bInclude\s*=\s*"([^"]+)"/gi;
const HINT_PATH_PATTERN = /<HintPath>\s*([^<]+?)\s*<\/HintPath>/gi;
const DEFINE_CONSTANTS_PATTERN = /<DefineConstants>([^<]*)<\/DefineConstants>/gi;

function normalizePath(raw: string): string {
  return raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

function pathKey(raw: string): string {
  const norm = normalizePath(raw);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function findAsmdefFiles(rootDir: string, maxDepth = 5): readonly string[] {
  const results: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const lower = entry.name.toLowerCase();
      if (
        entry.isDirectory() &&
        (lower === "library" ||
          lower === "temp" ||
          lower === "obj" ||
          lower === ".git" ||
          lower === "node_modules" ||
          lower === "logs")
      ) {
        continue;
      }
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && lower.endsWith(".asmdef")) {
        results.push(normalizePath(relative(rootDir, full)));
      }
    }
  };
  walk(rootDir, 0);
  return results.sort((a, b) => a.localeCompare(b));
}

/**
 * Inspects Unity-generated `.csproj` files in `unityProjectRoot` to determine whether
 * a fast `dotnet build` / Roslyn precheck actually covers all changed/new `.cs` files
 * and valid Unity assembly references.
 *
 * Key FCT-P0-12 safety invariant:
 * - Unity-generated `.csproj` files frequently use explicit `<Compile Include="..." />`
 *   lists (and/or `<EnableDefaultCompileItems>false</EnableDefaultCompileItems>`).
 * - If ANY newly created or changed `.cs` file is omitted from explicit `<Compile Include>`,
 *   `missingFromCompileInclude` is populated and `canProduceCompleteRoslynCoverage` is FALSE,
 *   preventing a false full Roslyn PASS and requiring authoritative Unity batchmode compile.
 */
export function analyzeUnityCsprojCoverage(input: {
  readonly unityProjectRoot: string;
  readonly changedCsFiles: readonly string[];
}): CsprojCoverageAnalysis {
  const root = resolve(input.unityProjectRoot);
  const checkedCsFiles = input.changedCsFiles
    .map(normalizePath)
    .filter((p) => p.toLowerCase().endsWith(".cs"));

  const coverageReasons: string[] = [];
  const csprojFilesScanned: string[] = [];
  const explicitIncludedKeySet = new Set<string>();
  const unresolvedHintPaths: string[] = [];
  const defineConstants = new Set<string>();

  let usesExplicitCompileIncludes = false;
  let hasUnityEngineRef = false;

  let rootEntries: string[] = [];
  try {
    rootEntries = readdirSync(root)
      .filter((name) => name.toLowerCase().endsWith(".csproj"))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    rootEntries = [];
  }

  for (const filename of rootEntries) {
    const absCsproj = resolve(root, filename);
    csprojFilesScanned.push(filename);

    let xml: string;
    try {
      xml = readFileSync(absCsproj, "utf8");
    } catch {
      coverageReasons.push(`Unable to read ${filename}.`);
      continue;
    }

    const csprojDir = dirname(absCsproj);
    const hasDisableDefault = ENABLE_DEFAULT_COMPILE_FALSE_PATTERN.test(xml);

    COMPILE_INCLUDE_PATTERN.lastIndex = 0;
    let compileMatch: RegExpExecArray | null;
    let explicitCountInFile = 0;
    while ((compileMatch = COMPILE_INCLUDE_PATTERN.exec(xml)) !== null) {
      const includeTarget = compileMatch[1]!.trim();
      if (includeTarget.length === 0 || includeTarget.includes("*")) {
        continue;
      }
      explicitCountInFile += 1;
      const absTarget = resolve(csprojDir, includeTarget.replaceAll("\\", "/"));
      const relFromUnityRoot = normalizePath(relative(root, absTarget));
      explicitIncludedKeySet.add(pathKey(relFromUnityRoot));
      explicitIncludedKeySet.add(pathKey(includeTarget));
    }

    if (hasDisableDefault || explicitCountInFile > 0) {
      usesExplicitCompileIncludes = true;
    }

    REFERENCE_INCLUDE_PATTERN.lastIndex = 0;
    let refMatch: RegExpExecArray | null;
    while ((refMatch = REFERENCE_INCLUDE_PATTERN.exec(xml)) !== null) {
      const refName = refMatch[1]!.trim();
      if (/^UnityEngine(?:\.|$)/i.test(refName)) {
        hasUnityEngineRef = true;
      }
    }

    HINT_PATH_PATTERN.lastIndex = 0;
    let hintMatch: RegExpExecArray | null;
    while ((hintMatch = HINT_PATH_PATTERN.exec(xml)) !== null) {
      const rawHint = hintMatch[1]!.trim();
      const absHint = resolve(csprojDir, rawHint.replaceAll("\\", "/"));
      if (/UnityEngine/i.test(rawHint) && existsSync(absHint)) {
        hasUnityEngineRef = true;
      }
      if (!existsSync(absHint)) {
        unresolvedHintPaths.push(`${filename}:${rawHint}`);
      }
    }

    DEFINE_CONSTANTS_PATTERN.lastIndex = 0;
    let defMatch: RegExpExecArray | null;
    while ((defMatch = DEFINE_CONSTANTS_PATTERN.exec(xml)) !== null) {
      for (const token of defMatch[1]!.split(";")) {
        const cleaned = token.trim();
        if (cleaned.length > 0) {
          defineConstants.add(cleaned);
        }
      }
    }
  }

  const asmdefFilesDetected = findAsmdefFiles(root);
  const missingUnityReferences: string[] = [];
  if (csprojFilesScanned.length === 0) {
    coverageReasons.push("No Unity-generated .csproj files found in Unity project root.");
  } else if (!hasUnityEngineRef) {
    missingUnityReferences.push("UnityEngine");
    coverageReasons.push(
      "No valid UnityEngine assembly reference found in scanned .csproj files; standalone dotnet build cannot validate Unity APIs."
    );
  }

  if (unresolvedHintPaths.length > 0) {
    coverageReasons.push(
      `${unresolvedHintPaths.length} .csproj HintPath reference(s) do not exist on disk.`
    );
  }

  const coveredCsFiles: string[] = [];
  const missingFromCompileInclude: string[] = [];

  if (csprojFilesScanned.length === 0) {
    missingFromCompileInclude.push(...checkedCsFiles);
  } else if (usesExplicitCompileIncludes) {
    for (const csFile of checkedCsFiles) {
      if (explicitIncludedKeySet.has(pathKey(csFile))) {
        coveredCsFiles.push(csFile);
      } else {
        missingFromCompileInclude.push(csFile);
      }
    }
    if (missingFromCompileInclude.length > 0) {
      coverageReasons.push(
        `Explicit <Compile Include> list(s) omit ${missingFromCompileInclude.length} changed/new .cs file(s): ${missingFromCompileInclude.join(", ")}. Roslyn precheck cannot claim full PASS; Unity batchmode compilation is decisive.`
      );
    }
  } else {
    coveredCsFiles.push(...checkedCsFiles);
  }

  if (asmdefFilesDetected.length > 0) {
    coverageReasons.push(
      `Detected ${asmdefFilesDetected.length} .asmdef file(s); Unity Editor compilation remains authoritative for assembly definitions, defines, and package references.`
    );
  }

  const canProduceCompleteRoslynCoverage =
    csprojFilesScanned.length > 0 &&
    missingUnityReferences.length === 0 &&
    unresolvedHintPaths.length === 0 &&
    missingFromCompileInclude.length === 0;

  return {
    unityProjectRoot: root,
    csprojFilesScanned,
    usesExplicitCompileIncludes,
    checkedCsFiles,
    coveredCsFiles,
    missingFromCompileInclude,
    missingUnityReferences,
    unresolvedHintPaths,
    asmdefFilesDetected,
    defineConstantsDetected: [...defineConstants].sort((a, b) => a.localeCompare(b)),
    canProduceCompleteRoslynCoverage,
    coverageReasons
  };
}
