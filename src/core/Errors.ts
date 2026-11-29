// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ZodError } from 'zod';
import { APIErrorCodes, HttpStatus, MimeType } from './Constants';

export type ApiErrorStatus = HTTPException['status'];
export type ApiErrorData = Record<string, unknown>;

export interface ApiErrorOptions {
  code: string;
  message?: string;
  status: ApiErrorStatus;
  data?: ApiErrorData;
  headers?: Record<string, string>;
  cause?: Error;
}

export interface ValidationErrorItem {
  path: string;
  code: string;
  message: string;
}

const DEFAULT_MESSAGES: Record<string, string> = {
  [APIErrorCodes.BAD_REQUEST]: 'Bad Request',
  [APIErrorCodes.UNAUTHORIZED]: 'Unauthorized',
  [APIErrorCodes.FORBIDDEN]: 'Forbidden',
  [APIErrorCodes.MISSING_ACCESS]: 'Missing Access',
  [APIErrorCodes.MISSING_PERMISSIONS]: 'Missing Permissions',
  [APIErrorCodes.NOT_FOUND]: 'Not Found',
  [APIErrorCodes.CONFLICT]: 'Conflict',
  [APIErrorCodes.FILE_SIZE_TOO_LARGE]: 'File Size Too Large',
  [APIErrorCodes.RATE_LIMITED]: 'You are being rate limited.',
  [APIErrorCodes.INTERNAL_SERVER_ERROR]: 'Internal Server Error',
  [APIErrorCodes.VALIDATION_ERROR]: 'Validation failed',
  [APIErrorCodes.INVALID_FORM_BODY]: 'Invalid Form Body',
};

const HTTP_STATUS_TO_CODE: Partial<Record<number, string>> = {
  [HttpStatus.BAD_REQUEST]: APIErrorCodes.BAD_REQUEST,
  [HttpStatus.UNAUTHORIZED]: APIErrorCodes.UNAUTHORIZED,
  [HttpStatus.FORBIDDEN]: APIErrorCodes.FORBIDDEN,
  [HttpStatus.NOT_FOUND]: APIErrorCodes.NOT_FOUND,
  [HttpStatus.METHOD_NOT_ALLOWED]: APIErrorCodes.METHOD_NOT_ALLOWED,
  [HttpStatus.CONFLICT]: APIErrorCodes.CONFLICT,
  [HttpStatus.GONE]: APIErrorCodes.GONE,
  [HttpStatus.PAYLOAD_TOO_LARGE]: APIErrorCodes.FILE_SIZE_TOO_LARGE,
  [HttpStatus.TOO_MANY_REQUESTS]: APIErrorCodes.RATE_LIMITED,
  [HttpStatus.INTERNAL_SERVER_ERROR]: APIErrorCodes.INTERNAL_SERVER_ERROR,
  [HttpStatus.NOT_IMPLEMENTED]: APIErrorCodes.NOT_IMPLEMENTED,
  [HttpStatus.BAD_GATEWAY]: APIErrorCodes.BAD_GATEWAY,
  [HttpStatus.SERVICE_UNAVAILABLE]: APIErrorCodes.SERVICE_UNAVAILABLE,
  [HttpStatus.GATEWAY_TIMEOUT]: APIErrorCodes.GATEWAY_TIMEOUT,
};

function createJsonErrorResponse(options: {
  status: number;
  code: string;
  message: string;
  data?: ApiErrorData;
  headers?: Record<string, string>;
}): Response {
  return new Response(
    JSON.stringify({
      code: options.code,
      message: options.message,
      ...(options.data ?? {}),
    }),
    {
      status: options.status,
      headers: {
        'Content-Type': MimeType.JSON,
        ...(options.headers ?? {}),
      },
    },
  );
}

/** Base HTTP API error matching the Fluxer JSON error wire contract. */
export class ApiError extends HTTPException {
  readonly code: string;
  override readonly message: string;
  override readonly status: ApiErrorStatus;
  readonly data?: ApiErrorData;
  readonly headers?: Record<string, string>;

  constructor(options: ApiErrorOptions) {
    const resolvedMessage = options.message ?? DEFAULT_MESSAGES[options.code] ?? options.code;
    super(options.status, { message: resolvedMessage, cause: options.cause });
    this.code = options.code;
    this.message = resolvedMessage;
    this.status = options.status;
    this.data = options.data;
    this.headers = options.headers;
    this.name = 'ApiError';
  }

  toJSON(): { code: string; message: string; [key: string]: unknown } {
    return {
      code: this.code,
      message: this.message,
      ...(this.data ?? {}),
    };
  }

  override getResponse(): Response {
    return createJsonErrorResponse({
      status: this.status,
      code: this.code,
      message: this.message,
      data: this.data,
      headers: this.headers,
    });
  }
}

export interface SubclassErrorOptions {
  code?: string;
  message?: string;
  data?: ApiErrorData;
  headers?: Record<string, string>;
  cause?: Error;
}

export class BadRequestError extends ApiError {
  constructor(options: SubclassErrorOptions = {}) {
    super({
      code: options.code ?? APIErrorCodes.BAD_REQUEST,
      message: options.message,
      status: HttpStatus.BAD_REQUEST,
      data: options.data,
      headers: options.headers,
      cause: options.cause,
    });
    this.name = 'BadRequestError';
  }
}

export class UnauthorizedError extends ApiError {
  constructor(options: SubclassErrorOptions = {}) {
    super({
      code: options.code ?? APIErrorCodes.UNAUTHORIZED,
      message: options.message,
      status: HttpStatus.UNAUTHORIZED,
      data: options.data,
      headers: options.headers,
      cause: options.cause,
    });
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends ApiError {
  constructor(options: SubclassErrorOptions = {}) {
    super({
      code: options.code ?? APIErrorCodes.FORBIDDEN,
      message: options.message,
      status: HttpStatus.FORBIDDEN,
      data: options.data,
      headers: options.headers,
      cause: options.cause,
    });
    this.name = 'ForbiddenError';
  }
}

export class MissingAccessError extends ForbiddenError {
  constructor(message?: string) {
    super({ code: APIErrorCodes.MISSING_ACCESS, message });
    this.name = 'MissingAccessError';
  }
}

export class MissingPermissionsError extends ForbiddenError {
  constructor(message?: string) {
    super({ code: APIErrorCodes.MISSING_PERMISSIONS, message });
    this.name = 'MissingPermissionsError';
  }
}

export class NotFoundError extends ApiError {
  constructor(options: SubclassErrorOptions = {}) {
    super({
      code: options.code ?? APIErrorCodes.NOT_FOUND,
      message: options.message,
      status: HttpStatus.NOT_FOUND,
      data: options.data,
      headers: options.headers,
      cause: options.cause,
    });
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends ApiError {
  constructor(options: SubclassErrorOptions = {}) {
    super({
      code: options.code ?? APIErrorCodes.CONFLICT,
      message: options.message,
      status: HttpStatus.CONFLICT,
      data: options.data,
      headers: options.headers,
      cause: options.cause,
    });
    this.name = 'ConflictError';
  }
}

export class PayloadTooLargeError extends ApiError {
  constructor(maxSizeBytes?: number, message?: string) {
    super({
      code: APIErrorCodes.FILE_SIZE_TOO_LARGE,
      message,
      status: HttpStatus.PAYLOAD_TOO_LARGE,
      data: maxSizeBytes !== undefined ? { max_size: maxSizeBytes } : undefined,
    });
    this.name = 'PayloadTooLargeError';
  }
}

export class RateLimitError extends ApiError {
  constructor(options: {
    code?: string;
    message?: string;
    retryAfterSeconds: number;
    global?: boolean;
    headers?: Record<string, string>;
  }) {
    const safeRetryAfter =
      Number.isFinite(options.retryAfterSeconds) && options.retryAfterSeconds > 0
        ? options.retryAfterSeconds
        : 1;
    const headerSeconds = Math.max(1, Math.ceil(safeRetryAfter));
    super({
      code: options.code ?? APIErrorCodes.RATE_LIMITED,
      message: options.message,
      status: HttpStatus.TOO_MANY_REQUESTS,
      data: {
        global: options.global ?? false,
        retry_after: safeRetryAfter,
      },
      headers: {
        ...(options.headers ?? {}),
        'Retry-After': headerSeconds.toString(),
      },
    });
    this.name = 'RateLimitError';
  }
}

export class InternalServerError extends ApiError {
  constructor(options: SubclassErrorOptions = {}) {
    super({
      code: options.code ?? APIErrorCodes.INTERNAL_SERVER_ERROR,
      message: options.message,
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      data: options.data,
      headers: options.headers,
      cause: options.cause,
    });
    this.name = 'InternalServerError';
  }
}

export class ValidationError extends ApiError {
  readonly errors: Array<ValidationErrorItem>;

  constructor(options: { code?: string; message?: string; errors: Array<ValidationErrorItem> }) {
    super({
      code: options.code ?? APIErrorCodes.VALIDATION_ERROR,
      message: options.message,
      status: HttpStatus.BAD_REQUEST,
      data: { errors: options.errors },
    });
    this.errors = options.errors;
    this.name = 'ValidationError';
  }

  static fromPath(path: string, code: string, message: string): ValidationError {
    return new ValidationError({
      errors: [{ path, code, message }],
    });
  }

  static fromZodError(error: ZodError): ValidationError {
    return new ValidationError({
      errors: error.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: issue.code,
        message: issue.message,
      })),
    });
  }
}

/** Hono global error handler serializing ApiError, HTTPException, and unexpected errors as Fluxer JSON. */
export function errorHandler(err: Error, _ctx: Context): Response {
  if (err instanceof ApiError) {
    return err.getResponse();
  }
  if (err instanceof HTTPException) {
    const code = HTTP_STATUS_TO_CODE[err.status] ?? APIErrorCodes.GENERAL_ERROR;
    return createJsonErrorResponse({
      status: err.status,
      code,
      message: err.message || DEFAULT_MESSAGES[code] || code,
    });
  }
  return createJsonErrorResponse({
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    code: APIErrorCodes.INTERNAL_SERVER_ERROR,
    message: DEFAULT_MESSAGES[APIErrorCodes.INTERNAL_SERVER_ERROR],
  });
}

/** Hono 404 handler returning standardized Fluxer NOT_FOUND JSON. */
export function notFoundHandler(_ctx: Context): Response {
  return createJsonErrorResponse({
    status: HttpStatus.NOT_FOUND,
    code: APIErrorCodes.NOT_FOUND,
    message: DEFAULT_MESSAGES[APIErrorCodes.NOT_FOUND],
  });
}
