import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { authorizationServer } from "../src/mcp/auth";
import { mcpEndpoints, type McpEndpoint } from "../src/mcp/domains";
import { canonicalTools, selectEndpointTools } from "../src/mcp/tools";
import peopleSeed from "./fixtures/people.seed.json";
import { api, jsonBody, personPayload } from "./helpers";
import { songPayload } from "./song-helpers";
import afterTheRain from "./fixtures/after-the-rain.json";
import dramaPageEn from "./fixtures/drama-page-the-world-of-drama.en.json";
import { contentPayload, createContentParent } from "./drama-content-helpers";

const origin = "https://api.test";
const resource = `${origin}/mcp`;
const dotKey = "test-dot-read-token";
const bindings = {
  ...env,
  MCP_PUBLIC_ORIGIN: origin,
  MCP_DIAGNOSTICS: "off",
  MCP_DOT_READ_TOKEN: dotKey,
  GITHUB_CLIENT_ID: "test-github-client",
  GITHUB_CLIENT_SECRET: "test-github-secret",
  WONDERGATE_GITHUB_CLIENT_ID: "test-wondergate-client",
  WONDERGATE_GITHUB_CLIENT_SECRET: "test-wondergate-secret",
  MCP_GITHUB_ADMINS: '{"177541703":"write","1001":"read"}',
};
const dot = { "X-API-Key": dotKey };
const negotiation = { Accept: "application/json, text/event-stream" };
const clientInfo = { name: "people-tests", version: "1.0.0" };

let reader: Record<string, string>;
let writer: Record<string, string>;
const redirectUri = "https://client.test/callback";
const verifier = "test-1234567890-abcdefghijklmnopqrstuvwxyz-ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function route(path: string, init?: RequestInit, overrides = {}) {
  return app.request(`${origin}${path}`, init, { ...bindings, ...overrides }, createExecutionContext());
}

async function challenge(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function authorizeUrl(clientId: string, scope: string, redirect = redirectUri, target = resource) {
  return `/oauth/authorize?${new URLSearchParams({
    client_id: clientId, redirect_uri: redirect, response_type: "code", scope, resource: target,
    code_challenge: await challenge(verifier), code_challenge_method: "S256", state: "client-state",
  })}`;
}

function exchange(clientId: string, code: string, codeVerifier = verifier, target = resource, headers?: HeadersInit) {
  return route("/oauth/token", {
    method: "POST",
    headers,
    body: new URLSearchParams({
      grant_type: "authorization_code", client_id: clientId, code, resource: target,
      redirect_uri: redirectUri, code_verifier: codeVerifier,
    }),
  });
}

async function issueToken(scopes: string[], userId: string, target = resource) {
  const oauth = authorizationServer(new URL(origin)).getOAuthApi(bindings);
  const { clientId } = await oauth.createClient({ redirectUris: [redirectUri], tokenEndpointAuthMethod: "none" });
  const request = await oauth.parseAuthRequest(new Request(origin + await authorizeUrl(clientId, scopes.join(" "), redirectUri, target)));
  const { redirectTo } = await oauth.completeAuthorization({ request, userId, scope: scopes, metadata: {}, props: {} });
  // Fixture grants have a separate rate-limit bucket from the OAuth flow tests.
  const response = await exchange(clientId, new URL(redirectTo).searchParams.get("code")!, verifier, target, {
    "CF-Connecting-IP": "192.0.2.1",
  });
  expect(response.status).toBe(200);
  const { access_token, refresh_token } = await response.json<{ access_token: string; refresh_token: string }>();
  return { headers: { Authorization: `Bearer ${access_token}` }, refresh_token, clientId, accessToken: access_token };
}

beforeAll(async () => {
  reader = (await issueToken(["people:read"], "1001")).headers;
  const grant = await issueToken(["people:read", "people:write"], "177541703");
  writer = grant.headers;
});

afterEach(() => vi.unstubAllGlobals());

function rpc(method: string, params: object, auth: HeadersInit = {}, modern = false, overrides = {}, legacyVersion = "2025-11-25", path = "/mcp") {
  const headers = new Headers(auth);
  headers.set("Accept", negotiation.Accept);
  headers.set("Content-Type", "application/json");
  if (modern) {
    headers.set("MCP-Protocol-Version", "2026-07-28");
    headers.set("MCP-Method", method);
    if ("name" in params && typeof params.name === "string") headers.set("MCP-Name", params.name);
    params = {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": clientInfo,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    };
  } else if (method !== "initialize") {
    headers.set("MCP-Protocol-Version", legacyVersion);
  }
  return route(path, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      ...(method === "notifications/initialized" ? {} : { id: 1 }),
      method,
      params,
    }),
  }, overrides);
}

async function responseBody(response: Response) {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    const event = text.split("\n").find((line) => line.startsWith("data: "));
    if (!event) throw new Error("Missing MCP response event.");
    return JSON.parse(event.slice(6));
  }
  return JSON.parse(text);
}

async function call(name: string, args: object, auth: HeadersInit = writer) {
  return responseBody(await rpc("tools/call", { name, arguments: args }, auth));
}

async function changesFor(peopleId: string) {
  return env.DB.prepare("SELECT operation, version FROM change_log WHERE people_id = ? ORDER BY id")
    .bind(peopleId).all();
}

describe("People MCP", () => {
  it("advertises CIMD and DCR and completes a GitHub-backed PKCE authorization", async () => {
    const discovery = await route("/.well-known/oauth-authorization-server");
    expect(discovery.status).toBe(200);
    expect(await discovery.json()).toMatchObject({
      issuer: origin,
      registration_endpoint: `${origin}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      token_endpoint_auth_methods_supported: expect.arrayContaining(["none", "private_key_jwt"]),
      scopes_supported: ["people:read", "people:write"],
    });
    const registration = await route("/oauth/register", {
      method: "POST",
      body: JSON.stringify({
        client_name: "<script>Client</script>",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
    });
    expect(registration.status).toBe(201);
    const { client_id } = await registration.json<{ client_id: string }>();
    const path = await authorizeUrl(client_id, "");
    expect((await route(path.replace("client.test", "other.test"))).status).toBe(400);
    const noPkce = new URL(origin + path);
    noPkce.searchParams.delete("code_challenge");
    noPkce.searchParams.delete("code_challenge_method");
    expect((await route(noPkce.pathname + noPkce.search)).headers.get("Location")).toContain("error=");

    const consent = await route(path);
    expect(consent.status).toBe(200);
    const html = await consent.text();
    expect(html).toContain("&#60;script&#62;Client&#60;/script&#62;");
    const handle = html.match(/name="handle" value="([^"]+)"/)![1];
    const cookie = consent.headers.getSetCookie()[0].split(";")[0];
    const approval = (headers = {}) => route("/oauth/authorize", {
      method: "POST",
      body: new URLSearchParams({ handle, decision: "approve" }),
      headers,
    });
    expect((await approval()).status).toBe(400);
    const outbound = await approval({ Cookie: cookie });
    const github = new URL(outbound.headers.get("Location")!);
    expect(github.origin + github.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(github.searchParams.get("client_id")).toBe("test-github-client");
    expect(github.searchParams.get("redirect_uri")).toBe(`${origin}/oauth/github/callback`);
    expect(github.searchParams.get("code_challenge_method")).toBe("S256");
    const upstreamCookie = outbound.headers.getSetCookie().find((value) => value.startsWith("__Host-oauth-upstream-"))!;
    vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
      if (input === "https://github.com/login/oauth/access_token") {
        const form = new URLSearchParams(String(init.body));
        expect(form.get("client_id")).toBe("test-github-client");
        expect(form.get("client_secret")).toBe("test-github-secret");
        expect(await challenge(form.get("code_verifier")!)).toBe(github.searchParams.get("code_challenge"));
        expect(form.get("redirect_uri")).toBe(`${origin}/oauth/github/callback`);
        return Response.json({ access_token: "github-fixture" });
      }
      expect(input).toBe("https://api.github.com/user");
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer github-fixture");
      return Response.json({ id: 177541703 });
    }));
    const callback = `/oauth/github/callback?code=github-code&state=${github.searchParams.get("state")}`;
    expect((await route(callback)).status).toBe(400);
    const headers = { Cookie: upstreamCookie.split(";")[0] };
    const result = await route(callback, { headers });
    const redirect = new URL(result.headers.get("Location")!);
    expect(redirect.searchParams.get("iss")).toBe(origin);
    expect(redirect.searchParams.get("state")).toBe("client-state");
    expect((await route(callback, { headers })).status).toBe(400);
    const code = redirect.searchParams.get("code")!;
    expect(code).toBeTruthy();
    expect((await exchange(client_id, code, verifier, "https://other.test/mcp")).status).toBe(400);
    expect((await exchange(client_id, code, "wrong-verifier")).status).toBe(400);
    const tokens = await exchange(client_id, code);
    expect(tokens.status).toBe(200);
    const access = await tokens.json<{ access_token: string; scope: string }>();
    expect(access.scope).toBe("people:read");
    const stats = await call("get_population_statistics", {}, { Authorization: `Bearer ${access.access_token}` });
    expect(stats.result.structuredContent.data.total).toBeGreaterThanOrEqual(peopleSeed.length);
    expect((await exchange(client_id, code)).status).toBe(400);
    const revocation = await route("/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        client_id, token: access.access_token, token_type_hint: "access_token",
      }),
    });
    expect(revocation.status).toBe(200);
    expect((await rpc("tools/list", {}, { Authorization: `Bearer ${access.access_token}` })).status).toBe(401);
  });

  it("accepts a CIMD loopback callback and denies a GitHub user outside the allowlist", async () => {
    const clientId = "https://client.test/oauth-metadata.json";
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string | Request) => {
      if (String(input) === "https://github.com/login/oauth/access_token") {
        return Response.json({ access_token: "github-fixture" });
      }
      if (String(input) === "https://api.github.com/user") return Response.json({ id: 987654321 });
      expect(String(input)).toBe(clientId);
      return Response.json({
        client_id: clientId,
        client_name: "CIMD client",
        redirect_uris: ["http://127.0.0.1/callback/codex-id"],
        token_endpoint_auth_method: "none",
      });
    }));
    const path = await authorizeUrl(clientId, "people:read", "http://127.0.0.1:43210/callback/codex-id");
    const consent = await route(path);
    expect(consent.status).toBe(200);
    const html = await consent.text();
    expect(html).toContain("Published by <strong>client.test</strong>");
    const outbound = await route("/oauth/authorize", {
      method: "POST",
      body: new URLSearchParams({ handle: html.match(/name="handle" value="([^"]+)"/)![1], decision: "approve" }),
      headers: { Cookie: consent.headers.getSetCookie()[0].split(";")[0] },
    });
    const state = new URL(outbound.headers.get("Location")!).searchParams.get("state");
    const upstreamCookie = outbound.headers.getSetCookie().find((value) => value.startsWith("__Host-oauth-upstream-"))!;
    const result = await route(`/oauth/github/callback?code=github-code&state=${state}`, {
      headers: { Cookie: upstreamCookie.split(";")[0] },
    });
    const redirect = new URL(result.headers.get("Location")!);
    expect(redirect.origin).toBe("http://127.0.0.1:43210");
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.has("code")).toBe(false);
  });

  it("honors an administrator downgrade on existing access tokens and refreshes", async () => {
    const grant = await issueToken(["people:read", "people:write"], "177541703");
    const restricted = { MCP_GITHUB_ADMINS: '{"177541703":"read"}' };
    const body = new URLSearchParams({
      grant_type: "refresh_token", client_id: grant.clientId, refresh_token: grant.refresh_token,
    });
    const refreshed = await route("/oauth/token", { method: "POST", body });
    expect(refreshed.status).toBe(200);
    const tokens = await refreshed.json<{ access_token: string; refresh_token: string }>();
    const auth = { Authorization: `Bearer ${tokens.access_token}` };
    expect((await rpc("tools/list", {}, auth, false, restricted)).status).toBe(200);
    expect((await rpc("tools/call", {
      name: "create_person", arguments: { person: personPayload("Downgraded") },
    }, auth, true, restricted)).status).toBe(403);
    body.set("refresh_token", tokens.refresh_token);
    const denied = await route("/oauth/token", { method: "POST", body }, restricted);
    expect(denied.status).toBe(400);
    expect(await denied.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("negotiates legacy Streamable HTTP and discovers People, Songs, and Drama Trailer tools", async () => {
    const initialize = await rpc("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo,
    }, writer);
    expect(initialize.headers.get("MCP-Session-Id")).toBeNull();
    expect((await responseBody(initialize)).result).toMatchObject({
      protocolVersion: "2025-11-25",
      serverInfo: { name: "chorn-planet-connect" },
      capabilities: { tools: { listChanged: false } },
    });
    const notification = await rpc("notifications/initialized", {}, writer);
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe("");

    const { result } = await responseBody(await rpc("tools/list", {}, writer));
    expect(result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
      "assign_person_to_project", "check_duplicate_drama_trailer", "check_duplicate_person", "check_duplicate_song",
      "create_drama_trailer", "create_person", "create_song", "delete_drama_trailer", "delete_song",
      "get_available_people", "get_connect_capabilities", "get_drama_trailer", "get_drama_trailer_statistics", "get_person", "get_population_statistics",
      "get_song", "get_song_statistics", "list_drama_trailers", "list_people", "list_songs", "restore_drama_trailer",
      "restore_song", "search_drama_trailers", "search_people", "search_songs", "update_drama_trailer", "update_person", "update_song",
      "get_drama_content", "list_drama_contents", "get_bilingual_drama_content", "check_duplicate_drama_content",
      "get_drama_content_statistics", "create_drama_content", "update_drama_content", "delete_drama_content",
      "restore_drama_content",
    ].sort());
    expect(result.nextCursor).toBeUndefined();
    expect(result.tools).toContainEqual(expect.objectContaining({
      name: "update_person",
      annotations: expect.objectContaining({ readOnlyHint: false }),
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["people:read", "people:write"] }] },
    }));
    expect((await app.request(resource, { headers: { ...dot, Accept: "text/event-stream" } }, bindings)).status)
      .toBe(405);
  });

  it("discovers and calls tools without initialization on the current protocol", async () => {
    const discovery = await responseBody(await rpc("server/discover", {}, writer, true));
    expect(discovery.result).toMatchObject({ capabilities: { tools: { listChanged: false } } });
    const list = await responseBody(await rpc("tools/list", {}, writer, true));
    expect(list.result.tools).toHaveLength(37);
    const result = await responseBody(await rpc("tools/call", {
      name: "get_population_statistics", arguments: {},
    }, reader, true));
    expect(result.result.structuredContent.data.total).toBeGreaterThanOrEqual(peopleSeed.length);
    const denied = await rpc("tools/call", {
      name: "create_person", arguments: { person: personPayload("DeniedModern") },
    }, reader, true);
    expect(denied.status).toBe(403);
    expect(denied.headers.get("WWW-Authenticate")).toContain("insufficient_scope");
  });

  it("publishes protected-resource metadata and rejects untrusted requests", async () => {
    const noAuth = await rpc("tools/list", {});
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("WWW-Authenticate")).toContain(`${origin}/.well-known/oauth-protected-resource/mcp`);
    const metadata = await app.request(`${origin}/.well-known/oauth-protected-resource/mcp`, {}, bindings);
    expect(await metadata.json()).toMatchObject({
      resource,
      authorization_servers: [origin],
      scopes_supported: ["people:read", "people:write"],
    });

    expect((await rpc("tools/list", {}, { ...dot, Origin: "https://untrusted.test" })).status).toBe(403);
    expect((await rpc("tools/list", {}, { "X-API-Key": "wrong-key" })).status).toBe(401);
    expect((await rpc("tools/list", {}, { ...dot, ...writer })).status).toBe(401);
    expect((await rpc("tools/list", {}, { Authorization: `Bearer ${env.API_TOKEN}` })).status).toBe(401);
    expect((await rpc("tools/list", {}, { Authorization: "Bearer invalid-token" })).status).toBe(401);
    expect((await rpc("tools/list", {}, writer, false, { MCP_GITHUB_ADMINS: "{}" })).status).toBe(401);
    const writeOnly = await issueToken(["people:write"], "177541703");
    expect((await rpc("tools/list", {}, writeOnly.headers)).status).toBe(403);
    expect((await api("/v1/people", {}, dotKey)).status).toBe(401);
  });

  it("supports browser OAuth discovery without relaxing tool authentication", async () => {
    const browserOrigin = "https://chatgpt.com";
    const headers = { Origin: browserOrigin };
    const overrides = { MCP_ALLOWED_ORIGINS: browserOrigin };
    const protectedResource = await route("/.well-known/oauth-protected-resource/mcp", { headers });
    const noDefaultProtectedResource = await route("/.well-known/oauth-protected-resource", { headers });
    expect(protectedResource.status).toBe(200);
    expect(noDefaultProtectedResource.status).toBe(404);
    const authorizationServerMetadata = await route("/.well-known/oauth-authorization-server", { headers });
    const resourceProbe = await route("/.well-known/oauth-authorization-server/mcp", { headers });
    expect(authorizationServerMetadata.status).toBe(200);
    expect(resourceProbe.status).toBe(200);
    expect(await resourceProbe.json()).toEqual(await authorizationServerMetadata.json());
    const preflight = await route("/mcp", {
      method: "OPTIONS",
      headers: {
        ...headers,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type,mcp-protocol-version",
      },
    }, overrides);
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe(browserOrigin);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
    const discovery = await rpc("tools/list", {}, headers, false, overrides);
    expect(discovery.status).toBe(401);
    expect(discovery.headers.get("WWW-Authenticate")).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="people:read"`,
    );
    expect(discovery.headers.get("Access-Control-Allow-Origin")).toBe(browserOrigin);
    expect(discovery.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");
    const authorized = await rpc("tools/list", {}, { ...headers, ...reader }, false, overrides);
    expect(authorized.headers.get("Access-Control-Allow-Origin")).toBe(browserOrigin);
    const catalog = await responseBody(authorized);
    expect(catalog.result.tools.some((tool: { name: string }) => tool.name === "get_population_statistics")).toBe(true);
    expect((await rpc("tools/list", {}, { ...reader, Origin: "https://untrusted.test" }, false, overrides)).status).toBe(403);
  });

  it("keeps read-only calls separate from writes", async () => {
    const catalog = await responseBody(await rpc("tools/list", {}, dot));
    expect(catalog.result.tools).toHaveLength(22);
    expect(catalog.result.tools.every((tool: { annotations: { readOnlyHint: boolean } }) =>
      tool.annotations.readOnlyHint)).toBe(true);
    const person = personPayload("Denied", { people_id: "denied-person" });
    const peopleId = peopleSeed[0].people_id;
    const current = (await call("get_person", { people_id: peopleId }, reader)).result.structuredContent.data;
    const { id: _id, ...reference } = afterTheRain;
    const drama_trailer_id = "denied-trailer";
    const identity = { drama_trailer_id, language: "th" };
    const cases = [
      ["create_person", { person }],
      ["update_person", { people_id: peopleId, version: current.meta.version, patch: { age: 99 } }],
      ["assign_person_to_project", { people_id: peopleId, version: current.meta.version, project: "drama" }],
      ["create_song", { song: songPayload("denied-song") }],
      ["update_song", { song_id: "denied-song", version: 1, patch: { theme: null } }],
      ["delete_song", { song_id: "denied-song", version: 1 }],
      ["restore_song", { song_id: "denied-song", version: 1 }],
      ["create_drama_trailer", { drama_trailer: { ...reference, drama_trailer_id } }],
      ["update_drama_trailer", { drama_trailer_id, version: 1, patch: { status: "draft" } }],
      ["delete_drama_trailer", { drama_trailer_id, version: 1 }],
      ["restore_drama_trailer", { drama_trailer_id, version: 1 }],
      ["create_drama_content", { drama_content: contentPayload(drama_trailer_id) }],
      ["update_drama_content", { ...identity, etag: '"unused:revision"', patch: { quote: "Denied" } }],
      ["delete_drama_content", { ...identity, etag: '"unused:revision"' }],
      ["restore_drama_content", { ...identity, etag: '"unused:revision"' }],
    ] as const;
    for (const [name, args] of cases) {
      const dotResult = await call(name, args, dot);
      expect(dotResult.error ?? dotResult.result?.isError).toBeTruthy();
      const oauthResult = await call(name, args, reader);
      expect(oauthResult.result.isError).toBe(true);
      expect(oauthResult.result._meta["mcp/www_authenticate"][0]).toContain("people:write");
      const modern = await rpc("tools/call", { name, arguments: args }, reader, true);
      expect(modern.status).toBe(403);
      expect(modern.headers.get("WWW-Authenticate")).toContain("insufficient_scope");
    }
    expect((await changesFor("denied-person")).results).toEqual([]);
    expect((await call("get_person", { people_id: peopleId }, reader)).result.structuredContent.data).toEqual(current);
    expect((await changesFor(peopleId)).results).toEqual([{ operation: "create", version: 1 }]);
  });

  it.each(["2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"])("keeps listed and advertised tool schemas aligned on %s", async (protocol) => {
    const modern = protocol === "2026-07-28";
    const discover = async (params: object, credential: HeadersInit) =>
      (await responseBody(await rpc("tools/call", { name: "get_connect_capabilities", arguments: params },
        credential, modern, {}, protocol))).result.structuredContent;
    for (const credential of [writer, reader, dot]) {
      const { result: { tools, nextCursor } } = await responseBody(await rpc("tools/list", {}, credential, modern, {}, protocol));
      const catalog = await discover({}, credential);
      expect(tools).toHaveLength(credential === dot ? 22 : 37);
      expect(nextCursor).toBeUndefined();
      expect(new Set(tools.map(({ name }: { name: string }) => name)).size).toBe(tools.length);
      expect(catalog.tools.map(({ name }: { name: string }) => name)).toEqual(tools.map(({ name }: { name: string }) => name));
      for (const [index, tool] of catalog.tools.entries()) {
        expect(tool.inputSchema).toEqual(tools[index].inputSchema);
        expect(tool.outputSchema).toEqual(tools[index].outputSchema);
      }
      const drama = await discover({ domain: "drama" }, credential);
      expect(drama).not.toHaveProperty("drama_page_contract");
      expect(drama.tools).toHaveLength(credential === dot ? 10 : 18);
      expect(drama).toMatchObject({
        api_version: "3.0.0", schema_version: "3.0.0",
        drama_content_contract: { languages: ["th", "en"], identity: ["drama_trailer_id", "language"] },
      });
      for (const tool of drama.tools) {
        const advertised = tools.find(({ name }: { name: string }) => name === tool.name);
        expect(tool.inputSchema).toEqual(advertised.inputSchema);
        expect(tool.outputSchema).toBeDefined();
        expect(tool.outputSchema).toEqual(advertised.outputSchema);
        expect(tool.authorized).toBe(tool.access === "read" || credential === writer);
      }
      expect(drama.drama_contract.create).toMatchObject({
        additionalProperties: false,
        required: expect.arrayContaining(["storyboard", "people_id", "lead_character_role", "original_news_source"]),
        properties: {
          lead_character_role: { type: "object", required: ["th", "en"], additionalProperties: false },
        },
      });
      expect(drama.drama_contract.create.properties).not.toHaveProperty("publication");
      expect(drama.drama_contract.create.properties).not.toHaveProperty("tagline_th");
      expect(drama.drama_contract.create.required).not.toContain("parent_id");
      expect(drama.drama_contract.create.properties).toHaveProperty("parent_id");
      expect(drama.drama_contract.create.properties).not.toHaveProperty("ep");
      expect(drama.drama_contract.patch.properties).not.toHaveProperty("parent_id");
      expect(drama.drama_contract.patch.properties).not.toHaveProperty("ep");
      for (const flag of ["is_youtube", "is_tiktok", "is_web"]) {
        expect(drama.drama_contract.create.properties).not.toHaveProperty(flag);
        expect(drama.drama_contract.patch.properties).not.toHaveProperty(flag);
      }
    }
  });

  it("provides callable examples to read-only clients", async () => {
    const { result } = await call("get_connect_capabilities", { domain: "drama" }, dot);
    const examples = result.structuredContent.drama_contract.examples;
    expect(examples).toHaveLength(2);
    for (const example of examples) {
      const response = await call(example.name, example.arguments, dot);
      // The example read is valid even before the reference record exists in local D1.
      expect(response.error).toBeUndefined();
      expect(response.result.structuredContent).toBeDefined();
    }
  });

  const domainCases = [
    {
      name: "people", group: "people", dotCount: 7, other: "get_song",
      read: "get_population_statistics",
      write: { name: "create_person", arguments: { person: personPayload("DeniedDomain") } },
      tools: "search_people get_person list_people check_duplicate_person get_available_people get_population_statistics create_person update_person assign_person_to_project",
    },
    {
      name: "music", group: "songs", dotCount: 6, other: "get_drama_trailer",
      read: "get_song_statistics",
      write: { name: "delete_song", arguments: { song_id: "missing-song", version: 1 } },
      tools: "get_song search_songs list_songs check_duplicate_song get_song_statistics create_song update_song delete_song restore_song",
    },
    {
      name: "drama", group: "drama", dotCount: 11, other: "get_person",
      read: "get_drama_content_statistics",
      write: { name: "delete_drama_content", arguments: { drama_trailer_id: "missing-trailer", language: "en", etag: '"unused:revision"' } },
      tools: "get_drama_trailer list_drama_trailers search_drama_trailers check_duplicate_drama_trailer get_drama_trailer_statistics create_drama_trailer update_drama_trailer delete_drama_trailer restore_drama_trailer get_drama_content get_bilingual_drama_content list_drama_contents check_duplicate_drama_content get_drama_content_statistics create_drama_content update_drama_content delete_drama_content restore_drama_content",
    },
  ] as const;

  it.each(domainCases)("isolates discovery, authorization and invocation for /mcp/$name", async (domain) => {
    const path = `/mcp/${domain.name}`;
    const target = `${origin}${path}`;
    const metadata = `/.well-known/oauth-protected-resource${path}`;
    expect(await (await route(metadata)).json()).toMatchObject({ resource: target, authorization_servers: [origin] });
    expect(await (await route(`/.well-known/oauth-authorization-server${path}`)).json()).toMatchObject({ issuer: origin });
    const send = (method: string, params: object, auth: HeadersInit = {}, modern = false) =>
      rpc(method, params, auth, modern, {}, "2025-11-25", path);
    const anonymous = await send("tools/list", {});
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("WWW-Authenticate")).toContain(`${origin}${metadata}`);
    expect((await send("tools/list", {}, writer)).status).toBe(401);

    const readonly = await issueToken(["people:read"], "1001", target);
    const writable = await issueToken(["people:read", "people:write"], "177541703", target);
    expect((await rpc("tools/list", {}, writable.headers)).status).toBe(401);
    for (const other of domainCases.filter(({ name }) => name !== domain.name)) {
      expect((await rpc("tools/list", {}, writable.headers, false, {}, "2025-11-25", `/mcp/${other.name}`)).status).toBe(401);
    }
    const refresh = await route("/oauth/token", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: writable.clientId,
        refresh_token: writable.refresh_token, resource }),
    });
    expect(refresh.status).toBe(400);
    expect(await refresh.json()).toMatchObject({ error: "invalid_target" });

    const expected = ["get_connect_capabilities", ...domain.tools.split(" ")].sort();
    expect(expected.length).toBeLessThanOrEqual(28);
    for (const modern of [false, true]) {
      for (const auth of [writable.headers, readonly.headers, dot]) {
        const { result: { tools, nextCursor } } = await responseBody(await send("tools/list", {}, auth, modern));
        expect(nextCursor).toBeUndefined();
        const names = tools.map(({ name }: { name: string }) => name);
        expect(new Set(names).size).toBe(names.length);
        if (auth === dot) {
          expect(names).toHaveLength(domain.dotCount);
          expect(expected).toEqual(expect.arrayContaining(names));
          expect(tools.every((tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint)).toBe(true);
        } else {
          expect([...names].sort()).toEqual(expected);
        }
        const params = { name: "get_connect_capabilities", arguments: { domain: domain.group } };
        const { result: { structuredContent: catalog } } = await responseBody(await send("tools/call", params, auth, modern));
        expect(catalog).toMatchObject({
          server: { name: `chorn-planet-${domain.name}`, version: "3.0.0" },
          active_domain: domain.name, max_tool_count: 28, registered_tool_count: tools.length,
        });
        expect(catalog.tools.map(({ name }: { name: string }) => name)).toEqual(names);
        for (const [i, tool] of catalog.tools.entries()) {
          expect(tool.inputSchema).toEqual(tools[i].inputSchema);
          expect(tool.outputSchema).toEqual(tools[i].outputSchema);
          expect(tool.authorized).toBe(tool.access === "read" || auth === writable.headers);
        }
      }
    }

    const read = await responseBody(await send("tools/call", { name: domain.read, arguments: {} }, readonly.headers));
    expect(read.result.isError).toBeFalsy();
    const outside = await responseBody(await send("tools/call", { name: domain.other, arguments: {} }, writable.headers));
    expect(outside.error ?? outside.result?.isError).toBeTruthy();
    const mismatch = await responseBody(await send("tools/call", {
      name: "get_connect_capabilities", arguments: { domain: "connect" },
    }, writable.headers));
    expect(mismatch.result.structuredContent.error.code).toBe("MCP_DOMAIN_MISMATCH");
    const denied = await responseBody(await send("tools/call", domain.write, readonly.headers));
    expect(denied.result.structuredContent.error.code).toBe("INSUFFICIENT_SCOPE");
    expect((await send("tools/call", domain.write, readonly.headers, true)).status).toBe(403);
  });

  it("does not expose unimplemented domain endpoints", async () => {
    expect((await rpc("tools/list", {}, writer, false, {}, "2025-11-25", "/mcp/future-story")).status).toBe(404);
    expect((await route("/.well-known/oauth-protected-resource/mcp/future-story")).status).toBe(404);
  });

  it("validates master-data references and uses the shared R2 service from the Drama endpoint", async () => {
    const path = "/mcp/drama";
    const grant = await issueToken(["people:read", "people:write"], "177541703", `${origin}${path}`);
    const callDrama = async (name: string, args: object) =>
      (await responseBody(await rpc("tools/call", { name, arguments: args }, grant.headers, false, {}, "2025-11-25", path))).result.structuredContent;
    const { id: _id, ...reference } = afterTheRain;
    const drama_trailer_id = "scoped-drama-parent";
    const trailer = {
      ...reference, drama_trailer_id,
      people_id: [peopleSeed.find((person) => person.is_drama)!.people_id],
    };
    const noSong = { song_id: null, music_version: null, selection_reason: null, matching_lyrics: [] };
    expect((await callDrama("create_drama_trailer", {
      drama_trailer: { ...trailer, people_id: ["unknown-person"], soundtrack: noSong },
    })).error.code).toBe("INVALID_DRAMA_CAST");
    expect((await callDrama("create_drama_trailer", { drama_trailer: trailer })).error.code).toBe("INVALID_SONG");
    const created = await callDrama("create_drama_trailer", { drama_trailer: {
      ...trailer, soundtrack: noSong,
    } });
    expect(created.data.drama_trailer.drama_trailer_id).toBe(drama_trailer_id);
    for (const language of ["th", "en"] as const) {
      const drama_content = contentPayload(drama_trailer_id, language);
      expect((await callDrama("create_drama_content", { drama_content })).data.drama_content)
        .toMatchObject({ ...drama_content, soundtrack: null, cast: expect.any(String) });
    }
    const bilingual = await callDrama("get_bilingual_drama_content", { drama_trailer_id });
    expect(bilingual.data).toMatchObject({ complete: true, is_cdn_data: true });
    expect(await (await api(`/v1/drama/contents/${drama_trailer_id}`)).json()).toEqual(bilingual);
  });

  it("shares Drama Trailer data and write checks across REST and MCP", async () => {
    const { id: _id, ...reference } = afterTheRain;
    const drama_trailer_id = "mcp-drama";
    const drama_trailer = {
      ...reference,
      drama_trailer_id,
      people_id: [peopleSeed.find((person) => person.is_drama)!.people_id],
      status: "draft",
      soundtrack: { song_id: null, music_version: null, selection_reason: null, matching_lyrics: [] },
    };
    const args = { drama_trailer_id };
    expect((await call("get_drama_trailer", { ...args, include_deleted: true }, dot)).result.structuredContent.error.code)
      .toBe("NOT_FOUND");
    expect((await call("get_person", { people_id: drama_trailer.people_id[0] }, dot)).result.structuredContent.data)
      .toMatchObject({ person: { is_drama: true }, meta: { deleted_at: null } });
    expect((await call("check_duplicate_drama_trailer", args, dot)).result.structuredContent.data.duplicate).toBe(false);
    const { lead_character_role: _role, ...withoutRole } = drama_trailer;
    const rejected = await call("create_drama_trailer", { drama_trailer: withoutRole });
    expect(rejected.error ?? rejected.result?.isError).toBeTruthy();
    const created = (await call("create_drama_trailer", { drama_trailer })).result.structuredContent;
    expect(created.data).toMatchObject({
      drama_trailer: {
        ...drama_trailer,
        parent_id: drama_trailer.drama_trailer_id,
        ep: 1,
        is_cdn_data: false,
        is_asset_image: false,
        is_asset_video: false,
        data_path: {
          th: `/drama/life-story-2569/${drama_trailer.drama_trailer_id}/th.json`,
          en: `/drama/life-story-2569/${drama_trailer.drama_trailer_id}/en.json`,
          story: `/drama/life-story-2569/${drama_trailer.drama_trailer_id}/story.txt`,
          image: `/drama/life-story-2569/${drama_trailer.drama_trailer_id}/image.json`,
          video: `/drama/life-story-2569/${drama_trailer.drama_trailer_id}/video.json`,
        },
      },
      meta: { version: 1 },
    });
    const path = `/api/drama/trailers/${drama_trailer_id}`;
    expect(await (await api(path)).json()).toEqual(created);
    expect((await call("get_drama_trailer", args, dot)).result.structuredContent).toEqual(created);
    expect((await call("check_duplicate_drama_trailer", args, dot)).result.structuredContent.data)
      .toMatchObject({ duplicate: true, conflict: { code: "DUPLICATE_DRAMA_TRAILER_ID" } });
    expect((await call("list_drama_trailers", { content_id: "life", status: "draft", order: "desc" }, dot)).result.structuredContent.data)
      .toContainEqual(created.data);
    expect((await call("search_drama_trailers", { q: "หลังฝน", sub_category_id: "disaster-and-recovery" }, dot)).result.structuredContent.data)
      .toContainEqual(created.data);
    for (const flag of ["is_youtube", "is_tiktok", "is_web"]) {
      expect(created.data.drama_trailer).not.toHaveProperty(flag);
      const invalidCreate = await call("create_drama_trailer", {
        drama_trailer: { ...drama_trailer, drama_trailer_id: "mcp-retired-flag", [flag]: true },
      });
      const invalidPatch = await call("update_drama_trailer", { ...args, version: 1, patch: { [flag]: true } });
      const invalidList = await call("list_drama_trailers", { [flag]: true }, dot);
      const invalidSearch = await call("search_drama_trailers", { q: "หลังฝน", [flag]: true }, dot);
      for (const result of [invalidCreate, invalidPatch, invalidList, invalidSearch]) {
        expect(result.error ?? result.result?.isError).toBeTruthy();
      }
    }
    const lead_character_role = { th: "เจ้าของร้านอาหารร่วม", en: "Restaurant Co-owner" };
    expect((await call("update_drama_trailer", { ...args, version: created.data.meta.version, patch: { status: "produced", lead_character_role } })).result.structuredContent.data)
      .toMatchObject({ drama_trailer: { status: "produced", lead_character_role }, meta: { version: 2 } });
    expect((await call("get_drama_trailer", args, dot)).result.structuredContent.data)
      .toMatchObject({ drama_trailer: { status: "produced", lead_character_role }, meta: { version: 2 } });
    expect((await call("delete_drama_trailer", { ...args, version: 1 })).result.structuredContent.error)
      .toMatchObject({ code: "VERSION_CONFLICT", details: { current_version: 2 } });
    expect((await call("delete_drama_trailer", { ...args, version: 2 })).result.structuredContent.data.meta.deleted_at).not.toBeNull();
    expect((await call("restore_drama_trailer", { ...args, version: 3 })).result.structuredContent.data.meta)
      .toMatchObject({ version: 4, deleted_at: null });
    for (const patch of [{ parent_id: drama_trailer_id }, { ep: 2 }]) {
      const rejectedPatch = await call("update_drama_trailer", { ...args, version: 4, patch });
      expect(rejectedPatch.error ?? rejectedPatch.result?.isError).toBeTruthy();
    }
    const rejectedEpisode = await call("create_drama_trailer", {
      drama_trailer: { ...drama_trailer, drama_trailer_id: "mcp-drama-ep", ep: 2 },
    });
    expect(rejectedEpisode.error ?? rejectedEpisode.result?.isError).toBeTruthy();
    const child = await call("create_drama_trailer", {
      drama_trailer: { ...drama_trailer, drama_trailer_id: "mcp-drama-child", parent_id: drama_trailer_id },
    });
    expect(child.result.structuredContent.data.drama_trailer).toMatchObject({
      parent_id: drama_trailer_id, ep: 2,
    });
    const secondChild = await call("create_drama_trailer", {
      drama_trailer: { ...drama_trailer, drama_trailer_id: "mcp-drama-child-two", parent_id: drama_trailer_id },
    });
    expect(secondChild.result.structuredContent.data.drama_trailer).toMatchObject({
      parent_id: drama_trailer_id, ep: 3,
    });
    const restStats = await (await api("/api/drama/trailers/statistics")).json();
    expect(restStats).not.toHaveProperty("data.publication");
    expect((await call("get_drama_trailer_statistics", {}, dot)).result.structuredContent).toEqual(restStats);
  });

  it("shares each Drama Contents operation between MCP and REST", async () => {
    const drama_trailer_id = "mcp-content-parent";
    const identity = { drama_trailer_id, language: "th" };
    const path = `/v1/drama/contents/${drama_trailer_id}/th`;
    const drama_content = contentPayload(drama_trailer_id);
    const tool = async (name: string, args: object, auth: HeadersInit = writer) =>
      (await call(name, args, auth)).result.structuredContent;
    expect((await rpc("tools/call", { name: "get_drama_content", arguments: identity })).status).toBe(401);
    expect((await createContentParent(drama_trailer_id)).status).toBe(201);
    expect(await tool("check_duplicate_drama_content", identity, dot)).toMatchObject({ data: { duplicate: false } });
    const invalid = await call("create_drama_content", { drama_content: { ...drama_content, id: null } });
    expect(invalid.error ?? invalid.result?.isError).toBeTruthy();
    const created = await tool("create_drama_content", { drama_content });
    expect(created).toMatchObject({ data: { drama_content, meta: { etag: expect.any(String), write_etag: expect.any(String) } } });
    const { story_text, assets, is_cdn_data, ...record } = created.data;
    expect(story_text).toMatchObject({ status: "generated", missing: [] });
    expect(assets).toMatchObject({ image: { status: "generated" }, video: { status: "generated" } });
    expect(is_cdn_data).toBe(false);
    expect(await (await api(path)).json()).toEqual({ data: record });
    expect(await tool("get_drama_content", identity, reader)).toEqual({ data: record });
    expect(await tool("list_drama_contents", identity, dot)).toMatchObject({ data: [record] });
    expect(await tool("get_bilingual_drama_content", { drama_trailer_id }, reader))
      .toMatchObject({ data: { complete: false, availability: { th: true, en: false } } });
    expect(await tool("get_drama_content_statistics", {}, dot))
      .toEqual(await (await api("/v1/drama/contents/statistics")).json());
    const initial = created.data.meta.write_etag;
    const updated = await tool("update_drama_content", { ...identity, etag: initial, patch: { quote: "แก้ไข 📝" } });
    expect(updated).toMatchObject({ data: { drama_content: { quote: "แก้ไข 📝" } } });
    const current = updated.data.meta.write_etag;
    expect(await tool("delete_drama_content", { ...identity, etag: initial }))
      .toMatchObject({ error: { code: "ETAG_CONFLICT", details: { current_write_etag: current } } });
    const deleted = await tool("delete_drama_content", { ...identity, etag: current });
    expect(deleted).toMatchObject({ data: { meta: { deleted_at: expect.any(String) } } });
    const deletedRead = await (await api(`${path}?include_deleted=true`)).json<{ data: object }>();
    expect(await tool("get_drama_content", { ...identity, include_deleted: true }, dot)).toEqual(deletedRead);
    expect(deleted).toMatchObject(deletedRead);
    expect(await tool("check_duplicate_drama_content", identity, dot)).toMatchObject({ data: { duplicate: true } });
    const restored = await tool("restore_drama_content", { ...identity, etag: deleted.data.meta.write_etag });
    expect(restored).toMatchObject({ data: { meta: { deleted_at: null } } });
    expect(restored).toMatchObject(await (await api(path)).json<{ data: object }>());
  });

  it("creates, queries and versions songs using both MCP and REST", async () => {
    const song = songPayload("mcp-test-song", { song_name: "เสียงแห่งความหวัง" });
    const song_id = song.song_id;
    const duplicate = { song_id, people_id: song.people_id, song_name: song.song_name };
    expect((await call("check_duplicate_song", duplicate, reader)).result.structuredContent.duplicate).toBe(false);
    const created = (await call("create_song", { song })).result.structuredContent.data;
    expect(created).toMatchObject({ song, meta: { id: expect.any(Number), version: 1 } });
    expect(await (await api(`/v1/songs/${song_id}`)).json()).toEqual({ data: created });
    expect((await call("get_song", { song_id }, dot)).result.structuredContent.data).toEqual(created);
    expect((await call("check_duplicate_song", duplicate, dot)).result.structuredContent.duplicate).toBe(true);
    expect((await call("list_songs", { genre: "Thai Pop", min_duration: 60, max_duration: 60 }, dot))
      .result.structuredContent.data).toContainEqual(created);
    expect((await call("search_songs", { q: "ความหวัง" }, dot)).result.structuredContent.data).toContainEqual(created);
    const updated = await call("update_song", { song_id, version: 1, patch: { duration_seconds: 80 } });
    expect(updated.result.structuredContent.data).toMatchObject({ song: { duration_seconds: 80 }, meta: { version: 2 } });
    expect((await call("delete_song", { song_id, version: 1 })).result.structuredContent.error)
      .toMatchObject({ code: "VERSION_CONFLICT", details: { current_version: 2 } });
    expect((await call("delete_song", { song_id, version: 2 })).result.structuredContent.data.meta.deleted_at).not.toBeNull();
    expect((await call("restore_song", { song_id, version: 3 })).result.structuredContent.data.meta)
      .toMatchObject({ version: 4, deleted_at: null });
    const statistics = (await call("get_song_statistics", {}, reader)).result.structuredContent;
    expect(statistics.data).toMatchObject({ active: 1, deleted: 0, version_entries: 3 });
    expect(await (await api("/v1/songs/statistics")).json()).toEqual(statistics);
  });

  it("bounds work before dispatching any tool in a request", async () => {
    const headers = { ...writer, ...negotiation, "Content-Type": "application/json" };
    const request = {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "create_person", arguments: { person: personPayload("Batched", { people_id: "batched-person" }) } },
    };
    const batch = await app.request(resource, { method: "POST", headers, body: JSON.stringify([request]) }, bindings);
    expect(batch.status).toBe(400);
    expect((await changesFor("batched-person")).results).toEqual([]);
    const large = await app.request(resource, { method: "POST", headers, body: " ".repeat(512 * 1024 + 1) }, bindings);
    expect(large.status).toBe(413);
  });

  it("shares validated writes, duplicate checks, versions, and change history with REST", async () => {
    const peopleId = "mcp-new-person";
    const person = personPayload("McpNew", { people_id: peopleId, role: "singer" });
    const duplicateArgs = {
      people_id: peopleId,
      th_info: { nickname: person.th_info.nickname, firstname: person.th_info.firstname },
      en_info: { nickname: person.en_info.nickname, firstname: person.en_info.firstname },
    };
    expect((await call("check_duplicate_person", duplicateArgs, reader)).result.structuredContent.duplicate)
      .toBe(false);
    const invalid = await call("create_person", { person: { ...person, en_info: { ...person.en_info, gender: "Male" } } });
    expect(invalid.error ?? invalid.result?.isError).toBeTruthy();
    expect((await changesFor(peopleId)).results).toEqual([]);

    const clientNumber = await call("create_person", { person: { ...person, id: 9999 } });
    expect(clientNumber.error ?? clientNumber.result?.isError).toBeTruthy();
    const invalidRole = await call("create_person", { person: { ...person, role: "Singer" } });
    expect(invalidRole.error ?? invalidRole.result?.isError).toBeTruthy();
    const created = await call("create_person", { person });
    expect(created.result.structuredContent.data.person).toEqual({
      ...person, id: expect.any(Number), gendercide: expect.stringMatching(/^w\d{4,}$/),
      image: { count: 0, srcs: [] },
    });
    expect(created.result.structuredContent.data.meta.version).toBe(1);
    const singers = await call("list_people", { role: "singer" }, reader);
    expect(singers.result.structuredContent.data.map((record: { person: { people_id: string } }) =>
      record.person.people_id)).toContain(peopleId);
    expect((await call("check_duplicate_person", duplicateArgs)).result.structuredContent.conflict.code)
      .toBe("DUPLICATE_NAME");

    const original = (await call("get_person", { people_id: peopleId }, reader)).result.structuredContent.data;
    const restUpdated = await api(`/v1/people/${peopleId}`, {
      method: "PATCH", headers: { "If-Match": `"${original.meta.version}"` }, body: JSON.stringify({ age: 30 }),
    });
    expect(restUpdated.status).toBe(200);
    const read = await call("get_person", { people_id: peopleId }, dot);
    expect(read.result.structuredContent.data).toMatchObject({ person: { age: 30 }, meta: { version: 2 } });
    const version = read.result.structuredContent.data.meta.version;
    const invalidPatch = await call("update_person", {
      people_id: peopleId, version, patch: { en_info: { gender: "Male" } },
    });
    expect(invalidPatch.result.structuredContent.error.code).toBe("VALIDATION_ERROR");
    const updated = await call("update_person", { people_id: peopleId, version, patch: { role: "musician" } });
    expect(updated.result.structuredContent.data.meta.version).toBe(3);
    expect(updated.result.structuredContent.data.person.role).toBe("musician");
    const stats = await call("get_population_statistics", {}, reader);
    expect(stats.result.structuredContent.data.by_role).toContainEqual({ role: "musician", count: 1 });

    const current = (await call("get_person", { people_id: peopleId }, reader)).result.structuredContent.data;
    const assignment = { people_id: peopleId, version: current.meta.version, project: "drama" };
    const [first, second] = await Promise.all([
      call("assign_person_to_project", assignment),
      call("assign_person_to_project", assignment),
    ]);
    const [won, lost] = [first.result, second.result].sort((a, b) => Number(a.isError) - Number(b.isError));
    expect(won.structuredContent.data.person).toEqual({ ...current.person, is_drama: true });
    expect(won.structuredContent.data.meta.version).toBe(current.meta.version + 1);
    expect(lost.structuredContent.error).toMatchObject({ code: "VERSION_CONFLICT", details: { current_version: 4 } });
    const restRead = await api(`/v1/people/${peopleId}`);
    expect(await restRead.json()).toEqual(won.structuredContent);
    const search = await call("search_people", { q: "TestMcpNew", lang: "en" }, dot);
    expect(search.result.structuredContent.data).toEqual([won.structuredContent.data]);
    const list = await call("list_people", { role: "musician", is_drama: true, limit: 1 }, dot);
    expect(list.result.structuredContent.data).toEqual([won.structuredContent.data]);
    const limit = 5;
    const available = await call("get_available_people", { project: "drama", limit }, dot);
    expect(available.result.structuredContent.data).toHaveLength(limit);
    expect(available.result.structuredContent.data.every(
      (entry: { person: { is_drama: boolean } }) => !entry.person.is_drama,
    )).toBe(true);
    expect((await changesFor(peopleId)).results).toEqual([
      { operation: "create", version: 1 }, { operation: "update", version: 2 },
      { operation: "update", version: 3 }, { operation: "update", version: 4 },
    ]);
  });

  it.each([
    { key: "exact", field: "en_info", stored: "Alice", candidate: "Alice" },
    { key: "ascii-case", field: "en_info", stored: "Alice", candidate: "ALICE" },
    { key: "accented-exact", field: "en_info", stored: "Élodie", candidate: "Élodie" },
    { key: "accented-case", field: "en_info", stored: "Élodie", candidate: "élodie" },
    { key: "canonical-form", field: "en_info", stored: "Élodie", candidate: "E\u0301lodie" },
    { key: "thai-whitespace", field: "th_info", stored: "แสง  ดาว", candidate: " \u00a0แสง\tดาว " },
  ] as const)("detects $key full-name duplicates on MCP create and update", async ({ key, field, stored, candidate }) => {
    const originalId = `original-${key}`;
    const otherId = `duplicate-${key}`;
    const original = personPayload(`Original-${key}`, { people_id: originalId });
    const other = personPayload(`Other-${key}`, { people_id: otherId });
    original[field].nickname = stored;
    const created = await call("create_person", { person: original });
    expect(created.result.structuredContent.data.person.people_id).toBe(originalId);
    expect(created.result.structuredContent.data.person[field].nickname).toBe(stored);
    const duplicate = {
      ...other, [field]: { ...original[field], nickname: candidate },
    };
    const conflict = { code: "DUPLICATE_NAME", details: { field, people_id: originalId } };
    const checked = await call("check_duplicate_person", {
      people_id: otherId,
      th_info: { nickname: duplicate.th_info.nickname, firstname: duplicate.th_info.firstname },
      en_info: { nickname: duplicate.en_info.nickname, firstname: duplicate.en_info.firstname },
    }, reader);
    expect(checked.result.structuredContent).toMatchObject({ duplicate: true, conflict });
    const rejected = await call("create_person", { person: duplicate });
    expect(rejected.result.structuredContent.error).toMatchObject(conflict);
    expect((await changesFor(otherId)).results).toEqual([]);

    await call("create_person", { person: other });
    const current = (await call("get_person", { people_id: otherId }, reader)).result.structuredContent.data;
    const update = await call("update_person", {
      people_id: otherId, version: current.meta.version, patch: { [field]: duplicate[field] },
    });
    expect(update.result.structuredContent.error).toMatchObject(conflict);
    expect((await changesFor(otherId)).results).toEqual([{ operation: "create", version: current.meta.version }]);
  });

  it("allows only one normalized duplicate when REST and MCP create concurrently", async () => {
    const restId = "cross-api-rest";
    const mcpId = "cross-api-mcp";
    const rest = personPayload("CrossApiRest", { people_id: restId });
    const mcp = personPayload("CrossApiMcp", { people_id: mcpId });
    rest.en_info.nickname = "Élodie";
    rest.en_info.firstname = "Race  Example";
    mcp.en_info.nickname = "e\u0301lodie";
    mcp.en_info.firstname = "race\u00a0example";
    const [restResponse, mcpResponse] = await Promise.all([
      api("/v1/people", { method: "POST", body: JSON.stringify(rest) }),
      call("create_person", { person: mcp }),
    ]);
    const restResult = await restResponse.json<{ error?: { code: string } }>();
    const mcpResult = mcpResponse.result.structuredContent;
    const restWon = restResponse.status === 201;
    expect(restResponse.status).toBe(restWon ? 201 : 409);
    expect(mcpResponse.result.isError).toBe(restWon);
    expect(restWon ? mcpResult : restResult).toMatchObject({ error: { code: "DUPLICATE_NAME" } });
    expect((await changesFor(restWon ? restId : mcpId)).results)
      .toEqual([{ operation: "create", version: 1 }]);
    expect((await changesFor(restWon ? mcpId : restId)).results).toEqual([]);
  });

  it("commits exactly one of two concurrent updates from the same fetched version", async () => {
    const peopleId = "mcp-racing-updates";
    await call("create_person", { person: personPayload("RacingUpdates", { people_id: peopleId }) });
    const current = (await call("get_person", { people_id: peopleId }, reader)).result.structuredContent.data;
    const attempts = await Promise.all([31, 32].map((age) => call("update_person", {
      people_id: peopleId, version: current.meta.version, patch: { age },
    })));
    const [won, lost] = attempts.map(({ result }) => result).sort((a, b) => Number(a.isError) - Number(b.isError));
    const nextVersion = current.meta.version + 1;
    const saved = (await call("get_person", { people_id: peopleId }, reader)).result.structuredContent.data;
    expect(saved).toEqual(won.structuredContent.data);
    expect(saved.meta.version).toBe(nextVersion);
    expect(lost.structuredContent.error).toMatchObject({
      code: "VERSION_CONFLICT", details: { current_version: nextVersion },
    });
    const log = await env.DB.prepare(
      "SELECT version, snapshot, previous_snapshot, changed_fields FROM change_log WHERE people_id = ? AND operation = 'update'",
    ).bind(peopleId).all<{ version: number; snapshot: string; previous_snapshot: string; changed_fields: string }>();
    expect(log.results).toHaveLength(1);
    const [change] = log.results;
    expect(change.version).toBe(nextVersion);
    expect(JSON.parse(change.snapshot)).toEqual(saved.person);
    expect(JSON.parse(change.previous_snapshot)).toEqual(current.person);
    expect(JSON.parse(change.changed_fields)).toEqual(["age"]);
  });

  it("rolls back MCP writes when the change-log insert fails", async () => {
    const peopleId = "mcp-rollback-existing";
    const newId = "mcp-rollback-new";
    await call("create_person", { person: personPayload("RollbackExisting", { people_id: peopleId }) });
    const current = (await call("get_person", { people_id: peopleId }, reader)).result.structuredContent.data;
    await env.DB.prepare(`
      CREATE TRIGGER fail_mcp_test_change BEFORE INSERT ON change_log
      WHEN NEW.people_id IN ('mcp-rollback-existing', 'mcp-rollback-new')
      BEGIN SELECT RAISE(ABORT, 'simulated change-log failure'); END
    `).run();
    try {
      const version = current.meta.version;
      const attempts = [
        ["create_person", { person: personPayload("RollbackNew", { people_id: newId }) }],
        ["update_person", { people_id: peopleId, version, patch: { age: 35 } }],
        ["assign_person_to_project", { people_id: peopleId, version, project: "drama" }],
      ] as const;
      for (const [tool, args] of attempts) {
        const result = await call(tool, args);
        expect(result.result.structuredContent.error.code).toBe("INTERNAL_ERROR");
      }
      const missing = await call("get_person", { people_id: newId }, reader);
      expect(missing.result.structuredContent.error.code).toBe("NOT_FOUND");
      expect((await call("get_person", { people_id: peopleId }, reader)).result.structuredContent.data).toEqual(current);
      expect((await changesFor(newId)).results).toEqual([]);
      expect((await changesFor(peopleId)).results).toEqual([{ operation: "create", version: current.meta.version }]);
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_mcp_test_change").run();
    }
  });

  it("preserves unique population numbers and gendercide values under concurrent creates", async () => {
    const generated = await Promise.all(["GeneratedA", "GeneratedB"].map((suffix) =>
      call("create_person", { person: personPayload(suffix) })));
    const people = generated.map(({ result }) => result.structuredContent.data.person);
    expect(new Set(people.map(({ id }) => id)).size).toBe(2);
    expect(new Set(people.map(({ gendercide }) => gendercide)).size).toBe(2);
    for (const person of people) {
      expect(Number.isSafeInteger(person.id) && person.id > 0).toBe(true);
      expect(person.gendercide).toMatch(/^w\d{4,}$/);
      expect((await changesFor(person.people_id)).results).toEqual([{ operation: "create", version: 1 }]);
    }
    const a = personPayload("RaceA", { people_id: "race-a", gendercide: "w0998" });
    const b = personPayload("RaceB", { people_id: "race-b", gendercide: "w0998" });
    const pair = await Promise.all([call("create_person", { person: a }), call("create_person", { person: b })]);
    const [won, lost] = pair.map(({ result }) => result).sort((a, b) => Number(a.isError) - Number(b.isError));
    expect(lost.structuredContent.error.code).toBe("DUPLICATE_GENDERCIDE");
    const winnerId = won.structuredContent.data.person.people_id;
    const idConflict = await call("create_person", { person: { ...personPayload("RaceC"), people_id: winnerId } });
    expect(idConflict.result.structuredContent.error.code).toBe("DUPLICATE_PEOPLE_ID");
    expect((await changesFor(winnerId)).results).toEqual([{ operation: "create", version: 1 }]);
  });
});

describe("Wondergate Drama Trailers", () => {
  const path = "/wondergate/drama-trailers";
  const target = `${origin}${path}`;
  const send = (method: string, params: object, auth: HeadersInit) =>
    rpc(method, params, auth, false, {}, "2025-11-25", path);

  it("advertises only Trailer tools, with a resource-bound OAuth catalog", async () => {
    const metadata = await route(`/.well-known/oauth-protected-resource${path}`);
    expect(await metadata.json()).toMatchObject({ resource: target, authorization_servers: [origin] });
    expect((await route(`${path}/`)).status).toBe(404);

    const grant = await issueToken(["people:read", "people:write"], "177541703", target);
    const reads = [
      "get_drama_trailer", "list_drama_trailers", "search_drama_trailers",
      "check_duplicate_drama_trailer", "get_drama_trailer_statistics",
    ];
    const writes = ["create_drama_trailer", "update_drama_trailer", "delete_drama_trailer", "restore_drama_trailer"];
    for (const auth of [grant.headers, dot]) {
      const expected = [...reads, ...(auth === dot ? [] : writes), "get_connect_capabilities"];
      const listed = (await responseBody(await send("tools/list", {}, auth))).result;
      expect(listed.nextCursor).toBeUndefined();
      expect(listed.tools.map(({ name }: { name: string }) => name)).toEqual(expected);
      const capabilities = await responseBody(await send("tools/call", {
        name: "get_connect_capabilities", arguments: { domain: "drama" },
      }, auth));
      const catalog = capabilities.result.structuredContent;
      expect(catalog).toMatchObject({
        server: { name: "chorn-planet-wondergate-drama-trailers", version: "3.0.0" },
        active_domain: "drama", active_subdomain: "trailers", canonical_resource: target,
        max_tool_count: 28, registered_tool_count: expected.length,
      });
      expect(catalog.tools.map(({ name }: { name: string }) => name)).toEqual(expected);
      expect(catalog).toHaveProperty("drama_contract");
      expect(catalog.drama_contract.schedule_planning).toContain("inclusive bounds");
      expect(catalog.drama_contract.create.properties).toHaveProperty("publish_plan_date");
      expect(catalog.drama_contract.patch.properties).toHaveProperty("publish_plan_date");
      for (const name of ["list_drama_trailers", "search_drama_trailers"]) {
        const tool = listed.tools.find((entry: { name: string }) => entry.name === name);
        expect(tool.inputSchema.properties).toHaveProperty("publish_plan_date_from");
        expect(tool.inputSchema.properties).toHaveProperty("publish_plan_date_to");
        expect(tool.inputSchema.properties.sort.enum).toContain("publish_plan_date");
      }
      expect(catalog).not.toHaveProperty("drama_content_contract");
      expect(catalog).not.toHaveProperty("drama_page_contract");
    }
    expect((await send("tools/list", {}, writer)).status).toBe(401);
    expect((await rpc("tools/list", {}, grant.headers, false, {}, "2025-11-25", "/wondergate/people")).status).toBe(401);
    expect((await rpc("tools/list", {}, grant.headers, false, {}, "2025-11-25", "/mcp/drama")).status).toBe(401);

    const drama_trailer_id = "wondergate-trailer-read";
    await createContentParent(drama_trailer_id);
    const result = await responseBody(await send("tools/call", {
      name: "get_drama_trailer", arguments: { drama_trailer_id },
    }, grant.headers));
    expect(result.result.structuredContent).toEqual(await (await api(`/v1/drama/trailers/${drama_trailer_id}`)).json());
    expect(result.result.structuredContent.data.drama_trailer).toMatchObject({
      content_id: "life", sub_category_id: "disaster-and-recovery", category: "Life",
      sub_category: "Disaster & Recovery", publish_plan_date: null, is_published: false,
    });
    const listed = await responseBody(await send("tools/call", {
      name: "list_drama_trailers",
      arguments: { content_id: "life", sub_category_id: "disaster-and-recovery", sort: "id", order: "desc", limit: 1 },
    }, dot));
    expect(listed.result.structuredContent.data).toContainEqual(result.result.structuredContent.data);
    const updated = await responseBody(await send("tools/call", {
      name: "update_drama_trailer", arguments: { drama_trailer_id, version: 1, patch: {
        publish_plan_date: "2026-12-19",
      } },
    }, grant.headers));
    expect(updated.result.structuredContent).toMatchObject({
      data: { drama_trailer: { is_published: false, publish_plan_date: "2026-12-19" }, meta: { version: 2 } },
    });
    const planned = await responseBody(await send("tools/call", {
      name: "list_drama_trailers", arguments: {
        publish_plan_date_from: "2026-12-19", publish_plan_date_to: "2026-12-20", sort: "publish_plan_date",
      },
    }, dot));
    expect(planned.result.structuredContent).toEqual(await (await api(
      "/v1/drama/trailers?publish_plan_date_from=2026-12-19&publish_plan_date_to=2026-12-20&sort=publish_plan_date&limit=5",
    )).json());
    expect(planned.result.structuredContent.data).toContainEqual(updated.result.structuredContent.data);
    const stats = await responseBody(await send("tools/call", {
      name: "get_drama_trailer_statistics", arguments: {},
    }, dot));
    expect(stats.result.structuredContent.data.by_sub_category).toContainEqual({
      content_id: "life", sub_category_id: "disaster-and-recovery", sub_category: "Disaster & Recovery", count: expect.any(Number),
    });
  });
});

describe("Wondergate Drama Contents", () => {
  const path = "/wondergate/drama-contents";
  const target = `${origin}${path}`;
  const send = (method: string, params: object, auth: HeadersInit, modern = false) =>
    rpc(method, params, auth, modern, {}, "2025-11-25", path);

  it("discovers only the Contents catalog and reads both persisted languages", async () => {
    const grant = await issueToken(["people:read", "people:write"], "177541703", target);
    const names = [
      "get_drama_content", "get_bilingual_drama_content", "list_drama_contents",
      "check_duplicate_drama_content", "get_drama_content_statistics",
      "create_drama_content", "update_drama_content", "delete_drama_content", "restore_drama_content",
      "get_connect_capabilities",
    ];
    const listed = (await responseBody(await send("tools/list", {}, grant.headers))).result;
    expect(listed.nextCursor).toBeUndefined();
    expect(listed.tools.map(({ name }: { name: string }) => name)).toEqual(names);
    const modernListed = (await responseBody(await send("tools/list", {}, grant.headers, true))).result;
    const singleLanguageTools = new Set([
      "get_drama_content", "create_drama_content", "update_drama_content", "delete_drama_content", "restore_drama_content",
    ]);
    const nullableString = { anyOf: [{ type: "string" }, { type: "null" }] };
    for (const catalog of [listed, modernListed]) {
      const create = catalog.tools.find(({ name }: { name: string }) => name === "create_drama_content");
      const bilingual = catalog.tools.find(({ name }: { name: string }) => name === "get_bilingual_drama_content");
      const createTemplate = create.inputSchema.properties.drama_content.properties.music_template;
      expect(createTemplate).toMatchObject({ type: "string", maxLength: 2000 });
      expect(createTemplate).not.toHaveProperty("pattern");
      expect(JSON.stringify(bilingual.outputSchema)).toContain('"music_template"');
      expect(JSON.stringify(catalog.tools)).not.toMatch(/\(\?(?:[=!]|<[=!])/);
      for (const tool of catalog.tools) {
        expect(/"type":\[/.test(JSON.stringify(tool)), tool.name).toBe(false);
        const singleLanguage = singleLanguageTools.has(tool.name);
        if (!singleLanguage && tool.name !== "get_bilingual_drama_content") continue;
        const data = tool.outputSchema.properties.data.properties;
        for (const asset of ["image", "video"]) {
          expect(data.assets.properties[asset].properties.etag).toMatchObject(nullableString);
          expect(data.assets.properties[asset].required).toContain("etag");
        }
        if (singleLanguage) {
          expect(data.story_text.properties).toMatchObject({ object_key: nullableString, etag: nullableString });
          expect(data.story_text.required).toEqual(expect.arrayContaining(["object_key", "etag"]));
        }
      }
    }
    const capabilities = (await responseBody(await send("tools/call", {
      name: "get_connect_capabilities", arguments: {},
    }, grant.headers))).result.structuredContent;
    expect(capabilities).toMatchObject({
      server: { name: "chorn-planet-wondergate-drama-contents" },
      canonical_resource: target, active_subdomain: "contents", registered_tool_count: 10,
      drama_content_contract: { language_fallback: false },
    });
    expect(capabilities).not.toHaveProperty("drama_contract");
    expect(capabilities).not.toHaveProperty("drama_page_contract");
    for (const tool of listed.tools) {
      const advertised = capabilities.tools.find(({ name }: { name: string }) => name === tool.name);
      expect(advertised?.outputSchema).toEqual(tool.outputSchema);
    }
    const readonly = (await responseBody(await send("tools/list", {}, dot))).result;
    expect(readonly.tools.map(({ name }: { name: string }) => name)).toEqual([...names.slice(0, 5), names[9]]);
    expect((await rpc("tools/list", {}, grant.headers, false, {}, "2025-11-25", "/wondergate/drama-trailers")).status).toBe(401);

    const drama_trailer_id = "wondergate-content-parent";
    await createContentParent(drama_trailer_id);
    const invalid = contentPayload(drama_trailer_id, "th");
    const rejected = await responseBody(await send("tools/call", {
      name: "create_drama_content",
      arguments: { drama_content: { ...invalid, music_template: `${invalid.music_template}\n` } },
    }, grant.headers));
    expect(rejected.error ?? rejected.result?.isError).toBeTruthy();
    for (const language of ["th", "en"] as const) {
      const response = await responseBody(await send("tools/call", {
        name: "create_drama_content", arguments: { drama_content: contentPayload(drama_trailer_id, language) },
      }, grant.headers));
      expect(response.result.isError).toBe(false);
    }
    const bilingual = (await responseBody(await send("tools/call", {
      name: "get_bilingual_drama_content", arguments: { drama_trailer_id },
    }, grant.headers))).result.structuredContent;
    expect(bilingual.data.complete).toBe(true);
    expect(bilingual).toEqual(await (await api(`/v1/drama/contents/${drama_trailer_id}`)).json());
  });
});

describe("Integrated Wondergate Drama", () => {
  const path = "/wondergate/drama";
  const target = `${origin}${path}`;
  const reads = [
    "get_person", "get_song",
    "get_drama_trailer", "list_drama_trailers", "search_drama_trailers",
    "check_duplicate_drama_trailer", "get_drama_trailer_statistics",
    "get_drama_content", "get_bilingual_drama_content", "list_drama_contents",
    "check_duplicate_drama_content", "get_drama_content_statistics",
    "list_drama_pages", "get_drama_page", "get_drama_page_document", "get_connect_capabilities",
  ];
  const writes = [
    "create_drama_trailer", "update_drama_trailer", "delete_drama_trailer", "restore_drama_trailer",
    "create_drama_content", "update_drama_content", "delete_drama_content", "restore_drama_content",
  ];

  it("discovers the resource-bound catalog and advertises portable schemas to each credential", async () => {
    const metadataPath = `/.well-known/oauth-protected-resource${path}`;
    expect(await (await route(metadataPath)).json()).toMatchObject({ resource: target, authorization_servers: [origin] });
    const anonymous = await rpc("tools/list", {}, {}, false, {}, "2025-11-25", path);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("WWW-Authenticate")).toContain(`${origin}${metadataPath}`);
    const writable = await issueToken(["people:read", "people:write"], "177541703", target);
    const readonly = await issueToken(["people:read"], "1001", target);
    const standalone = await issueToken(["people:read"], "1001", `${origin}/wondergate/drama-contents`);
    for (const [credential, endpoint] of [
      [writer, path], [standalone.headers, path], [writable.headers, "/wondergate/drama-contents"],
      [writable.headers, "/wondergate/drama-trailers"], [writable.headers, "/mcp/drama"],
    ] as const) {
      expect((await rpc("tools/list", {}, credential, false, {}, "2025-11-25", endpoint)).status).toBe(401);
    }
    const legacyCapabilities = await responseBody(await rpc("tools/call", {
      name: "get_connect_capabilities", arguments: {},
    }, dot, false, {}, "2025-11-25", "/mcp/drama"));
    expect(legacyCapabilities.result.structuredContent.registered_tool_count).toBe(11);
    expect(legacyCapabilities.result.structuredContent).not.toHaveProperty("drama_page_contract");
    const initialized = await responseBody(await rpc("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo,
    }, readonly.headers, false, {}, "2025-11-25", path));
    expect(initialized.result.serverInfo).toMatchObject({ name: "chorn-planet-wondergate-drama", version: "3.0.0" });

    for (const credential of [writable.headers, readonly.headers, dot]) {
      const expected = credential === dot ? reads : [...reads, ...writes];
      for (const modern of [false, true]) {
        const send = async (method: string, params: object) =>
          responseBody(await rpc(method, params, credential, modern, {}, "2025-11-25", path));
        const { result: listed } = await send("tools/list", {});
        expect(listed.nextCursor).toBeUndefined();
        expect(listed.tools.map(({ name }: { name: string }) => name).sort()).toEqual([...expected].sort());
        const capabilities = async (args: object) => (await send("tools/call", {
          name: "get_connect_capabilities", arguments: args,
        })).result;
        const { structuredContent: catalog } = await capabilities({});
        expect((await capabilities({ domain: "drama" })).structuredContent).toEqual(catalog);
        expect((await capabilities({ domain: "songs" })).structuredContent.error.code).toBe("MCP_DOMAIN_MISMATCH");
        expect(catalog).toMatchObject({
          server: { name: "chorn-planet-wondergate-drama", version: "3.0.0" },
          active_domain: "drama", active_subdomain: null, canonical_resource: target,
          max_tool_count: 28, registered_tool_count: expected.length,
          drama_contract: expect.any(Object), drama_content_contract: expect.any(Object),
          drama_page_contract: { languages: ["th", "en"], language_fallback: false },
        });
        expect(catalog.tools.map(({ name }: { name: string }) => name))
          .toEqual(listed.tools.map(({ name }: { name: string }) => name));
        for (const [index, tool] of listed.tools.entries()) {
          const { name, inputSchema, outputSchema } = tool;
          const access = writes.includes(name) ? "write" : "read";
          expect(catalog.tools[index]).toMatchObject({
            name, inputSchema, access, authorized: access === "read" || credential === writable.headers,
          });
          expect(catalog.tools[index].outputSchema).toEqual(outputSchema);
          expect(JSON.stringify({ inputSchema, outputSchema }), name).not.toMatch(/\(\?(?:[=!]|<[=!])|"type":\[/);
        }
      }
    }
    const denied = await rpc("tools/call", {
      name: "delete_drama_trailer", arguments: { drama_trailer_id: "unused-trailer", version: 1 },
    }, readonly.headers, true, {}, "2025-11-25", path);
    expect(denied.status).toBe(403);
  });

  it("reads pages, trailers, both content languages, cast, and soundtrack from the same connector", async () => {
    const readResult = async (name: string, args: object) => (await responseBody(await rpc("tools/call", {
      name, arguments: args,
    }, dot, false, {}, "2025-11-25", path))).result;
    const read = async (name: string, args: object) => {
      const result = await readResult(name, args);
      expect(result.isError, JSON.stringify(result.structuredContent)).toBe(false);
      return result.structuredContent;
    };
    const drama_id = "life-story-2569";
    const pagePath = `/v1/drama/${drama_id}`;
    expect((await api("/v1/drama", jsonBody({ drama_id }))).status).toBe(201);
    expect((await api(`${pagePath}/en`, jsonBody({ ...dramaPageEn, drama_id }))).status).toBe(201);
    const page = await read("get_drama_page", { drama_id });
    expect(page).toEqual(await (await api(pagePath)).json());
    expect(await read("list_drama_pages", { is_cdn: false, limit: 1 }))
      .toMatchObject({ data: [page.data], pagination: { page: 1, limit: 1 } });
    expect(await read("get_drama_page_document", { drama_id, language: "en" }))
      .toEqual(await (await api(`${pagePath}/en`)).json());
    expect((await readResult("get_drama_page_document", { drama_id, language: "th" })).structuredContent.error.code)
      .toBe("NOT_FOUND");

    const invalid = await responseBody(await rpc("tools/call", {
      name: "get_drama_page", arguments: { drama_id: `${drama_id}\n` },
    }, dot, false, {}, "2025-11-25", path));
    expect(invalid.result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Expected a lowercase kebab-case ID") }],
    });
    expect((await api(pagePath, { method: "DELETE", headers: { "If-Match": '"1"' } })).status).toBe(200);
    expect((await readResult("get_drama_page", { drama_id })).structuredContent.error.code).toBe("NOT_FOUND");
    expect((await read("list_drama_pages", {})).data).toEqual([]);
    expect((await read("list_drama_pages", { include_deleted: true })).data).toHaveLength(1);
    expect(await read("get_drama_page_document", { drama_id, language: "en", include_deleted: true }))
      .toEqual(await (await api(`${pagePath}/en?include_deleted=true`)).json());

    const drama_trailer_id = "wondergate-integrated-parent";
    const song = songPayload("wondergate-integrated-song", { song_name: "Wondergate Integrated Song" });
    expect((await api("/v1/songs", jsonBody(song))).status).toBe(201);
    const { id: _id, ...reference } = afterTheRain;
    const people_id = peopleSeed.filter((person) => person.is_drama).slice(0, 2).map((person) => person.people_id);
    const trailer = { ...reference, drama_trailer_id, people_id, soundtrack: { ...reference.soundtrack, song_id: song.song_id } };
    expect((await api("/v1/drama/trailers", jsonBody(trailer))).status).toBe(201);
    const artist = peopleSeed.find((person) => person.people_id === song.people_id)!;
    for (const language of ["th", "en"] as const) {
      const content = contentPayload(drama_trailer_id, language, song.song_name);
      expect((await api("/v1/drama/contents", jsonBody({
        ...content,
        music_template: `🎬 ${trailer.title_th}\n${trailer.title_en}\n\n🎵 ${song.song_name} — ${artist.en_info.nickname}`,
        tags: [...content.tags, `#${artist.en_info.nickname.replace(/\s/g, "")}`],
      }))).status).toBe(201);
    }
    const record = (await read("get_drama_trailer", { drama_trailer_id })).data.drama_trailer;
    expect(record.people_id).toEqual(people_id);
    expect((await read("get_person", { people_id: record.people_id[0] })).data.person.is_drama).toBe(true);
    expect((await read("get_song", { song_id: record.soundtrack.song_id })).data.song.song_id).toBe(song.song_id);
    const bilingual = await read("get_bilingual_drama_content", { drama_trailer_id });
    expect(bilingual.data.complete).toBe(true);
    expect(bilingual).toEqual(await (await api(`/v1/drama/contents/${drama_trailer_id}`)).json());
  });
});

describe("Wondergate Content", () => {
  const path = "/wondergate/content";
  const target = `${origin}${path}`;

  it("isolates the catalog and reads and writes through the shared Content service", async () => {
    const grant = await issueToken(["people:read", "people:write"], "177541703", target);
    const readGrant = await issueToken(["people:read"], "1001", target);
    const request = (method: string, params: object, auth: HeadersInit = grant.headers, modern = false) =>
      rpc(method, params, auth, modern, {}, "2025-11-25", path);
    const send = async (method: string, params: object, auth?: HeadersInit, modern?: boolean) =>
      (await responseBody(await request(method, params, auth, modern))).result;
    const invoke = (name: string, args: object, auth?: HeadersInit) =>
      send("tools/call", { name, arguments: args }, auth);

    expect((await request("tools/list", {}, {})).status).toBe(401);
    expect((await request("tools/list", {}, writer)).status).toBe(401);
    expect((await rpc("tools/list", {}, grant.headers)).status).toBe(401);
    expect((await route("/mcp/content")).status).toBe(404);
    expect(await (await route(`/.well-known/oauth-protected-resource${path}`)).json()).toMatchObject({ resource: target });

    const initialized = await send("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo });
    expect(initialized.serverInfo.name).toBe("chorn-planet-wondergate-content");
    const { tools } = await send("tools/list", {}, grant.headers, true);
    expect(tools).toHaveLength(19);
    const readonly = await send("tools/list", {}, dot);
    expect(readonly.tools).toHaveLength(8);
    expect(readonly.tools.every((tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint)).toBe(true);
    const capabilities = (await invoke("get_connect_capabilities", { domain: "content" }, dot)).structuredContent;
    expect(capabilities).toMatchObject({ canonical_resource: target, active_domain: "content", registered_tool_count: 8 });
    expect(capabilities.content_contract.schedule).toContain("Asia/Bangkok");
    expect(capabilities.tools.map(({ name }: { name: string }) => name)).toEqual(
      readonly.tools.map(({ name }: { name: string }) => name),
    );
    expect((await invoke("get_content_plan", {}, dot)).structuredContent).toEqual(await (await api("/v1/content")).json());
    expect((await invoke("list_content_schedule", { day: "wed" }, readGrant.headers)).structuredContent)
      .toEqual(await (await api("/v1/content/schedule?day=wed")).json());

    const slot = { day: "wed", time: "08:00", content_id: "life" };
    const create = { name: "create_content_schedule_slot", arguments: { slot } };
    expect((await request("tools/call", create, readGrant.headers, true)).status).toBe(403);
    const created = await invoke(create.name, create.arguments);
    expect(created.isError).toBe(false);
    const routePath = "/v1/content/schedule/wed/08:00";
    expect(created.structuredContent).toEqual(await (await api(routePath)).json());
    const { version } = created.structuredContent.data;
    expect((await invoke("delete_content_schedule_slot", { day: slot.day, time: slot.time, version })).isError).toBe(false);
    expect((await api(routePath)).status).toBe(404);
  });
});

describe("Wondergate Zones", () => {
  const path = "/wondergate/zones";
  const target = `${origin}${path}`;

  it("isolates the Zone catalog and reads and writes through the shared Zone service", async () => {
    const grant = await issueToken(["people:read", "people:write"], "177541703", target);
    const readGrant = await issueToken(["people:read"], "1001", target);
    const request = (method: string, params: object, auth: HeadersInit = grant.headers, modern = false) =>
      rpc(method, params, auth, modern, {}, "2025-11-25", path);
    const send = async (method: string, params: object, auth?: HeadersInit, modern?: boolean) =>
      (await responseBody(await request(method, params, auth, modern))).result;
    const invoke = (name: string, args: object, auth?: HeadersInit) =>
      send("tools/call", { name, arguments: args }, auth);

    expect((await request("tools/list", {}, {})).status).toBe(401);
    expect((await request("tools/list", {}, writer)).status).toBe(401);
    expect((await rpc("tools/list", {}, grant.headers)).status).toBe(401);
    expect((await route("/mcp/zones")).status).toBe(404);
    expect(await (await route(`/.well-known/oauth-protected-resource${path}`)).json()).toMatchObject({ resource: target });

    expect((await route("/wondergate/zones/")).status).toBe(404);
    const initialized = await send("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo });
    expect(initialized.serverInfo.name).toBe("chorn-planet-wondergate-zones");

    const names = [
      "list_zones", "get_zone", "list_zone_categories", "get_zone_category",
      "create_zone", "update_zone", "delete_zone", "restore_zone",
      "create_zone_category", "update_zone_category", "delete_zone_category", "restore_zone_category",
      "get_connect_capabilities",
    ];
    const { tools } = await send("tools/list", {}, grant.headers, true);
    expect(tools).toHaveLength(13);
    expect(tools.map(({ name }: { name: string }) => name)).toEqual(names);
    const readonly = await send("tools/list", {}, dot);
    expect(readonly.tools.map(({ name }: { name: string }) => name)).toEqual([
      "list_zones", "get_zone", "list_zone_categories", "get_zone_category", "get_connect_capabilities",
    ]);
    expect(readonly.tools.every((tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint)).toBe(true);

    const capabilities = (await invoke("get_connect_capabilities", { domain: "zones" }, dot)).structuredContent;
    expect(capabilities).toMatchObject({
      server: { name: "chorn-planet-wondergate-zones" },
      canonical_resource: target,
      active_domain: "zones",
      max_tool_count: 28,
      registered_tool_count: 5,
      zones_contract: { languages: ["th", "en"], default_language: "th" },
    });
    expect(capabilities.tools.map(({ name }: { name: string }) => name)).toEqual([
      "list_zones", "get_zone", "list_zone_categories", "get_zone_category", "get_connect_capabilities",
    ]);
    const fullCapabilities = (await invoke("get_connect_capabilities", { domain: "zones" }, grant.headers)).structuredContent;
    expect(fullCapabilities.registered_tool_count).toBe(13);
    expect(fullCapabilities.tools.map(({ name }: { name: string }) => name)).toEqual(names);
    const mismatch = await invoke("get_connect_capabilities", { domain: "content" });
    expect(mismatch.structuredContent.error.code).toBe("MCP_DOMAIN_MISMATCH");

    expect((await invoke("list_zones", {}, dot)).structuredContent).toEqual(await (await api("/v1/zones")).json());
    expect((await invoke("get_zone", { zone_id: 1 }, readGrant.headers)).structuredContent)
      .toEqual(await (await api("/v1/zones/1")).json());
    expect((await invoke("list_zone_categories", { zone_id: 1, limit: 5 }, readGrant.headers)).structuredContent)
      .toEqual(await (await api("/v1/zones/categories?zone_id=1&limit=5")).json());
    expect((await invoke("get_zone_category", { zone_category_id: 1 }, dot)).structuredContent)
      .toEqual(await (await api("/v1/zones/categories/1")).json());

    const english = { language: "en" };
    expect((await invoke("list_zones", english, dot)).structuredContent)
      .toEqual(await (await api("/v1/zones/en")).json());
    expect((await invoke("get_zone", { ...english, zone_id: 1 }, readGrant.headers)).structuredContent)
      .toEqual(await (await api("/v1/zones/en/1")).json());
    expect((await invoke("list_zone_categories", { ...english, zone_id: 1 }, readGrant.headers)).structuredContent)
      .toEqual(await (await api("/v1/zones/en/categories?zone_id=1")).json());
    expect((await invoke("get_zone_category", { ...english, zone_category_id: 1 }, dot)).structuredContent)
      .toEqual(await (await api("/v1/zones/en/categories/1")).json());
    const invalidLanguage = await responseBody(await request("tools/call", {
      name: "list_zones", arguments: { language: "fr" },
    }, dot));
    expect(invalidLanguage.error ?? invalidLanguage.result?.isError).toBeTruthy();

    const englishUpdate = await invoke("update_zone", {
      ...english, zone_id: 1, version: 1, patch: { zone_name: "Updated English zone" },
    });
    expect(englishUpdate.structuredContent.data).toMatchObject({ zone_name: "Updated English zone", version: 2 });
    expect(englishUpdate.structuredContent).toEqual(await (await api("/v1/zones/en/1")).json());
    expect((await invoke("get_zone", { zone_id: 1 }, dot)).structuredContent.data)
      .toMatchObject({ zone_name: "หุบเขาและขุนเขา", version: 1 });

    const zoneInput = { zone_name: "โซนทดสอบ MCP", zone_group: "ทดสอบ", recommended_outfits: "ชุดลำลอง" };
    const create = { name: "create_zone", arguments: { zone: zoneInput } };
    expect((await request("tools/call", create, readGrant.headers, true)).status).toBe(403);
    const created = await invoke(create.name, create.arguments);
    expect(created.isError).toBe(false);
    const zone = created.structuredContent.data;
    expect(created.structuredContent).toEqual(await (await api(`/v1/zones/${zone.id}`)).json());
    expect(zone).toMatchObject({ id: 40, version: 1, items: [] });

    const categoryInput = {
      zone_id: zone.id,
      name: "หมวดทดสอบ MCP",
      recommended_outfits: "ชุดลำลอง",
      critical: { tiktok_shorts: "panorama view, image size 9:16, 1080x1920, full-body" },
      scenes: ["ฉากทดสอบ"],
      mood: "#ทดสอบ",
      reference: "#อ้างอิง",
    };
    const createdCategory = await invoke("create_zone_category", { zone_category: categoryInput });
    expect(createdCategory.isError).toBe(false);
    const category = createdCategory.structuredContent.data;
    expect(createdCategory.structuredContent)
      .toEqual(await (await api(`/v1/zones/categories/${category.id}`)).json());

    const updatedZone = await invoke("update_zone", {
      zone_id: zone.id, version: zone.version, patch: { zone_name: "โซนทดสอบ MCP แก้ไข" },
    });
    expect(updatedZone.structuredContent.data).toMatchObject({
      id: zone.id, zone_name: "โซนทดสอบ MCP แก้ไข", version: 2,
    });
    const updatedCategory = await invoke("update_zone_category", {
      zone_category_id: category.id, version: category.version, patch: { mood: "#แก้ไข" },
    });
    expect(updatedCategory.structuredContent.data).toMatchObject({ id: category.id, mood: "#แก้ไข", version: 2 });

    const blockedZoneDelete = await invoke("delete_zone", { zone_id: zone.id, version: 2 });
    expect(blockedZoneDelete.structuredContent.error.code).toBe("ZONE_IN_USE");
    const deletedCategory = await invoke("delete_zone_category", { zone_category_id: category.id, version: 2 });
    expect(deletedCategory.structuredContent.data).toMatchObject({ version: 3, deleted_at: expect.any(String) });
    const deletedZone = await invoke("delete_zone", { zone_id: zone.id, version: 2 });
    expect(deletedZone.structuredContent.data).toMatchObject({ version: 3, deleted_at: expect.any(String) });
    await expect(invoke("restore_zone_category", { zone_category_id: category.id, version: 3 }))
      .resolves.toMatchObject({ structuredContent: { error: { code: "INVALID_ZONE" } } });
    const restoredZone = await invoke("restore_zone", { zone_id: zone.id, version: 3 });
    expect(restoredZone.structuredContent.data).toMatchObject({ version: 4, deleted_at: null });
    const restoredCategory = await invoke("restore_zone_category", { zone_category_id: category.id, version: 3 });
    expect(restoredCategory.structuredContent.data).toMatchObject({ version: 4, deleted_at: null });
  });
});

describe("Wondergate Music", () => {
  const path = "/wondergate/music";
  const target = `${origin}${path}`;

  it("exposes the Songs catalog with only a read-only artist lookup", async () => {
    const grant = await issueToken(["people:read", "people:write"], "177541703", target);
    const send = async (method: string, params: object, auth: HeadersInit = grant.headers, modern = false) =>
      (await responseBody(await rpc(method, params, auth, modern, {}, "2025-11-25", path))).result;
    const listed = await send("tools/list", {});
    const names = [
      "get_person", "get_song", "search_songs", "list_songs", "check_duplicate_song", "get_song_statistics",
      "create_song", "update_song", "delete_song", "restore_song", "get_connect_capabilities",
    ];
    expect(listed.nextCursor).toBeUndefined();
    expect(listed.tools.map(({ name }: { name: string }) => name)).toEqual(names);
    expect(listed.tools[0].annotations.readOnlyHint).toBe(true);
    const modern = await send("tools/list", {}, grant.headers, true);
    expect(modern.tools.map(({ name }: { name: string }) => name)).toEqual(names);
    expect(JSON.stringify(modern.tools)).not.toMatch(/\(\?(?:[=!]|<[=!])/);
    const readonly = await send("tools/list", {}, dot);
    expect(readonly.tools.map(({ name }: { name: string }) => name)).toEqual([...names.slice(0, 6), "get_connect_capabilities"]);
    const capabilities = (await send("tools/call", {
      name: "get_connect_capabilities", arguments: { domain: "music" },
    })).structuredContent;
    expect(capabilities).toMatchObject({
      server: { name: "chorn-planet-wondergate-music" }, canonical_resource: target,
      active_domain: "music", registered_tool_count: 11,
    });
    expect(capabilities.tools.map(({ name }: { name: string }) => name)).toEqual(names);
    const mismatch = await send("tools/call", { name: "get_connect_capabilities", arguments: { domain: "people" } });
    expect(mismatch.structuredContent.error.code).toBe("MCP_DOMAIN_MISMATCH");
    expect((await rpc("tools/list", {}, grant.headers, false, {}, "2025-11-25", "/wondergate/drama-contents")).status).toBe(401);

    const song = songPayload("wondergate-music-song", { song_name: "Wondergate Music Song" });
    const artist = await send("tools/call", { name: "get_person", arguments: { people_id: song.people_id } });
    expect(artist.structuredContent.data).toMatchObject({
      person: { people_id: song.people_id }, meta: { deleted_at: null },
    });
    expect((await send("tools/call", { name: "create_song", arguments: { song } })).isError).toBe(false);
    const read = await send("tools/call", { name: "get_song", arguments: { song_id: song.song_id } });
    expect(read.structuredContent).toEqual(await (await api(`/v1/songs/${song.song_id}`)).json());
  });
});

describe("Wondergate Phase 1 People", () => {
  const path = "/wondergate/people";
  const target = `${origin}${path}`;

  it("exposes only the Phase 1 People catalog with endpoint-aware capabilities", async () => {
    const metadata = await route("/.well-known/oauth-protected-resource/wondergate/people");
    expect(await metadata.json()).toMatchObject({
      resource: target,
      authorization_servers: [origin],
      scopes_supported: ["people:read", "people:write"],
    });
    expect((await route("/.well-known/oauth-protected-resource/mcp/people")).status).toBe(200);

    const readonly = await issueToken(["people:read"], "1001", target);
    const writable = await issueToken(["people:read", "people:write"], "177541703", target);
    const expected = ["get_person", "get_connect_capabilities"];
    const send = (method: string, params: object, auth: HeadersInit, modern = false) =>
      rpc(method, params, auth, modern, {}, "2025-11-25", path);

    for (const auth of [readonly.headers, writable.headers, dot]) {
      const listed = await responseBody(await send("tools/list", {}, auth));
      expect(listed.result.nextCursor).toBeUndefined();
      expect(listed.result.tools.map(({ name }: { name: string }) => name)).toEqual(expected);
      const capabilities = await responseBody(await send("tools/call", {
        name: "get_connect_capabilities", arguments: {},
      }, auth));
      const catalog = capabilities.result.structuredContent;
      expect(catalog).toMatchObject({
        product_name: "Chorn Planet Wondergate",
        product: {
          name: "Chorn Planet Wondergate",
          short_name: "Wondergate",
          tagline: "One Gate. Infinite Worlds.",
          tagline_th: "หนึ่งประตู สู่จักรวาลไร้ขีดจำกัด",
        },
        server: { name: "chorn-planet-wondergate-people", version: "3.0.0" },
        mcp_server_name: "chorn-planet-wondergate-people",
        api_version: "3.0.0",
        schema_version: "3.0.0",
        active_domain: "people",
        active_subdomain: null,
        canonical_resource: target,
        max_tool_count: 28,
        registered_tool_count: 2,
        people_contract: { storage: "Cloudflare D1", identity: "people_id", update_precondition: "meta.version" },
        authorization: auth === dot
          ? { status: "authorized", credential: "api_key", access: "read_only" }
          : {
              status: "authorized", credential: "oauth",
              access: auth === writable.headers ? "read_write" : "read_only",
            },
      });
      expect(catalog.tools.map(({ name }: { name: string }) => name)).toEqual(expected);
      expect(catalog.tools.some(({ name }: { name: string }) => name === "search_people")).toBe(false);
      expect(catalog).not.toHaveProperty("drama_contract");
      expect(catalog).not.toHaveProperty("drama_content_contract");
    }

    const initialized = await responseBody(await send("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo,
    }, writable.headers));
    expect(initialized.result.serverInfo).toEqual({
      name: "chorn-planet-wondergate-people", version: "3.0.0",
    });

    const peopleId = peopleSeed[0].people_id;
    const person = await responseBody(await send("tools/call", {
      name: "get_person", arguments: { people_id: peopleId },
    }, readonly.headers));
    expect(person.result.structuredContent.data.person.people_id).toBe(peopleId);

    const outside = await responseBody(await send("tools/call", {
      name: "search_people", arguments: { q: "test" },
    }, writable.headers));
    expect(outside.error ?? outside.result?.isError).toBeTruthy();
    const deniedCreate = await responseBody(await send("tools/call", {
      name: "create_person", arguments: { person: personPayload("DeniedWondergate", { people_id: "wondergate-denied" }) },
    }, writable.headers));
    expect(deniedCreate.error ?? deniedCreate.result?.isError).toBeTruthy();
    const absent = await call("get_person", { people_id: "wondergate-denied" }, writer);
    expect(absent.result.structuredContent.error.code).toBe("NOT_FOUND");

    const wrongFilter = await responseBody(await send("tools/call", {
      name: "get_connect_capabilities", arguments: { domain: "music" },
    }, writable.headers));
    expect(wrongFilter.result.structuredContent.error.code).toBe("MCP_DOMAIN_MISMATCH");
    const matchingFilter = await responseBody(await send("tools/call", {
      name: "get_connect_capabilities", arguments: { domain: "people" },
    }, writable.headers));
    expect(matchingFilter.result.structuredContent.tools.map(({ name }: { name: string }) => name)).toEqual(expected);

    expect((await rpc("tools/list", {}, readonly.headers)).status).toBe(401);
    expect((await rpc("tools/list", {}, writable.headers, false, {}, "2025-11-25", "/mcp/people")).status).toBe(401);
    expect((await rpc("tools/list", {}, reader, false, {}, "2025-11-25", path)).status).toBe(401);
    expect((await rpc("tools/list", {}, writer, false, {}, "2025-11-25", path)).status).toBe(401);
  });

  it.each(["people", "drama"])("uses the dedicated GitHub OAuth application and binds refresh tokens for %s", async (catalog) => {
    const path = `/wondergate/${catalog}`;
    const target = `${origin}${path}`;
    const registration = await route("/oauth/register", {
      method: "POST",
      body: JSON.stringify({
        client_name: "Wondergate test client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
    });
    expect(registration.status).toBe(201);
    const { client_id } = await registration.json<{ client_id: string }>();

    const consent = await route(await authorizeUrl(client_id, "people:read", redirectUri, target));
    expect(consent.status).toBe(200);
    const html = await consent.text();
    expect(html).toContain("Authorize Chorn Planet Wondergate");
    expect(html).toContain("One Gate. Infinite Worlds.");
    expect(html).toContain(`${catalog} catalog only`);
    expect(html).not.toContain("Authorize Chorn Planet Connect");
    const handle = html.match(/name="handle" value="([^"]+)"/)![1];
    const cookie = consent.headers.getSetCookie()[0].split(";")[0];
    const outbound = await route("/oauth/authorize", {
      method: "POST",
      body: new URLSearchParams({ handle, decision: "approve" }),
      headers: { Cookie: cookie },
    });
    const github = new URL(outbound.headers.get("Location")!);
    expect(github.searchParams.get("client_id")).toBe("test-wondergate-client");
    expect(github.searchParams.get("redirect_uri")).toBe(`${origin}/wondergate/oauth/github/callback`);
    const upstreamCookie = outbound.headers.getSetCookie().find((value) => value.startsWith("__Host-oauth-upstream-"))!;

    vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit) => {
      if (input === "https://github.com/login/oauth/access_token") {
        const form = new URLSearchParams(String(init.body));
        expect(form.get("client_id")).toBe("test-wondergate-client");
        expect(form.get("client_secret")).toBe("test-wondergate-secret");
        expect(form.get("redirect_uri")).toBe(`${origin}/wondergate/oauth/github/callback`);
        expect(await challenge(form.get("code_verifier")!)).toBe(github.searchParams.get("code_challenge"));
        return Response.json({ access_token: "github-wondergate-fixture" });
      }
      expect(input).toBe("https://api.github.com/user");
      expect(new Headers(init.headers).get("User-Agent")).toBe("Chorn-Planet-Wondergate");
      return Response.json({ id: 177541703 });
    }));
    const callback = await route(
      `/wondergate/oauth/github/callback?code=github-code&state=${github.searchParams.get("state")}`,
      { headers: { Cookie: upstreamCookie.split(";")[0] } },
    );
    const redirect = new URL(callback.headers.get("Location")!);
    expect(redirect.searchParams.get("state")).toBe("client-state");
    const code = redirect.searchParams.get("code")!;
    expect(code).toBeTruthy();
    expect((await exchange(client_id, code, verifier, `${origin}/mcp/people`)).status).toBe(400);
    const tokens = await exchange(client_id, code, verifier, target);
    expect(tokens.status).toBe(200);
    const granted = await tokens.json<{ access_token: string; refresh_token: string; scope: string }>();
    expect(granted.scope).toBe("people:read");
    const auth = { Authorization: `Bearer ${granted.access_token}` };
    expect((await rpc("tools/list", {}, auth, false, {}, "2025-11-25", path)).status).toBe(200);
    expect((await rpc("tools/list", {}, auth)).status).toBe(401);

    const wrongRefresh = await route("/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token", client_id, refresh_token: granted.refresh_token, resource: `${origin}/mcp/people`,
      }),
    });
    expect(wrongRefresh.status).toBe(400);
    expect(await wrongRefresh.json()).toMatchObject({ error: "invalid_target" });
    const refreshed = await route("/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token", client_id, refresh_token: granted.refresh_token, resource: target,
      }),
    });
    expect(refreshed.status).toBe(200);
    const next = await refreshed.json<{ access_token: string }>();
    expect((await rpc("tools/list", {}, { Authorization: `Bearer ${next.access_token}` }, false, {}, "2025-11-25", path)).status)
      .toBe(200);
    expect((await rpc("tools/list", {}, { Authorization: `Bearer ${next.access_token}` })).status).toBe(401);
  });

  it("rejects missing, malformed and inconsistent OAuth resources", async () => {
    const registration = await route("/oauth/register", {
      method: "POST",
      body: JSON.stringify({
        client_name: "Resource test client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
    });
    const { client_id } = await registration.json<{ client_id: string }>();
    const base = {
      client_id, redirect_uri: redirectUri, response_type: "code", scope: "people:read",
      code_challenge: await challenge(verifier), code_challenge_method: "S256", state: "client-state",
    };
    for (const resourceValue of [undefined, "https://other.test/wondergate/people", `${target}/`, `${target}/../music`]) {
      const params = new URLSearchParams(base);
      if (resourceValue !== undefined) params.set("resource", resourceValue);
      const response = await route(`/oauth/authorize?${params}`);
      if (response.status === 302) {
        const location = new URL(response.headers.get("Location")!);
        expect(location.searchParams.get("error")).toBe("invalid_target");
        expect(location.searchParams.has("code")).toBe(false);
      } else {
        expect(response.status).toBe(400);
      }
    }
    expect((await route("/.well-known/oauth-protected-resource")).status).toBe(404);
  });

  it("serves no /wondergate aggregate, wildcard, or unapproved Wondergate routes", async () => {
    for (const path of ["/wondergate", "/wondergate/", "/wondergate/drama/", "/wondergate/people/", "/wondergate/music/", "/wondergate/content/", "/wondergate/zones/"]) {
      for (const method of ["GET", "POST"]) {
        const response = await route(path, { method });
        expect(response.status, `${method} ${path}`).toBe(404);
      }
      expect((await route(`/.well-known/oauth-protected-resource${path}`)).status).toBe(404);
    }
    expect((await route("/wondergate/oauth/github/callback", { method: "POST" })).status).toBe(405);
  });

  it("fails closed without dedicated Wondergate GitHub credentials", async () => {
    const registration = await route("/oauth/register", {
      method: "POST",
      body: JSON.stringify({
        client_name: "Wondergate missing credentials client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
    });
    const { client_id } = await registration.json<{ client_id: string }>();
    const consent = await route(await authorizeUrl(client_id, "people:read", redirectUri, target));
    const html = await consent.text();
    const missing = await route("/oauth/authorize", {
      method: "POST",
      body: new URLSearchParams({
        handle: html.match(/name="handle" value="([^"]+)"/)![1],
        decision: "approve",
      }),
      headers: { Cookie: consent.headers.getSetCookie()[0].split(";")[0] },
    }, { WONDERGATE_GITHUB_CLIENT_ID: "", WONDERGATE_GITHUB_CLIENT_SECRET: "" });
    expect(missing.status).toBe(503);
    expect(missing.headers.get("Location")).toBeNull();
  });

  it("rejects a Connect upstream flow at the Wondergate callback", async () => {
    const registration = await route("/oauth/register", {
      method: "POST",
      body: JSON.stringify({
        client_name: "Wondergate callback isolation client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
    });
    const { client_id } = await registration.json<{ client_id: string }>();
    const consent = await route(await authorizeUrl(client_id, "people:read"));
    const html = await consent.text();
    const outbound = await route("/oauth/authorize", {
      method: "POST",
      body: new URLSearchParams({
        handle: html.match(/name="handle" value="([^"]+)"/)![1],
        decision: "approve",
      }),
      headers: { Cookie: consent.headers.getSetCookie()[0].split(";")[0] },
    });
    const github = new URL(outbound.headers.get("Location")!);
    expect(github.searchParams.get("client_id")).toBe("test-github-client");
    const upstreamCookie = outbound.headers.getSetCookie().find((value) => value.startsWith("__Host-oauth-upstream-"))!;
    const result = await route(
      `/wondergate/oauth/github/callback?code=github-code&state=${github.searchParams.get("state")}`,
      { headers: { Cookie: upstreamCookie.split(";")[0] } },
    );
    expect(result.status).toBe(302);
    const redirect = new URL(result.headers.get("Location")!);
    expect(redirect.origin).toBe("https://client.test");
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.has("code")).toBe(false);
  });

  it("rejects a Wondergate upstream flow at the legacy callback", async () => {
    const registration = await route("/oauth/register", {
      method: "POST",
      body: JSON.stringify({
        client_name: "Wondergate legacy callback isolation client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
    });
    const { client_id } = await registration.json<{ client_id: string }>();
    const consent = await route(await authorizeUrl(client_id, "people:read", redirectUri, target));
    const html = await consent.text();
    const outbound = await route("/oauth/authorize", {
      method: "POST",
      body: new URLSearchParams({
        handle: html.match(/name="handle" value="([^"]+)"/)![1],
        decision: "approve",
      }),
      headers: { Cookie: consent.headers.getSetCookie()[0].split(";")[0] },
    });
    const github = new URL(outbound.headers.get("Location")!);
    expect(github.searchParams.get("client_id")).toBe("test-wondergate-client");
    const upstreamCookie = outbound.headers.getSetCookie().find((value) => value.startsWith("__Host-oauth-upstream-"))!;
    const result = await route(
      `/oauth/github/callback?code=github-code&state=${github.searchParams.get("state")}`,
      { headers: { Cookie: upstreamCookie.split(";")[0] } },
    );
    expect(result.status).toBe(302);
    const redirect = new URL(result.headers.get("Location")!);
    expect(redirect.origin).toBe("https://client.test");
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.has("code")).toBe(false);
  });

  it("logs safe Wondergate OAuth and MCP diagnostics without credentials", async () => {
    const readonly = await issueToken(["people:read"], "1001", target);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const diagnosticBinding = { MCP_DIAGNOSTICS: "on" };
      const list = await rpc("tools/list", {}, readonly.headers, false, diagnosticBinding, "2025-11-25", path);
      await responseBody(list);
      const callResult = await rpc("tools/call", {
        name: "get_person", arguments: { people_id: peopleSeed[0].people_id },
      }, readonly.headers, false, diagnosticBinding, "2025-11-25", path);
      await responseBody(callResult);
      const marker = "diagnostic-secret-marker-never-log";
      const failedRefresh = await route("/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token", client_id: readonly.clientId, refresh_token: marker, resource: target,
        }),
      }, diagnosticBinding);
      expect(failedRefresh.status).toBe(400);

      const output = info.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
      const lines = output.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines).toContainEqual(expect.objectContaining({
        event: "mcp.request", endpoint: path, domain: "people", server: "chorn-planet-wondergate-people",
        mcp_method: "tools/list", registered_tool_count: 2, returned_tool_count: 2,
        returned_tools: ["get_person", "get_connect_capabilities"],
      }));
      expect(lines).toContainEqual(expect.objectContaining({
        event: "mcp.tool", endpoint: path, tool: "get_person", outcome: "success",
      }));
      expect(lines).toContainEqual(expect.objectContaining({
        event: "oauth.request", path: "/oauth/token", grant_type: "refresh_token",
        resource: target, status: 400, oauth_error: "invalid_grant",
      }));
      for (const secret of [
        readonly.accessToken, readonly.refresh_token, marker, "test-wondergate-secret",
        "test-wondergate-client", "Authorization", "Bearer",
      ]) {
        expect(output).not.toContain(secret);
      }
    } finally {
      info.mockRestore();
    }
  });

  it("keeps canonical definitions unique and enforces the 28-tool endpoint limit", () => {
    const definitions = canonicalTools(bindings);
    const names = definitions.map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toHaveLength(69);
    for (const endpoint of Object.values(mcpEndpoints)) {
      const count = selectEndpointTools(definitions, endpoint).length + 1;
      if (endpoint.maxTools !== null) expect(count).toBeLessThanOrEqual(28);
    }
    const oversized: McpEndpoint = {
      ...mcpEndpoints["/wondergate/people"],
      path: "/wondergate/oversized",
      selection: { groups: ["people", "songs", "drama_trailers", "drama_contents"] },
    };
    expect(() => selectEndpointTools(definitions, oversized)).toThrow(/exceeds the 28-tool limit/);
  });
});
