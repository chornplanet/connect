export type McpProduct = "connect" | "wondergate";
export type McpDomain = "legacy" | "people" | "music" | "drama" | "content" | "zones";
export type McpSubdomain = "trailers" | "contents" | null;
export type McpToolGroup = "people" | "songs" | "drama_trailers" | "drama_contents" | "drama_pages" | "content" | "zones";

export type WondergateCapabilityDomain = "people" | "music" | "songs" | "drama" | "connect" | "content" | "zones";
export type CapabilityScope = "people" | "songs" | "drama" | "drama_trailers" | "drama_contents" | "connect" | "content" | "zones";

export const MAX_DOMAIN_TOOLS = 28;

type McpEndpointDefinition = {
  path: string;
  product: McpProduct;
  domain: McpDomain;
  subdomain: McpSubdomain;
  name: string;
  selection: {
    groups?: readonly McpToolGroup[];
    names?: readonly string[];
  };
  scope: CapabilityScope | null;
  capabilityDomains: readonly WondergateCapabilityDomain[] | null;
  maxTools: number | null;
};

/**
 * Legacy Connect endpoints remain registered only during the approved
 * Wondergate migration. Wondergate endpoints are added as each rollout phase
 * passes direct and ChatGPT verification.
 */
export const mcpEndpoints = {
  "/mcp": {
    path: "/mcp", product: "connect", domain: "legacy", subdomain: null,
    name: "chorn-planet-connect",
    selection: { groups: ["people", "songs", "drama_trailers", "drama_contents"] },
    scope: null, capabilityDomains: ["people", "music", "songs", "drama", "connect"], maxTools: null,
  },
  "/mcp/people": {
    path: "/mcp/people", product: "connect", domain: "people", subdomain: null,
    name: "chorn-planet-people",
    selection: { groups: ["people"] },
    scope: "people", capabilityDomains: ["people"], maxTools: MAX_DOMAIN_TOOLS,
  },
  "/mcp/music": {
    path: "/mcp/music", product: "connect", domain: "music", subdomain: null,
    name: "chorn-planet-music",
    selection: { groups: ["songs"] },
    scope: "songs", capabilityDomains: ["songs", "music"], maxTools: MAX_DOMAIN_TOOLS,
  },
  "/mcp/drama": {
    path: "/mcp/drama", product: "connect", domain: "drama", subdomain: null,
    name: "chorn-planet-drama",
    selection: { groups: ["drama_trailers", "drama_contents"] },
    scope: "drama", capabilityDomains: ["drama"], maxTools: MAX_DOMAIN_TOOLS,
  },
  "/wondergate/people": {
    path: "/wondergate/people", product: "wondergate", domain: "people", subdomain: null,
    name: "chorn-planet-wondergate-people",
    selection: { names: ["get_person"] },
    scope: "people", capabilityDomains: ["people"], maxTools: MAX_DOMAIN_TOOLS,
  },
  "/wondergate/drama-trailers": {
    path: "/wondergate/drama-trailers", product: "wondergate", domain: "drama", subdomain: "trailers",
    name: "chorn-planet-wondergate-drama-trailers",
    selection: { groups: ["drama_trailers"] },
    scope: "drama_trailers", capabilityDomains: ["drama"], maxTools: MAX_DOMAIN_TOOLS,
  },
  "/wondergate/drama-contents": {
    path: "/wondergate/drama-contents", product: "wondergate", domain: "drama", subdomain: "contents",
    name: "chorn-planet-wondergate-drama-contents",
    selection: { groups: ["drama_contents"] },
    scope: "drama_contents", capabilityDomains: ["drama"], maxTools: MAX_DOMAIN_TOOLS,
  },
  "/wondergate/drama": {
    path: "/wondergate/drama", product: "wondergate", domain: "drama", subdomain: null,
    name: "chorn-planet-wondergate-drama",
    selection: { groups: ["drama_trailers", "drama_contents", "drama_pages"], names: ["get_person", "get_song"] },
    scope: "drama", capabilityDomains: ["drama"], maxTools: MAX_DOMAIN_TOOLS,
  },
  "/wondergate/music": {
    path: "/wondergate/music", product: "wondergate", domain: "music", subdomain: null,
    name: "chorn-planet-wondergate-music",
    selection: { groups: ["songs"], names: ["get_person"] },
    scope: "songs", capabilityDomains: ["songs", "music"], maxTools: MAX_DOMAIN_TOOLS,
  },
  "/wondergate/content": {
    path: "/wondergate/content", product: "wondergate", domain: "content", subdomain: null,
    name: "chorn-planet-wondergate-content",
    selection: { groups: ["content"] },
    scope: "content", capabilityDomains: ["content"], maxTools: MAX_DOMAIN_TOOLS,
  },
  "/wondergate/zones": {
    path: "/wondergate/zones", product: "wondergate", domain: "zones", subdomain: null,
    name: "chorn-planet-wondergate-zones",
    selection: { groups: ["zones"] },
    scope: "zones", capabilityDomains: ["zones"], maxTools: MAX_DOMAIN_TOOLS,
  },
} as const satisfies Record<string, McpEndpointDefinition>;

export type McpEndpoint = McpEndpointDefinition;
export const mcpPaths = Object.keys(mcpEndpoints);
export const legacyMcpPaths = mcpPaths.filter((path) => mcpEndpoint(path)?.product === "connect");
export const wondergateMcpPaths = mcpPaths.filter((path) => mcpEndpoint(path)?.product === "wondergate");

export function mcpEndpoint(path: string): McpEndpoint | undefined {
  if (Object.hasOwn(mcpEndpoints, path)) return mcpEndpoints[path as keyof typeof mcpEndpoints];
}

export function endpointAllowsCapabilityDomain(endpoint: McpEndpoint, domain: WondergateCapabilityDomain): boolean {
  const allowed = endpoint.capabilityDomains as readonly WondergateCapabilityDomain[] | null;
  return allowed === null || allowed.includes(domain);
}
