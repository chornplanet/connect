import type { Context } from "hono";
import type { z } from "zod";
import { peopleIdSchema } from "../schemas/people.schema";
import type { AppContext } from "../types/env";
import { ApiError, zodErrorDetails } from "./errors";

export const MAX_BODY_BYTES = 512 * 1024;

export function requestId(c: Context<AppContext>): string {
  return c.get("requestId") ?? "unknown";
}

export function nowIso(): string {
  return new Date().toISOString();
}

export async function parseJsonBody<T>(
  c: Context<AppContext>,
  schema: z.ZodType<T>,
): Promise<T> {
  const mediaType = (c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json" && !mediaType.endsWith("+json")) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json.");
  }

  const text = await c.req.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Request body is too large.");
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body must contain valid JSON.");
  }

  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new ApiError(400, "VALIDATION_ERROR", "Request validation failed.", zodErrorDetails(result.error));
  }
  return result.data;
}

export function parseQuery<T>(c: Context<AppContext>, schema: z.ZodType<T>): T {
  const result = schema.safeParse(c.req.query());
  if (!result.success) {
    throw new ApiError(400, "VALIDATION_ERROR", "Query validation failed.", zodErrorDetails(result.error));
  }
  return result.data;
}

export function parseParams<T>(c: Context<AppContext>, schema: z.ZodType<T>): T {
  const result = schema.safeParse(c.req.param());
  if (!result.success) {
    throw new ApiError(400, "VALIDATION_ERROR", "Path validation failed.", zodErrorDetails(result.error));
  }
  return result.data;
}

function parseVersionValue(raw: string, label: string): number {
  const normalized = raw.trim().replace(/^W\//, "").replace(/^"|"$/g, "");
  if (!/^\d+$/.test(normalized)) {
    throw new ApiError(400, "INVALID_VERSION", `${label} must contain a positive record version.`);
  }
  const value = Number(normalized);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ApiError(400, "INVALID_VERSION", `${label} must contain a positive record version.`);
  }
  return value;
}

export function readExpectedVersion(c: Context<AppContext>): number {
  const header = c.req.header("if-match");
  const query = c.req.query("version");
  const headerVersion = header === undefined ? undefined : parseVersionValue(header, "If-Match");
  const queryVersion = query === undefined ? undefined : parseVersionValue(query, "version");

  if (headerVersion !== undefined && queryVersion !== undefined && headerVersion !== queryVersion) {
    throw new ApiError(400, "INVALID_VERSION", "If-Match and version query parameter disagree.");
  }

  const version = headerVersion ?? queryVersion;
  if (version === undefined) {
    throw new ApiError(
      428,
      "PRECONDITION_REQUIRED",
      "If-Match header or version query parameter is required.",
    );
  }
  return version;
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export function generatePeopleId(enInfo: { nickname: string; firstname: string }): string {
  const candidate = [enInfo.nickname, enInfo.firstname]
    .map((part) => part.trim().toLowerCase().replace(/\s+/g, "-"))
    .join("-");
  if (!peopleIdSchema.safeParse(candidate).success) {
    throw new ApiError(
      400,
      "INVALID_PEOPLE_ID",
      "people_id could not be generated from the English name. Supply people_id explicitly.",
    );
  }
  return candidate;
}

export function setRecordHeaders(c: Context<AppContext>, version: number): void {
  c.header("ETag", `"${version}"`);
  c.header("X-Record-Version", String(version));
}
