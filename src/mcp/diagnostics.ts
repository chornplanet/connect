import { readRequestBody } from "@modelcontextprotocol/server";
import type { AppEnv } from "../types/env";

type DiagnosticValue = string | number | boolean | null | string[] | undefined;

function diagnosticsEnabled(env: AppEnv) {
  return env.MCP_DIAGNOSTICS === "on";
}

/** Log only caller-supplied, non-sensitive diagnostic fields. */
export function logMcpDiagnostic(
  env: AppEnv,
  event: "mcp.request" | "mcp.tool" | "oauth.request" | "oauth.upstream",
  fields: Record<string, DiagnosticValue>,
) {
  if (!diagnosticsEnabled(env)) return;
  const record = Object.fromEntries(
    Object.entries({ timestamp: new Date().toISOString(), event, ...fields })
      .filter(([, value]) => value !== undefined),
  );
  console.info(JSON.stringify(record));
}

export async function oauthRequestMetadata(request: Request): Promise<{ resource?: string; grant_type?: string }> {
  const url = new URL(request.url);
  let resource = url.searchParams.get("resource") ?? undefined;
  let grantType: string | undefined;
  const contentType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (request.method === "POST" && contentType === "application/x-www-form-urlencoded") {
    try {
      const body = await readRequestBody(request.clone(), 8192);
      if (!body.tooLarge) {
        const form = new URLSearchParams(body.text);
        grantType = form.get("grant_type") ?? undefined;
        resource ??= form.get("resource") ?? undefined;
      }
    } catch {
      // Diagnostics must not affect OAuth processing.
    }
  }
  return {
    ...(resource && resource.length <= 2048 ? { resource } : {}),
    ...(grantType && /^[a-z_]{1,64}$/.test(grantType) ? { grant_type: grantType } : {}),
  };
}

function safeErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z_]{1,64}$/.test(value) ? value : undefined;
}

export async function oauthResponseError(response: Response): Promise<string | undefined> {
  const contentType = response.headers.get("Content-Type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      const payload = await response.clone().json() as { error?: unknown };
      return safeErrorCode(payload?.error);
    } catch {
      return;
    }
  }
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("Location");
    if (location) {
      try {
        return safeErrorCode(new URL(location).searchParams.get("error"));
      } catch {
        return;
      }
    }
  }
}

export function diagnosticResource(resource: string | undefined): string | undefined {
  if (!resource) return;
  try {
    const url = new URL(resource);
    if ((url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username || url.password || url.search || url.hash || url.href.length > 512) return "[invalid]";
    return url.href;
  } catch {
    return "[invalid]";
  }
}

const protocolVersionPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

function safeProtocolVersion(value: unknown): string | undefined {
  return typeof value === "string" && protocolVersionPattern.test(value) ? value : undefined;
}

export interface McpMessageInfo {
  method?: string;
  protocolVersion?: string;
  toolName?: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function describeMcpMessage(message: unknown, headers: Headers): McpMessageInfo {
  const body = record(message);
  const params = record(body?.params);
  const meta = record(params?._meta);
  const method = typeof body?.method === "string" && /^[a-zA-Z/._-]{1,64}$/.test(body.method) ? body.method : undefined;
  const protocol = safeProtocolVersion(headers.get("MCP-Protocol-Version"))
    ?? safeProtocolVersion(meta?.["io.modelcontextprotocol/protocolVersion"])
    ?? safeProtocolVersion(params?.protocolVersion);
  const toolName = method === "tools/call" && typeof params?.name === "string" && /^[a-z0-9_]{1,64}$/.test(params.name)
    ? params.name
    : undefined;
  return {
    ...(method ? { method } : {}),
    ...(protocol ? { protocolVersion: protocol } : {}),
    ...(toolName ? { toolName } : {}),
  };
}

function parseResponsePayload(text: string, contentType: string): unknown {
  if (contentType.includes("text/event-stream")) {
    const event = text.split("\n").find((line) => line.startsWith("data: "));
    return event ? JSON.parse(event.slice(6)) : undefined;
  }
  return JSON.parse(text);
}

export interface McpResponseInfo {
  protocolVersion?: string;
  returnedToolCount?: number;
  returnedTools?: string[];
  rpcErrorCode?: string | number;
}

export async function inspectMcpResponse(response: Response, method?: string): Promise<McpResponseInfo> {
  if (method !== "tools/list" && method !== "initialize") return {};
  try {
    const payload = record(await response.clone().json().catch(async () => {
      const text = await response.clone().text();
      return parseResponsePayload(text, response.headers.get("Content-Type") ?? "");
    }));
    const error = record(payload?.error);
    const rpcErrorCode = typeof error?.code === "number" && Number.isInteger(error.code)
      ? error.code
      : safeErrorCode(error?.code);
    const result = record(payload?.result);
    if (method === "initialize") {
      const protocolVersion = safeProtocolVersion(result?.protocolVersion);
      return {
        ...(protocolVersion ? { protocolVersion } : {}),
        ...(rpcErrorCode !== undefined ? { rpcErrorCode } : {}),
      };
    }
    const tools = Array.isArray(result?.tools) ? result.tools : [];
    const returnedTools = tools
      .map((tool) => record(tool)?.name)
      .filter((name): name is string => typeof name === "string" && /^[a-z0-9_]{1,64}$/.test(name));
    return {
      returnedToolCount: tools.length,
      returnedTools,
      ...(rpcErrorCode !== undefined ? { rpcErrorCode } : {}),
    };
  } catch {
    return {};
  }
}
