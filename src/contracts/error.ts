/**
 * Shared error contracts and error codes.
 *
 * @packageDocumentation
 */

export const ERROR_CODES = [
  'CLI_NOT_FOUND',
  'CLI_UNSUPPORTED',
  'AUTH_REQUIRED',
  'MODEL_UNAVAILABLE',
  'RATE_LIMITED',
  'SESSION_INVALID',
  'SESSION_BUSY',
  'ABORTED',
  'TIMEOUT',
  'SANDBOX_UNAVAILABLE',
  'PROTOCOL_ERROR',
  'BUFFER_LIMIT',
  'INPUT_LIMIT',
  'PROCESS_ERROR',
  'HISTORY_ERROR',
  'POLICY_DENIED',
  'PRICE_LIMIT',
  'ROOT_LIMIT',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ExecutionError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  /** When a `RATE_LIMITED` provider limit resets (ISO 8601), if the backend reported it as a field. */
  resetsAt?: string;
}

/**
 * A failure whose public error code is known where it is raised. Tool handlers report
 * `code` as is; any other thrown value is reported as `PROCESS_ERROR`.
 */
export class ToolError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ToolError';
  }
}

/** Returns the public error code of a thrown value: its `ToolError` code, else `fallback`. */
export function errorCodeOf(err: unknown, fallback: ErrorCode = 'PROCESS_ERROR'): ErrorCode {
  return err instanceof ToolError ? err.code : fallback;
}

/**
 * `POLICY_DENIED` for a model that did not run because it needs an approval that could not be asked for.
 * It keeps the name `ToolError`: only code that moves on to another model tells it apart.
 */
export class ApprovalRequiredError extends ToolError {
  constructor(
    /** The concrete model the turn would have run. */
    readonly model: string,
    /** The user's `models.ask` list names it, which `models.allow` does not override. */
    readonly onAskList: boolean,
    message: string,
  ) {
    super('POLICY_DENIED', message);
  }
}

export class BufferLimitError extends ToolError {
  constructor(message: string) {
    super('BUFFER_LIMIT', message);
    this.name = 'BufferLimitError';
  }
}
