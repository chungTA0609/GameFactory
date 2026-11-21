import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import type { CsprojCoverageAnalysis, CsprojProjectCoverage } from "./types.js";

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
  const unresolvedHintPaths: string[] = [];
  const defineConstants = new Set<string>();

  interface MutableProjectInfo {
    readonly csprojFile: string;
    readonly readable: boolean;
    readonly usesExplicitCompileIncludes: boolean;
    readonly hasWildcardCompileIncludes: boolean;
    readonly hasUnityEngineRef: boolean;
    readonly unresolvedHintPaths: string[];
    readonly explicitIncludedKeySet: Set<string>;
    readonly matchedCsFiles: string[];
    readonly buildable: boolean;
    readonly issues: string[];
  }

  const scannedProjects: MutableProjectInfo[] = [];
  let usesExplicitCompileIncludes = false;
  let anyUnityEngineRef = false;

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
      const msg = `Unable to read ${filename}.`;
      coverageReasons.push(msg);
      scannedProjects.push({
        csprojFile: filename,
        readable: false,
        usesExplicitCompileIncludes: false,
        hasWildcardCompileIncludes: false,
        hasUnityEngineRef: false,
        unresolvedHintPaths: [],
        explicitIncludedKeySet: new Set(),
        matchedCsFiles: [],
        buildable: false,
        issues: [msg]
      });
      continue;
    }

    const csprojDir = dirname(absCsproj);
    const hasDisableDefault = ENABLE_DEFAULT_COMPILE_FALSE_PATTERN.test(xml);
    const projectExplicitSet = new Set<string>();
    const projectUnresolvedHints: string[] = [];
    const projectIssues: string[] = [];
    let hasWildcardCompileIncludes = false;
    let projectHasUnityRef = false;

    COMPILE_INCLUDE_PATTERN.lastIndex = 0;
    let compileMatch: RegExpExecArray | null;
    let explicitCountInFile = 0;
    while ((compileMatch = COMPILE_INCLUDE_PATTERN.exec(xml)) !== null) {
      const includeTarget = compileMatch[1]!.trim();
      if (includeTarget.length === 0) {
        continue;
      }
      if (includeTarget.includes("*") || includeTarget.includes("?")) {
        hasWildcardCompileIncludes = true;
        continue;
      }
      explicitCountInFile += 1;
      const absTarget = resolve(csprojDir, includeTarget.replaceAll("\\", "/"));
      const relFromUnityRoot = normalizePath(relative(root, absTarget));
      projectExplicitSet.add(pathKey(relFromUnityRoot));
      projectExplicitSet.add(pathKey(includeTarget));
    }

    const projectUsesExplicit = hasDisableDefault || explicitCountInFile > 0;
    if (projectUsesExplicit) {
      usesExplicitCompileIncludes = true;
    }

    REFERENCE_INCLUDE_PATTERN.lastIndex = 0;
    let refMatch: RegExpExecArray | null;
    while ((refMatch = REFERENCE_INCLUDE_PATTERN.exec(xml)) !== null) {
      const refName = refMatch[1]!.trim();
      if (/^Unity(?:Engine|Editor)(?:\.|$)/i.test(refName)) {
        projectHasUnityRef = true;
      }
    }

    HINT_PATH_PATTERN.lastIndex = 0;
    let hintMatch: RegExpExecArray | null;
    while ((hintMatch = HINT_PATH_PATTERN.exec(xml)) !== null) {
      const rawHint = hintMatch[1]!.trim();
      const absHint = resolve(csprojDir, rawHint.replaceAll("\\", "/"));
      if (/Unity(?:Engine|Editor)/i.test(rawHint) && existsSync(absHint)) {
        projectHasUnityRef = true;
      }
      if (!existsSync(absHint)) {
        const entry = `${filename}:${rawHint}`;
        projectUnresolvedHints.push(entry);
        unresolvedHintPaths.push(entry);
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

    if (projectHasUnityRef) {
      anyUnityEngineRef = true;
    } else {
      projectIssues.push(`${filename} lacks a valid UnityEngine/UnityEditor assembly reference.`);
    }
    if (projectUnresolvedHints.length > 0) {
      projectIssues.push(
        `${filename} has ${projectUnresolvedHints.length} unresolved <HintPath> reference(s).`
      );
    }

    scannedProjects.push({
      csprojFile: filename,
      readable: true,
      usesExplicitCompileIncludes: projectUsesExplicit,
      hasWildcardCompileIncludes,
      hasUnityEngineRef: projectHasUnityRef,
      unresolvedHintPaths: projectUnresolvedHints,
      explicitIncludedKeySet: projectExplicitSet,
      matchedCsFiles: [],
      buildable: projectHasUnityRef && projectUnresolvedHints.length === 0,
      issues: projectIssues
    });
  }

  const asmdefFilesDetected = findAsmdefFiles(root);
  const missingUnityReferences: string[] = [];
  if (csprojFilesScanned.length === 0) {
    coverageReasons.push("No Unity-generated .csproj files found in Unity project root.");
  } else if (!anyUnityEngineRef) {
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
  const uncoveredOrAmbiguousCsFiles: string[] = [];

  if (csprojFilesScanned.length === 0) {
    missingFromCompileInclude.push(...checkedCsFiles);
    uncoveredOrAmbiguousCsFiles.push(...checkedCsFiles);
  } else {
    const explicitProjects = scannedProjects.filter(
      (p) => p.readable && p.usesExplicitCompileIncludes
    );
    const implicitSingleProject =
      scannedProjects.length === 1 &&
      scannedProjects[0]!.readable &&
      !scannedProjects[0]!.usesExplicitCompileIncludes &&
      !scannedProjects[0]!.hasWildcardCompileIncludes
        ? scannedProjects[0]!
        : undefined;

    for (const csFile of checkedCsFiles) {
      const key = pathKey(csFile);
      const explicitOwners = explicitProjects.filter((p) => p.explicitIncludedKeySet.has(key));

      if (explicitOwners.length > 0) {
        for (const owner of explicitOwners) {
          owner.matchedCsFiles.push(csFile);
        }
        const hasBuildableOwner = explicitOwners.some((owner) => owner.buildable);
        if (hasBuildableOwner) {
          coveredCsFiles.push(csFile);
        } else {
          uncoveredOrAmbiguousCsFiles.push(csFile);
          coverageReasons.push(
            `Owning .csproj (${explicitOwners.map((o) => o.csprojFile).join(", ")}) for "${csFile}" is not buildable due to missing Unity references or broken HintPaths.`
          );
        }
        continue;
      }

      if (implicitSingleProject !== undefined) {
        implicitSingleProject.matchedCsFiles.push(csFile);
        if (implicitSingleProject.buildable) {
          coveredCsFiles.push(csFile);
        } else {
          uncoveredOrAmbiguousCsFiles.push(csFile);
          coverageReasons.push(
            `Project "${implicitSingleProject.csprojFile}" for "${csFile}" is not buildable due to missing Unity references or broken HintPaths.`
          );
        }
        continue;
      }

      // Either explicit <Compile Include> lists omitted this .cs file, OR multiple non-explicit
      // .csproj files make project ownership ambiguous -> fail closed, never fabricate PASS.
      if (usesExplicitCompileIncludes) {
        missingFromCompileInclude.push(csFile);
      }
      uncoveredOrAmbiguousCsFiles.push(csFile);
    }

    if (missingFromCompileInclude.length > 0) {
      coverageReasons.push(
        `Explicit <Compile Include> list(s) omit ${missingFromCompileInclude.length} changed/new .cs file(s): ${missingFromCompileInclude.join(", ")}. Roslyn precheck cannot claim full PASS; Unity batchmode compilation is decisive.`
      );
    } else if (uncoveredOrAmbiguousCsFiles.length > 0) {
      coverageReasons.push(
        `Cannot unambiguously map ${uncoveredOrAmbiguousCsFiles.length} changed .cs file(s) to a buildable .csproj: ${uncoveredOrAmbiguousCsFiles.join(", ")}. Unity batchmode compilation is decisive.`
      );
    }
  }

  if (asmdefFilesDetected.length > 0) {
    coverageReasons.push(
      `Detected ${asmdefFilesDetected.length} .asmdef file(s); Unity Editor compilation remains authoritative for assembly definitions, defines, and package references.`
    );
  }

  const projectCoverages: CsprojProjectCoverage[] = scannedProjects.map((p) => ({
    csprojFile: p.csprojFile,
    readable: p.readable,
    usesExplicitCompileIncludes: p.usesExplicitCompileIncludes,
    hasWildcardCompileIncludes: p.hasWildcardCompileIncludes,
    hasUnityEngineRef: p.hasUnityEngineRef,
    unresolvedHintPaths: [...p.unresolvedHintPaths],
    matchedCsFiles: [...p.matchedCsFiles],
    buildable: p.buildable,
    issues: [...p.issues]
  }));

  const owningProjects = projectCoverages.filter((p) => p.matchedCsFiles.length > 0);
  const owningCsprojFiles = owningProjects.map((p) => p.csprojFile);

  const allCheckedOwnedAndBuildable =
    checkedCsFiles.length === 0 ||
    (owningProjects.length > 0 &&
      coveredCsFiles.length === checkedCsFiles.length &&
      uncoveredOrAmbiguousCsFiles.length === 0 &&
      owningProjects.every((p) => p.buildable));

  const canProduceCompleteRoslynCoverage =
    csprojFilesScanned.length > 0 &&
    missingUnityReferences.length === 0 &&
    unresolvedHintPaths.length === 0 &&
    missingFromCompileInclude.length === 0 &&
    allCheckedOwnedAndBuildable;

  return {
    unityProjectRoot: root,
    csprojFilesScanned,
    projectCoverages,
    owningCsprojFiles,
    usesExplicitCompileIncludes,
    checkedCsFiles,
    coveredCsFiles,
    missingFromCompileInclude,
    uncoveredOrAmbiguousCsFiles,
    missingUnityReferences,
    unresolvedHintPaths,
    asmdefFilesDetected,
    defineConstantsDetected: [...defineConstants].sort((a, b) => a.localeCompare(b)),
    canProduceCompleteRoslynCoverage,
    coverageReasons
  };
}
