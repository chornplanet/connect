import { createMcpHandler, isJsonContentType, readRequestBody } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { MAX_BODY_BYTES } from "../lib/http";
import type { AppContext } from "../types/env";
import {
  authenticateMcp, authorizationServer, AUTHORIZE_PATH, CALLBACK_PATH, publicOrigin,
  READ_SCOPE, REGISTER_PATH, RESOURCE_METADATA_PATH, SERVER_METADATA_PATH, TOKEN_PATH,
  WONDERGATE_CALLBACK_PATH, WRITE_SCOPE,
} from "./auth";
import {
  describeMcpMessage, diagnosticResource, inspectMcpResponse, logMcpDiagnostic,
  oauthRequestMetadata, oauthResponseError,
} from "./diagnostics";
import { githubAuthorization } from "./github";
import { connectMcpServer } from "./tools";
import { mcpEndpoint, mcpPaths, type McpEndpoint, type McpProduct } from "./domains";

export const mcpRoutes = new Hono<AppContext>();

async function readMcpMessage(request: Request): Promise<unknown> {
  if (request.method !== "POST" || !isJsonContentType(request.headers.get("Content-Type"))) return;
  const body = await readRequestBody(request, MAX_BODY_BYTES);
  if (body.tooLarge) throw new Response(null, { status: 413 });
  let message: unknown;
  try {
    message = JSON.parse(body.text);
  } catch {
    throw Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON." } }, {
      status: 400,
    });
  }
  if (Array.isArray(message)) {
    throw Response.json({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Send one MCP message per request." },
    }, { status: 400 });
  }
  return message;
}

function endpointForResource(resource: string | undefined): McpEndpoint | undefined {
  if (!resource) return;
  try {
    return mcpEndpoint(new URL(resource).pathname);
  } catch {
    return;
  }
}

const protectedResourcePaths = mcpPaths.map((path) => `${RESOURCE_METADATA_PATH}${path}`);
mcpRoutes.on(["GET", "HEAD"], protectedResourcePaths, (c) => {
  const origin = publicOrigin(c.env);
  if (!origin || new URL(c.req.url).origin !== origin.origin) return c.notFound();
  const path = c.req.path.slice(RESOURCE_METADATA_PATH.length);
  if (!mcpEndpoint(path)) return c.notFound();
  const resource = new URL(path, origin);
  c.header("Access-Control-Allow-Origin", "*");
  return c.json({
    resource: resource.href,
    authorization_servers: [resource.origin],
    scopes_supported: [READ_SCOPE, WRITE_SCOPE],
    bearer_methods_supported: ["header"],
  });
});

mcpRoutes.on(["GET", "HEAD", "OPTIONS"], [SERVER_METADATA_PATH, ...mcpPaths.map((path) => `${SERVER_METADATA_PATH}${path}`)], (c) => {
  const origin = publicOrigin(c.env);
  if (!origin || new URL(c.req.url).origin !== origin.origin) return c.notFound();
  // Some clients probe the resource path before discovering the canonical issuer URL.
  const metadata = new Request(new URL(SERVER_METADATA_PATH, origin), c.req.raw);
  return authorizationServer(origin).fetch(metadata, c.env, c.executionCtx as ExecutionContext);
});

mcpRoutes.on(["GET", "POST", "OPTIONS"], [AUTHORIZE_PATH, CALLBACK_PATH, WONDERGATE_CALLBACK_PATH, TOKEN_PATH, REGISTER_PATH], async (c) => {
  const requestId = c.get("requestId");
  const origin = publicOrigin(c.env);
  const path = c.req.path;
  const method = c.req.method;
  if (!origin || new URL(c.req.url).origin !== origin.origin) {
    const response = await c.notFound();
    logMcpDiagnostic(c.env, "oauth.request", {
      request_id: requestId, path, method, status: response.status,
    });
    return response;
  }
  if (path === CALLBACK_PATH && method !== "GET") return c.body(null, 405, { Allow: "GET" });
  if (path === WONDERGATE_CALLBACK_PATH && method !== "GET") return c.body(null, 405, { Allow: "GET" });
  if (path === AUTHORIZE_PATH && method === "OPTIONS") return c.body(null, 405, { Allow: "GET, POST" });

  const metadata = await oauthRequestMetadata(c.req.raw);
  const endpoint = endpointForResource(metadata.resource);
  let response: Response;
  if (method !== "OPTIONS") {
    const ip = c.req.header("CF-Connecting-IP") ?? "local";
    const { success } = await c.env.OAUTH_RATE_LIMITER.limit({ key: `${path}:${ip}` });
    if (!success) {
      response = c.body(null, 429, { "Retry-After": "60" });
    } else {
      const server = authorizationServer(origin);
      if (path === AUTHORIZE_PATH || path === CALLBACK_PATH || path === WONDERGATE_CALLBACK_PATH) {
        const callbackProvider: McpProduct | undefined = path === CALLBACK_PATH
          ? "connect" : path === WONDERGATE_CALLBACK_PATH ? "wondergate" : undefined;
        response = await githubAuthorization(
          c.req.raw, c.env, server.getOAuthApi(c.env), origin.origin, requestId, callbackProvider,
        );
      } else {
        response = await server.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext);
      }
    }
  } else {
    const server = authorizationServer(origin);
    response = await server.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext);
  }
  const oauthError = await oauthResponseError(response);
  logMcpDiagnostic(c.env, "oauth.request", {
    request_id: requestId,
    path,
    method,
    endpoint: endpoint?.path,
    domain: endpoint?.domain,
    subdomain: endpoint?.subdomain,
    resource: diagnosticResource(metadata.resource),
    grant_type: metadata.grant_type,
    status: response.status,
    oauth_error: oauthError,
  });
  return response;
});

mcpRoutes.on("ALL", mcpPaths, async (c) => {
  const endpoint = mcpEndpoint(c.req.path);
  if (!endpoint) return c.notFound();
  const origin = publicOrigin(c.env);
  if (!origin) return c.body(null, 503);
  const resource = new URL(c.req.path, origin);
  if (!c.req.header("X-API-Key") && new URL(c.req.url).origin !== resource.origin) return c.notFound();
  const requestId = c.get("requestId");

  const originHeader = c.req.header("Origin");
  const allowedOrigins = c.env.MCP_ALLOWED_ORIGINS?.split(",").map((value) => value.trim());
  c.header("Vary", "Origin", { append: true });
  if (originHeader !== undefined) {
    if (originHeader !== resource.origin && !allowedOrigins?.includes(originHeader)) return c.body(null, 403);
    c.header("Access-Control-Allow-Origin", originHeader);
    c.header("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Protocol-Version");
  }
  if (c.req.method === "OPTIONS") {
    return c.body(null, 204, {
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version, MCP-Method, MCP-Name, X-API-Key",
    });
  }

  const commonDiagnostic = {
    request_id: requestId,
    path: endpoint.path,
    method: c.req.method,
    endpoint: endpoint.path,
    domain: endpoint.domain,
    subdomain: endpoint.subdomain,
    resource: resource.href,
    server: endpoint.name,
  };

  const credentials = await authenticateMcp(c.req.raw, c.env, resource);
  if (credentials instanceof Response) {
    logMcpDiagnostic(c.env, "mcp.request", { ...commonDiagnostic, status: credentials.status });
    return c.newResponse(credentials.body, credentials);
  }

  let parsedBody: unknown;
  try {
    parsedBody = await readMcpMessage(c.req.raw);
  } catch (error) {
    if (error instanceof Response) {
      logMcpDiagnostic(c.env, "mcp.request", { ...commonDiagnostic, status: error.status });
      return c.newResponse(error.body, error);
    }
    logMcpDiagnostic(c.env, "mcp.request", { ...commonDiagnostic, status: 400 });
    return c.body(null, 400);
  }
  const message = describeMcpMessage(parsedBody, c.req.raw.headers);
  let registeredToolCount: number | undefined;
  const handler = createMcpHandler(
    ({ era }) => connectMcpServer(c.env, credentials, era, requestId, endpoint, (count) => {
      registeredToolCount = count;
    }),
    {
      maxRequestBodySize: MAX_BODY_BYTES,
      logger: { warn: () => console.warn("MCP transport warning.", { request_id: requestId }) },
    },
  );
  const result = await handler.fetch(c.req.raw, {
    parsedBody,
    authInfo: credentials.kind === "oauth" ? credentials.auth : undefined,
  });
  const response = c.newResponse(result.body, result);
  response.headers.set("Cache-Control", "no-store");
  const inspected = await inspectMcpResponse(response, message.method);
  logMcpDiagnostic(c.env, "mcp.request", {
    ...commonDiagnostic,
    mcp_method: message.method,
    protocol_version: inspected.protocolVersion ?? message.protocolVersion,
    tool: message.toolName,
    registered_tool_count: registeredToolCount,
    returned_tool_count: inspected.returnedToolCount,
    returned_tools: inspected.returnedTools,
    rpc_error_code: inspected.rpcErrorCode,
    status: response.status,
  });
  return response;
});
