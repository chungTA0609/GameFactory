export type ReleaseGateErrorCode =
  | "REL_SIGNING_DISABLED"
  | "REL_SPEC_NOT_APPROVED"
  | "REL_HUMAN_REVIEW_INCOMPLETE"
  | "REL_APPROVAL_MISSING"
  | "REL_APPROVAL_REJECTED"
  | "REL_APPROVAL_ARTIFACT_MISMATCH"
  | "REL_APPROVAL_HASH_MISMATCH"
  | "REL_APPROVAL_CHANNEL_MISMATCH"
  | "REL_NON_HUMAN_APPROVER"
  | "REL_UNTRUSTED_APPROVER_IDENTITY"
  | "REL_CREDENTIALS_MISSING"
  | "REL_SIGNING_TOOL_UNSUPPORTED"
  | "REL_SIGNATURE_VERIFICATION_FAILED"
  | "REL_PUBLISH_APPROVAL_MISSING"
  | "REL_AUTO_PUBLISH_FORBIDDEN";

export class ReleaseGateError extends Error {
  public readonly code: ReleaseGateErrorCode;

  public constructor(code: ReleaseGateErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "ReleaseGateError";
    this.code = code;
  }
}
