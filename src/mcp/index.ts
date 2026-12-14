import { createMcpHandler, isJsonContentType, readRequestBody } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { MAX_BODY_BYTES } from "../lib/http";
import type { AppContext } from "../types/env";
import {
  authenticateMcp, authorizationServer, AUTHORIZE_PATH, CALLBACK_PATH,
  READ_SCOPE, REGISTER_PATH, RESOURCE_METADATA_PATH, resourceUrl, SERVER_METADATA_PATH, TOKEN_PATH, WRITE_SCOPE,
} from "./auth";
import { githubAuthorization } from "./github";
import { connectMcpServer } from "./tools";
import { mcpEndpoint, mcpPaths } from "./domains";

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

const protectedResourcePaths = mcpPaths.map((path) => `${RESOURCE_METADATA_PATH}${path}`);
mcpRoutes.on(["GET", "HEAD"], [RESOURCE_METADATA_PATH, ...protectedResourcePaths], (c) => {
  const legacy = resourceUrl(c.env);
  if (!legacy || new URL(c.req.url).origin !== legacy.origin) return c.notFound();
  const resource = new URL(c.req.path.slice(RESOURCE_METADATA_PATH.length) || "/mcp", legacy);
  c.header("Access-Control-Allow-Origin", "*");
  return c.json({
    resource: resource.href,
    authorization_servers: [resource.origin],
    scopes_supported: [READ_SCOPE, WRITE_SCOPE],
    bearer_methods_supported: ["header"],
  });
});

mcpRoutes.on(["GET", "HEAD", "OPTIONS"], [SERVER_METADATA_PATH, ...mcpPaths.map((path) => `${SERVER_METADATA_PATH}${path}`)], (c) => {
  const resource = resourceUrl(c.env);
  if (!resource || new URL(c.req.url).origin !== resource.origin) return c.notFound();
  // Some clients probe the resource path before discovering the canonical issuer URL.
  const metadata = new Request(new URL(SERVER_METADATA_PATH, resource), c.req.raw);
  return authorizationServer(resource).fetch(metadata, c.env, c.executionCtx as ExecutionContext);
});

mcpRoutes.on(["GET", "POST", "OPTIONS"], [AUTHORIZE_PATH, CALLBACK_PATH, TOKEN_PATH, REGISTER_PATH], async (c) => {
  const resource = resourceUrl(c.env);
  if (!resource || new URL(c.req.url).origin !== resource.origin) return c.notFound();
  const path = c.req.path;
  const method = c.req.method;
  if (path === CALLBACK_PATH && method !== "GET") return c.body(null, 405, { Allow: "GET" });
  if (path === AUTHORIZE_PATH && method === "OPTIONS") return c.body(null, 405, { Allow: "GET, POST" });

  if (method !== "OPTIONS") {
    const ip = c.req.header("CF-Connecting-IP") ?? "local";
    const { success } = await c.env.OAUTH_RATE_LIMITER.limit({ key: `${path}:${ip}` });
    if (!success) return c.body(null, 429, { "Retry-After": "60" });
  }
  const server = authorizationServer(resource);
  if (path === AUTHORIZE_PATH || path === CALLBACK_PATH) {
    return githubAuthorization(c.req.raw, c.env, server.getOAuthApi(c.env), resource.origin, c.get("requestId"));
  }
  return server.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext);
});

mcpRoutes.on("ALL", mcpPaths, async (c) => {
  const endpoint = mcpEndpoint(c.req.path);
  if (!endpoint) return c.notFound();
  const legacy = resourceUrl(c.env);
  if (!legacy) return c.body(null, 503);
  const resource = new URL(c.req.path, legacy);
  if (!c.req.header("X-API-Key") && new URL(c.req.url).origin !== resource.origin) return c.notFound();

  const origin = c.req.header("Origin");
  const allowedOrigins = c.env.MCP_ALLOWED_ORIGINS?.split(",").map((value) => value.trim());
  c.header("Vary", "Origin", { append: true });
  if (origin !== undefined) {
    if (origin !== resource.origin && !allowedOrigins?.includes(origin)) return c.body(null, 403);
    c.header("Access-Control-Allow-Origin", origin);
    c.header("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Protocol-Version");
  }
  if (c.req.method === "OPTIONS") {
    return c.body(null, 204, {
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version, MCP-Method, MCP-Name, X-API-Key",
    });
  }

  const credentials = await authenticateMcp(c.req.raw, c.env, resource);
  if (credentials instanceof Response) return c.newResponse(credentials.body, credentials);

  let parsedBody: unknown;
  try {
    parsedBody = await readMcpMessage(c.req.raw);
  } catch (error) {
    if (error instanceof Response) return c.newResponse(error.body, error);
    return c.body(null, 400);
  }

  const requestId = c.get("requestId");
  const handler = createMcpHandler(
    ({ era }) => connectMcpServer(c.env, credentials, era, requestId, endpoint),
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
  return response;
});
