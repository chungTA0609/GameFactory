export type DispatcherErrorCode =
  | "DSP_INVALID_INPUT"
  | "DSP_ROUTING_BLOCKED"
  | "DSP_PORT_NOT_CONFIGURED"
  | "DSP_DISPATCH_FAILED";

export class DispatcherError extends Error {
  public readonly code: DispatcherErrorCode;

  public constructor(code: DispatcherErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "DispatcherError";
    this.code = code;
  }
}
