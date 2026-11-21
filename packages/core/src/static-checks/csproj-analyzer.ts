import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import type { CsprojCoverageAnalysis, CsprojProjectCoverage } from "./types.js";

const XML_COMMENT_PATTERN = /<!--[\s\S]*?-->/g;
const COMPILE_INCLUDE_PATTERN = /<Compile\b[^>]*\bInclude\s*=\s*["']([^"']+)["'][^>]*\/?>/gi;
const ENABLE_DEFAULT_COMPILE_FALSE_PATTERN =
  /<EnableDefaultCompileItems>\s*false\s*<\/EnableDefaultCompileItems>/i;
const REFERENCE_BLOCK_PATTERN = /<Reference\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Reference>)/gi;
const INCLUDE_ATTR_PATTERN = /\bInclude\s*=\s*["']([^"']+)["']/i;
const HINT_PATH_PATTERN = /<HintPath>\s*([^<]+?)\s*<\/HintPath>/i;
const PROJECT_REFERENCE_PATTERN = /<ProjectReference\b[^>]*\bInclude\s*=\s*["']([^"']+)["'][^>]*\/?>/gi;
const IMPORT_PROJECT_PATTERN = /<Import\b[^>]*\bProject\s*=\s*["']([^"']+)["'][^>]*\/?>/gi;
const DEFINE_CONSTANTS_PATTERN = /<DefineConstants>([^<]*)<\/DefineConstants>/gi;
const MSBUILD_PROPERTY_EXPR_PATTERN = /\$\([^)]+\)|%\([^)]+\)|@\([^)]+\)/;

const STANDARD_DOTNET_FRAMEWORK_ASSEMBLIES = new Set([
  "mscorlib",
  "netstandard",
  "system",
  "microsoft.csharp",
  "windowsbase"
]);

const STANDARD_MSBUILD_IMPORT_PATTERNS: readonly RegExp[] = [
  /^\$\(MSBuildToolsPath\)[\\/]Microsoft\.CSharp\.targets$/i,
  /^\$\(MSBuildBinPath\)[\\/]Microsoft\.CSharp\.targets$/i,
  /^\$\(MSBuildExtensionsPath\)[\\/]\$\(MSBuildToolsVersion\)[\\/]Microsoft\.Common\.props$/i,
  /^Sdk\.(?:props|targets)$/i
];

function normalizePath(raw: string): string {
  return raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

function pathKey(raw: string): string {
  const norm = normalizePath(raw);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function isExistingRegularFile(absPath: string): boolean {
  try {
    return statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function isUnityAssemblyNameOrPath(value: string): boolean {
  const baseName = value.split(",")[0]?.trim() ?? value.trim();
  return (
    /^Unity(?:Engine|Editor)(?:\.|[\\/]|$)/i.test(baseName) ||
    /(?:^|[\\/])Unity(?:Engine|Editor)[^\\/]*\.dll$/i.test(value)
  );
}

function isStandardFrameworkAssembly(refInclude: string): boolean {
  const assemblyName = (refInclude.split(",")[0] ?? "").trim().toLowerCase();
  if (STANDARD_DOTNET_FRAMEWORK_ASSEMBLIES.has(assemblyName)) {
    return true;
  }
  return assemblyName.startsWith("system.") || assemblyName.startsWith("microsoft.csharp.");
}

function isStandardMsbuildImport(projectAttr: string): boolean {
  const trimmed = projectAttr.trim();
  return STANDARD_MSBUILD_IMPORT_PATTERNS.some((pattern) => pattern.test(trimmed));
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
  const unverifiedReferences: string[] = [];
  const unverifiedImports: string[] = [];
  const defineConstants = new Set<string>();

  interface MutableProjectInfo {
    readonly csprojFile: string;
    readonly readable: boolean;
    readonly usesExplicitCompileIncludes: boolean;
    readonly hasWildcardCompileIncludes: boolean;
    readonly hasUnityEngineRef: boolean;
    readonly verifiedUnityRefCount: number;
    readonly unresolvedHintPaths: string[];
    readonly unverifiedReferences: string[];
    readonly unverifiedUnityReferences: string[];
    readonly unverifiedImports: string[];
    readonly explicitIncludedKeySet: Set<string>;
    readonly matchedCsFiles: string[];
    readonly buildable: boolean;
    readonly issues: string[];
  }

  const scannedProjects: MutableProjectInfo[] = [];
  let usesExplicitCompileIncludes = false;
  let anyVerifiedUnityEngineRef = false;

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

    let rawXml: string;
    try {
      rawXml = readFileSync(absCsproj, "utf8");
    } catch {
      const msg = `Unable to read ${filename}.`;
      coverageReasons.push(msg);
      scannedProjects.push({
        csprojFile: filename,
        readable: false,
        usesExplicitCompileIncludes: false,
        hasWildcardCompileIncludes: false,
        hasUnityEngineRef: false,
        verifiedUnityRefCount: 0,
        unresolvedHintPaths: [],
        unverifiedReferences: [],
        unverifiedUnityReferences: [],
        unverifiedImports: [],
        explicitIncludedKeySet: new Set(),
        matchedCsFiles: [],
        buildable: false,
        issues: [msg]
      });
      continue;
    }

    const xml = rawXml.replace(XML_COMMENT_PATTERN, "");
    const csprojDir = dirname(absCsproj);
    const hasDisableDefault = ENABLE_DEFAULT_COMPILE_FALSE_PATTERN.test(xml);
    const projectExplicitSet = new Set<string>();
    const projectUnresolvedHints: string[] = [];
    const projectUnverifiedRefs: string[] = [];
    const projectUnverifiedUnityRefs: string[] = [];
    const projectUnverifiedImports: string[] = [];
    const projectIssues: string[] = [];
    let hasWildcardCompileIncludes = false;
    let verifiedUnityRefCount = 0;

    COMPILE_INCLUDE_PATTERN.lastIndex = 0;
    let compileMatch: RegExpExecArray | null;
    let explicitCountInFile = 0;
    while ((compileMatch = COMPILE_INCLUDE_PATTERN.exec(xml)) !== null) {
      const includeTarget = compileMatch[1]!.trim();
      if (includeTarget.length === 0) {
        continue;
      }
      if (
        includeTarget.includes("*") ||
        includeTarget.includes("?") ||
        MSBUILD_PROPERTY_EXPR_PATTERN.test(includeTarget)
      ) {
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

    // Inspect each <Reference> element individually: require verified on-disk <HintPath>
    // regular files for Unity assemblies (bare <Reference Include="UnityEngine" /> is unverified).
    REFERENCE_BLOCK_PATTERN.lastIndex = 0;
    let refBlockMatch: RegExpExecArray | null;
    while ((refBlockMatch = REFERENCE_BLOCK_PATTERN.exec(xml)) !== null) {
      const attrs = refBlockMatch[1] ?? "";
      const body = refBlockMatch[2] ?? "";
      const includeMatch = INCLUDE_ATTR_PATTERN.exec(attrs);
      const refName = includeMatch?.[1]?.trim() ?? "";
      if (refName.length === 0) {
        continue;
      }

      const hintMatch = HINT_PATH_PATTERN.exec(body);
      const rawHint = hintMatch?.[1]?.trim() ?? null;
      const isUnityRef =
        isUnityAssemblyNameOrPath(refName) ||
        (rawHint !== null && isUnityAssemblyNameOrPath(rawHint));

      if (rawHint !== null) {
        if (MSBUILD_PROPERTY_EXPR_PATTERN.test(rawHint)) {
          const entry = `${filename}:${refName} -> ${rawHint} (unexpanded MSBuild property)`;
          projectUnresolvedHints.push(entry);
          unresolvedHintPaths.push(entry);
          projectUnverifiedRefs.push(entry);
          unverifiedReferences.push(entry);
          if (isUnityRef) {
            projectUnverifiedUnityRefs.push(entry);
          }
          continue;
        }

        const absHint = resolve(csprojDir, rawHint.replaceAll("\\", "/"));
        if (isExistingRegularFile(absHint)) {
          if (isUnityRef) {
            verifiedUnityRefCount += 1;
          }
        } else {
          const entry = `${filename}:${rawHint}`;
          projectUnresolvedHints.push(entry);
          unresolvedHintPaths.push(entry);
          if (isUnityRef) {
            projectUnverifiedUnityRefs.push(entry);
          }
        }
      } else if (isUnityRef) {
        const entry = `${filename}:${refName} (missing <HintPath>)`;
        projectUnverifiedRefs.push(entry);
        unverifiedReferences.push(entry);
        projectUnverifiedUnityRefs.push(entry);
      } else if (!isStandardFrameworkAssembly(refName)) {
        const entry = `${filename}:${refName} (missing <HintPath>)`;
        projectUnverifiedRefs.push(entry);
        unverifiedReferences.push(entry);
      }
    }

    // Verify <ProjectReference Include="..."> targets resolve to existing .csproj files on disk.
    PROJECT_REFERENCE_PATTERN.lastIndex = 0;
    let projRefMatch: RegExpExecArray | null;
    while ((projRefMatch = PROJECT_REFERENCE_PATTERN.exec(xml)) !== null) {
      const rawProjRef = projRefMatch[1]!.trim();
      if (rawProjRef.length === 0) {
        continue;
      }
      if (MSBUILD_PROPERTY_EXPR_PATTERN.test(rawProjRef)) {
        const entry = `${filename}:ProjectReference:${rawProjRef} (unexpanded MSBuild property)`;
        projectUnresolvedHints.push(entry);
        unresolvedHintPaths.push(entry);
        continue;
      }
      const absProjRef = resolve(csprojDir, rawProjRef.replaceAll("\\", "/"));
      if (!isExistingRegularFile(absProjRef)) {
        const entry = `${filename}:ProjectReference:${rawProjRef}`;
        projectUnresolvedHints.push(entry);
        unresolvedHintPaths.push(entry);
      }
    }

    // Flag non-standard <Import Project="..." /> declarations conservatively because imported
    // MSBuild targets/props can define references or compile items invisible to static XML scans.
    IMPORT_PROJECT_PATTERN.lastIndex = 0;
    let importMatch: RegExpExecArray | null;
    while ((importMatch = IMPORT_PROJECT_PATTERN.exec(xml)) !== null) {
      const rawImport = importMatch[1]!.trim();
      if (rawImport.length === 0 || isStandardMsbuildImport(rawImport)) {
        continue;
      }
      const detail = MSBUILD_PROPERTY_EXPR_PATTERN.test(rawImport)
        ? `${filename}:${rawImport} (unexpanded MSBuild import)`
        : isExistingRegularFile(resolve(csprojDir, rawImport.replaceAll("\\", "/")))
          ? `${filename}:${rawImport} (external MSBuild import not evaluated)`
          : `${filename}:${rawImport} (missing MSBuild import)`;
      projectUnverifiedImports.push(detail);
      unverifiedImports.push(detail);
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

    const projectHasVerifiedUnityRef =
      verifiedUnityRefCount > 0 && projectUnverifiedUnityRefs.length === 0;

    if (projectHasVerifiedUnityRef) {
      anyVerifiedUnityEngineRef = true;
    } else if (projectUnverifiedUnityRefs.length > 0) {
      projectIssues.push(
        `${filename} has ${projectUnverifiedUnityRefs.length} unverified/missing Unity assembly reference(s) (${projectUnverifiedUnityRefs.slice(0, 4).join(", ")}).`
      );
    } else {
      projectIssues.push(
        `${filename} lacks a verified on-disk UnityEngine/UnityEditor assembly reference.`
      );
    }
    if (projectUnresolvedHints.length > 0) {
      projectIssues.push(
        `${filename} has ${projectUnresolvedHints.length} unresolved <HintPath>/<ProjectReference> entry(ies).`
      );
    }
    if (projectUnverifiedRefs.length > 0) {
      projectIssues.push(
        `${filename} has ${projectUnverifiedRefs.length} unverified assembly <Reference> declaration(s) without resolved <HintPath>.`
      );
    }
    if (projectUnverifiedImports.length > 0) {
      projectIssues.push(
        `${filename} contains ${projectUnverifiedImports.length} external/unexpanded <Import> declaration(s) requiring authoritative Unity compilation.`
      );
    }

    const buildable =
      projectHasVerifiedUnityRef &&
      projectUnresolvedHints.length === 0 &&
      projectUnverifiedRefs.length === 0;

    scannedProjects.push({
      csprojFile: filename,
      readable: true,
      usesExplicitCompileIncludes: projectUsesExplicit,
      hasWildcardCompileIncludes,
      hasUnityEngineRef: projectHasVerifiedUnityRef,
      verifiedUnityRefCount,
      unresolvedHintPaths: projectUnresolvedHints,
      unverifiedReferences: projectUnverifiedRefs,
      unverifiedUnityReferences: projectUnverifiedUnityRefs,
      unverifiedImports: projectUnverifiedImports,
      explicitIncludedKeySet: projectExplicitSet,
      matchedCsFiles: [],
      buildable,
      issues: projectIssues
    });
  }

  const asmdefFilesDetected = findAsmdefFiles(root);
  const missingUnityReferences: string[] = [];
  if (csprojFilesScanned.length === 0) {
    coverageReasons.push("No Unity-generated .csproj files found in Unity project root.");
  } else if (!anyVerifiedUnityEngineRef) {
    missingUnityReferences.push("UnityEngine");
    coverageReasons.push(
      "No verified on-disk UnityEngine/UnityEditor assembly reference found in scanned .csproj files (bare <Reference> declarations without resolved <HintPath> files are insufficient)."
    );
  }

  if (unresolvedHintPaths.length > 0) {
    coverageReasons.push(
      `${unresolvedHintPaths.length} .csproj HintPath/ProjectReference entry(ies) could not be resolved to existing files on disk.`
    );
  }
  if (unverifiedReferences.length > 0) {
    coverageReasons.push(
      `${unverifiedReferences.length} .csproj <Reference> declaration(s) lack verified on-disk <HintPath> assemblies.`
    );
  }
  if (unverifiedImports.length > 0) {
    coverageReasons.push(
      `${unverifiedImports.length} .csproj external/unexpanded <Import> declaration(s) prevent complete static Roslyn coverage.`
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
    verifiedUnityRefCount: p.verifiedUnityRefCount,
    unresolvedHintPaths: [...p.unresolvedHintPaths],
    unverifiedReferences: [...p.unverifiedReferences],
    unverifiedImports: [...p.unverifiedImports],
    matchedCsFiles: [...p.matchedCsFiles],
    buildable: p.buildable,
    issues: [...p.issues]
  }));

  const owningProjects = projectCoverages.filter((p) => p.matchedCsFiles.length > 0);
  const owningCsprojFiles = owningProjects.map((p) => p.csprojFile);

  const owningProjectsCleanlyVerified = owningProjects.every(
    (p) =>
      p.buildable &&
      p.unresolvedHintPaths.length === 0 &&
      (p.unverifiedReferences?.length ?? 0) === 0 &&
      (p.unverifiedImports?.length ?? 0) === 0
  );

  const allCheckedOwnedAndBuildable =
    checkedCsFiles.length === 0 ||
    (owningProjects.length > 0 &&
      coveredCsFiles.length === checkedCsFiles.length &&
      uncoveredOrAmbiguousCsFiles.length === 0 &&
      owningProjectsCleanlyVerified);

  const canProduceCompleteRoslynCoverage =
    csprojFilesScanned.length > 0 &&
    missingUnityReferences.length === 0 &&
    unresolvedHintPaths.length === 0 &&
    unverifiedReferences.length === 0 &&
    unverifiedImports.length === 0 &&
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
    unverifiedReferences,
    unverifiedImports,
    asmdefFilesDetected,
    defineConstantsDetected: [...defineConstants].sort((a, b) => a.localeCompare(b)),
    canProduceCompleteRoslynCoverage,
    coverageReasons
  };
}
