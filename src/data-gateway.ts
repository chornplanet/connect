interface GatewayEnv {
  CHORN_DATA?: R2Bucket;
  CONTENT_API_KEY?: string;
  CONNECT_DRAMA?: Fetcher;
}

function validApiKey(provided: string | null, expected: string) {
  if (provided === null) return false;
  const encoder = new TextEncoder();
  const supplied = encoder.encode(provided);
  const secret = encoder.encode(expected);
  return supplied.byteLength === secret.byteLength && crypto.subtle.timingSafeEqual(supplied, secret);
}

export default {
  async fetch(request: Request, env: GatewayEnv): Promise<Response> {
    try {
      if (!env.CONTENT_API_KEY) return Response.json({ error: "CONTENT_API_KEY secret is missing" }, { status: 500 });
      if (!env.CHORN_DATA) return Response.json({ error: "CHORN_DATA R2 binding is missing" }, { status: 500 });
      if (!validApiKey(request.headers.get("x-api-key"), env.CONTENT_API_KEY)) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }

      const key = new URL(request.url).pathname.replace(/^\/+/, "");
      if (key.startsWith("drama/life-story-")) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return Response.json({ error: "Method not allowed" }, { status: 405, headers: { Allow: "GET, HEAD" } });
        }
        if (!env.CONNECT_DRAMA) {
          return Response.json({ error: "Drama publication is unavailable" }, { status: 503 });
        }
        return await env.CONNECT_DRAMA.fetch(request.url, { method: request.method });
      }

      if (!key.endsWith(".json")) {
        return Response.json({ error: "Only JSON file paths are allowed" }, { status: 400 });
      }
      const object = await env.CHORN_DATA.get(key);
      if (!object) return Response.json({ error: "JSON file not found", key }, { status: 404 });

      return new Response(object.body, {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "private, max-age=300",
          "X-Content-Source": "cloudflare-r2",
        },
      });
    } catch (error) {
      console.error("Data gateway request failed", { error: String(error) });
      return Response.json({ error: "Worker exception" }, { status: 500 });
    }
  },
} satisfies ExportedHandler<GatewayEnv>;
