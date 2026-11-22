export type CostOptimizationErrorCode =
  | "COST_INVALID_PRICING_TABLE"
  | "COST_INVALID_INPUT"
  | "COST_UNSAFE_BATCH_REQUEST";

export class CostOptimizationError extends Error {
  public readonly code: CostOptimizationErrorCode;

  public constructor(code: CostOptimizationErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "CostOptimizationError";
    this.code = code;
  }
}
