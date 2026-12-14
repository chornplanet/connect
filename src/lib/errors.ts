import type { ZodError } from "zod";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface ErrorPayload {
  error: {
    code: string;
    message: string;
    details?: unknown;
    request_id: string;
  };
}

export function errorPayload(
  code: string,
  message: string,
  requestId: string,
  details?: unknown,
): ErrorPayload {
  return {
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
      request_id: requestId,
    },
  };
}

export function zodErrorDetails(error: ZodError): Array<{
  path: string;
  code: string;
  message: string;
}> {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    code: issue.code,
    message: issue.message,
  }));
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause;
    return cause instanceof Error ? `${error.message} ${cause.message}` : error.message;
  }
  return String(error);
}

export function isUniqueConstraintError(error: unknown): boolean {
  const message = errorText(error);
  return message.includes("UNIQUE constraint failed") || message.includes("SQLITE_CONSTRAINT_UNIQUE");
}

export type UniqueConflictKind =
  | "people_id"
  | "gendercide"
  | "th_name"
  | "en_name"
  | "operation_id"
  | "unknown";

export function classifyUniqueConstraint(error: unknown): UniqueConflictKind | null {
  if (!isUniqueConstraintError(error)) return null;
  const message = errorText(error);
  if (message.includes("population.people_id")) return "people_id";
  if (message.includes("population.gendercide")) return "gendercide";
  if (message.includes("population.th_name_key") || message.includes("idx_population_th_name_active")) return "th_name";
  if (message.includes("population.en_name_key") || message.includes("idx_population_en_name_active")) return "en_name";
  if (message.includes("change_log.operation_id")) return "operation_id";
  if (message.includes("sync_operations.operation_id")) return "operation_id";
  return "unknown";
}

export function currentVersionFromDetails(details: unknown): number | null {
  if (details && typeof details === "object" && "current_version" in details) {
    const value = (details as { current_version?: unknown }).current_version;
    if (typeof value === "number" && Number.isInteger(value)) return value;
  }
  return null;
}
