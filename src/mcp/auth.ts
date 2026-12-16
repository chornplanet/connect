import { OAuthAuthorizationServer, OAuthError as ProviderOAuthError } from "@cloudflare/workers-oauth-provider";
import { OAuthError, OAuthErrorCode, requireBearerAuth } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AppEnv } from "../types/env";
import { mcpPaths } from "./domains";

export const READ_SCOPE = "people:read";
export const WRITE_SCOPE = "people:write";
export const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";
export const SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server";
export const AUTHORIZE_PATH = "/oauth/authorize";
export const TOKEN_PATH = "/oauth/token";
export const REGISTER_PATH = "/oauth/register";
export const CALLBACK_PATH = "/oauth/github/callback";
export const WONDERGATE_CALLBACK_PATH = "/wondergate/oauth/github/callback";
const PRODUCTION_ORIGIN = "https://connect.chornplanet.com";
const adminPolicy = z.record(z.string().regex(/^[1-9][0-9]*$/), z.enum(["read", "write"]));

export function publicOrigin(env: AppEnv): URL | undefined {
  try {
    const value = env.MCP_PUBLIC_ORIGIN ?? PRODUCTION_ORIGIN;
    const url = new URL(value);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) return;
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return;
    return new URL(url.origin);
  } catch {
    return;
  }
}

export function administratorScopes(env: AppEnv, id: string): string[] {
  try {
    const policy = adminPolicy.safeParse(JSON.parse(env.MCP_GITHUB_ADMINS ?? "{}"));
    const permission = policy.success ? policy.data[id] : undefined;
    if (permission === "write") return [READ_SCOPE, WRITE_SCOPE];
    if (permission === "read") return [READ_SCOPE];
  } catch {
    // Invalid or missing policy grants nobody access.
  }
  return [];
}

export function authorizationServer(origin: URL) {
  const base = new URL(origin.origin);
  return new OAuthAuthorizationServer<AppEnv>({
    issuer: base.origin,
    resources: mcpPaths.map((path) => new URL(path, base).href),
    authorizeEndpoint: AUTHORIZE_PATH,
    tokenEndpoint: TOKEN_PATH,
    clientRegistrationEndpoint: REGISTER_PATH,
    scopesSupported: [READ_SCOPE, WRITE_SCOPE],
    clientIdMetadataDocumentEnabled: true,
    clientIdMetadataDocumentFallback: false,
    clientRegistrationTTL: 7 * 24 * 60 * 60,
    accessTokenTTL: 15 * 60,
    refreshTokenTTL: 7 * 24 * 60 * 60,
    tokenExchangeCallback({ userId, scope, env }) {
      const allowed = administratorScopes(env, userId);
      if (!allowed.includes(READ_SCOPE) || scope.some((value) => !allowed.includes(value))) {
        throw new ProviderOAuthError("invalid_grant", { description: "Administrator access has changed." });
      }
    },
  });
}

async function equalSecrets(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftHash, rightHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  return crypto.subtle.timingSafeEqual(leftHash, rightHash);
}

export async function authenticateMcp(request: Request, env: AppEnv, resource: URL) {
  const dotKey = request.headers.get("X-API-Key");
  if (dotKey !== null) {
    const expected = env.MCP_DOT_READ_TOKEN;
    if (
      !request.headers.has("Authorization") &&
      expected &&
      expected !== env.API_TOKEN &&
      dotKey.length <= 512 &&
      await equalSecrets(dotKey, expected)
    ) {
      return { kind: "dot" } as const;
    }
    return new Response(null, { status: 401 });
  }

  const resourceMetadataUrl = new URL(`${RESOURCE_METADATA_PATH}${resource.pathname}`, resource).href;
  if (!request.headers.has("Authorization")) {
    return new Response(null, {
      status: 401,
      headers: { "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl}", scope="${READ_SCOPE}"` },
    });
  }
  const origin = publicOrigin(env);
  if (!origin) return new Response(null, { status: 503 });
  const verify = requireBearerAuth({
    requiredScopes: [READ_SCOPE],
    resourceMetadataUrl,
    verifier: {
      async verifyAccessToken(token) {
        const validated = token.length <= 8192
          ? await authorizationServer(origin).validateToken(resource.href, token, env)
          : null;
        const allowed = validated ? administratorScopes(env, validated.userId) : [];
        if (!validated || !allowed.includes(READ_SCOPE)) {
          throw new OAuthError(OAuthErrorCode.InvalidToken, "A valid access token is required.");
        }
        return {
          token,
          clientId: validated.clientId,
          scopes: validated.scope.filter((scope) => allowed.includes(scope)),
          expiresAt: validated.expiresAt,
          resourceMetadataUrl,
        };
      },
    },
  });
  const auth = await verify(request);
  return auth instanceof Response ? auth : { kind: "oauth", auth } as const;
}

export { PRODUCTION_ORIGIN };
