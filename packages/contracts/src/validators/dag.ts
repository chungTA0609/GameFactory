import {
  createDiagnostic,
  type ContractValidationErrorCode,
  type ValidationDiagnostic
} from "./errors.js";

export interface DagNodeInput {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly pathPrefix: string;
}

export interface DagValidationOutput {
  readonly topologicalOrder: readonly string[];
  readonly terminalNodeIds: readonly string[];
  readonly diagnostics: readonly ValidationDiagnostic[];
}

export function validateDependencyGraph(
  nodes: readonly DagNodeInput[],
  duplicateIdCode: ContractValidationErrorCode
): DagValidationOutput {
  const diagnostics: ValidationDiagnostic[] = [];
  const nodeMap = new Map<string, DagNodeInput>();

  for (const node of nodes) {
    if (nodeMap.has(node.id)) {
      diagnostics.push(
        createDiagnostic(
          duplicateIdCode,
          `${node.pathPrefix}.id`,
          `Duplicate identifier "${node.id}".`
        )
      );
    } else {
      nodeMap.set(node.id, node);
    }
  }

  const dependents = new Map<string, string[]>();
  for (const id of nodeMap.keys()) {
    dependents.set(id, []);
  }

  for (const node of nodeMap.values()) {
    const seenDeps = new Set<string>();
    for (let i = 0; i < node.dependsOn.length; i++) {
      const dep = node.dependsOn[i]!;
      const depPath = `${node.pathPrefix}.depends_on[${i}]`;

      if (dep === node.id) {
        diagnostics.push(
          createDiagnostic(
            "CTR_SELF_DEPENDENCY",
            depPath,
            `Node "${node.id}" cannot depend on itself.`
          )
        );
        continue;
      }

      if (seenDeps.has(dep)) {
        diagnostics.push(
          createDiagnostic(
            "CTR_DUPLICATE_DEPENDENCY",
            depPath,
            `Duplicate dependency "${dep}" on "${node.id}".`
          )
        );
        continue;
      }
      seenDeps.add(dep);

      if (!nodeMap.has(dep)) {
        diagnostics.push(
          createDiagnostic(
            "CTR_MISSING_DEPENDENCY",
            depPath,
            `Node "${node.id}" depends on nonexistent identifier "${dep}".`
          )
        );
        continue;
      }

      dependents.get(dep)?.push(node.id);
    }
  }

  // Deterministic 3-color DFS cycle detection + topological sort (dependencies before dependents)
  // 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const reportedCycles = new Set<string>();
  const topologicalOrder: string[] = [];

  for (const id of nodeMap.keys()) {
    color.set(id, 0);
  }

  const visit = (id: string): void => {
    color.set(id, 1);
    stack.push(id);

    const node = nodeMap.get(id)!;
    const seen = new Set<string>();
    for (const dep of node.dependsOn) {
      if (dep === id || !nodeMap.has(dep) || seen.has(dep)) {
        continue;
      }
      seen.add(dep);
      const depColor = color.get(dep);
      if (depColor === 1) {
        const cycleStart = stack.indexOf(dep);
        const cycleChain = [...stack.slice(cycleStart), dep];
        const cycleKey = [...cycleChain].sort().join("|");
        if (!reportedCycles.has(cycleKey)) {
          reportedCycles.add(cycleKey);
          diagnostics.push(
            createDiagnostic(
              "CTR_DAG_CYCLE",
              `${node.pathPrefix}.depends_on`,
              `Dependency cycle detected: ${cycleChain.join(" -> ")}.`
            )
          );
        }
      } else if (depColor === 0) {
        visit(dep);
      }
    }

    stack.pop();
    color.set(id, 2);
    topologicalOrder.push(id);
  };

  for (const id of nodeMap.keys()) {
    if (color.get(id) === 0) {
      visit(id);
    }
  }

  const terminalNodeIds: string[] = [];
  for (const [id, outgoing] of dependents.entries()) {
    if (outgoing.length === 0) {
      terminalNodeIds.push(id);
    }
  }

  return {
    topologicalOrder,
    terminalNodeIds,
    diagnostics
  };
}
