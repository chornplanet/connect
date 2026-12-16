import {
  AuthorizationError,
  authorizationErrorRedirect,
  CimdFetchError,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { readRequestBody } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AppEnv } from "../types/env";
import { administratorScopes, AUTHORIZE_PATH, CALLBACK_PATH, READ_SCOPE, WONDERGATE_CALLBACK_PATH, WRITE_SCOPE } from "./auth";
import { productIdentity } from "./capabilities";
import { logMcpDiagnostic } from "./diagnostics";
import { mcpEndpoint, type McpProduct } from "./domains";

const identity = z.object({ id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
const accessToken = z.object({ access_token: z.string().min(1) });
const githubTokenError = z.object({
  error: z.enum(["incorrect_client_credentials", "redirect_uri_mismatch", "bad_verification_code", "unverified_user_email"]),
});

type CallbackDenial = {
  reason: "github_authorization_incomplete" | "github_code_exchange" | "github_user_lookup"
    | "github_admin_not_allowed" | "github_admin_scope_denied" | "github_upstream_provider_mismatch";
  status?: number;
  github_error?: z.infer<typeof githubTokenError>["error"];
};

function escapeHtml(text: string) {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function redirect(location: string, headers = new Headers()) {
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(null, { status: 302, headers });
}

function endpointForResource(resource: string | undefined) {
  if (!resource) return;
  try {
    return mcpEndpoint(new URL(resource).pathname);
  } catch {
    return;
  }
}

function upstreamConfiguration(env: AppEnv, provider: McpProduct, origin: string) {
  const callback = `${origin}${provider === "wondergate" ? WONDERGATE_CALLBACK_PATH : CALLBACK_PATH}`;
  if (provider === "wondergate") {
    const clientId = env.WONDERGATE_GITHUB_CLIENT_ID;
    const clientSecret = env.WONDERGATE_GITHUB_CLIENT_SECRET;
    return clientId && clientSecret ? { clientId, clientSecret, callback } : undefined;
  }
  const clientId = env.GITHUB_CLIENT_ID;
  const clientSecret = env.GITHUB_CLIENT_SECRET;
  return clientId && clientSecret ? { clientId, clientSecret, callback } : undefined;
}

async function showConsent(request: Request, oauth: OAuthHelpers) {
  const authorization = await oauth.parseAuthRequest(request);
  const scopes = authorization.scope.length ? authorization.scope : [READ_SCOPE];
  if (!authorization.codeChallenge || authorization.codeChallengeMethod !== "S256") {
    return redirect(authorizationErrorRedirect(authorization, "invalid_request", "S256 PKCE is required."));
  }
  if (!scopes.includes(READ_SCOPE) || scopes.some((scope) => scope !== READ_SCOPE && scope !== WRITE_SCOPE)) {
    return redirect(authorizationErrorRedirect(authorization, "invalid_scope", "Request people:read and optionally people:write."));
  }

  authorization.scope = scopes;
  const endpoint = endpointForResource(authorization.resource);
  if (!endpoint) {
    return redirect(authorizationErrorRedirect(authorization, "invalid_target", "Use an active MCP endpoint resource."));
  }
  const brand = productIdentity[endpoint.product];
  const details = await oauth.describeConsent(authorization);
  const consent = await oauth.beginConsent(authorization);
  consent.headers.set("Content-Type", "text/html; charset=utf-8");
  consent.headers.set("Referrer-Policy", "no-referrer");
  consent.headers.set("X-Robots-Tag", "noindex");
  const publisher = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  const catalog = endpoint.domain === "legacy"
    ? "This connector can access People, Music, and Drama."
    : `This connector accesses the ${escapeHtml(endpoint.domain)}${endpoint.subdomain ? ` ${escapeHtml(endpoint.subdomain)}` : ""} catalog only.`;
  const tagline = brand.tagline ? `<p>${escapeHtml(brand.tagline)}</p>` : "";

  return new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8">
<title>Authorize ${escapeHtml(brand.name)}</title>
<h1>Allow ${escapeHtml(details.clientName)} to access ${escapeHtml(brand.name)}?</h1>
${tagline}
<p>${catalog}</p>
<p>${publisher} The sign-in response will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? "<p>Continue only if you started this sign-in from an app on your computer.</p>" : ""}
<p>Requested permissions: ${escapeHtml(scopes.join(", "))}.</p>
<form method="post" action="${AUTHORIZE_PATH}">
  <input type="hidden" name="handle" value="${escapeHtml(consent.handle)}">
  <button name="decision" value="approve">Allow and continue to GitHub</button>
  <button name="decision" value="deny">Deny</button>
</form></html>`, { headers: consent.headers });
}

async function startGitHub(request: Request, env: AppEnv, oauth: OAuthHelpers, origin: string) {
  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/x-www-form-urlencoded") {
    return new Response(null, { status: 415 });
  }
  const body = await readRequestBody(request, 4096);
  if (body.tooLarge) return new Response(null, { status: 413 });
  const form = new URLSearchParams(body.text);
  const handle = form.get("handle");
  if (!handle) return new Response("Missing consent handle.", { status: 400 });
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return redirect(denied.redirectTo, denied.headers);
  }

  // The approved scopes and resource come from the stored request, never from the form.
  const approved = await oauth.approveConsent(request, handle);
  const endpoint = endpointForResource(approved.request.resource);
  if (!endpoint) {
    return redirect(authorizationErrorRedirect(approved.request, "invalid_target", "Use an active MCP endpoint resource."));
  }
  const provider = endpoint.product;
  const config = upstreamConfiguration(env, provider, origin);
  if (!config) return new Response("GitHub sign-in is unavailable.", { status: 503 });

  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const { state, headers } = await oauth.beginUpstream(approved.request, {
    data: { verifier, provider },
    headers: approved.headers,
  });
  const url = new URL("https://github.com/login/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.callback,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    allow_signup: "false",
  }).toString();
  return redirect(url.href, headers);
}

async function githubUserId(credentials: URLSearchParams, userAgent: string): Promise<{ userId: string } | CallbackDenial> {
  let stage: "github_code_exchange" | "github_user_lookup" = "github_code_exchange";
  try {
    const exchange = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      body: credentials,
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    const payload: unknown = await exchange.json().catch(() => undefined);
    const token = accessToken.safeParse(payload);
    if (!exchange.ok || !token.success) {
      const error = githubTokenError.safeParse(payload);
      return { reason: stage, status: exchange.status, github_error: error.data?.error };
    }

    stage = "github_user_lookup";
    const user = await fetch("https://api.github.com/user", {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token.data.access_token}`,
        "User-Agent": userAgent,
      },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (!user.ok) return { reason: stage, status: user.status };
    const result = identity.safeParse(await user.json().catch(() => undefined));
    if (!result.success) return { reason: stage, status: user.status };
    return { userId: String(result.data.id) };
  } catch {
    return { reason: stage };
  }
}

export async function githubAuthorization(
  request: Request,
  env: AppEnv,
  oauth: OAuthHelpers,
  origin: string,
  requestId: string,
  callbackProvider?: McpProduct,
) {
  const url = new URL(request.url);

  try {
    if (url.pathname === AUTHORIZE_PATH) {
      return request.method === "GET"
        ? await showConsent(request, oauth)
        : await startGitHub(request, env, oauth, origin);
    }

    const provider = callbackProvider ?? "connect";
    const config = upstreamConfiguration(env, provider, origin);
    if (!config) return new Response("GitHub sign-in is unavailable.", { status: 503 });
    const pending = await oauth.finishUpstream<{ verifier: string; provider: McpProduct }>(request);
    const code = url.searchParams.get("code");
    const deny = (diagnostic: CallbackDenial) => {
      logMcpDiagnostic(env, "oauth.upstream", {
        request_id: requestId,
        provider,
        reason: diagnostic.reason,
        status: diagnostic.status,
        github_error: diagnostic.github_error,
      });
      return redirect(authorizationErrorRedirect(pending.request, "access_denied"), pending.headers);
    };
    if (pending.data.provider !== provider) return deny({ reason: "github_upstream_provider_mismatch" });
    if (!code || url.searchParams.has("error")) return deny({ reason: "github_authorization_incomplete" });

    const result = await githubUserId(new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      redirect_uri: config.callback,
      code_verifier: pending.data.verifier,
    }), provider === "wondergate" ? "Chorn-Planet-Wondergate" : "Chorn-Planet-Connect");
    if ("reason" in result) return deny(result);

    const allowed = administratorScopes(env, result.userId);
    if (!allowed.includes(READ_SCOPE)) return deny({ reason: "github_admin_not_allowed" });
    if (pending.request.scope.some((scope) => !allowed.includes(scope))) {
      return deny({ reason: "github_admin_scope_denied" });
    }
    const completed = await oauth.completeAuthorization({
      request: pending.request,
      userId: result.userId,
      scope: pending.request.scope,
      metadata: {},
      props: {},
    });
    return redirect(completed.redirectTo, pending.headers);
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return redirect(error.redirectTo);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      return new Response("Could not continue sign-in. Start again from your MCP client.", {
        status: 400,
        headers: { "Cache-Control": "no-store" },
      });
    }
    throw error;
  }
}
