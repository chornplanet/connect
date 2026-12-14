/** Route names are public; "songs" remains the Music tool group's legacy name. */
export const mcpEndpoints = {
  "/mcp": { domain: "legacy", group: null, name: "chorn-planet-connect" },
  "/mcp/people": { domain: "people", group: "people", name: "chorn-planet-people" },
  "/mcp/music": { domain: "music", group: "songs", name: "chorn-planet-music" },
  "/mcp/drama": { domain: "drama", group: "drama", name: "chorn-planet-drama" },
} as const;

export type McpEndpoint = typeof mcpEndpoints[keyof typeof mcpEndpoints];
export const mcpPaths = Object.keys(mcpEndpoints);
export const MAX_DOMAIN_TOOLS = 28;

export function mcpEndpoint(path: string): McpEndpoint | undefined {
  if (Object.hasOwn(mcpEndpoints, path)) return mcpEndpoints[path as keyof typeof mcpEndpoints];
}
