import {
  APIError,
  AuthenticationError,
  ConnectionError,
  IdempotencyConflictError,
  InsufficientFundsError,
  InternalServerError,
  InvalidRequestError,
  InvalidResponseError,
  LocalAbortError,
  MissingUsageError,
  NinetwosError,
  NotFoundError,
  OutcomeUnknownError,
  PermissionError,
  RateLimitError,
  ReconciliationRequiredError,
  RequestCancelledError,
  RequestFailedError,
  RequestInProgressError,
  ResponseInterruptedError,
  ServiceUnavailableError,
  StreamInterruptedError,
  TerminalOutcomeError,
  TimeoutError,
} from '@ninetwos-/sdk';
import { EXIT_CODES } from '@ninetwos-/cli';
import { ConfigError } from './config.js';
import { PathBoundError } from './path-safety.js';

export interface ErrorMapping {
  code: string;
  message: string;
  exitCode: number;
  retryable?: boolean;
  ambiguous?: boolean;
  requestId?: string;
  retryClass?: string;
  operation?: unknown;
}

export class RunFailure extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly recoveryState?: string;
  readonly operationState?: string;
  readonly operation?: unknown;

  constructor(
    readonly mapping: ErrorMapping,
    files: { recoveryState?: string; operationState?: string } = {},
  ) {
    super(mapping.message);
    this.name = 'RunFailure';
    this.code = mapping.code;
    this.exitCode = mapping.exitCode;
    if (files.recoveryState) this.recoveryState = files.recoveryState;
    if (files.operationState) this.operationState = files.operationState;
    if (mapping.operation) this.operation = mapping.operation;
  }
}

export function mapError(error: unknown): ErrorMapping {
  if (error instanceof ConfigError) {
    return { code: error.code, message: error.message, exitCode: error.exitCode };
  }
  if (error instanceof PathBoundError) {
    return { code: error.code, message: error.message, exitCode: EXIT_CODES.INPUT };
  }
  if (error instanceof NinetwosError) {
    let exitCode: number = EXIT_CODES.UNEXPECTED;
    if (error instanceof AuthenticationError || error.code === 'missing_api_key') {
      exitCode = EXIT_CODES.AUTHENTICATION;
    } else if (
      error.code === 'idempotency_key_required' ||
      error.code === 'invalid_stream_options' ||
      error.code === 'invalid_stream'
    ) {
      exitCode = EXIT_CODES.INPUT;
    } else if (error instanceof PermissionError) {
      exitCode = EXIT_CODES.PERMISSION;
    } else if (error instanceof NotFoundError) {
      exitCode = EXIT_CODES.NOT_FOUND;
    } else if (error instanceof IdempotencyConflictError || error instanceof TerminalOutcomeError) {
      exitCode = EXIT_CODES.CONFLICT;
    } else if (error instanceof RateLimitError) {
      exitCode = EXIT_CODES.RATE_LIMIT;
    } else if (error instanceof InsufficientFundsError) {
      exitCode = EXIT_CODES.PAYMENT;
    } else if (error instanceof TimeoutError) {
      exitCode = EXIT_CODES.TIMEOUT;
    } else if (
      error instanceof RequestInProgressError ||
      error instanceof OutcomeUnknownError ||
      error instanceof ReconciliationRequiredError ||
      error instanceof StreamInterruptedError ||
      error instanceof ResponseInterruptedError ||
      error instanceof InvalidResponseError ||
      error instanceof MissingUsageError
    ) {
      exitCode = EXIT_CODES.RECOVERY;
    } else if (error instanceof LocalAbortError) {
      exitCode = EXIT_CODES.INTERRUPTED;
    } else if (error instanceof InvalidRequestError) {
      exitCode = EXIT_CODES.INPUT;
    } else if (error instanceof RequestFailedError || error instanceof RequestCancelledError) {
      exitCode = EXIT_CODES.CONFLICT;
    } else if (
      error instanceof ServiceUnavailableError ||
      error instanceof InternalServerError ||
      error instanceof ConnectionError
    ) {
      exitCode = EXIT_CODES.SERVICE;
    } else if (error instanceof APIError) {
      switch (error.status) {
        case 400:
        case 413:
        case 422:
          exitCode = EXIT_CODES.INPUT;
          break;
        case 401:
          exitCode = EXIT_CODES.AUTHENTICATION;
          break;
        case 402:
          exitCode = EXIT_CODES.PAYMENT;
          break;
        case 403:
          exitCode = EXIT_CODES.PERMISSION;
          break;
        case 404:
          exitCode = EXIT_CODES.NOT_FOUND;
          break;
        case 409:
          exitCode = EXIT_CODES.CONFLICT;
          break;
        case 429:
          exitCode = EXIT_CODES.RATE_LIMIT;
          break;
        default:
          exitCode = (error.status ?? 0) >= 500 ? EXIT_CODES.SERVICE : EXIT_CODES.UNEXPECTED;
      }
    }
    return {
      code: error.code,
      message: error.message,
      exitCode,
      retryable: error.retryable,
      ambiguous: error.ambiguous,
      ...(error.requestId ? { requestId: error.requestId } : {}),
      ...(error instanceof APIError && error.retryClass
        ? { retryClass: error.retryClass }
        : {}),
      ...(error.operation ? { operation: error.operation } : {}),
    };
  }
  if (error instanceof Error) {
    const candidate = error as Error & {
      code?: string;
      status?: number;
      exitCode?: number;
    };
    return {
      code: typeof candidate.code === 'string' ? candidate.code : 'unexpected_error',
      message: error.message || 'An unexpected error occurred.',
      exitCode:
        typeof candidate.exitCode === 'number'
          ? candidate.exitCode
          : candidate.name === 'GitHubApiError'
            ? EXIT_CODES.SERVICE
            : EXIT_CODES.UNEXPECTED,
    };
  }
  return {
    code: 'unexpected_error',
    message: 'An unexpected error occurred.',
    exitCode: EXIT_CODES.UNEXPECTED,
  };
}
