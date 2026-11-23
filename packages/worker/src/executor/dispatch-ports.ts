import type {
  AntigravityWorkerDispatchPort,
  CodexWorkerDispatchPort,
  DispatchedHandlerOutcome,
  DispatchPortContext
} from "@game-factory/core";
import type { ExecuteClaimedCodeSceneTaskInput, StatelessWorkerRunResult } from "./types.js";
import type { StatelessCodeSceneWorker } from "./worker.js";

export interface WorkerDispatchPortOptions {
  readonly unityEditorVersion: string;
  readonly policyVersion?: string;
  readonly requireUnityCompile?: boolean;
  readonly commitChanges?: boolean;
  readonly leaseHeartbeatTtlMs?: number;
  readonly taskLifetimeMaxTokens?: number;
  readonly taskLifetimeMaxTurns?: number;
  readonly ownerPid?: number | null;
  readonly ownerHostname?: string | null;
  readonly knownSecrets?: readonly string[];
  readonly resolveAntigravityRequest?: (
    context: DispatchPortContext
  ) =>
    | ExecuteClaimedCodeSceneTaskInput["antigravityRequest"]
    | Promise<ExecuteClaimedCodeSceneTaskInput["antigravityRequest"]>;
  readonly resolveUnityBuilderStep?: (
    context: DispatchPortContext
  ) => ExecuteClaimedCodeSceneTaskInput["unityBuilderStep"];
}

function toDispatchedHandlerOutcome(result: StatelessWorkerRunResult): DispatchedHandlerOutcome {
  return {
    status: result.status,
    finalTaskState: result.finalTaskState,
    summary: result.summary,
    errorCode: result.errorCode,
    commitSha: result.commitRecord?.commitSha ?? null,
    leaseAlreadyReleased: result.leaseReleased,
    ...(result.leaseRetainedForRecovery === true ? { leaseRetainedForRecovery: true } : {}),
    humanReviewCompleted: false,
    metadata: {
      packetHash: result.packetHash,
      stablePrefixHash: result.stablePrefixHash,
      modelTierRuleId: result.modelTier?.ruleId ?? null,
      selectedModel: result.modelTier?.selectedModel ?? null,
      staticCheckOutcome: result.staticCheckResult?.overallOutcome ?? null,
      dependencyReleasable: result.dependencyEligibility?.dependencyReleasable ?? null
    }
  };
}

/**
 * Composition-boundary adapter binding `FCT-P1-08` `StatelessCodeSceneWorker` to
 * `FCT-P1-09` Control Plane dispatch ports without introducing any `@game-factory/core -> @game-factory/worker` import.
 */
export function createCodeSceneWorkerDispatchPorts(
  worker: StatelessCodeSceneWorker,
  options: WorkerDispatchPortOptions
): {
  readonly codexWorker: CodexWorkerDispatchPort;
  readonly antigravityWorker: AntigravityWorkerDispatchPort;
} {
  const buildInput = async (
    context: DispatchPortContext
  ): Promise<ExecuteClaimedCodeSceneTaskInput> => {
    const agyReq =
      options.resolveAntigravityRequest !== undefined
        ? await options.resolveAntigravityRequest(context)
        : undefined;
    const unityStep = options.resolveUnityBuilderStep?.(context);
    return {
      claim: context.claim,
      featureId: context.featureId,
      actor: context.actor,
      unityEditorVersion: options.unityEditorVersion,
      ...(options.policyVersion !== undefined ? { policyVersion: options.policyVersion } : {}),
      ...(options.requireUnityCompile !== undefined
        ? { requireUnityCompile: options.requireUnityCompile }
        : {}),
      ...(options.commitChanges !== undefined
        ? { commitChanges: options.commitChanges }
        : {}),
      ...(options.leaseHeartbeatTtlMs !== undefined
        ? { leaseHeartbeatTtlMs: options.leaseHeartbeatTtlMs }
        : {}),
      ...(options.taskLifetimeMaxTokens !== undefined
        ? { taskLifetimeMaxTokens: options.taskLifetimeMaxTokens }
        : {}),
      ...(options.taskLifetimeMaxTurns !== undefined
        ? { taskLifetimeMaxTurns: options.taskLifetimeMaxTurns }
        : {}),
      ...(options.ownerPid !== undefined ? { ownerPid: options.ownerPid } : {}),
      ...(options.ownerHostname !== undefined ? { ownerHostname: options.ownerHostname } : {}),
      ...(options.knownSecrets !== undefined ? { knownSecrets: options.knownSecrets } : {}),
      ...(agyReq !== undefined ? { antigravityRequest: agyReq } : {}),
      ...(unityStep !== undefined ? { unityBuilderStep: unityStep } : {})
    };
  };

  return {
    codexWorker: {
      async executeCoreComplexTask(context) {
        const result = await worker.executeClaimedTask(await buildInput(context));
        return toDispatchedHandlerOutcome(result);
      }
    },
    antigravityWorker: {
      async executeSmallLocalTask(context) {
        const result = await worker.executeClaimedTask(await buildInput(context));
        return toDispatchedHandlerOutcome(result);
      }
    }
  };
}
