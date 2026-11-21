import type { UnityVerificationStatus } from "@game-factory/contracts";

export type UnityRunnerErrorCode =
  | "UNITY_CONFIG_INVALID"
  | "UNITY_EXECUTABLE_NOT_CONFIGURED"
  | "UNITY_EXECUTABLE_NOT_FOUND"
  | "UNITY_EXECUTABLE_INVALID"
  | "UNITY_PROJECT_INVALID"
  | "UNITY_PROJECT_ESCAPE"
  | "UNITY_PROJECT_VERSION_MISSING"
  | "UNITY_PROJECT_VERSION_INVALID"
  | "UNITY_VERSION_MISMATCH"
  | "UNITY_BUILDER_SCRIPT_MISSING"
  | "UNITY_CONCURRENT_PROCESS_ACTIVE"
  | "UNITY_PROCESS_PROBE_UNRELIABLE"
  | "UNITY_AUTHORIZATION_REQUIRED"
  | "UNITY_LEASE_INVALID"
  | "UNITY_SPEC_NOT_APPROVED"
  | "UNITY_JOB_INVALID"
  | "UNITY_RESULT_MISSING"
  | "UNITY_RESULT_INVALID"
  | "UNITY_RESULT_INVOCATION_MISMATCH"
  | "UNITY_EXECUTION_FAILED"
  | "UNITY_EXECUTION_TIMED_OUT"
  | "UNITY_EXECUTION_ABORTED"
  | "UNITY_PROVENANCE_RECORDING_FAILED";

export interface UnityRunnerErrorDetails {
  readonly worktreePath?: string;
  readonly unityProjectPath?: string;
  readonly unityExecutablePath?: string;
  readonly operation?: string;
  readonly invocationId?: string;
  readonly exitCode?: number | null;
  readonly invalidPaths?: readonly string[];
  readonly expectedVersion?: string;
  readonly actualVersion?: string;
}

export class UnityRunnerError extends Error {
  public readonly code: UnityRunnerErrorCode;
  public readonly status: UnityVerificationStatus;
  public readonly details: UnityRunnerErrorDetails;

  public constructor(
    code: UnityRunnerErrorCode,
    status: UnityVerificationStatus,
    message: string,
    details: UnityRunnerErrorDetails = {}
  ) {
    super(message);
    this.name = "UnityRunnerError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}
