export default {
  async fetch(request, env) {
    const { manifest_key, etag, group, index } = await request.json();
    const object = await env.DRAMA_CONTENT_BUCKET.get(manifest_key);
    if (!object || object.etag !== etag) return new Response(null, { status: 409 });

    const image = (await object.json()).image[group][index];
    const source = await env.DRAMA_ASSET_BUCKET.head(image.src.slice("/assets/".length));
    const names = group === "desktop" ? ["mobile", "thumbnail", "desktop", "open_graph"] : ["mobile", "thumbnail", "desktop"];
    const results = [];
    for (const name of names) {
      const key = image[name].src.slice("/assets/".length);
      const contentType = name === "open_graph" ? "image/png" : "image/webp";
      const existing = await env.DRAMA_ASSET_BUCKET.head(key);
      let status = "failed";
      if (existing) status = "existing";
      else if (source) {
        await env.DRAMA_ASSET_BUCKET.put(key, "synthetic variant", { httpMetadata: { contentType } });
        status = "generated";
      }
      results.push({ name, status });
    }
    return Response.json({ results });
  },
};
